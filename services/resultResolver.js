/**
 * Multi-Tier Final Score Waterfall & Auto-Settlement Resolver (`services/resultResolver.js`)
 *
 * Guarantees every tracked, predicted, or slipped football fixture resolves its
 * final Full-Time (`FT`) outcome without silent drops:
 *   Tier 1: Primary Sports API (`API-Football` / `Football-Data.org`)
 *   Tier 2: Secondary Sports API cross-check + ESPN public soccer scoreboard fallback
 *   Tier 3: Structured Web Search score extraction (`Tavily` / `Serper` / multi-engine) with consensus check
 *   Tier 4: Exponential-backoff retry queue (`PENDING_RESULT`) in SQLite `live_matches_state` (105m -> 48h grace window)
 */

import { CACHE_TTLS, InMemoryTTLCache } from './cacheStore.js';
import { logger } from './logger.js';
import {
  buildCanonicalMatchId,
  findCompletedMatchInHistory,
  listPendingRetryMatches,
  listUnsettledPredictions,
  normalizeTeamName,
  settlePendingPredictionsForMatch,
  teamsMatch,
  toIsoDate,
  upsertLiveMatchState,
  upsertMatchRecord,
  voidPredictionsForMatch,
} from './memoryService.js';
import { searchWeb } from './webSearchService.js';
import {
  addZambiaDays,
  formatZambiaDate,
  formatZambiaTimeCAT,
} from './zambiaTime.js';

export { normalizeTeamName };

const HTTP_TIMEOUT_MS = 8500;
const FINISHED_STATUS_SET = new Set(['FT', 'AET', 'PEN', 'PEN_FT', 'FINISHED', 'AWARDED', 'AWD', 'WO']);
const VOID_STATUS_SET = new Set(['PST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'POSTPONED_OR_VOID']);

const AUTHORITATIVE_SCORE_DOMAINS = [
  'bbc.com',
  'bbc.co.uk',
  'espn.com',
  'skysports.com',
  'sofascore.com',
  'flashscore.com',
  'fotmob.com',
  'uefa.com',
  'fifa.com',
  'premierleague.com',
  'laliga.com',
  'supersport.com',
  'goal.com',
  'soccerway.com',
  'cafonline.com',
  'livescore.com',
  'whoscored.com',
];

const ESPN_SCOREBOARD_LEAGUES = [
  'eng.1',
  'esp.1',
  'ita.1',
  'ger.1',
  'fra.1',
  'uefa.champions',
  'uefa.europa',
  'uefa.europa.conf',
  'caf.champions',
  'caf.nations',
  'eng.2',
  'ned.1',
  'por.1',
  'bra.1',
  'usa.1',
  'sco.1',
  'rsa.1',
];

const resolutionCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.LIVE_SCORES,
  maxEntries: 300,
});

const resolverState = {
  lastSweepAt: null,
  lastSweepCat: null,
  totalResolved: 0,
  totalPredictionsSettled: 0,
  totalPendingRetries: 0,
  providerCooldownUntil: {
    apiFootball: 0,
    footballData: 0,
    espn: 0,
  },
};

export function getResultResolverStats() {
  return {
    lastSweepAt: resolverState.lastSweepAt,
    lastSweepCat: resolverState.lastSweepCat,
    totalResolved: resolverState.totalResolved,
    totalPredictionsSettled: resolverState.totalPredictionsSettled,
    totalPendingRetries: resolverState.totalPendingRetries,
  };
}

