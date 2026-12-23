/**
 * Apex 90 Stage Conflict Resolver & PASS / LOCKED Gate (`services/resolveStageConflicts.js`)
 *
 * Enforces the Zero Guesses contract across the 4-stage pipeline:
 * Historical DB -> Live API -> Targeted Web Search -> resolveStageConflicts -> AI Reasoning.
 *
 * Rules:
 * - Any `TEAMS_PROPS` market or line with `is_locked === true` cannot be
 *   auto-published in slips (forces `PASS` / `LOCKED`).
 * - Any market missing either a verified historical baseline OR verified API
 *   odds/feed cannot be auto-published (forces `PASS` / `LOCKED`).
 * - Empty, stale, or `UNVERIFIED` / `NO_DATA` match records force `PASS`.
 */

import { isTeamPropMarketKey, getTeamPropByKey } from './marketCatalog.js';

/**
 * Resolves conflicts for a single `TEAMS_PROPS` market (and optionally a
 * specific line) against `stage1_historical.team_prop_baselines` and
 * `stage2_api.team_prop_markets`.
 */
export function resolveTeamPropMarketConflict({
  marketKey,
  lineValue = undefined,
  stage1Baselines = null,
  stage2TeamPropMarkets = [],
  dataStatus = 'OK',
} = {}) {
  const key = String(marketKey || '').trim().toLowerCase();
  const spec = getTeamPropByKey(key);
  if (!spec) {
    return {
      market_key: key,
      status: 'LOCKED',
      decision: 'PASS',
      is_locked: true,
      autoPublishAllowed: false,
      reasons: [`Unknown TEAMS_PROPS market key "${key}".`],
    };
  }

  const reasons = [];
  if (dataStatus === 'NO_DATA' || dataStatus === 'UNVERIFIED') {
    reasons.push(`Match data status is ${dataStatus} — Zero Guesses gate enforces PASS.`);
  }

  const apiMarket = Array.isArray(stage2TeamPropMarkets)
    ? stage2TeamPropMarkets.find((m) => m?.market_key === key)
    : null;

  if (!apiMarket) {
    reasons.push(`Missing stage2_api.team_prop_markets entry for "${key}".`);
  }

  // Check historical baseline presence
  const sideBucket =
    spec.side === 'HOME'
      ? stage1Baselines?.home?.per90
      : spec.side === 'AWAY'
        ? stage1Baselines?.away?.per90
        : spec.side === '1ST_HALF_HOME'
          ? stage1Baselines?.home?.firstHalf
          : spec.side === '1ST_HALF_AWAY'
            ? stage1Baselines?.away?.firstHalf
            : stage1Baselines?.team?.per90;
  const sampleBucket =
    spec.side === 'HOME' || spec.side === '1ST_HALF_HOME'
      ? stage1Baselines?.home?.sampleCounts
      : spec.side === 'AWAY' || spec.side === '1ST_HALF_AWAY'
        ? stage1Baselines?.away?.sampleCounts
        : stage1Baselines?.team?.sampleCounts;
  const metricKey = spec.half_scope === '1H' ? `${spec.metric}_1h` : spec.metric;
  const baselineVal = sideBucket?.[spec.metric] ?? apiMarket?.baseline?.value ?? null;
  const sampleCount = Number(sampleBucket?.[metricKey] ?? apiMarket?.baseline?.sampleCount ?? 0);
  const minSamples = spec.half_scope === '1H' ? 1 : 6;
  const hasBaseline =
    typeof baselineVal === 'number' && Number.isFinite(baselineVal) && sampleCount >= minSamples;

  if (!hasBaseline) {
    reasons.push(
      `Missing verified historical ${spec.half_scope === '1H' ? '1st-half' : 'per-90'} baseline for "${spec.metric}" (found ${sampleCount}, need >= ${minSamples}).`,
    );
  }

  // Check API line lock state
  let targetLines = Array.isArray(apiMarket?.lines) ? apiMarket.lines : [];
  if (lineValue !== undefined) {
    targetLines = targetLines.filter((l) =>
      lineValue === null ? l.line_value === null : Number(l.line_value) === Number(lineValue),
    );
  }

  const openLines = targetLines.filter((l) => {
    if (l.is_locked === true) return false;
    if (spec.line_type === 'ASSIST_COUNT') {
      return l.line_value !== null && (l.over_odds !== null || l.under_odds !== null);
    }
    return l.over_odds !== null && l.under_odds !== null;
  });

  if (apiMarket?.is_locked === true || openLines.length === 0) {
    reasons.push(
      lineValue !== undefined
        ? `Line ${lineValue === null ? 'N/A' : lineValue} for "${key}" is LOCKED or missing live odds.`
        : `All lines for "${key}" are LOCKED or missing verified provider odds.`,
    );
  }

  const autoPublishAllowed = reasons.length === 0;
  return {
    market_key: key,
    status: autoPublishAllowed ? 'OPEN' : 'LOCKED',
    decision: autoPublishAllowed ? 'ALLOW' : 'PASS',
    is_locked: !autoPublishAllowed,
    autoPublishAllowed,
    openLineValues: openLines.map((l) => l.line_value),
    baselineValue: hasBaseline ? Number(baselineVal.toFixed(2)) : null,
    sampleCount,
    reasons,
  };
}

