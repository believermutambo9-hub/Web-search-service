/**
 * Quota-Safe Historical Football Ingestion & Backfill Service (`services/historicalIngestor.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Populates normalized `historical_matches` & `historical_match_stats` tables on
 * `FOOTBALL_DB_PATH` via:
 *   1. Zero-quota CSV / JSON bulk import (`importHistoricalRecordsFromText`)
 *   2. Quota-safe CLI / API backfill (`backfillLeaguesFromApis`) honoring
 *      `provider_cooldowns`, duplicate `fixture_key` pre-checks, and 500-1000ms pacing
 *   3. Per-league coverage aggregation (`getLeagueHistoryCoverage`)
 *
 * STRICT HONESTY RULE: Missing metrics stay SQL `NULL` — NEVER coerced to `0`.
 */

import {
  TRACKED_LEAGUES,
  getTrackedLeagues,
  resolveLeagueFromInput,
  resolveLeagueIdentity,
  resolveProviderSeasonYear,
} from '../config/leagues.js';
import {
  CANONICAL_DISPLAY_NAMES,
  isSuspiciousAliasCandidate,
  normalizeTeamKey,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';
import { logger } from './logger.js';
import {
  ensureMemoryReady,
  getDb,
  invalidateHistoricalDirectoryCache,
  isProviderCoolingDown,
  recordProviderCooldown,
} from './memoryService.js';
import { syncEloRatings } from './eloRatingService.js';
import { formatZambiaDate, formatZambiaIsoNow } from './zambiaTime.js';

const DEFAULT_PACING_MS = 750;
const FINALIZED_MATCH_STATUSES = new Set(['FT', 'AET', 'PEN', 'FINISHED', 'AWD', 'AWARDED']);

/* -------------------------------------------------------------------------- */
/* Strict Value Parsing (NEVER fake 0s for missing values)                    */
/* -------------------------------------------------------------------------- */

export function parseOptionalNonNegInt(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Number.isInteger(value) ? value : Math.round(value);
  }
  const str = String(value).trim();
  if (!str || /^(-|n\/?a|null|undefined|none|\?)$/i.test(str)) return null;
  if (!/^\d+(?:\.0+)?$/.test(str)) return null;
  const parsed = Number.parseInt(str, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseOptionalPct(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 && value <= 100
      ? Number(value.toFixed(1))
      : null;
  }
  const str = String(value).replace(/%/g, '').trim();
  if (!str || /^(-|n\/?a|null|undefined|none|\?)$/i.test(str)) return null;
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  return Number(num.toFixed(1));
}

export function computeBookingPoints(yellowCards, redCards) {
  if (!Number.isInteger(yellowCards) || !Number.isInteger(redCards)) {
    return null;
  }
  return yellowCards * 10 + redCards * 25;
}

export function normalizeMatchDateCat(rawDate) {
  const str = String(rawDate || '').trim();
  if (!str) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const dt = new Date(`${str}T12:00:00+02:00`);
    return Number.isNaN(dt.getTime()) ? null : str;
  }

  // DD/MM/YYYY or DD-MM-YYYY (football-data.co.uk & Apex template format)
  const dmy4 = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy4) {
    const day = Number(dmy4[1]);
    const month = Number(dmy4[2]);
    const year = Number(dmy4[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return null;
  }

  // DD/MM/YY (classic football-data.co.uk format)
  const dmy2 = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2})$/);
  if (dmy2) {
    const day = Number(dmy2[1]);
    const month = Number(dmy2[2]);
    const yy = Number(dmy2[3]);
    const year = yy >= 70 ? 1900 + yy : 2000 + yy;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return null;
  }

  // ISO-8601 UTC or offset timestamp -> strictly Africa/Lusaka CAT date
  const parsedMs = Date.parse(str);
  if (!Number.isNaN(parsedMs)) {
    return formatZambiaDate(new Date(parsedMs));
  }

  return null;
}

export function buildHistoricalFixtureKey({
  homeTeam,
  awayTeam,
  matchDateCat,
  leagueHint = null,
}) {
  const h = normalizeTeamKey(homeTeam, leagueHint).replace(/\s+/g, '-') || 'home';
  const a = normalizeTeamKey(awayTeam, leagueHint).replace(/\s+/g, '-') || 'away';
  const d = String(matchDateCat || '').slice(0, 10) || 'tbc';
  return `${h}_vs_${a}_${d}`;
}