async function fetchJsonStrict(url, headers = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${body.slice(0, 140)}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function noteCooldown(key, err) {
  const status = Number(err?.status || 0);
  if (status === 429) {
    resolverState.providerCooldownUntil[key] = Date.now() + 10 * 60 * 1000;
  } else if (status >= 500) {
    resolverState.providerCooldownUntil[key] = Date.now() + 2 * 60 * 1000;
  }
}

function getHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isAuthoritativeDomain(url) {
  const host = getHostname(url);
  if (!host) return false;
  return AUTHORITATIVE_SCORE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

function mapApiStatus(rawShort) {
  const upper = String(rawShort || '').trim().toUpperCase();
  if (['FT', 'FINISHED'].includes(upper)) return 'FT';
  if (upper === 'AET') return 'AET';
  if (['PEN', 'PEN_FT', 'PENALTIES'].includes(upper)) return 'PEN_FT';
  if (['AWARDED', 'AWD', 'WO'].includes(upper)) return upper === 'AWARDED' ? 'AWD' : upper;
  if (['PST', 'POST', 'POSTPONED'].includes(upper)) return 'POSTPONED';
  if (['CANC', 'CANCELLED'].includes(upper)) return 'CANCELLED';
  if (['ABD', 'ABANDONED'].includes(upper)) return 'ABD';
  return upper || 'NS';
}

/* -------------------------------------------------------------------------- */
/* Tier 1 / Tier 2 Provider Adapters                                          */
/* -------------------------------------------------------------------------- */

async function fetchStatsForApiFootballFixture(fixtureId, homeId, awayId, headers) {
  if (!fixtureId) return {};
  try {
    const statJson = await fetchJsonStrict(
      `https://v3.football.api-sports.io/fixtures/statistics?fixture=${encodeURIComponent(String(fixtureId))}`,
      headers,
      6500,
    );
    const list = Array.isArray(statJson?.response) ? statJson.response : [];
    if (!list.length) return {};

    const sideStats = (tid, idx) =>
      (list.find((e) => e?.team?.id === tid) || list[idx])?.statistics || [];
    const pick = (arr, names) =>
      arr.find((x) => names.includes(String(x?.type || '').toLowerCase()))?.value ?? null;
    const toInt = (v) => {
      if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
      if (typeof v === 'string') {
        const n = Number.parseFloat(v.replace('%', '').trim());
        return Number.isFinite(n) ? Math.round(n) : null;
      }
      return null;
    };
    const toFloat = (v) => {
      if (typeof v === 'number' && Number.isFinite(v)) return Number(v.toFixed(2));
      if (typeof v === 'string') {
        const n = Number.parseFloat(v.replace('%', '').trim());
        return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
      }
      return null;
    };

    const hList = sideStats(homeId, 0);
    const aList = sideStats(awayId, 1);
    const hy = toInt(pick(hList, ['yellow cards'])) ?? 0;
    const hr = toInt(pick(hList, ['red cards'])) ?? 0;
    const ay = toInt(pick(aList, ['yellow cards'])) ?? 0;
    const ar = toInt(pick(aList, ['red cards'])) ?? 0;
    const hasCards =
      pick(hList, ['yellow cards', 'red cards']) !== null ||
      pick(aList, ['yellow cards', 'red cards']) !== null;

    return {
      possession: {
        home: toFloat(pick(hList, ['ball possession'])),
        away: toFloat(pick(aList, ['ball possession'])),
      },
      shots: {
        home: toInt(pick(hList, ['total shots'])),
        away: toInt(pick(aList, ['total shots'])),
      },
      shotsOnTarget: {
        home: toInt(pick(hList, ['shots on goal', 'shots on target'])),
        away: toInt(pick(aList, ['shots on goal', 'shots on target'])),
      },
      corners: {
        home: toInt(pick(hList, ['corner kicks', 'corners'])),
        away: toInt(pick(aList, ['corner kicks', 'corners'])),
      },
      cards: hasCards ? { home: hy + hr, away: ay + ar } : { home: null, away: null },
      xg: {
        home: toFloat(pick(hList, ['expected_goals', 'expected goals'])),
        away: toFloat(pick(aList, ['expected_goals', 'expected goals'])),
      },
    };
  } catch {
    return {};
  }
}

export async function queryApiFootballResult({ homeTeam, awayTeam, date, providerFixtureId }) {
  const apiKey = process.env.API_FOOTBALL_KEY?.trim();
  if (!apiKey) return { ok: false, skipped: true, reason: 'API_FOOTBALL_KEY unset' };
  if (Date.now() < resolverState.providerCooldownUntil.apiFootball) {
    return { ok: false, skipped: true, reason: 'API-Football cooldown active' };
  }

  const headers = { 'x-apisports-key': apiKey };
  const targetDate = toIsoDate(date);

  try {
    let candidates = [];
    if (providerFixtureId) {
      const byId = await fetchJsonStrict(
        `https://v3.football.api-sports.io/fixtures?id=${encodeURIComponent(String(providerFixtureId))}`,
        headers,
      );
      candidates = Array.isArray(byId?.response) ? byId.response : [];
    }

    if (candidates.length === 0) {
      const datesToCheck = [targetDate, addZambiaDays(targetDate, -1)];
      for (const d of datesToCheck) {
        const res = await fetchJsonStrict(
          `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(d)}`,
          headers,
        );
        const list = Array.isArray(res?.response) ? res.response : [];
        const matched = list.find(
          (f) =>
            teamsMatch(f?.teams?.home?.name, homeTeam) &&
            teamsMatch(f?.teams?.away?.name, awayTeam),
        );
        if (matched) {
          candidates = [matched];
          break;
        }
      }
    }

    const fixture = candidates.find(
      (f) =>
        (!homeTeam || teamsMatch(f?.teams?.home?.name, homeTeam)) &&
        (!awayTeam || teamsMatch(f?.teams?.away?.name, awayTeam)),
    ) || candidates[0];

    if (!fixture) return { ok: false, reason: 'Fixture not found in API-Football' };

    const mappedStatus = mapApiStatus(fixture?.fixture?.status?.short);
    const ft90Home = fixture?.score?.fulltime?.home;
    const ft90Away = fixture?.score?.fulltime?.away;
    const goalsHome = fixture?.goals?.home;
    const goalsAway = fixture?.goals?.away;
    const homeScore = Number.isInteger(ft90Home)
      ? ft90Home
      : Number.isInteger(goalsHome)
        ? goalsHome
        : null;
    const awayScore = Number.isInteger(ft90Away)
      ? ft90Away
      : Number.isInteger(goalsAway)
        ? goalsAway
        : null;

    const htHome = Number.isInteger(fixture?.score?.halftime?.home)
      ? fixture.score.halftime.home
      : null;
    const htAway = Number.isInteger(fixture?.score?.halftime?.away)
      ? fixture.score.halftime.away
      : null;

    const etHome = fixture?.score?.extratime?.home;
    const etAway = fixture?.score?.extratime?.away;
    const penHome = fixture?.score?.penalty?.home;
    const penAway = fixture?.score?.penalty?.away;

    let stats = {};
    if (FINISHED_STATUS_SET.has(mappedStatus) && fixture?.fixture?.id) {
      stats = await fetchStatsForApiFootballFixture(
        fixture.fixture.id,
        fixture?.teams?.home?.id,
        fixture?.teams?.away?.id,
        headers,
      );
    }

    return {
      ok: true,
      provider: 'api-football',
      isAuthoritativeApi: true,
      verificationMethod: 'authoritative-sports-api',
      independentSourceCount: 1,
      providerFixtureId: fixture?.fixture?.id ?? null,
      status: mappedStatus,
      statusReason: fixture?.fixture?.status?.long ? String(fixture.fixture.status.long).trim() : null,
      date: toIsoDate(fixture?.fixture?.date || targetDate),
      kickoffUtc: fixture?.fixture?.date || null,
      competition: String(fixture?.league?.name || 'Global Football').trim(),
      country: String(fixture?.league?.country || '').trim(),
      homeTeam: String(fixture?.teams?.home?.name || homeTeam).trim(),
      awayTeam: String(fixture?.teams?.away?.name || awayTeam).trim(),
      homeScore,
      awayScore,
      htHomeScore: htHome,
      htAwayScore: htAway,
      htScore: htHome !== null && htAway !== null ? `${htHome}-${htAway}` : null,
      extraTimeScore:
        Number.isInteger(etHome) && Number.isInteger(etAway) ? `${etHome}-${etAway}` : null,
      penaltyScore:
        Number.isInteger(penHome) && Number.isInteger(penAway) ? `${penHome}-${penAway}` : null,
      stats,
      events: Array.isArray(fixture?.events) ? fixture.events.slice(0, 40) : [],
      sourceUrl: 'https://www.api-football.com/',
    };
  } catch (err) {
    noteCooldown('apiFootball', err);
    return { ok: false, error: err?.message || 'API-Football error' };
  }
}

export async function queryFootballDataResult({ homeTeam, awayTeam, date }) {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (!apiKey) return { ok: false, skipped: true, reason: 'FOOTBALL_DATA_API_KEY unset' };
  if (Date.now() < resolverState.providerCooldownUntil.footballData) {
    return { ok: false, skipped: true, reason: 'Football-Data cooldown active' };
  }

  const headers = { 'X-Auth-Token': apiKey };
  const targetDate = toIsoDate(date);
  const dateFrom = addZambiaDays(targetDate, -1);
  const dateTo = addZambiaDays(targetDate, 1);

  try {
    const data = await fetchJsonStrict(
      `https://api.football-data.org/v4/matches?dateFrom=${encodeURIComponent(dateFrom)}&dateTo=${encodeURIComponent(dateTo)}`,
      headers,
    );
    const list = Array.isArray(data?.matches) ? data.matches : [];
    const match = list.find(
      (m) =>
        (teamsMatch(m?.homeTeam?.name, homeTeam) || teamsMatch(m?.homeTeam?.shortName, homeTeam)) &&
        (teamsMatch(m?.awayTeam?.name, awayTeam) || teamsMatch(m?.awayTeam?.shortName, awayTeam)),
    );

    if (!match) return { ok: false, reason: 'Fixture not found in Football-Data.org' };

    const rawStatus = String(match.status || '').toUpperCase();
    const mappedStatus =
      rawStatus === 'FINISHED'
        ? match?.score?.duration === 'EXTRA_TIME'
          ? 'AET'
          : match?.score?.duration === 'PENALTY_SHOOTOUT'
            ? 'PEN_FT'
            : 'FT'
        : mapApiStatus(rawStatus);

    // regularTime holds exact 90-minute regular-time score when AET/PEN occurred
    const regH = match?.score?.regularTime?.home;
    const regA = match?.score?.regularTime?.away;
    const ftH = match?.score?.fullTime?.home;
    const ftA = match?.score?.fullTime?.away;
    const htH = match?.score?.halfTime?.home;
    const htA = match?.score?.halfTime?.away;
    const etH = match?.score?.extraTime?.home;
    const etA = match?.score?.extraTime?.away;
    const penH = match?.score?.penalties?.home;
    const penA = match?.score?.penalties?.away;

    const homeScore = Number.isInteger(regH) ? regH : Number.isInteger(ftH) ? ftH : null;
    const awayScore = Number.isInteger(regA) ? regA : Number.isInteger(ftA) ? ftA : null;

    return {
      ok: true,
      provider: 'football-data.org',
      isAuthoritativeApi: true,
      verificationMethod: 'authoritative-sports-api',
      independentSourceCount: 1,
      providerFixtureId: match?.id ?? null,
      status: mappedStatus,
      statusReason: rawStatus && ['POSTPONED', 'CANCELLED', 'SUSPENDED', 'AWARDED'].includes(rawStatus)
        ? rawStatus
        : null,
      date: toIsoDate(match?.utcDate || targetDate),
      kickoffUtc: match?.utcDate || null,
      competition: String(match?.competition?.name || 'Global Football').trim(),
      country: String(match?.area?.name || '').trim(),
      homeTeam: String(match?.homeTeam?.shortName || match?.homeTeam?.name || homeTeam).trim(),
      awayTeam: String(match?.awayTeam?.shortName || match?.awayTeam?.name || awayTeam).trim(),
      homeScore,
      awayScore,
      htHomeScore: Number.isInteger(htH) ? htH : null,
      htAwayScore: Number.isInteger(htA) ? htA : null,
      htScore: Number.isInteger(htH) && Number.isInteger(htA) ? `${htH}-${htA}` : null,
      extraTimeScore:
        Number.isInteger(etH) && Number.isInteger(etA) ? `${etH}-${etA}` : null,
      penaltyScore:
        Number.isInteger(penH) && Number.isInteger(penA) ? `${penH}-${penA}` : null,
      stats: {},
      events: [],
      sourceUrl: 'https://www.football-data.org/',
    };
  } catch (err) {
    noteCooldown('footballData', err);
    return { ok: false, error: err?.message || 'Football-Data error' };
  }
}

export async function queryEspnResult({ homeTeam, awayTeam, date }) {
  if (Date.now() < resolverState.providerCooldownUntil.espn) {
    return { ok: false, skipped: true, reason: 'ESPN cooldown active' };
  }

  const targetDate = toIsoDate(date);
  const compactDates = [
    targetDate.replace(/-/g, ''),
    addZambiaDays(targetDate, -1).replace(/-/g, ''),
  ];

  // Probe popular leagues in bounded batches to stay fast
  const batchSize = 6;
  for (const compactDate of compactDates) {
    for (let i = 0; i < ESPN_SCOREBOARD_LEAGUES.length; i += batchSize) {
      const batch = ESPN_SCOREBOARD_LEAGUES.slice(i, i + batchSize);
      const responses = await Promise.all(
        batch.map(async (slug) => {
          try {
            const json = await fetchJsonStrict(
              `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${compactDate}`,
              {},
              5000,
            );
            return { slug, json };
          } catch {
            return null;
          }
        }),
      );

      for (const item of responses) {
        const events = Array.isArray(item?.json?.events) ? item.json.events : [];
        for (const ev of events) {
          const comp = ev?.competitions?.[0];
          const competitors = Array.isArray(comp?.competitors) ? comp.competitors : [];
          const homeComp = competitors.find((c) => c?.homeAway === 'home') || competitors[0];
          const awayComp = competitors.find((c) => c?.homeAway === 'away') || competitors[1];
          if (!homeComp || !awayComp) continue;

          const hName = homeComp.team?.displayName || homeComp.team?.shortDisplayName || '';
          const aName = awayComp.team?.displayName || awayComp.team?.shortDisplayName || '';
          if (!teamsMatch(hName, homeTeam) || !teamsMatch(aName, awayTeam)) continue;

          const stateName = String(comp?.status?.type?.name || ev?.status?.type?.name || '').toUpperCase();
          const completed = Boolean(comp?.status?.type?.completed || ev?.status?.type?.completed);
          let mappedStatus = 'NS';
          if (stateName.includes('POSTP')) mappedStatus = 'POSTPONED';
          else if (stateName.includes('CANCEL')) mappedStatus = 'CANCELLED';
          else if (stateName.includes('ABAND')) mappedStatus = 'ABD';
          else if (stateName.includes('FINAL_PEN') || stateName.includes('SHOOTOUT')) mappedStatus = 'PEN_FT';
          else if (stateName.includes('FINAL_AET') || stateName.includes('AET')) mappedStatus = 'AET';
          else if (completed || stateName.includes('FULL_TIME') || stateName.includes('FINAL')) mappedStatus = 'FT';

          const homeScore = Number.parseInt(String(homeComp.score ?? ''), 10);
          const awayScore = Number.parseInt(String(awayComp.score ?? ''), 10);

          const lsH = Array.isArray(homeComp.linescores) ? homeComp.linescores[0]?.value : null;
          const lsA = Array.isArray(awayComp.linescores) ? awayComp.linescores[0]?.value : null;
          const htHome = Number.isInteger(Number(lsH)) ? Number(lsH) : null;
          const htAway = Number.isInteger(Number(lsA)) ? Number(lsA) : null;

          const extractStat = (cObj, keyName) => {
            const found = (cObj?.statistics || []).find(
              (s) => String(s?.name || '').toLowerCase() === keyName.toLowerCase(),
            );
            const val = found ? Number.parseFloat(String(found.displayValue || '')) : NaN;
            return Number.isFinite(val) ? val : null;
          };

          const cornersH = extractStat(homeComp, 'wonCorners');
          const cornersA = extractStat(awayComp, 'wonCorners');
          const yellowH = extractStat(homeComp, 'yellowCards') ?? 0;
          const redH = extractStat(homeComp, 'redCards') ?? 0;
          const yellowA = extractStat(awayComp, 'yellowCards') ?? 0;
          const redA = extractStat(awayComp, 'redCards') ?? 0;
          const hasCards =
            extractStat(homeComp, 'yellowCards') !== null ||
            extractStat(awayComp, 'yellowCards') !== null;

          return {
            ok: true,
            provider: 'espn-soccer-api',
            isAuthoritativeApi: true,
            verificationMethod: 'authoritative-sports-api',
            independentSourceCount: 1,
            providerFixtureId: ev?.id ?? null,
            status: mappedStatus,
            statusReason:
              comp?.status?.type?.description || ev?.status?.type?.description || null,
            date: toIsoDate(ev?.date || targetDate),
            kickoffUtc: ev?.date || null,
            competition: String(
              item?.json?.leagues?.[0]?.name || comp?.league?.name || item.slug,
            ).trim(),
            country: '',
            homeTeam: String(hName || homeTeam).trim(),
            awayTeam: String(aName || awayTeam).trim(),
            homeScore: Number.isInteger(homeScore) ? homeScore : null,
            awayScore: Number.isInteger(awayScore) ? awayScore : null,
            htHomeScore: htHome,
            htAwayScore: htAway,
            htScore: htHome !== null && htAway !== null ? `${htHome}-${htAway}` : null,
            extraTimeScore: null,
            penaltyScore: null,
            stats: {
              corners: {
                home: Number.isFinite(cornersH) ? Math.round(cornersH) : null,
                away: Number.isFinite(cornersA) ? Math.round(cornersA) : null,
              },
              cards: hasCards ? { home: Math.round(yellowH + redH), away: Math.round(yellowA + redA) } : { home: null, away: null },
              possession: {
                home: extractStat(homeComp, 'possessionPct'),
                away: extractStat(awayComp, 'possessionPct'),
              },
              shots: {
                home: extractStat(homeComp, 'totalShots'),
                away: extractStat(awayComp, 'totalShots'),
              },
              shotsOnTarget: {
                home: extractStat(homeComp, 'shotsOnTarget'),
                away: extractStat(awayComp, 'shotsOnTarget'),
              },
            },
            events: [],
            sourceUrl: `https://www.espn.com/soccer/scoreboard/_/league/${item.slug}`,
          };
        }
      }
    }
  }

  return { ok: false, reason: 'Fixture not found in ESPN scoreboard' };
}

/* -------------------------------------------------------------------------- */
/* Tier 3: Structured Web Search Extraction & Consensus Verification          */
/* -------------------------------------------------------------------------- */

function buildTeamAliasesRegexPart(teamName) {
  const raw = String(teamName || '').trim();
  const norm = normalizeTeamName(raw);
  const words = norm.split(' ').filter((w) => w.length >= 3);
  const variants = new Set([
    raw.toLowerCase(),
    norm,
    ...(words.length > 0 ? [words[0]] : []),
    ...(words.length > 1 ? [words.slice(-1)[0]] : []),
  ]);
  return [...variants]
    .filter((v) => v && v.length >= 3)
    .sort((a, b) => b.length - a.length)
    .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
}

function extractVoidReasonSnippet(cleanText) {
  const m = String(cleanText || '').match(
    /\b(?:postponed|abandoned|cancelled|canceled|suspended|awarded)\b(?:\s+(?:due\s+to|because\s+of|after|following|amid|over)\s+([^.;!\n]{4,85}))?/i,
  );
  if (!m || !m[1]) return null;
  return m[1].trim().replace(/\s+/g, ' ');
}

export function extractScoreFromText({ text = '', homeTeam = '', awayTeam = '' } = {}) {
  const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleanText || !homeTeam || !awayTeam) return null;

  if (/\b(postponed|match postponed|fixture postponed)\b/i.test(cleanText)) {
    return {
      status: 'POSTPONED',
      statusReason: extractVoidReasonSnippet(cleanText) || 'Official fixture postponed',
      homeScore: null,
      awayScore: null,
      htScore: null,
      htHomeScore: null,
      htAwayScore: null,
    };
  }
  if (/\b(abandoned|match abandoned)\b/i.test(cleanText)) {
    return {
      status: 'ABD',
      statusReason: extractVoidReasonSnippet(cleanText) || 'Match abandoned',
      homeScore: null,
      awayScore: null,
      htScore: null,
      htHomeScore: null,
      htAwayScore: null,
    };
  }
  if (/\b(cancelled|canceled|match cancelled|fixture cancelled)\b/i.test(cleanText)) {
    return {
      status: 'CANCELLED',
      statusReason: extractVoidReasonSnippet(cleanText) || 'Fixture cancelled',
      homeScore: null,
      awayScore: null,
      htScore: null,
      htHomeScore: null,
      htAwayScore: null,
    };
  }

  const hPattern = buildTeamAliasesRegexPart(homeTeam);
  const aPattern = buildTeamAliasesRegexPart(awayTeam);
  if (!hPattern || !aPattern) return null;

  let homeScore = null;
  let awayScore = null;

  // Pattern 1: "Home 2 - 1 Away" or "Home 2:1 Away"
  const directRe = new RegExp(
    `\\b(?:${hPattern})\\b[\\s\\w.'()-]{0,18}?(\\d{1,2})\\s*[-–:]\\s*(\\d{1,2})\\s+[\\w.'()-]{0,14}?(?:${aPattern})\\b`,
    'i',
  );
  const directMatch = cleanText.match(directRe);
  if (directMatch) {
    homeScore = Number.parseInt(directMatch[1], 10);
    awayScore = Number.parseInt(directMatch[2], 10);
  }

  // Pattern 2: "Away 1 - 2 Home" (reversed order in headline)
  if (homeScore === null) {
    const revRe = new RegExp(
      `\\b(?:${aPattern})\\b[\\s\\w.'()-]{0,18}?(\\d{1,2})\\s*[-–:]\\s*(\\d{1,2})\\s+[\\w.'()-]{0,14}?(?:${hPattern})\\b`,
      'i',
    );
    const revMatch = cleanText.match(revRe);
    if (revMatch) {
      awayScore = Number.parseInt(revMatch[1], 10);
      homeScore = Number.parseInt(revMatch[2], 10);
    }
  }

  // Pattern 3: "Home vs Away ... Final Score: 2-1" / "FT 2-1"
  if (homeScore === null) {
    const pairMention =
      new RegExp(`\\b(?:${hPattern})\\b[\\s\\S]{0,60}?\\b(?:${aPattern})\\b`, 'i').test(cleanText);
    if (pairMention) {
      const scoreAfterMarker = cleanText.match(
        /\b(?:final\s+score|full[-\s]*time|result|\bft\b)[:\s-]+(\d{1,2})\s*[-–:]\s*(\d{1,2})\b/i,
      );
      if (scoreAfterMarker) {
        homeScore = Number.parseInt(scoreAfterMarker[1], 10);
        awayScore = Number.parseInt(scoreAfterMarker[2], 10);
      }
    }
  }

  if (
    !Number.isInteger(homeScore) ||
    !Number.isInteger(awayScore) ||
    homeScore < 0 ||
    awayScore < 0 ||
    homeScore > 15 ||
    awayScore > 15
  ) {
    return null;
  }

  // Reject clearly in-progress live minutes without FT markers unless FT/Final/Result is present
  const looksLiveOnly =
    /\b(?:live|in[- ]play|min(?:ute)?|\d{1,2}')\b/i.test(cleanText) &&
    !/\b(?:ft|full[-\s]*time|final\s+score|result|aet|after extra time|penalties|awarded|walkover)\b/i.test(cleanText);
  if (looksLiveOnly) {
    return null;
  }

  // Extract optional Half-Time score: "(HT 1-0)" or "HT: 1-0" or "Half-time 1-0"
  let htHomeScore = null;
  let htAwayScore = null;
  const htMatch = cleanText.match(
    /\b(?:ht|half[-\s]*time)\s*[:(]?\s*(\d{1,2})\s*[-–:]\s*(\d{1,2})\)?/i,
  );
  if (htMatch) {
    const hth = Number.parseInt(htMatch[1], 10);
    const hta = Number.parseInt(htMatch[2], 10);
    if (hth >= 0 && hta >= 0 && hth <= homeScore && hta <= awayScore) {
      htHomeScore = hth;
      htAwayScore = hta;
    }
  }

  const status = /\b(?:penalties|on pens|pen)\b/i.test(cleanText)
    ? 'PEN_FT'
    : /\b(?:aet|after extra time)\b/i.test(cleanText)
      ? 'AET'
      : /\b(?:awarded)\b/i.test(cleanText)
        ? 'AWD'
        : /\b(?:walkover)\b/i.test(cleanText)
          ? 'WO'
          : 'FT';

  return {
    status,
    statusReason: null,
    homeScore,
    awayScore,
    htHomeScore,
    htAwayScore,
    htScore: htHomeScore !== null && htAwayScore !== null ? `${htHomeScore}-${htAwayScore}` : null,
  };
}

export async function queryWebConsensusResult({ homeTeam, awayTeam, date, bypassCache = false }) {
  const targetDate = toIsoDate(date);
  const query = `${homeTeam} vs ${awayTeam} final score result ${targetDate}`;

  const searchRes = await searchWeb({
    query,
    mode: 'football',
    deepAnalysis: true,
    maxResults: 8,
    bypassCache,
  });

  const sources = Array.isArray(searchRes?.sources) ? searchRes.sources : [];
  if (sources.length === 0) {
    return { ok: false, reason: 'Web search returned zero sources' };
  }

  const buckets = new Map();
  const postponedDomains = new Set();
  const abandonedDomains = new Set();
  const cancelledDomains = new Set();
  let postponedReason = null;
  let abandonedReason = null;
  let cancelledReason = null;

  for (let idx = 0; idx < sources.length; idx += 1) {
    const src = sources[idx];
    const combinedText = `${src.title || ''}. ${src.snippet || ''} ${src.content || ''}`;
    const parsed = extractScoreFromText({ text: combinedText, homeTeam, awayTeam });
    if (!parsed) continue;

    const host = getHostname(src.url) || `${src.provider || 'web'}-${idx}`;
    const auth = isAuthoritativeDomain(src.url);
    if (parsed.status === 'POSTPONED') {
      postponedDomains.add(host);
      if (!postponedReason && parsed.statusReason) postponedReason = parsed.statusReason;
      continue;
    }
    if (parsed.status === 'ABD') {
      abandonedDomains.add(host);
      if (!abandonedReason && parsed.statusReason) abandonedReason = parsed.statusReason;
      continue;
    }
    if (parsed.status === 'CANCELLED') {
      cancelledDomains.add(host);
      if (!cancelledReason && parsed.statusReason) cancelledReason = parsed.statusReason;
      continue;
    }

    const key = `${parsed.homeScore}-${parsed.awayScore}`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        homeScore: parsed.homeScore,
        awayScore: parsed.awayScore,
        status: parsed.status,
        htHomeScore: parsed.htHomeScore,
        htAwayScore: parsed.htAwayScore,
        htScore: parsed.htScore,
        domains: new Set(),
        authoritativeHits: 0,
        urls: [],
      });
    }
    const b = buckets.get(key);
    b.domains.add(host);
    if (auth) b.authoritativeHits += 1;
    if (src.url) b.urls.push(src.url);
    if (!b.htScore && parsed.htScore) {
      b.htHomeScore = parsed.htHomeScore;
      b.htAwayScore = parsed.htAwayScore;
      b.htScore = parsed.htScore;
    }
  }

  // Strict Truth-First Gate: non-standard web-only endings also require >= 2 independent sources
  if (abandonedDomains.size >= 2 && buckets.size === 0) {
    return {
      ok: true,
      provider: `${searchRes.provider || 'web'}-consensus (${abandonedDomains.size} sources)`,
      isAuthoritativeApi: false,
      verificationMethod: 'web-multi-source-consensus',
      independentSourceCount: abandonedDomains.size,
      status: 'ABD',
      statusReason: abandonedReason || 'Match abandoned',
      date: targetDate,
      homeTeam,
      awayTeam,
      homeScore: null,
      awayScore: null,
      htScore: null,
      sourceUrl: sources[0]?.url || '',
    };
  }
  if (postponedDomains.size >= 2 && buckets.size === 0) {
    return {
      ok: true,
      provider: `${searchRes.provider || 'web'}-consensus (${postponedDomains.size} sources)`,
      isAuthoritativeApi: false,
      verificationMethod: 'web-multi-source-consensus',
      independentSourceCount: postponedDomains.size,
      status: 'POSTPONED',
      statusReason: postponedReason || 'Official fixture postponed',
      date: targetDate,
      homeTeam,
      awayTeam,
      homeScore: null,
      awayScore: null,
      htScore: null,
      sourceUrl: sources[0]?.url || '',
    };
  }
  if (cancelledDomains.size >= 2 && buckets.size === 0) {
    return {
      ok: true,
      provider: `${searchRes.provider || 'web'}-consensus (${cancelledDomains.size} sources)`,
      isAuthoritativeApi: false,
      verificationMethod: 'web-multi-source-consensus',
      independentSourceCount: cancelledDomains.size,
      status: 'CANCELLED',
      statusReason: cancelledReason || 'Fixture cancelled',
      date: targetDate,
      homeTeam,
      awayTeam,
      homeScore: null,
      awayScore: null,
      htScore: null,
      sourceUrl: sources[0]?.url || '',
    };
  }

  // Strict Truth-First Consensus threshold: ALWAYS require >= 2 independent matching sources/domains
  const ranked = [...buckets.values()].sort(
    (a, b) =>
      b.domains.size * 3 + b.authoritativeHits - (a.domains.size * 3 + a.authoritativeHits),
  );
  const top = ranked[0];
  if (!top) {
    return { ok: false, reason: 'No verifiable FT scoreline extracted from web search' };
  }
  const hasConsensus = top.domains.size >= 2;
  if (!hasConsensus) {
    return {
      ok: false,
      reason: `Single-source web score (${top.homeScore}-${top.awayScore}) failed Strict Truth-First >=2 independent sources gate`,
    };
  }

  return {
    ok: true,
    provider: `${searchRes.provider || 'web'}-consensus (${top.domains.size} sources)`,
    isAuthoritativeApi: false,
    verificationMethod: 'web-multi-source-consensus',
    independentSourceCount: top.domains.size,
    status: top.status || 'FT',
    statusReason: null,
    date: targetDate,
    kickoffUtc: null,
    competition: 'Global Football',
    country: '',
    homeTeam,
    awayTeam,
    homeScore: top.homeScore,
    awayScore: top.awayScore,
    htHomeScore: top.htHomeScore,
    htAwayScore: top.htAwayScore,
    htScore: top.htScore,
    extraTimeScore: null,
    penaltyScore: null,
    stats: {},
    events: [],
    sourceUrl: top.urls[0] || sources[0]?.url || '',
  };
}