/**
 * Full stage conflict audit for a match context across match-level data status
 * and all 27 `TEAMS_PROPS` markets.
 *
 * @param {object} [params]
 * @param {Record<string, any> | null} [params.matchContext]
 * @param {string} [params.dataStatus]
 * @param {boolean} [params.isCompleteCheck]
 * @param {string | null} [params.requestedMarketKey]
 */
export function resolveStageConflicts({
  matchContext = null,
  dataStatus = 'OK',
  isCompleteCheck = true,
  requestedMarketKey = null,
} = {}) {
  const stage1Baselines = matchContext?.stage1_historical?.team_prop_baselines || null;
  const stage2Markets = Array.isArray(matchContext?.stage2_api?.team_prop_markets)
    ? matchContext.stage2_api.team_prop_markets
    : [];

  const globalReasons = [];
  if (dataStatus === 'NO_DATA' || dataStatus === 'UNVERIFIED') {
    globalReasons.push(`Upstream fixture data status is ${dataStatus} — enforcing PASS.`);
  }
  if (!isCompleteCheck) {
    globalReasons.push('4-check verification barrier incomplete — enforcing PASS.');
  }

  const marketGuards = {};
  const publishableTeamPropKeys = [];
  const lockedTeamPropKeys = [];

  for (const mkt of stage2Markets) {
    const res = resolveTeamPropMarketConflict({
      marketKey: mkt.market_key,
      stage1Baselines,
      stage2TeamPropMarkets: stage2Markets,
      dataStatus,
    });
    marketGuards[mkt.market_key] = res;
    if (res.autoPublishAllowed && isCompleteCheck) {
      publishableTeamPropKeys.push(mkt.market_key);
    } else {
      lockedTeamPropKeys.push(mkt.market_key);
    }
  }

  let requestedGuard = null;
  if (requestedMarketKey && isTeamPropMarketKey(requestedMarketKey)) {
    requestedGuard =
      marketGuards[String(requestedMarketKey).toLowerCase()] ||
      resolveTeamPropMarketConflict({
        marketKey: requestedMarketKey,
        stage1Baselines,
        stage2TeamPropMarkets: stage2Markets,
        dataStatus,
      });
  }

  const enforcePass =
    globalReasons.length > 0 || (requestedGuard !== null && !requestedGuard.autoPublishAllowed);

  return {
    enforcePass,
    decision: enforcePass ? 'PASS' : 'ALLOW',
    status: enforcePass ? (requestedGuard && !requestedGuard.autoPublishAllowed ? 'LOCKED' : dataStatus || 'UNVERIFIED') : 'OK',
    globalReasons,
    requestedGuard,
    teamPropsSummary: {
      total: stage2Markets.length,
      publishableCount: publishableTeamPropKeys.length,
      lockedCount: lockedTeamPropKeys.length,
      publishableMarketKeys: publishableTeamPropKeys,
      lockedMarketKeys: lockedTeamPropKeys,
    },
    marketGuards,
  };
}

export default {
  resolveTeamPropMarketConflict,
  resolveStageConflicts,
};