function loadExistingSqliteTeamVariantsMap(db) {
  const byKey = new Map();
  if (!db) return byKey;
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT home_team AS team_name FROM historical_matches
         UNION
         SELECT DISTINCT away_team AS team_name FROM historical_matches`,
      )
      .all();
    for (const r of rows) {
      const raw = String(r.team_name || '').trim();
      if (!raw) continue;
      const key = normalizeTeamKey(raw);
      if (!key) continue;
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(raw);
    }
  } catch {
    // Table may be empty or initializing
  }
  return byKey;
}

function buildAliasAuditReport(records = [], db = null) {
  const existingByKey = loadExistingSqliteTeamVariantsMap(db);
  let mappedByAlias = 0;
  let alreadyCanonical = 0;
  let unmappedCount = 0;
  const unmappedMap = new Map();

  const inspectTeam = (rawVal, canonicalVal, lookupKey, matchedByAlias, leagueKey) => {
    const raw = String(rawVal || canonicalVal || '').trim();
    const canon = String(canonicalVal || raw).trim();
    if (!raw) return;

    if (matchedByAlias) {
      mappedByAlias += 1;
      return;
    }

    const inCanonicalDict = Boolean(lookupKey && CANONICAL_DISPLAY_NAMES[lookupKey]);
    if (inCanonicalDict && raw === canon) {
      alreadyCanonical += 1;
      return;
    }

    const existingSet = lookupKey ? existingByKey.get(lookupKey) : null;
    const hasCollision = Boolean(
      existingSet &&
        existingSet.size > 0 &&
        !existingSet.has(raw) &&
        !existingSet.has(canon),
    );

    if (isSuspiciousAliasCandidate(raw) || hasCollision || raw !== canon) {
      unmappedCount += 1;
      const league = String(leagueKey || 'UNKNOWN');
      const mapKey = `${league}::${raw}`;
      const existingEntry = unmappedMap.get(mapKey);
      if (existingEntry) {
        existingEntry.count += 1;
      } else {
        unmappedMap.set(mapKey, { raw, league, count: 1 });
      }
      return;
    }

    alreadyCanonical += 1;
  };

  for (const rec of records) {
    if (!rec) continue;
    const lg = rec.leagueKey || 'UNKNOWN';
    const resH = resolveCanonicalTeamName(rec.rawHomeTeam || rec.homeTeam, lg);
    const resA = resolveCanonicalTeamName(rec.rawAwayTeam || rec.awayTeam, lg);
    inspectTeam(
      rec.rawHomeTeam || rec.homeTeam,
      rec.homeTeam,
      rec.homeLookupKey || resH.lookupKey,
      typeof rec.homeMatchedByAlias === 'boolean' ? rec.homeMatchedByAlias : resH.matchedByAlias,
      lg,
    );
    inspectTeam(
      rec.rawAwayTeam || rec.awayTeam,
      rec.awayTeam,
      rec.awayLookupKey || resA.lookupKey,
      typeof rec.awayMatchedByAlias === 'boolean' ? rec.awayMatchedByAlias : resA.matchedByAlias,
      lg,
    );
  }

  const unmappedSamples = [...unmappedMap.values()]
    .sort((a, b) => b.count - a.count || a.raw.localeCompare(b.raw))
    .slice(0, 25);

  return {
    mappedByAlias,
    alreadyCanonical,
    unmappedCount,
    unmappedSamples,
  };
}

function inferSeasonLabel(rawSeason, matchDateCat) {
  const clean = String(rawSeason || '').trim();
  if (clean) return clean.slice(0, 16);
  const year = String(matchDateCat || '').slice(0, 4);
  return /^\d{4}$/.test(year) ? year : '2026';
}

/* -------------------------------------------------------------------------- */
/* RFC-4180 CSV & Flexible JSON Parsers                                       */
/* -------------------------------------------------------------------------- */

export function parseCsvRows(csvText) {
  const cleaned = String(csvText || '').replace(/^\uFEFF/, '');
  if (!cleaned.trim()) return [];

  const rows = [];
  let currentRow = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField.trim());
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField.trim());
      if (currentRow.some((cell) => cell !== '')) {
        rows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  currentRow.push(currentField.trim());
  if (currentRow.some((cell) => cell !== '')) {
    rows.push(currentRow);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => String(h || '').trim());
  const objects = [];
  for (let r = 1; r < rows.length; r += 1) {
    const values = rows[r];
    if (values.every((v) => !v)) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = values[c] ?? '';
    }
    objects.push(obj);
  }
  return objects;
}

function getFieldCaseInsensitive(obj, candidates) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
      return obj[key];
    }
  }
  const lowerMap = new Map(
    Object.entries(obj).map(([k, v]) => [String(k).toLowerCase().replace(/[^a-z0-9]/g, ''), v]),
  );
  for (const key of candidates) {
    const norm = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (lowerMap.has(norm)) return lowerMap.get(norm);
  }
  return undefined;
}

function normalizeRawMatchRecord(raw, { leagueKeyOverride = '', seasonOverride = '', defaultProvider = 'csv_upload' } = {}) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Row is not an object.' };
  }

  const rawHomeTeam = String(
    getFieldCaseInsensitive(raw, ['HomeTeam', 'home_team', 'home', 'Home']) || '',
  ).trim();
  const rawAwayTeam = String(
    getFieldCaseInsensitive(raw, ['AwayTeam', 'away_team', 'away', 'Away']) || '',
  ).trim();

  if (!rawHomeTeam || !rawAwayTeam) {
    return { ok: false, error: 'Missing HomeTeam or AwayTeam.' };
  }

  const rawDate = getFieldCaseInsensitive(raw, [
    'match_date_cat',
    'matchDateCat',
    'Date',
    'matchDate',
    'utcDate',
    'kickoff',
  ]);
  const rawTime = String(getFieldCaseInsensitive(raw, ['Time', 'time', 'utcTime']) || '').trim();
  let matchDateCat = normalizeMatchDateCat(rawDate);
  if (
    matchDateCat &&
    rawTime &&
    !/[T\s]\d{2}:\d{2}/.test(String(rawDate || ''))
  ) {
    const tm = rawTime.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (tm) {
      const hh = tm[1].padStart(2, '0');
      const mm = tm[2].padStart(2, '0');
      const ss = (tm[3] || '00').padStart(2, '0');
      const combinedMs = Date.parse(`${matchDateCat}T${hh}:${mm}:${ss}Z`);
      if (!Number.isNaN(combinedMs)) {
        matchDateCat = formatZambiaDate(new Date(combinedMs));
      }
    }
  }
  if (!matchDateCat) {
    return {
      ok: false,
      error: `Invalid or missing Date ("${String(rawDate || '')}") for ${rawHomeTeam} vs ${rawAwayTeam}.`,
    };
  }

  const ftHomeGoals = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, [
      'FTHG',
      'ft_home',
      'ft_home_goals',
      'ftHomeGoals',
      'homeGoals',
      'home_score',
      'HG',
    ]),
  );
  const ftAwayGoals = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, [
      'FTAG',
      'ft_away',
      'ft_away_goals',
      'ftAwayGoals',
      'awayGoals',
      'away_score',
      'AG',
    ]),
  );
  if (ftHomeGoals === null || ftAwayGoals === null) {
    return {
      ok: false,
      error: `Missing full-time goals (FTHG/FTAG) for ${rawHomeTeam} vs ${rawAwayTeam} on ${matchDateCat}.`,
    };
  }

  const rawStatus = String(getFieldCaseInsensitive(raw, ['Status', 'status']) || 'FT')
    .trim()
    .toUpperCase();
  if (rawStatus && !FINALIZED_MATCH_STATUSES.has(rawStatus)) {
    return {
      ok: false,
      error: `Skipped non-finalized status "${rawStatus}" for ${rawHomeTeam} vs ${rawAwayTeam}.`,
    };
  }
  const status = rawStatus === 'FINISHED' ? 'FINISHED' : 'FT';

  const overrideKey = String(leagueKeyOverride || '').trim();
  const rawLeagueVal =
    overrideKey && overrideKey.toUpperCase() !== 'AUTO'
      ? overrideKey
      : getFieldCaseInsensitive(raw, [
          'League',
          'league_key',
          'leagueKey',
          'Div',
          'competition',
          'league_name',
          'leagueName',
        ]);
  const leagueIdentity = resolveLeagueIdentity(rawLeagueVal);

  const resolvedHome = resolveCanonicalTeamName(rawHomeTeam, leagueIdentity.leagueKey);
  const resolvedAway = resolveCanonicalTeamName(rawAwayTeam, leagueIdentity.leagueKey);
  const homeTeam = resolvedHome.canonical || rawHomeTeam;
  const awayTeam = resolvedAway.canonical || rawAwayTeam;

  const overrideSeason = String(seasonOverride || '').trim();
  const season = inferSeasonLabel(
    overrideSeason || getFieldCaseInsensitive(raw, ['Season', 'season']),
    matchDateCat,
  );

  const htHomeGoals = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HTHG', 'ht_home', 'ht_home_goals', 'htHomeGoals']),
  );
  const htAwayGoals = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HTAG', 'ht_away', 'ht_away_goals', 'htAwayGoals']),
  );

  const nestedHome = raw?.stats?.home && typeof raw.stats.home === 'object' ? raw.stats.home : {};
  const nestedAway = raw?.stats?.away && typeof raw.stats.away === 'object' ? raw.stats.away : {};

  const homeYellow = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HY', 'home_yellow_cards', 'homeYellowCards', 'homeYellow']) ??
      nestedHome.yellow_cards ??
      nestedHome.yellowCards,
  );
  const awayYellow = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AY', 'away_yellow_cards', 'awayYellowCards', 'awayYellow']) ??
      nestedAway.yellow_cards ??
      nestedAway.yellowCards,
  );
  const homeRed = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HR', 'home_red_cards', 'homeRedCards', 'homeRed']) ??
      nestedHome.red_cards ??
      nestedHome.redCards,
  );
  const awayRed = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AR', 'away_red_cards', 'awayRedCards', 'awayRed']) ??
      nestedAway.red_cards ??
      nestedAway.redCards,
  );

  const homeCorners = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HC', 'home_corners', 'homeCorners']) ?? nestedHome.corners,
  );
  const awayCorners = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AC', 'away_corners', 'awayCorners']) ?? nestedAway.corners,
  );

  const homeShots = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HS', 'home_shots', 'homeShotsTotal', 'homeShots']) ??
      nestedHome.shots_total ??
      nestedHome.shotsTotal,
  );
  const awayShots = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AS', 'away_shots', 'awayShotsTotal', 'awayShots']) ??
      nestedAway.shots_total ??
      nestedAway.shotsTotal,
  );

  const homeSot = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HST', 'home_target', 'home_sot', 'homeShotsOnTarget']) ??
      nestedHome.shots_on_target ??
      nestedHome.shotsOnTarget,
  );
  const awaySot = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AST', 'away_target', 'away_sot', 'awayShotsOnTarget']) ??
      nestedAway.shots_on_target ??
      nestedAway.shotsOnTarget,
  );

  const homeFouls = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HF', 'home_fouls', 'homeFouls']) ?? nestedHome.fouls,
  );
  const awayFouls = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AF', 'away_fouls', 'awayFouls']) ?? nestedAway.fouls,
  );

  const homeOffsides = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['HO', 'home_offsides', 'homeOffsides']) ?? nestedHome.offsides,
  );
  const awayOffsides = parseOptionalNonNegInt(
    getFieldCaseInsensitive(raw, ['AO', 'away_offsides', 'awayOffsides']) ?? nestedAway.offsides,
  );

  const homePossession = parseOptionalPct(
    getFieldCaseInsensitive(raw, ['HPoss', 'home_possession', 'homePossession']) ??
      nestedHome.possession_pct ??
      nestedHome.possessionPct,
  );
  const awayPossession = parseOptionalPct(
    getFieldCaseInsensitive(raw, ['APoss', 'away_possession', 'awayPossession']) ??
      nestedAway.possession_pct ??
      nestedAway.possessionPct,
  );

  const sourceProvider = String(
    getFieldCaseInsensitive(raw, ['source_provider', 'sourceProvider', 'Provider']) || defaultProvider,
  )
    .trim()
    .slice(0, 60);

  return {
    ok: true,
    record: {
      fixtureKey: buildHistoricalFixtureKey({
        homeTeam,
        awayTeam,
        matchDateCat,
        leagueHint: leagueIdentity.leagueKey,
      }),
      leagueKey: leagueIdentity.leagueKey,
      leagueName: leagueIdentity.leagueName,
      season,
      matchDateCat,
      rawHomeTeam,
      rawAwayTeam,
      homeTeam,
      awayTeam,
      homeLookupKey: resolvedHome.lookupKey,
      awayLookupKey: resolvedAway.lookupKey,
      homeMatchedByAlias: resolvedHome.matchedByAlias,
      awayMatchedByAlias: resolvedAway.matchedByAlias,
      ftHomeGoals,
      ftAwayGoals,
      htHomeGoals,
      htAwayGoals,
      status,
      sourceProvider,
      homeStats: {
        teamSide: 'home',
        teamName: homeTeam,
        yellowCards: homeYellow,
        redCards: homeRed,
        bookingPoints: computeBookingPoints(homeYellow, homeRed),
        corners: homeCorners,
        shotsTotal: homeShots,
        shotsOnTarget: homeSot,
        fouls: homeFouls,
        offsides: homeOffsides,
        possessionPct: homePossession,
      },
      awayStats: {
        teamSide: 'away',
        teamName: awayTeam,
        yellowCards: awayYellow,
        redCards: awayRed,
        bookingPoints: computeBookingPoints(awayYellow, awayRed),
        corners: awayCorners,
        shotsTotal: awayShots,
        shotsOnTarget: awaySot,
        fouls: awayFouls,
        offsides: awayOffsides,
        possessionPct: awayPossession,
      },
    },
  };
}

function hasAnyTeamStatPopulated(stats) {
  if (!stats) return false;
  return (
    stats.yellowCards !== null ||
    stats.redCards !== null ||
    stats.corners !== null ||
    stats.shotsTotal !== null ||
    stats.shotsOnTarget !== null ||
    stats.fouls !== null ||
    stats.offsides !== null ||
    stats.possessionPct !== null
  );
}

/* -------------------------------------------------------------------------- */
/* Atomic SQLite Batch Persistence                                            */
/* -------------------------------------------------------------------------- */

export function persistNormalizedHistoricalBatch(records = [], { syncElo = true } = {}) {
  const readyInfo = ensureMemoryReady();
  const db = getDb();
  const ingestedAtCat = formatZambiaIsoNow();

  let importedNew = 0;
  let skippedDuplicates = 0;
  let statsUpgraded = 0;
  let withCardStats = 0;
  let withCornerStats = 0;
  let withShotStats = 0;

  if (!db || readyInfo.mode !== 'sqlite') {
    return {
      ok: false,
      importedNew: 0,
      skippedDuplicates: 0,
      statsUpgraded: 0,
      withCardStats: 0,
      withCornerStats: 0,
      withShotStats: 0,
      lastSyncedAtCat: ingestedAtCat,
    };
  }

  const checkExistingStmt = db.prepare(
    `SELECT hm.fixture_key,
            hs.yellow_cards AS hy,
            hs.corners AS hc,
            hs.shots_total AS hs_tot,
            hs.shots_on_target AS hst
     FROM historical_matches hm
     LEFT JOIN historical_match_stats hs
       ON hs.fixture_key = hm.fixture_key AND hs.team_side = 'home'
     WHERE hm.fixture_key = ?`,
  );

  const insertMatchStmt = db.prepare(`
    INSERT OR IGNORE INTO historical_matches (
      fixture_key, league_key, league_name, season, match_date_cat,
      home_team, away_team, ft_home_goals, ft_away_goals, ht_home_goals, ht_away_goals,
      status, source_provider, ingested_at_cat
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upgradeHtGoalsStmt = db.prepare(`
    UPDATE historical_matches
    SET ht_home_goals = COALESCE(ht_home_goals, ?),
        ht_away_goals = COALESCE(ht_away_goals, ?)
    WHERE fixture_key = ?
      AND (ht_home_goals IS NULL OR ht_away_goals IS NULL)
  `);

  const upsertStatsStmt = db.prepare(`
    INSERT INTO historical_match_stats (
      fixture_key, team_side, team_name,
      yellow_cards, red_cards, booking_points,
      corners, shots_total, shots_on_target, fouls, offsides, possession_pct
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(fixture_key, team_side) DO UPDATE SET
      team_name = excluded.team_name,
      yellow_cards = COALESCE(excluded.yellow_cards, historical_match_stats.yellow_cards),
      red_cards = COALESCE(excluded.red_cards, historical_match_stats.red_cards),
      booking_points = COALESCE(excluded.booking_points, historical_match_stats.booking_points),
      corners = COALESCE(excluded.corners, historical_match_stats.corners),
      shots_total = COALESCE(excluded.shots_total, historical_match_stats.shots_total),
      shots_on_target = COALESCE(excluded.shots_on_target, historical_match_stats.shots_on_target),
      fouls = COALESCE(excluded.fouls, historical_match_stats.fouls),
      offsides = COALESCE(excluded.offsides, historical_match_stats.offsides),
      possession_pct = COALESCE(excluded.possession_pct, historical_match_stats.possession_pct)
  `);

  // Compute alias validation audit BEFORE mutating SQLite so collision checks reflect prior DB state cleanly
  const aliasAudit = buildAliasAuditReport(records, db);

  db.exec('BEGIN');
  try {
    for (const rec of records) {
      const existing = checkExistingStmt.get(rec.fixtureKey);
      const insertRes = insertMatchStmt.run(
        rec.fixtureKey,
        rec.leagueKey,
        rec.leagueName,
        rec.season,
        rec.matchDateCat,
        rec.homeTeam,
        rec.awayTeam,
        rec.ftHomeGoals,
        rec.ftAwayGoals,
        rec.htHomeGoals,
        rec.htAwayGoals,
        rec.status,
        rec.sourceProvider,
        ingestedAtCat,
      );

      const isNewRow = Number(insertRes?.changes || 0) > 0;
      if (isNewRow) {
        importedNew += 1;
      } else {
        skippedDuplicates += 1;
        if (rec.htHomeGoals !== null || rec.htAwayGoals !== null) {
          upgradeHtGoalsStmt.run(rec.htHomeGoals, rec.htAwayGoals, rec.fixtureKey);
        }
      }

      const hadNullStatsUpgrade =
        !isNewRow &&
        ((existing?.hy === null && rec.homeStats.yellowCards !== null) ||
          (existing?.hc === null && rec.homeStats.corners !== null) ||
          (existing?.hs_tot === null && rec.homeStats.shotsTotal !== null) ||
          (existing?.hst === null && rec.homeStats.shotsOnTarget !== null));

      if (hadNullStatsUpgrade) {
        statsUpgraded += 1;
      }

      const hasAnyStats =
        hasAnyTeamStatPopulated(rec.homeStats) || hasAnyTeamStatPopulated(rec.awayStats);
      if (isNewRow || hasAnyStats) {
        for (const side of [rec.homeStats, rec.awayStats]) {
          upsertStatsStmt.run(
            rec.fixtureKey,
            side.teamSide,
            side.teamName,
            side.yellowCards,
            side.redCards,
            side.bookingPoints,
            side.corners,
            side.shotsTotal,
            side.shotsOnTarget,
            side.fouls,
            side.offsides,
            side.possessionPct,
          );
        }
      }

      if (rec.homeStats.yellowCards !== null && rec.awayStats.yellowCards !== null) {
        withCardStats += 1;
      }
      if (rec.homeStats.corners !== null && rec.awayStats.corners !== null) {
        withCornerStats += 1;
      }
      if (
        (rec.homeStats.shotsTotal !== null && rec.awayStats.shotsTotal !== null) ||
        (rec.homeStats.shotsOnTarget !== null && rec.awayStats.shotsOnTarget !== null)
      ) {
        withShotStats += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }

  invalidateHistoricalDirectoryCache();
  if (syncElo && importedNew > 0) {
    try {
      syncEloRatings();
    } catch (err) {
      logger.warn(
        'Non-fatal Elo sync after historical import',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return {
    ok: true,
    importedNew,
    skippedDuplicates,
    statsUpgraded,
    withCardStats,
    withCornerStats,
    withShotStats,
    aliasAudit,
    lastSyncedAtCat: ingestedAtCat,
  };
}

/* -------------------------------------------------------------------------- */
/* Zero-Quota CSV / JSON Bulk Importer                                        */
/* -------------------------------------------------------------------------- */

export function importHistoricalRecordsFromText({
  filename = 'upload.csv',
  content = '',
  leagueKeyOverride = '',
  seasonOverride = '',
  sourceProviderOverride = '',
  silent = false,
} = {}) {
  const cleanName = String(filename || '').trim();
  const ext = cleanName.toLowerCase().endsWith('.json')
    ? 'json'
    : cleanName.toLowerCase().endsWith('.csv')
      ? 'csv'
      : '';

  if (!ext) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Unsupported file extension. Upload a .csv or .json file.',
    };
  }

  const rawText = String(content || '');
  if (!rawText.trim()) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Uploaded file is empty.',
    };
  }

  let rawObjects = [];
  if (ext === 'csv') {
    rawObjects = parseCsvRows(rawText);
    if (rawObjects.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        error: 'CSV contained no data rows below the header line.',
      };
    }
  } else {
    try {
      const parsed = JSON.parse(rawText);
      if (Array.isArray(parsed)) {
        rawObjects = parsed;
      } else if (Array.isArray(parsed?.matches)) {
        rawObjects = parsed.matches;
      } else if (Array.isArray(parsed?.fixtures)) {
        rawObjects = parsed.fixtures;
      } else if (Array.isArray(parsed?.records)) {
        rawObjects = parsed.records;
      } else {
        return {
          ok: false,
          statusCode: 400,
          error: 'JSON file must be an array of match objects or contain a matches/fixtures/records array.',
        };
      }
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        error: `Invalid JSON syntax: ${err instanceof Error ? err.message : 'parse failed'}`,
      };
    }
  }

  const resolvedProvider =
    String(sourceProviderOverride || '').trim() ||
    (ext === 'csv' ? 'csv_upload' : 'json_upload');

  const normalized = [];
  const sampleErrors = [];
  let rejectedCount = 0;

  for (let i = 0; i < rawObjects.length; i += 1) {
    const res = normalizeRawMatchRecord(rawObjects[i], {
      leagueKeyOverride,
      seasonOverride,
      defaultProvider: resolvedProvider,
    });
    if (res.ok) {
      normalized.push(res.record);
    } else {
      rejectedCount += 1;
      if (sampleErrors.length < 5) {
        sampleErrors.push(`Row ${i + 1}: ${res.error}`);
      }
    }
  }

  const persisted = persistNormalizedHistoricalBatch(normalized, { syncElo: true });
  const aliasAudit = persisted.aliasAudit || {
    mappedByAlias: 0,
    alreadyCanonical: 0,
    unmappedCount: 0,
    unmappedSamples: [],
  };

  if (!silent) {
    logger.ingest(
      `${ext.toUpperCase()}_IMPORT`,
      `${cleanName} — imported=${persisted.importedNew} skipped=${persisted.skippedDuplicates} upgraded=${persisted.statsUpgraded} rejected=${rejectedCount}`,
      {
        apiQuotaUsed: 0,
        cards: persisted.withCardStats,
        corners: persisted.withCornerStats,
        shots: persisted.withShotStats,
      },
    );
    logger.alias(
      'IMPORT_AUDIT',
      `${cleanName}: mappedByAlias=${aliasAudit.mappedByAlias} canonical=${aliasAudit.alreadyCanonical} unmappedSuspicious=${aliasAudit.unmappedCount}`,
      aliasAudit.unmappedSamples.length > 0
        ? aliasAudit.unmappedSamples.slice(0, 5).map((s) => `${s.raw} (${s.league}×${s.count})`)
        : undefined,
    );
  }

  return {
    ok: true,
    apiQuotaUsed: 0,
    format: ext,
    filename: cleanName,
    totalRows: rawObjects.length,
    importedNew: persisted.importedNew,
    skippedDuplicates: persisted.skippedDuplicates,
    statsUpgraded: persisted.statsUpgraded,
    withCardStats: persisted.withCardStats,
    withCornerStats: persisted.withCornerStats,
    withShotStats: persisted.withShotStats,
    rejectedCount,
    sampleErrors,
    aliasAudit,
    lastSyncedAtCat: persisted.lastSyncedAtCat,
  };
}