/* -------------------------------------------------------------------------- */
/* Unified 4-Tier Waterfall Entry Point                                       */
/* -------------------------------------------------------------------------- */

function isResolvedTerminal(res) {
  if (!res || !res.ok) return false;
  if (VOID_STATUS_SET.has(res.status)) return true;
  return (
    FINISHED_STATUS_SET.has(res.status) &&
    Number.isInteger(res.homeScore) &&
    Number.isInteger(res.awayScore)
  );
}

/**
 * Single-team scoreboard lookup across Football-Data.org, API-Football, and ESPN
 * for queries like "Did Arsenal win?".
 */
export async function querySingleTeamScoreboardOutcome({ team, date } = {}) {
  const cleanTeam = String(team || '').trim();
  if (!cleanTeam) return { ok: false, reason: 'team is required' };
  const targetDate = date ? toIsoDate(date) : formatZambiaDate();

  // 1. API-Football check if configured
  const apiFootballKey = process.env.API_FOOTBALL_KEY?.trim();
  if (apiFootballKey && Date.now() >= resolverState.providerCooldownUntil.apiFootball) {
    try {
      const headers = { 'x-apisports-key': apiFootballKey };
      for (const d of [targetDate, addZambiaDays(targetDate, -1)]) {
        const res = await fetchJsonStrict(
          `https://v3.football.api-sports.io/fixtures?date=${encodeURIComponent(d)}`,
          headers,
        );
        const list = Array.isArray(res?.response) ? res.response : [];
        const found = list.find((f) => {
          const st = mapApiStatus(f?.fixture?.status?.short);
          if (!FINISHED_STATUS_SET.has(st) && !VOID_STATUS_SET.has(st)) return false;
          return teamsMatch(f?.teams?.home?.name, cleanTeam) || teamsMatch(f?.teams?.away?.name, cleanTeam);
        });
        if (found) {
          return queryApiFootballResult({
            homeTeam: found.teams.home.name,
            awayTeam: found.teams.away.name,
            date: d,
            providerFixtureId: found.fixture?.id ?? null,
          });
        }
      }
    } catch (err) {
      noteCooldown('apiFootball', err);
    }
  }

  // 2. Football-Data.org check if configured
  const fdKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (fdKey && Date.now() >= resolverState.providerCooldownUntil.footballData) {
    try {
      const dateFrom = addZambiaDays(targetDate, -2);
      const dateTo = targetDate;
      const data = await fetchJsonStrict(
        `https://api.football-data.org/v4/matches?dateFrom=${encodeURIComponent(dateFrom)}&dateTo=${encodeURIComponent(dateTo)}`,
        { 'X-Auth-Token': fdKey },
      );
      const list = (Array.isArray(data?.matches) ? data.matches : [])
        .filter((m) => {
          const st = String(m.status || '').toUpperCase();
          return ['FINISHED', 'AWARDED', 'POSTPONED', 'CANCELLED'].includes(st) &&
            (teamsMatch(m?.homeTeam?.name, cleanTeam) ||
              teamsMatch(m?.homeTeam?.shortName, cleanTeam) ||
              teamsMatch(m?.awayTeam?.name, cleanTeam) ||
              teamsMatch(m?.awayTeam?.shortName, cleanTeam));
        })
        .sort((a, b) => String(b.utcDate || '').localeCompare(String(a.utcDate || '')));
      if (list[0]) {
        const match = list[0];
        return queryFootballDataResult({
          homeTeam: match.homeTeam?.shortName || match.homeTeam?.name,
          awayTeam: match.awayTeam?.shortName || match.awayTeam?.name,
          date: toIsoDate(match.utcDate || targetDate),
        });
      }
    } catch (err) {
      noteCooldown('footballData', err);
    }
  }

  // 3. ESPN Public Scoreboard check across today & yesterday
  if (Date.now() >= resolverState.providerCooldownUntil.espn) {
    const compactDates = [
      targetDate.replace(/-/g, ''),
      addZambiaDays(targetDate, -1).replace(/-/g, ''),
      addZambiaDays(targetDate, -2).replace(/-/g, ''),
    ];
    for (const compactDate of compactDates) {
      for (let i = 0; i < ESPN_SCOREBOARD_LEAGUES.length; i += 6) {
        const batch = ESPN_SCOREBOARD_LEAGUES.slice(i, i + 6);
        const responses = await Promise.all(
          batch.map(async (slug) => {
            try {
              const json = await fetchJsonStrict(
                `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard?dates=${compactDate}`,
                {},
                4500,
              );
              return { slug, json };
            } catch {
              return null;
            }
          }),
        );
        for (const item of responses) {
          const events = Array.isArray(item?.json?.events) ? item.json.events : [];
          for (const ev of events) {
            const comp = ev?.competitions?.[0];
            const competitors = Array.isArray(comp?.competitors) ? comp.competitors : [];
            const homeComp = competitors.find((c) => c?.homeAway === 'home') || competitors[0];
            const awayComp = competitors.find((c) => c?.homeAway === 'away') || competitors[1];
            if (!homeComp || !awayComp) continue;
            const hName = homeComp.team?.displayName || homeComp.team?.shortDisplayName || '';
            const aName = awayComp.team?.displayName || awayComp.team?.shortDisplayName || '';
            if (!teamsMatch(hName, cleanTeam) && !teamsMatch(aName, cleanTeam)) continue;
            const completed = Boolean(comp?.status?.type?.completed || ev?.status?.type?.completed);
            const stateName = String(comp?.status?.type?.name || ev?.status?.type?.name || '').toUpperCase();
            if (!completed && !stateName.includes('FINAL') && !stateName.includes('POSTP') && !stateName.includes('CANCEL')) {
              continue;
            }
            const parsed = await queryEspnResult({
              homeTeam: hName,
              awayTeam: aName,
              date: toIsoDate(ev?.date || targetDate),
            });
            if (isResolvedTerminal(parsed)) return parsed;
          }
        }
      }
    }
  }

  return { ok: false, reason: 'No finished scoreboard match found for team' };
}

