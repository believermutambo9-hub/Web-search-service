/**
 * Apex 90 Team-Prop Odds Normalizer (`services/teamPropOddsNormalizer.js`)
 *
 * Normalizes provider odds payloads (API-Football / bookmaker feeds / stored
 * SQLite snapshots) into the canonical 27-market `TEAMS_PROPS` structure.
 *
 * Zero Guesses rule: missing, suspended, malformed, or nullable lines are
 * NEVER dropped silently and NEVER filled with fabricated odds — they are
 * explicitly emitted with `is_locked: true` and honest provenance.
 */

import {
  TEAMS_PROPS_BY_KEY,
  TEAMS_PROPS_MARKETS,
  TEAMS_PROPS_MARKET_GROUP,
} from './marketCatalog.js';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';

const PROVIDER_MARKET_NAME_MAP = Object.freeze([
  [/^1st\s+half\s+home(?:\s+team)?\s+shots?\s+on\s+target/i, 'h1_home_shots_on_target_ou'],
  [/^1st\s+half\s+away(?:\s+team)?\s+shots?\s+on\s+target/i, 'h1_away_shots_on_target_ou'],
  [/^1st\s+half\s+home(?:\s+team)?\s+shots?\b/i, 'h1_home_shots_ou'],
  [/^1st\s+half\s+away(?:\s+team)?\s+shots?\b/i, 'h1_away_shots_ou'],
  [/^1st\s+half\s+home(?:\s+team)?\s+offsides?\b/i, 'h1_home_offsides_ou'],
  [/^1st\s+half\s+away(?:\s+team)?\s+offsides?\b/i, 'h1_away_offsides_ou'],
  [/^1st\s+half\s+home(?:\s+team)?\s+fouls?\b/i, 'h1_home_fouls_ou'],
  [/^1st\s+half\s+away(?:\s+team)?\s+fouls?\b/i, 'h1_away_fouls_ou'],
  [/^1st\s+half\s+home(?:\s+team)?\s+goal\s+kicks?\b/i, 'h1_home_goal_kicks_ou'],
  [/^1st\s+half\s+home(?:\s+team)?\s+throw[-\s]?ins?\b/i, 'h1_home_throw_ins_ou'],
  [/^1st\s+half\s+away(?:\s+team)?\s+throw[-\s]?ins?\b/i, 'h1_away_throw_ins_ou'],
  [/^home(?:\s+team)?\s+shots?\s+on\s+target/i, 'home_shots_on_target_ou'],
  [/^away(?:\s+team)?\s+shots?\s+on\s+target/i, 'away_shots_on_target_ou'],
  [/^home(?:\s+team)?\s+shots?\b/i, 'home_shots_ou'],
  [/^away(?:\s+team)?\s+shots?\b/i, 'away_shots_ou'],
  [/^home(?:\s+team)?\s+(?:posts?|woodwork)/i, 'home_posts_crossbars_ou'],
  [/^away(?:\s+team)?\s+(?:posts?|woodwork)/i, 'away_posts_crossbars_ou'],
  [/^home(?:\s+team)?\s+offsides?\b/i, 'home_offsides_ou'],
  [/^away(?:\s+team)?\s+offsides?\b/i, 'away_offsides_ou'],
  [/^home(?:\s+team)?\s+fouls?\b/i, 'home_fouls_ou'],
  [/^away(?:\s+team)?\s+fouls?\b/i, 'away_fouls_ou'],
  [/^home(?:\s+team)?\s+tackles?\b/i, 'home_tackles_ou'],
  [/^away(?:\s+team)?\s+tackles?\b/i, 'away_tackles_ou'],
  [/^away(?:\s+team)?\s+goal\s+kicks?\b/i, 'away_goal_kicks_ou'],
  [/^home(?:\s+team)?\s+throw[-\s]?ins?\b/i, 'home_throw_ins_ou'],
  [/^away(?:\s+team)?\s+throw[-\s]?ins?\b/i, 'away_throw_ins_ou'],
  [/^team\s+assists?\b/i, 'team_assists'],
]);

export function resolveCanonicalTeamPropKey(rawMarketNameOrKey) {
  const clean = String(rawMarketNameOrKey || '').trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (TEAMS_PROPS_BY_KEY.has(lower)) return lower;
  for (const [pattern, key] of PROVIDER_MARKET_NAME_MAP) {
    if (pattern.test(clean)) return key;
  }
  return null;
}

function parseFinitePositiveOdds(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 1.0) return null;
  return Number(num.toFixed(3));
}

function parseLineNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return Number(raw.toFixed(2));
  const match = String(raw).match(/(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
}

function formatLineKey(lineValue) {
  return lineValue === null || lineValue === undefined || !Number.isFinite(Number(lineValue))
    ? 'null'
    : String(Number(lineValue));
}

/**
 * Normalizes raw provider bet/odds arrays (API-Football v3 bookmaker bets or
 * flat snapshot entries) into `market_odds_snapshots` rows.
 *
 * Guarantees every canonical line of all 27 `TEAMS_PROPS` markets is accounted
 * for when `includeMissingCanonical = true` (default), marking absent or
 * incomplete lines `is_locked = true`.
 */
export function normalizeTeamPropOddsPayload({
  fixtureId,
  bets = [],
  snapshots = [],
  providerSource = 'provider_api',
  fetchedAt = null,
  includeMissingCanonical = true,
} = {}) {
  const cleanFixtureId = String(fixtureId || '').trim();
  const safeFetchedAtCat = fetchedAt
    ? formatZambiaDateTimeCAT(fetchedAt)
    : formatZambiaDateTimeCAT(new Date());
  const nowIso = new Date().toISOString();
  const cleanProvider = String(providerSource || 'unavailable').trim() || 'unavailable';

  // Map key: `${market_key}::${line_key}`
  const byLine = new Map();

  const registerLine = ({
    marketKey,
    lineValue,
    overOdds,
    underOdds,
    isLocked,
    source,
    provenance,
    rawPayload = null,
  }) => {
    const spec = TEAMS_PROPS_BY_KEY.get(marketKey);
    if (!spec) return;
    const normLine = spec.nullableLines && lineValue === null ? null : parseLineNumber(lineValue);
    const over = parseFinitePositiveOdds(overOdds);
    const under = parseFinitePositiveOdds(underOdds);
    const hasOdds =
      spec.line_type === 'ASSIST_COUNT'
        ? normLine !== null && (over !== null || under !== null)
        : over !== null && under !== null;
    const locked = Boolean(isLocked) || !hasOdds;
    const lineKey = formatLineKey(normLine);
    const mapKey = `${marketKey}::${lineKey}`;

    byLine.set(mapKey, {
      fixture_id: cleanFixtureId,
      market_key: marketKey,
      market_group: TEAMS_PROPS_MARKET_GROUP,
      line_value: normLine,
      line_key: lineKey,
      over_odds: over,
      under_odds: under,
      is_locked: locked,
      provider_source: source || cleanProvider,
      fetched_at_cat: safeFetchedAtCat,
      provenance:
        provenance ||
        (locked
          ? hasOdds
            ? 'provider_locked'
            : 'missing_provider_odds'
          : `${source || cleanProvider}:verified_odds`),
      raw_payload_json: rawPayload ? JSON.stringify(rawPayload).slice(0, 1200) : null,
      updated_at: nowIso,
    });
  };

  // 1. Parse flat pre-normalized or generic bookmaker snapshot entries
  if (Array.isArray(snapshots)) {
    for (const s of snapshots) {
      if (!s || typeof s !== 'object') continue;
      const marketKey = resolveCanonicalTeamPropKey(s.market_key || s.marketKey || s.market || s.name);
      if (!marketKey) continue;
      registerLine({
        marketKey,
        lineValue: s.line_value ?? s.lineValue ?? s.line ?? null,
        overOdds: s.over_odds ?? s.overOdds ?? s.over ?? null,
        underOdds: s.under_odds ?? s.underOdds ?? s.under ?? null,
        isLocked: Boolean(s.is_locked ?? s.isLocked ?? s.locked ?? s.suspended),
        source: s.provider_source || s.providerSource || cleanProvider,
        provenance: s.provenance || null,
        rawPayload: s,
      });
    }
  }

  // 2. Parse API-Football v3 bookmaker `bets[]` format: `{ name, values: [{ value: "Over 9.5", odd: "1.85" }] }`
  if (Array.isArray(bets)) {
    for (const bet of bets) {
      if (!bet || typeof bet !== 'object') continue;
      const marketKey = resolveCanonicalTeamPropKey(bet.market_key || bet.name);
      if (!marketKey) continue;
      const spec = TEAMS_PROPS_BY_KEY.get(marketKey);
      const values = Array.isArray(bet.values) ? bet.values : [];
      const lineBuckets = new Map();

      for (const v of values) {
        if (!v || typeof v !== 'object') continue;
        const label = String(v.value ?? '').trim();
        const odd = parseFinitePositiveOdds(v.odd ?? v.odds);
        const suspended = Boolean(v.suspended || v.locked);
        if (spec.line_type === 'ASSIST_COUNT') {
          const lineNum = parseLineNumber(v.handicap ?? label);
          const lKey = formatLineKey(lineNum);
          lineBuckets.set(lKey, {
            lineValue: lineNum,
            overOdds: odd,
            underOdds: null,
            isLocked: suspended || odd === null || lineNum === null,
            raw: v,
          });
          continue;
        }
        const ouMatch = label.match(/^(over|under)\s+(-?\d+(?:\.\d+)?)/i);
        if (!ouMatch) continue;
        const dir = ouMatch[1].toLowerCase();
        const lineNum = parseLineNumber(ouMatch[2]);
        const lKey = formatLineKey(lineNum);
        const existing = lineBuckets.get(lKey) || {
          lineValue: lineNum,
          overOdds: null,
          underOdds: null,
          isLocked: false,
          raw: [],
        };
        if (dir === 'over') existing.overOdds = odd;
        else existing.underOdds = odd;
        if (suspended) existing.isLocked = true;
        if (Array.isArray(existing.raw)) existing.raw.push(v);
        lineBuckets.set(lKey, existing);
      }

      for (const entry of lineBuckets.values()) {
        registerLine({
          marketKey,
          lineValue: entry.lineValue,
          overOdds: entry.overOdds,
          underOdds: entry.underOdds,
          isLocked: entry.isLocked,
          source: cleanProvider,
          rawPayload: { betName: bet.name, values: entry.raw },
        });
      }
    }
  }

  // 3. Ensure every canonical line across all 27 markets is explicitly represented
  if (includeMissingCanonical) {
    for (const spec of TEAMS_PROPS_MARKETS) {
      if (spec.nullableLines) {
        const hasAnyAssistRow = [...byLine.keys()].some((k) => k.startsWith(`${spec.market_key}::`));
        if (!hasAnyAssistRow) {
          byLine.set(`${spec.market_key}::null`, {
            fixture_id: cleanFixtureId,
            market_key: spec.market_key,
            market_group: TEAMS_PROPS_MARKET_GROUP,
            line_value: null,
            line_key: 'null',
            over_odds: null,
            under_odds: null,
            is_locked: true,
            provider_source: 'unavailable',
            fetched_at_cat: safeFetchedAtCat,
            provenance: 'awaiting_feed_payload',
            raw_payload_json: null,
            updated_at: nowIso,
          });
        }
        continue;
      }

      for (const line of spec.lines) {
        const lineKey = formatLineKey(line);
        const mapKey = `${spec.market_key}::${lineKey}`;
        if (!byLine.has(mapKey)) {
          byLine.set(mapKey, {
            fixture_id: cleanFixtureId,
            market_key: spec.market_key,
            market_group: TEAMS_PROPS_MARKET_GROUP,
            line_value: line,
            line_key: lineKey,
            over_odds: null,
            under_odds: null,
            is_locked: true,
            provider_source: 'unavailable',
            fetched_at_cat: safeFetchedAtCat,
            provenance: 'no_live_feed_line',
            raw_payload_json: null,
            updated_at: nowIso,
          });
        }
      }
    }
  }

  return [...byLine.values()];
}

function resolveBaselineForMarket(spec, baselines) {
  if (!baselines || typeof baselines !== 'object') {
    return { value: null, sampleCount: 0, available: false, scope: spec.half_scope };
  }
  const sideBucket =
    spec.side === 'HOME'
      ? baselines.home?.per90
      : spec.side === 'AWAY'
        ? baselines.away?.per90
        : spec.side === '1ST_HALF_HOME'
          ? baselines.home?.firstHalf
          : spec.side === '1ST_HALF_AWAY'
            ? baselines.away?.firstHalf
            : baselines.team?.per90;

  const sampleBucket =
    spec.side === 'HOME' || spec.side === '1ST_HALF_HOME'
      ? baselines.home?.sampleCounts
      : spec.side === 'AWAY' || spec.side === '1ST_HALF_AWAY'
        ? baselines.away?.sampleCounts
        : baselines.team?.sampleCounts;

  const val = sideBucket?.[spec.metric] ?? null;
  const sampleCount = Number(sampleBucket?.[spec.half_scope === '1H' ? `${spec.metric}_1h` : spec.metric] ?? 0);
  const available = typeof val === 'number' && Number.isFinite(val) && sampleCount > 0;
  return {
    value: available ? Number(val.toFixed(2)) : null,
    sampleCount,
    available,
    scope: spec.half_scope,
  };
}

/**
 * Builds the complete 27-market `TEAMS_PROPS` view merging persisted/live
 * `market_odds_snapshots` with real SQLite `team_prop_baselines`.
 *
 * @param {object} [params]
 * @param {string} [params.fixtureId]
 * @param {Array<Record<string, any>>} [params.snapshots]
 * @param {Record<string, any> | null} [params.historicalBaselines]
 * @param {string} [params.marketKeyFilter]
 * @param {string | null} [params.fetchedAtCat]
 */
export function buildFixtureTeamsPropsMarkets({
  fixtureId,
  snapshots = [],
  historicalBaselines = null,
  marketKeyFilter = '',
  fetchedAtCat = null,
} = {}) {
  const safeFetchedAtCat = fetchedAtCat || formatZambiaDateTimeCAT(new Date());
  const cleanFilter = String(marketKeyFilter || '').trim().toLowerCase();
  const normalizedRows = normalizeTeamPropOddsPayload({
    fixtureId,
    snapshots,
    fetchedAt: safeFetchedAtCat,
    includeMissingCanonical: true,
  });

  const rowsByMarket = new Map();
  for (const row of normalizedRows) {
    let arr = rowsByMarket.get(row.market_key);
    if (!arr) {
      arr = [];
      rowsByMarket.set(row.market_key, arr);
    }
    arr.push(row);
  }

  const targetSpecs = cleanFilter
    ? TEAMS_PROPS_MARKETS.filter((m) => m.market_key === cleanFilter)
    : TEAMS_PROPS_MARKETS;

  return targetSpecs.map((spec) => {
    const rawLines = (rowsByMarket.get(spec.market_key) || []).sort((a, b) => {
      if (a.line_value === null) return 1;
      if (b.line_value === null) return -1;
      return a.line_value - b.line_value;
    });
    const baseline = resolveBaselineForMarket(spec, historicalBaselines);

    const lines = rawLines.map((row) => {
      const oddsAvailable =
        spec.line_type === 'ASSIST_COUNT'
          ? row.line_value !== null && (row.over_odds !== null || row.under_odds !== null)
          : row.over_odds !== null && row.under_odds !== null;
      const lineLocked = Boolean(row.is_locked) || !oddsAvailable;
      const canPublish = !lineLocked && baseline.available && baseline.sampleCount >= (spec.half_scope === '1H' ? 1 : 6);
      const lockReason = !oddsAvailable
        ? spec.nullableLines
          ? 'Team assists feed payload pending (lines/odds nullable)'
          : 'No verified live provider odds for this line'
        : row.is_locked
          ? 'Line marked LOCKED by provider feed'
          : !baseline.available
            ? `Missing verified historical ${spec.half_scope === '1H' ? '1st-half' : 'per-90'} baseline for ${spec.metric.replace(/_/g, ' ')}`
            : null;

      return {
        fixture_id: row.fixture_id,
        market_key: row.market_key,
        line_value: row.line_value,
        over_odds: row.over_odds,
        under_odds: row.under_odds,
        is_locked: lineLocked,
        can_publish: canPublish,
        status: canPublish ? 'OPEN' : 'LOCKED',
        lock_reason: lockReason,
        provider_source: row.provider_source,
        fetched_at_cat: row.fetched_at_cat,
        provenance: row.provenance,
      };
    });

    const openLinesCount = lines.filter((l) => !l.is_locked).length;
    const marketLocked = openLinesCount === 0;
    const primarySource =
      lines.find((l) => l.provider_source && l.provider_source !== 'unavailable')?.provider_source ||
      'unavailable';

    return {
      order: spec.order,
      market_key: spec.market_key,
      name: spec.name,
      market_group: spec.market_group,
      side: spec.side,
      side_scope: spec.side_scope,
      metric: spec.metric,
      line_type: spec.line_type,
      half_scope: spec.half_scope,
      statDomain: spec.statDomain,
      nullableLines: spec.nullableLines,
      is_locked: marketLocked,
      open_lines_count: openLinesCount,
      total_lines_count: lines.length,
      provider_source: primarySource,
      fetched_at_cat: lines[0]?.fetched_at_cat || safeFetchedAtCat,
      provenance:
        openLinesCount > 0
          ? `${primarySource} (${openLinesCount}/${lines.length} open)`
          : lines[0]?.provenance || 'no_live_feed_line',
      baseline,
      lines,
    };
  });
}

export default {
  resolveCanonicalTeamPropKey,
  normalizeTeamPropOddsPayload,
  buildFixtureTeamsPropsMarkets,
};