/* -------------------------------------------------------------------------- */
/* Quota-Safe API Backfill (football-data.org + api-football)                 */
/* -------------------------------------------------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampPacingMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_PACING_MS;
  return Math.max(500, Math.min(1000, Math.round(n)));
}

async function fetchJsonChecked(url, headers = {}, providerKey = 'api-football', timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    const bodyText = await res.text();
    let json = null;
    try {
      json = JSON.parse(bodyText);
    } catch {
      json = null;
    }

    if (res.status === 429 || res.status === 432 || res.status === 403 || res.status === 401) {
      recordProviderCooldown(providerKey, {
        httpStatus: res.status,
        reason: `HTTP ${res.status}: ${bodyText.slice(0, 140)}`,
      });
      const err = new Error(`Provider "${providerKey}" rate/quota blocked (HTTP ${res.status})`);
      err.httpStatus = res.status;
      err.cooldownTriggered = true;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${bodyText.slice(0, 160)}`);
      err.httpStatus = res.status;
      throw err;
    }

    const apiErrors = json?.errors;
    if (
      apiErrors &&
      ((Array.isArray(apiErrors) && apiErrors.length > 0) ||
        (typeof apiErrors === 'object' && Object.keys(apiErrors).length > 0))
    ) {
      const errText = JSON.stringify(apiErrors);
      if (/limit|quota|suspend|requests|RESOURCE_EXHAUSTED/i.test(errText)) {
        recordProviderCooldown(providerKey, {
          httpStatus: 429,
          reason: errText.slice(0, 140),
        });
        const err = new Error(`Provider "${providerKey}" quota limit: ${errText.slice(0, 140)}`);
        err.cooldownTriggered = true;
        throw err;
      }
    }

    return json;
  } finally {
    clearTimeout(timer);
  }
}

function getExistingFixtureStatusMap(fixtureKeys = []) {
  const db = getDb();
  const statusMap = new Map();
  if (!db || !Array.isArray(fixtureKeys) || fixtureKeys.length === 0) return statusMap;

  const chunkSize = 200;
  for (let i = 0; i < fixtureKeys.length; i += chunkSize) {
    const slice = fixtureKeys.slice(i, i + chunkSize);
    const ph = slice.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT hm.fixture_key,
                hs.yellow_cards AS hy,
                hs.corners AS hc,
                hs.shots_total AS hs_tot
         FROM historical_matches hm
         LEFT JOIN historical_match_stats hs
           ON hs.fixture_key = hm.fixture_key AND hs.team_side = 'home'
         WHERE hm.fixture_key IN (${ph})`,
      )
      .all(...slice);
    for (const r of rows) {
      statusMap.set(r.fixture_key, {
        exists: true,
        hasDetailedStats:
          Number.isInteger(r.hy) || Number.isInteger(r.hc) || Number.isInteger(r.hs_tot),
      });
    }
  }
  return statusMap;
}

function parseApiFootballStatisticsBlock(responseArray = []) {
  const byTeam = {};
  for (const item of Array.isArray(responseArray) ? responseArray : []) {
    const tName = String(item?.team?.name || '').trim();
    if (!tName) continue;
    const statsList = Array.isArray(item?.statistics) ? item.statistics : [];
    const lookup = new Map(
      statsList.map((s) => [String(s?.type || '').toLowerCase().trim(), s?.value]),
    );

    const yellow = parseOptionalNonNegInt(lookup.get('yellow cards'));
    const red = parseOptionalNonNegInt(lookup.get('red cards'));
    byTeam[normalizeTeamName(tName)] = {
      yellowCards: yellow,
      redCards: red,
      bookingPoints: computeBookingPoints(yellow, red),
      corners: parseOptionalNonNegInt(lookup.get('corner kicks')),
      shotsTotal: parseOptionalNonNegInt(lookup.get('total shots')),
      shotsOnTarget: parseOptionalNonNegInt(lookup.get('shots on goal')),
      fouls: parseOptionalNonNegInt(lookup.get('fouls')),
      offsides: parseOptionalNonNegInt(lookup.get('offsides')),
      possessionPct: parseOptionalPct(lookup.get('ball possession')),
    };
  }
  return byTeam;
}

export async function backfillLeaguesFromApis({
  leagueKey = '',
  season = '2026',
  limit = 50,
  withStats = false,
  pacingDelayMs = DEFAULT_PACING_MS,
} = {}) {
  ensureMemoryReady();
  const pacingMs = clampPacingMs(pacingDelayMs);
  const maxPerLeague = Math.max(1, Math.min(400, Number(limit) || 50));

  let targetLeagues = getTrackedLeagues();
  if (leagueKey && String(leagueKey).toUpperCase() !== 'ALL') {
    const found = resolveLeagueFromInput(leagueKey);
    if (!found) {
      return {
        ok: false,
        error: `Unknown league "${leagueKey}". Valid keys: ${TRACKED_LEAGUES.map((l) => l.leagueKey).join(', ')}`,
      };
    }
    targetLeagues = [found];
  }

  const fdKey = String(process.env.FOOTBALL_DATA_API_KEY || '').trim();
  const afKey = String(process.env.API_FOOTBALL_KEY || '').trim();

  if (!fdKey && !afKey) {
    logger.warn('Historical API backfill skipped — neither FOOTBALL_DATA_API_KEY nor API_FOOTBALL_KEY is configured.');
    return {
      ok: false,
      apiRequestsMade: 0,
      importedNew: 0,
      skippedDuplicates: 0,
      statsUpgraded: 0,
      reason: 'No FOOTBALL_DATA_API_KEY or API_FOOTBALL_KEY configured in environment.',
      leagues: [],
    };
  }

  let apiRequestsMade = 0;
  let totalImported = 0;
  let totalSkipped = 0;
  let totalUpgraded = 0;
  const leagueSummaries = [];

  for (const league of targetLeagues) {
    const providerSeason = resolveProviderSeasonYear(league, season);
    const seasonLabel = inferSeasonLabel(season, `${providerSeason}-01-01`);
    let candidates = [];
    let providerUsed = 'none';
    let skippedReason = null;

    const preferApiFootball = Boolean(
      afKey && !isProviderCoolingDown('api-football') && (withStats || !league.footballDataCode || !fdKey),
    );

    if (preferApiFootball && league.apiFootballId) {
      providerUsed = 'api-football';
      const url = new URL('https://v3.football.api-sports.io/fixtures');
      url.searchParams.set('league', String(league.apiFootballId));
      url.searchParams.set('season', String(providerSeason));
      url.searchParams.set('status', 'FT');

      try {
        if (apiRequestsMade > 0) await sleep(pacingMs);
        const data = await fetchJsonChecked(
          url.toString(),
          { 'x-apisports-key': afKey },
          'api-football',
        );
        apiRequestsMade += 1;

        const fixtures = (Array.isArray(data?.response) ? data.response : [])
          .sort((a, b) => String(b?.fixture?.date || '').localeCompare(String(a?.fixture?.date || '')))
          .slice(0, maxPerLeague);

        for (const f of fixtures) {
          const rawHomeTeam = String(f?.teams?.home?.name || '').trim();
          const rawAwayTeam = String(f?.teams?.away?.name || '').trim();
          const ftH = parseOptionalNonNegInt(f?.goals?.home);
          const ftA = parseOptionalNonNegInt(f?.goals?.away);
          const matchDateCat = normalizeMatchDateCat(f?.fixture?.date);
          if (!rawHomeTeam || !rawAwayTeam || ftH === null || ftA === null || !matchDateCat) continue;
          const resH = resolveCanonicalTeamName(rawHomeTeam, league.leagueKey);
          const resA = resolveCanonicalTeamName(rawAwayTeam, league.leagueKey);
          const homeTeam = resH.canonical || rawHomeTeam;
          const awayTeam = resA.canonical || rawAwayTeam;
          candidates.push({
            apiFootballFixtureId: f?.fixture?.id ?? null,
            fixtureKey: buildHistoricalFixtureKey({
              homeTeam,
              awayTeam,
              matchDateCat,
              leagueHint: league.leagueKey,
            }),
            leagueKey: league.leagueKey,
            leagueName: league.leagueName,
            season: seasonLabel,
            matchDateCat,
            rawHomeTeam,
            rawAwayTeam,
            homeTeam,
            awayTeam,
            homeLookupKey: resH.lookupKey,
            awayLookupKey: resA.lookupKey,
            homeMatchedByAlias: resH.matchedByAlias,
            awayMatchedByAlias: resA.matchedByAlias,
            ftHomeGoals: ftH,
            ftAwayGoals: ftA,
            htHomeGoals: parseOptionalNonNegInt(f?.score?.halftime?.home),
            htAwayGoals: parseOptionalNonNegInt(f?.score?.halftime?.away),
            status: 'FT',
            sourceProvider: 'api-football',
            homeStats: {
              teamSide: 'home',
              teamName: homeTeam,
              yellowCards: null,
              redCards: null,
              bookingPoints: null,
              corners: null,
              shotsTotal: null,
              shotsOnTarget: null,
              fouls: null,
              offsides: null,
              possessionPct: null,
            },
            awayStats: {
              teamSide: 'away',
              teamName: awayTeam,
              yellowCards: null,
              redCards: null,
              bookingPoints: null,
              corners: null,
              shotsTotal: null,
              shotsOnTarget: null,
              fouls: null,
              offsides: null,
              possessionPct: null,
            },
          });
        }
      } catch (err) {
        skippedReason = err instanceof Error ? err.message : 'api-football fetch failed';
      }
    } else if (fdKey && league.footballDataCode && !isProviderCoolingDown('football-data')) {
      providerUsed = 'football-data.org';
      const url = `https://api.football-data.org/v4/competitions/${encodeURIComponent(league.footballDataCode)}/matches?status=FINISHED&season=${encodeURIComponent(String(providerSeason))}`;
      try {
        if (apiRequestsMade > 0) await sleep(pacingMs);
        const data = await fetchJsonChecked(url, { 'X-Auth-Token': fdKey }, 'football-data');
        apiRequestsMade += 1;

        const matches = (Array.isArray(data?.matches) ? data.matches : [])
          .sort((a, b) => String(b?.utcDate || '').localeCompare(String(a?.utcDate || '')))
          .slice(0, maxPerLeague);

        for (const m of matches) {
          const rawHomeTeam = String(m?.homeTeam?.shortName || m?.homeTeam?.name || '').trim();
          const rawAwayTeam = String(m?.awayTeam?.shortName || m?.awayTeam?.name || '').trim();
          const ftH = parseOptionalNonNegInt(m?.score?.fullTime?.home);
          const ftA = parseOptionalNonNegInt(m?.score?.fullTime?.away);
          const matchDateCat = normalizeMatchDateCat(m?.utcDate);
          if (!rawHomeTeam || !rawAwayTeam || ftH === null || ftA === null || !matchDateCat) continue;
          const resH = resolveCanonicalTeamName(rawHomeTeam, league.leagueKey);
          const resA = resolveCanonicalTeamName(rawAwayTeam, league.leagueKey);
          const homeTeam = resH.canonical || rawHomeTeam;
          const awayTeam = resA.canonical || rawAwayTeam;
          candidates.push({
            apiFootballFixtureId: null,
            fixtureKey: buildHistoricalFixtureKey({
              homeTeam,
              awayTeam,
              matchDateCat,
              leagueHint: league.leagueKey,
            }),
            leagueKey: league.leagueKey,
            leagueName: league.leagueName,
            season: seasonLabel,
            matchDateCat,
            rawHomeTeam,
            rawAwayTeam,
            homeTeam,
            awayTeam,
            homeLookupKey: resH.lookupKey,
            awayLookupKey: resA.lookupKey,
            homeMatchedByAlias: resH.matchedByAlias,
            awayMatchedByAlias: resA.matchedByAlias,
            ftHomeGoals: ftH,
            ftAwayGoals: ftA,
            htHomeGoals: parseOptionalNonNegInt(m?.score?.halfTime?.home),
            htAwayGoals: parseOptionalNonNegInt(m?.score?.halfTime?.away),
            status: 'FINISHED',
            sourceProvider: 'football-data.org',
            homeStats: {
              teamSide: 'home',
              teamName: homeTeam,
              yellowCards: null,
              redCards: null,
              bookingPoints: null,
              corners: null,
              shotsTotal: null,
              shotsOnTarget: null,
              fouls: null,
              offsides: null,
              possessionPct: null,
            },
            awayStats: {
              teamSide: 'away',
              teamName: awayTeam,
              yellowCards: null,
              redCards: null,
              bookingPoints: null,
              corners: null,
              shotsTotal: null,
              shotsOnTarget: null,
              fouls: null,
              offsides: null,
              possessionPct: null,
            },
          });
        }
      } catch (err) {
        skippedReason = err instanceof Error ? err.message : 'football-data.org fetch failed';
      }
    } else {
      skippedReason = isProviderCoolingDown('api-football') || isProviderCoolingDown('football-data')
        ? 'Provider cooldown active — skipped to preserve quota'
        : `No configured provider supports ${league.leagueKey}`;
    }

    // Duplicate pre-check BEFORE fetching optional per-fixture statistics
    const existingMap = getExistingFixtureStatusMap(candidates.map((c) => c.fixtureKey));
    const toPersist = [];

    for (const c of candidates) {
      const state = existingMap.get(c.fixtureKey);
      const needsStatsCall =
        Boolean(withStats) &&
        Boolean(afKey) &&
        Boolean(c.apiFootballFixtureId) &&
        !isProviderCoolingDown('api-football') &&
        (!state || !state.hasDetailedStats);

      if (state?.exists && !needsStatsCall) {
        totalSkipped += 1;
        continue;
      }

      if (needsStatsCall) {
        try {
          await sleep(pacingMs);
          const statRes = await fetchJsonChecked(
            `https://v3.football.api-sports.io/fixtures/statistics?fixture=${encodeURIComponent(String(c.apiFootballFixtureId))}`,
            { 'x-apisports-key': afKey },
            'api-football',
          );
          apiRequestsMade += 1;
          const statsByTeam = parseApiFootballStatisticsBlock(statRes?.response);
          const hNorm = normalizeTeamKey(c.homeTeam, c.leagueKey);
          const aNorm = normalizeTeamKey(c.awayTeam, c.leagueKey);
          if (statsByTeam[hNorm]) {
            c.homeStats = { ...c.homeStats, ...statsByTeam[hNorm] };
          }
          if (statsByTeam[aNorm]) {
            c.awayStats = { ...c.awayStats, ...statsByTeam[aNorm] };
          }
        } catch (err) {
          if (err?.cooldownTriggered) {
            logger.warn(`Stopping stat hydration for ${league.leagueKey} due to API cooldown`);
            break;
          }
        }
      }

      toPersist.push(c);
    }

    const persisted = toPersist.length > 0 ? persistNormalizedHistoricalBatch(toPersist) : {
      importedNew: 0,
      skippedDuplicates: 0,
      statsUpgraded: 0,
      withCardStats: 0,
      withCornerStats: 0,
      withShotStats: 0,
      aliasAudit: {
        mappedByAlias: 0,
        alreadyCanonical: 0,
        unmappedCount: 0,
        unmappedSamples: [],
      },
    };

    totalImported += persisted.importedNew;
    totalSkipped += persisted.skippedDuplicates;
    totalUpgraded += persisted.statsUpgraded;

    leagueSummaries.push({
      leagueKey: league.leagueKey,
      leagueName: league.leagueName,
      providerUsed,
      fetchedCount: candidates.length,
      importedNew: persisted.importedNew,
      statsUpgraded: persisted.statsUpgraded,
      skippedReason,
      aliasAudit: persisted.aliasAudit,
    });
  }

  logger.ingest(
    'API_BACKFILL',
    `leagues=${leagueSummaries.length} requests=${apiRequestsMade} imported=${totalImported} skipped=${totalSkipped} upgraded=${totalUpgraded}`,
  );

  return {
    ok: true,
    apiRequestsMade,
    importedNew: totalImported,
    skippedDuplicates: totalSkipped,
    statsUpgraded: totalUpgraded,
    leagues: leagueSummaries,
    lastSyncedAtCat: formatZambiaIsoNow(),
  };
}

/* -------------------------------------------------------------------------- */
/* League History Coverage Aggregator                                         */
/* -------------------------------------------------------------------------- */