/**
 * Single-team web search consensus fallback ("Arsenal last match final score result").
 */
export async function querySingleTeamWebOutcome({ team, date, bypassCache = false } = {}) {
  const cleanTeam = String(team || '').trim();
  if (!cleanTeam) return { ok: false, reason: 'team is required' };
  const targetDate = date ? toIsoDate(date) : formatZambiaDate();
  const query = `${cleanTeam} last match final score result ${targetDate}`;

  const searchRes = await searchWeb({
    query,
    mode: 'football',
    deepAnalysis: true,
    maxResults: 8,
    bypassCache,
  });

  const sources = Array.isArray(searchRes?.sources) ? searchRes.sources : [];
  if (sources.length === 0) {
    return { ok: false, reason: 'Web search returned zero sources' };
  }

  const teamPattern = buildTeamAliasesRegexPart(cleanTeam);
  const scoreRe =
    /\b([A-Z][A-Za-z.'&-]{1,22}(?:\s+[A-Z][A-Za-z.'&-]{1,18}){0,2})\s+(\d{1,2})\s*[-–:]\s*(\d{1,2})\s+([A-Z][A-Za-z.'&-]{1,22}(?:\s+[A-Z][A-Za-z.'&-]{1,18}){0,2})\b/g;

  const buckets = new Map();
  for (const src of sources) {
    const txt = `${src.title || ''}. ${src.snippet || ''} ${src.content || ''}`;
    if (!new RegExp(`\\b(?:${teamPattern})\\b`, 'i').test(txt)) continue;
    const looksLiveOnly =
      /\b(?:live|in[- ]play|min(?:ute)?|\d{1,2}')\b/i.test(txt) &&
      !/\b(?:ft|full[-\s]*time|final\s+score|result|aet|after extra time|penalties)\b/i.test(txt);
    if (looksLiveOnly) continue;

    let m;
    scoreRe.lastIndex = 0;
    while ((m = scoreRe.exec(txt)) !== null) {
      const home = m[1].trim();
      const hs = Number.parseInt(m[2], 10);
      const as = Number.parseInt(m[3], 10);
      const away = m[4].trim();
      if (hs > 15 || as > 15) continue;
      if (!teamsMatch(home, cleanTeam) && !teamsMatch(away, cleanTeam)) continue;

      const key = `${normalizeTeamName(home)}__${normalizeTeamName(away)}__${hs}-${as}`;
      const host = getHostname(src.url) || src.provider || 'web';
      const auth = isAuthoritativeDomain(src.url);
      if (!buckets.has(key)) {
        buckets.set(key, {
          homeTeam: home,
          awayTeam: away,
          homeScore: hs,
          awayScore: as,
          domains: new Set(),
          authoritativeHits: 0,
          urls: [],
          status: /\b(?:penalties|on pens)\b/i.test(txt)
            ? 'PEN_FT'
            : /\b(?:aet|after extra time)\b/i.test(txt)
              ? 'AET'
              : 'FT',
        });
      }
      const b = buckets.get(key);
      b.domains.add(host);
      if (auth) b.authoritativeHits += 1;
      if (src.url) b.urls.push(src.url);
    }
  }

  const ranked = [...buckets.values()].sort(
    (a, b) =>
      b.domains.size * 3 + b.authoritativeHits - (a.domains.size * 3 + a.authoritativeHits),
  );
  const top = ranked[0];
  if (!top || top.domains.size < 2) {
    return { ok: false, reason: 'No multi-source (>=2 domains) consensus scoreline found for team' };
  }

  return {
    ok: true,
    provider: `${searchRes.provider || 'web'}-consensus (${top.domains.size} sources)`,
    isAuthoritativeApi: false,
    verificationMethod: 'web-multi-source-consensus',
    independentSourceCount: top.domains.size,
    status: top.status,
    statusReason: null,
    date: targetDate,
    kickoffUtc: null,
    competition: 'Global Football',
    country: '',
    homeTeam: top.homeTeam,
    awayTeam: top.awayTeam,
    homeScore: top.homeScore,
    awayScore: top.awayScore,
    htHomeScore: null,
    htAwayScore: null,
    htScore: null,
    extraTimeScore: null,
    penaltyScore: null,
    stats: {},
    events: [],
    sourceUrl: top.urls[0] || sources[0]?.url || '',
  };
}

/**
 * Resolves the guaranteed final outcome of a match using the strict 4-tier waterfall,
 * archives into `match_history`, and auto-settles `prediction_ledger`.
 */
export async function resolveMatchFinalResult({
  matchId = '',
  homeTeam = '',
  awayTeam = '',
  date = '',
  competition = 'Global Football',
  kickoffUtc = null,
  providerFixtureId = null,
  previousRetryCount = 0,
  previousPendingSince = null,
  bypassCache = false,
} = {}) {
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  if (!cleanHome || !cleanAway) {
    return { ok: false, error: 'homeTeam and awayTeam are required' };
  }

  const targetDate = date ? toIsoDate(date) : kickoffUtc ? toIsoDate(kickoffUtc) : formatZambiaDate();
  const canonicalId =
    matchId || buildCanonicalMatchId({ date: targetDate, homeTeam: cleanHome, awayTeam: cleanAway });

  // 0. Check already-confirmed full-time match in local SQLite history (idempotent fast path)
  if (!bypassCache) {
    const inMemory = findCompletedMatchInHistory({
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      date: targetDate,
    });
    if (
      inMemory &&
      Number.isInteger(inMemory.home_score) &&
      Number.isInteger(inMemory.away_score)
    ) {
      const settledCount = settlePendingPredictionsForMatch(inMemory);
      if (settledCount > 0) {
        resolverState.totalPredictionsSettled += settledCount;
        logger.memory(
          'SETTLE',
          settledCount,
          `Settled ${settledCount} open predictions from archived FT ${inMemory.home_team} ${inMemory.home_score}-${inMemory.away_score} ${inMemory.away_team}`,
        );
      }
      return {
        ok: true,
        resolved: true,
        tier: 'local-history',
        provider: 'match_history',
        matchId: inMemory.match_id,
        date: inMemory.date,
        competition: inMemory.competition,
        homeTeam: inMemory.home_team,
        awayTeam: inMemory.away_team,
        homeScore: inMemory.home_score,
        awayScore: inMemory.away_score,
        htHomeScore: inMemory.ht_score ? Number.parseInt(inMemory.ht_score.split('-')[0], 10) : null,
        htAwayScore: inMemory.ht_score ? Number.parseInt(inMemory.ht_score.split('-')[1], 10) : null,
        htScore: inMemory.ht_score || null,
        status: 'FT',
        settledCount,
      };
    }
  }

  const cacheKey = `resolve:${canonicalId}:${targetDate}`;
  const computeResolution = async () => {
    const attempts = [];
    let resolvedCandidate = null;
    let resolutionTier = '';

    // TIER 1: Primary Sports API (API-Football if key exists, else Football-Data.org)
    const hasApiFootball = Boolean(process.env.API_FOOTBALL_KEY?.trim());
    const hasFootballData = Boolean(process.env.FOOTBALL_DATA_API_KEY?.trim());

    let tier1Result = null;
    if (hasApiFootball) {
      tier1Result = await queryApiFootballResult({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
        providerFixtureId,
      });
      attempts.push({ tier: 1, provider: 'api-football', ok: tier1Result.ok, status: tier1Result.status || null, reason: tier1Result.reason || tier1Result.error || null });
    } else if (hasFootballData) {
      tier1Result = await queryFootballDataResult({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
      });
      attempts.push({ tier: 1, provider: 'football-data.org', ok: tier1Result.ok, status: tier1Result.status || null, reason: tier1Result.reason || tier1Result.error || null });
    }

    const tier1IsComplete = isResolvedTerminal(tier1Result);
    const tier1NeedsCrossCheck =
      !tier1IsComplete ||
      tier1Result?.status === 'POSTPONED' ||
      (FINISHED_STATUS_SET.has(tier1Result?.status) && !tier1Result?.htScore);

    if (tier1IsComplete && !tier1NeedsCrossCheck) {
      resolvedCandidate = tier1Result;
      resolutionTier = 'tier1-primary-api';
    }

    // TIER 2: Secondary Sports API Cross-Check + ESPN Public Soccer API
    if (!resolvedCandidate && tier1NeedsCrossCheck) {
      let tier2Result = null;

      if (hasApiFootball && hasFootballData) {
        tier2Result = await queryFootballDataResult({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          date: targetDate,
        });
        attempts.push({ tier: 2, provider: 'football-data.org', ok: tier2Result.ok, status: tier2Result.status || null, reason: tier2Result.reason || tier2Result.error || null });
      }

      if (!isResolvedTerminal(tier2Result) || !tier2Result?.htScore) {
        const espnResult = await queryEspnResult({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          date: targetDate,
        });
        attempts.push({ tier: 2, provider: 'espn-soccer-api', ok: espnResult.ok, status: espnResult.status || null, reason: espnResult.reason || null });
        if (isResolvedTerminal(espnResult)) {
          if (isResolvedTerminal(tier2Result) && !tier2Result.htScore && espnResult.htScore) {
            tier2Result.htScore = espnResult.htScore;
            tier2Result.htHomeScore = espnResult.htHomeScore;
            tier2Result.htAwayScore = espnResult.htAwayScore;
          } else if (!isResolvedTerminal(tier2Result)) {
            tier2Result = espnResult;
          }
        }
      }

      if (tier1IsComplete && FINISHED_STATUS_SET.has(tier1Result.status)) {
        // Keep Tier 1 primary FT score, enrich HT/stats from Tier 2 if Tier 1 missed HT
        if (!tier1Result.htScore && tier2Result?.htScore) {
          tier1Result.htScore = tier2Result.htScore;
          tier1Result.htHomeScore = tier2Result.htHomeScore;
          tier1Result.htAwayScore = tier2Result.htAwayScore;
        }
        resolvedCandidate = tier1Result;
        resolutionTier = 'tier1-primary-api';
      } else if (isResolvedTerminal(tier2Result)) {
        resolvedCandidate = tier2Result;
        resolutionTier = 'tier2-secondary-api';
      } else if (tier1IsComplete) {
        // Tier 1 reported POSTPONED and Tier 2 did not contradict it
        resolvedCandidate = tier1Result;
        resolutionTier = 'tier1-primary-api';
      }
    }

    // TIER 3: Structured Web Search Extraction (Tavily / Serper / Multi-Engine with Consensus)
    if (!resolvedCandidate) {
      const tier3Result = await queryWebConsensusResult({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
        bypassCache,
      });
      attempts.push({
        tier: 3,
        provider: tier3Result.provider || 'web-search',
        ok: tier3Result.ok,
        status: tier3Result.status || null,
        reason: tier3Result.reason || null,
      });
      if (isResolvedTerminal(tier3Result)) {
        resolvedCandidate = tier3Result;
        resolutionTier = 'tier3-web-consensus';
      }
    }

    const nowIso = new Date().toISOString();

    // Confirmed FT / AET / PEN_FT -> Archive in match_history & auto-settle prediction_ledger
    if (
      resolvedCandidate &&
      FINISHED_STATUS_SET.has(resolvedCandidate.status) &&
      Number.isInteger(resolvedCandidate.homeScore) &&
      Number.isInteger(resolvedCandidate.awayScore)
    ) {
      const s = resolvedCandidate.stats || {};
      const finalComp =
        resolvedCandidate.competition && resolvedCandidate.competition !== 'Global Football'
          ? resolvedCandidate.competition
          : competition || 'Global Football';

      const savedHistory = upsertMatchRecord({
        match_id: canonicalId,
        date: resolvedCandidate.date || targetDate,
        competition: finalComp,
        home_team: resolvedCandidate.homeTeam || cleanHome,
        away_team: resolvedCandidate.awayTeam || cleanAway,
        home_score: resolvedCandidate.homeScore,
        away_score: resolvedCandidate.awayScore,
        ht_score: resolvedCandidate.htScore || null,
        xg_home: s.xg?.home ?? null,
        xg_away: s.xg?.away ?? null,
        possession_home: s.possession?.home ?? null,
        possession_away: s.possession?.away ?? null,
        shots_home: s.shots?.home ?? null,
        shots_away: s.shots?.away ?? null,
        shots_on_target_home: s.shotsOnTarget?.home ?? null,
        shots_on_target_away: s.shotsOnTarget?.away ?? null,
        corners_home: s.corners?.home ?? null,
        corners_away: s.corners?.away ?? null,
        cards_home: s.cards?.home ?? null,
        cards_away: s.cards?.away ?? null,
        events_json: JSON.stringify(resolvedCandidate.events || []),
        raw_summary: `${cleanHome} ${resolvedCandidate.homeScore}-${resolvedCandidate.awayScore} ${cleanAway} [${resolvedCandidate.status}] (${finalComp}) via ${resolvedCandidate.provider}`,
        source_url: resolvedCandidate.sourceUrl || '',
        is_final_locked: 1,
        final_status: resolvedCandidate.status,
        verification_source: `${resolutionTier}:${resolvedCandidate.provider}`,
        isAuthoritativeApi: Boolean(resolvedCandidate.isAuthoritativeApi),
      });

      const settledCount = savedHistory ? settlePendingPredictionsForMatch(savedHistory) : 0;

      upsertLiveMatchState({
        match_id: canonicalId,
        date: resolvedCandidate.date || targetDate,
        competition: finalComp,
        country: resolvedCandidate.country || '',
        home_team: resolvedCandidate.homeTeam || cleanHome,
        away_team: resolvedCandidate.awayTeam || cleanAway,
        status: resolvedCandidate.status,
        elapsed_minute: 90,
        home_score: resolvedCandidate.homeScore,
        away_score: resolvedCandidate.awayScore,
        ht_score: resolvedCandidate.htScore || null,
        stats: s,
        events: resolvedCandidate.events || [],
        kickoff_utc: kickoffUtc || resolvedCandidate.kickoffUtc || null,
        retry_count: previousRetryCount,
        next_retry_at: null,
        resolution_tier: resolutionTier,
        resolution_provider: resolvedCandidate.provider,
        settled_count: settledCount,
        last_updated: nowIso,
      });

      resolverState.totalResolved += 1;
      resolverState.totalPredictionsSettled += settledCount;

      logger.live(
        `${cleanHome} ${resolvedCandidate.homeScore}-${resolvedCandidate.awayScore} ${cleanAway}`,
        `Resolved ${resolvedCandidate.status} via ${resolutionTier} (${resolvedCandidate.provider})`,
        { settledPredictions: settledCount, ht: resolvedCandidate.htScore || 'n/a' },
      );
      if (settledCount > 0) {
        logger.success(
          `Auto-settled ${settledCount} ledger prediction(s) for ${cleanHome} vs ${cleanAway}`,
          `${resolvedCandidate.homeScore}-${resolvedCandidate.awayScore} (${resolvedCandidate.status})`,
        );
      }

      return {
        ok: true,
        resolved: true,
        tier: resolutionTier,
        provider: resolvedCandidate.provider,
        matchId: savedHistory?.match_id || canonicalId,
        date: savedHistory?.date || targetDate,
        competition: finalComp,
        homeTeam: resolvedCandidate.homeTeam || cleanHome,
        awayTeam: resolvedCandidate.awayTeam || cleanAway,
        homeScore: resolvedCandidate.homeScore,
        awayScore: resolvedCandidate.awayScore,
        htHomeScore: resolvedCandidate.htHomeScore ?? null,
        htAwayScore: resolvedCandidate.htAwayScore ?? null,
        htScore: resolvedCandidate.htScore || null,
        extraTimeScore: resolvedCandidate.extraTimeScore || null,
        penaltyScore: resolvedCandidate.penaltyScore || null,
        status: resolvedCandidate.status,
        settledCount,
        attempts,
      };
    }

    // Confirmed POSTPONED / CANCELLED / ABD -> Void open predictions cleanly
    if (resolvedCandidate && VOID_STATUS_SET.has(resolvedCandidate.status)) {
      const voidedCount = voidPredictionsForMatch({
        matchId: canonicalId,
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
        statusLabel: resolvedCandidate.status,
      });

      upsertLiveMatchState({
        match_id: canonicalId,
        date: targetDate,
        competition: competition || 'Global Football',
        home_team: cleanHome,
        away_team: cleanAway,
        status: resolvedCandidate.status,
        home_score: null,
        away_score: null,
        kickoff_utc: kickoffUtc || null,
        retry_count: previousRetryCount,
        next_retry_at: null,
        resolution_tier: resolutionTier,
        resolution_provider: resolvedCandidate.provider,
        settled_count: voidedCount,
        last_updated: nowIso,
      });

      logger.live(
        `${cleanHome} vs ${cleanAway}`,
        `Confirmed ${resolvedCandidate.status} via ${resolutionTier} (${voidedCount} VOID predictions)`,
      );

      return {
        ok: true,
        resolved: true,
        tier: resolutionTier,
        provider: resolvedCandidate.provider,
        matchId: canonicalId,
        date: targetDate,
        competition,
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        homeScore: null,
        awayScore: null,
        htHomeScore: null,
        htAwayScore: null,
        htScore: null,
        status: resolvedCandidate.status,
        settledCount: voidedCount,
        attempts,
      };
    }

    // TIER 4: Retry Queue & 48h Grace Window (`PENDING_OUTCOME`, zero silent drops)
    const nextRetryCount = (Number(previousRetryCount) || 0) + 1;
    const backoffMins = Math.min(30, 3 * Math.pow(2, Math.min(3, nextRetryCount - 1)));
    const nextRetryAt = new Date(Date.now() + backoffMins * 60 * 1000).toISOString();
    const pendingSince = previousPendingSince || nowIso;

    upsertLiveMatchState({
      match_id: canonicalId,
      date: targetDate,
      competition: competition || 'Global Football',
      home_team: cleanHome,
      away_team: cleanAway,
      status: 'PENDING_OUTCOME',
      kickoff_utc: kickoffUtc || `${targetDate}T12:00:00+02:00`,
      retry_count: nextRetryCount,
      next_retry_at: nextRetryAt,
      pending_since: pendingSince,
      resolution_tier: 'tier4-retry-queue',
      resolution_provider: 'pending-grace-window',
      last_updated: nowIso,
    });

    logger.live(
      `${cleanHome} vs ${cleanAway}`,
      `Queued in PENDING_OUTCOME (attempt #${nextRetryCount}, next retry in ${backoffMins}m at ${formatZambiaTimeCAT(nextRetryAt)})`,
    );

    return {
      ok: true,
      resolved: false,
      tier: 'tier4-retry-queue',
      provider: 'pending-grace-window',
      matchId: canonicalId,
      date: targetDate,
      competition,
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      homeScore: null,
      awayScore: null,
      htHomeScore: null,
      htAwayScore: null,
      htScore: null,
      status: 'PENDING_OUTCOME',
      retryCount: nextRetryCount,
      nextRetryAt,
      pendingSince,
      settledCount: 0,
      attempts,
    };
  };

  if (bypassCache) {
    return computeResolution();
  }
  const { value } = await resolutionCache.getOrCompute(cacheKey, CACHE_TTLS.LIVE_SCORES, computeResolution);
  return value;
}