export function getLeagueHistoryCoverage({ season = '' } = {}) {
  ensureMemoryReady();
  const db = getDb();
  const cleanSeason = String(season || '').trim();

  const dbRows = [];
  if (db) {
    const sql = `
      SELECT
        hm.league_key AS leagueKey,
        MAX(hm.league_name) AS leagueName,
        COUNT(*) AS totalMatches,
        MAX(hm.match_date_cat) AS latestMatchDateCat,
        MAX(hm.ingested_at_cat) AS lastIngestedAtCat,
        SUM(CASE WHEN hm.ft_home_goals IS NOT NULL AND hm.ft_away_goals IS NOT NULL THEN 1 ELSE 0 END) AS goalsReady,
        SUM(CASE WHEN hm.ht_home_goals IS NOT NULL AND hm.ht_away_goals IS NOT NULL THEN 1 ELSE 0 END) AS htReady,
        SUM(CASE WHEN hs.yellow_cards IS NOT NULL AND hs.red_cards IS NOT NULL THEN 1 ELSE 0 END) AS cardsNonNull,
        SUM(CASE WHEN hs.corners IS NOT NULL THEN 1 ELSE 0 END) AS cornersNonNull,
        SUM(CASE WHEN hs.shots_total IS NOT NULL OR hs.shots_on_target IS NOT NULL THEN 1 ELSE 0 END) AS shotsNonNull,
        SUM(CASE WHEN hs.fouls IS NOT NULL THEN 1 ELSE 0 END) AS foulsNonNull,
        SUM(CASE WHEN hs.offsides IS NOT NULL THEN 1 ELSE 0 END) AS offsidesNonNull
      FROM historical_matches hm
      LEFT JOIN historical_match_stats hs
        ON hs.fixture_key = hm.fixture_key AND hs.team_side = 'home'
      ${cleanSeason ? 'WHERE hm.season = ?' : ''}
      GROUP BY hm.league_key
      ORDER BY totalMatches DESC, hm.league_key ASC
    `;
    const rows = cleanSeason ? db.prepare(sql).all(cleanSeason) : db.prepare(sql).all();
    dbRows.push(...rows);
  }

  const byKey = new Map();
  for (const r of dbRows) {
    byKey.set(String(r.leagueKey), {
      leagueKey: String(r.leagueKey),
      leagueName: String(r.leagueName || r.leagueKey),
      totalMatches: Number(r.totalMatches || 0),
      latestMatchDateCat: r.latestMatchDateCat || null,
      lastIngestedAtCat: r.lastIngestedAtCat || null,
      goalsReady: Number(r.goalsReady || 0),
      htReady: Number(r.htReady || 0),
      cardsNonNull: Number(r.cardsNonNull || 0),
      cornersNonNull: Number(r.cornersNonNull || 0),
      shotsNonNull: Number(r.shotsNonNull || 0),
      foulsNonNull: Number(r.foulsNonNull || 0),
      offsidesNonNull: Number(r.offsidesNonNull || 0),
    });
  }

  const leagues = [];
  for (const tracked of TRACKED_LEAGUES) {
    const agg = byKey.get(tracked.leagueKey);
    const totalMatches = agg?.totalMatches ?? 0;
    const cardsNonNull = agg?.cardsNonNull ?? 0;
    const cornersNonNull = agg?.cornersNonNull ?? 0;
    leagues.push({
      leagueKey: tracked.leagueKey,
      leagueName: tracked.leagueName,
      country: tracked.country,
      tracked: true,
      season: cleanSeason || tracked.currentSeason,
      totalMatches,
      latestMatchDateCat: agg?.latestMatchDateCat || null,
      lastIngestedAtCat: agg?.lastIngestedAtCat || null,
      goalsReady: agg?.goalsReady ?? 0,
      htReady: agg?.htReady ?? 0,
      cardsNonNull,
      cornersNonNull,
      shotsNonNull: agg?.shotsNonNull ?? 0,
      foulsNonNull: agg?.foulsNonNull ?? 0,
      offsidesNonNull: agg?.offsidesNonNull ?? 0,
      bookingsUnlocked: cardsNonNull >= 6,
      cornersUnlocked: cornersNonNull >= 6,
    });
    byKey.delete(tracked.leagueKey);
  }

  // Append any custom leagues uploaded outside the 8 tracked competitions
  for (const extra of byKey.values()) {
    leagues.push({
      leagueKey: extra.leagueKey,
      leagueName: extra.leagueName,
      country: 'Custom',
      tracked: false,
      season: cleanSeason || '2026',
      totalMatches: extra.totalMatches,
      latestMatchDateCat: extra.latestMatchDateCat,
      lastIngestedAtCat: extra.lastIngestedAtCat,
      goalsReady: extra.goalsReady,
      htReady: extra.htReady,
      cardsNonNull: extra.cardsNonNull,
      cornersNonNull: extra.cornersNonNull,
      shotsNonNull: extra.shotsNonNull,
      foulsNonNull: extra.foulsNonNull,
      offsidesNonNull: extra.offsidesNonNull,
      bookingsUnlocked: extra.cardsNonNull >= 6,
      cornersUnlocked: extra.cornersNonNull >= 6,
    });
  }

  const totalMatches = leagues.reduce((s, l) => s + l.totalMatches, 0);
  const bookingsReadyLeagues = leagues.filter((l) => l.bookingsUnlocked).length;
  const lastSyncedAtCat =
    leagues
      .map((l) => l.lastIngestedAtCat || '')
      .filter(Boolean)
      .sort((a, b) => b.localeCompare(a))[0] || null;

  logger.hist(
    'COVERAGE_SNAPSHOT',
    `${leagues.length} leagues · ${totalMatches} matches · ${bookingsReadyLeagues} bookings-ready`,
  );

  return {
    ok: true,
    season: cleanSeason || 'ALL',
    lastSyncedAtCat,
    leagues,
    totals: {
      leaguesCount: leagues.length,
      trackedLeaguesCount: TRACKED_LEAGUES.length,
      totalMatches,
      goalsReadyTotal: leagues.reduce((s, l) => s + l.goalsReady, 0),
      cardsNonNullTotal: leagues.reduce((s, l) => s + l.cardsNonNull, 0),
      cornersNonNullTotal: leagues.reduce((s, l) => s + l.cornersNonNull, 0),
      shotsNonNullTotal: leagues.reduce((s, l) => s + l.shotsNonNull, 0),
      bookingsReadyLeagues,
    },
  };
}