/**
 * Background Settlement Sweeper:
 * Scans `live_matches_state` (`PENDING_RESULT` or stalled live past 105m) and
 * unsettled `prediction_ledger` fixtures past kickoff + 105m, resolving every
 * due match automatically via the 4-tier waterfall.
 */
export async function sweepUnsettledMatches({ force = false, maxPerRun = 12 } = {}) {
  const startedAt = Date.now();
  const candidatesMap = new Map();

  // 1. Due retries or stalled live snapshots from live_matches_state
  const pendingLive = listPendingRetryMatches();
  for (const m of pendingLive) {
    const key = `${normalizeTeamName(m.homeTeam)}__${normalizeTeamName(m.awayTeam)}__${String(m.date).slice(0, 10)}`;
    if (!candidatesMap.has(key)) {
      candidatesMap.set(key, {
        matchId: m.matchId,
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        date: m.date,
        competition: m.competition,
        kickoffUtc: m.kickoffUtc,
        retryCount: m.retryCount || 0,
        pendingSince: m.pendingSince || null,
      });
    }
  }

  // 2. Open predictions in prediction_ledger past kickoff + 105 mins (Lusaka date aware)
  const openPreds = listUnsettledPredictions({ withinHours: 96 });
  const nowMs = Date.now();
  const todayZambia = formatZambiaDate();

  for (const p of openPreds) {
    const matchDateStr = String(p.match_date || '').slice(0, 10);
    // Estimate eligibility: if match_date < todayZambia OR created_at >= 105m ago
    const createdMs = Date.parse(p.created_at);
    const createdPastMatchWindow = !Number.isNaN(createdMs) && nowMs - createdMs >= 105 * 60 * 1000;
    const isPastDate = /^\d{4}-\d{2}-\d{2}$/.test(matchDateStr) && matchDateStr < todayZambia;
    if (!force && !isPastDate && !createdPastMatchWindow) {
      continue;
    }

    const key = `${normalizeTeamName(p.home_team)}__${normalizeTeamName(p.away_team)}__${matchDateStr}`;
    if (!candidatesMap.has(key)) {
      candidatesMap.set(key, {
        matchId: p.match_id,
        homeTeam: p.home_team,
        awayTeam: p.away_team,
        date: matchDateStr || todayZambia,
        competition: 'Global Football',
        kickoffUtc: null,
        retryCount: 0,
        pendingSince: null,
      });
    }
  }

  const targets = [...candidatesMap.values()].slice(0, Math.max(1, maxPerRun));
  let resolvedCount = 0;
  let settledPredictionsCount = 0;
  let queuedRetryCount = 0;

  for (const t of targets) {
    try {
      const outcome = await resolveMatchFinalResult({
        matchId: t.matchId,
        homeTeam: t.homeTeam,
        awayTeam: t.awayTeam,
        date: t.date,
        competition: t.competition,
        kickoffUtc: t.kickoffUtc,
        previousRetryCount: t.retryCount,
        previousPendingSince: t.pendingSince,
        bypassCache: force,
      });
      if (outcome?.resolved) {
        resolvedCount += 1;
        settledPredictionsCount += outcome.settledCount || 0;
      } else {
        queuedRetryCount += 1;
      }
    } catch (err) {
      logger.warn(`Sweeper failed for ${t.homeTeam} vs ${t.awayTeam}`, err?.message || err);
    }
  }

  resolverState.lastSweepAt = new Date().toISOString();
  resolverState.lastSweepCat = formatZambiaTimeCAT(resolverState.lastSweepAt);
  resolverState.totalPendingRetries = queuedRetryCount;

  if (targets.length > 0) {
    logger.memory(
      'SWEEP',
      targets.length,
      `Resolved=${resolvedCount}, SettledPreds=${settledPredictionsCount}, Retrying=${queuedRetryCount} (${Date.now() - startedAt}ms)`,
    );
  }

  return {
    scannedCount: targets.length,
    resolvedCount,
    settledPredictionsCount,
    queuedRetryCount,
    elapsedMs: Date.now() - startedAt,
    sweptAtCat: resolverState.lastSweepCat,
  };
}
