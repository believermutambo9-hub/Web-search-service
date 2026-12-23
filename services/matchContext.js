/**
 * Apex 90 Canonical Match Context Builder (`services/matchContext.js`)
 *
 * Extends match context objects for the 4-stage pipeline with:
 * - `stage1_historical.team_prop_baselines` (real per-90 & 1st-half averages
 *   from SQLite — zero hardcoded fallback numbers; unavailable metrics stay `null`)
 * - `stage2_api.team_prop_markets` (normalized array of all 27 `TEAMS_PROPS`
 *   markets with explicit `is_locked`, `over_odds`/`under_odds`, and provenance)
 */

import { buildFixtureTeamsPropsMarkets } from './teamPropOddsNormalizer.js';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';

function emptyMetricMap() {
  return {
    shots: null,
    shots_on_target: null,
    fouls: null,
    tackles: null,
    offsides: null,
    goal_kicks: null,
    throw_ins: null,
    woodwork: null,
    posts_crossbars: null,
    assists: null,
  };
}

/**
 * Ensures `team_prop_baselines` always exposes every metric key (never undefined
 * or fabricated defaults).
 */
export function normalizeTeamPropBaselines(rawBaselines = null) {
  const safeSide = (bucket) => ({
    per90: { ...emptyMetricMap(), ...(bucket?.per90 || {}) },
    firstHalf: { ...emptyMetricMap(), ...(bucket?.firstHalf || {}) },
    sampleCounts: { ...(bucket?.sampleCounts || {}) },
    matchesAnalyzed: Number(bucket?.matchesAnalyzed || 0),
  });

  const home = safeSide(rawBaselines?.home);
  const away = safeSide(rawBaselines?.away);
  const team = safeSide(rawBaselines?.team);

  // Mirror woodwork <-> posts_crossbars so either key resolves consistently
  for (const s of [home, away, team]) {
    if (s.per90.posts_crossbars === null && s.per90.woodwork !== null) {
      s.per90.posts_crossbars = s.per90.woodwork;
    } else if (s.per90.woodwork === null && s.per90.posts_crossbars !== null) {
      s.per90.woodwork = s.per90.posts_crossbars;
    }
    if (s.firstHalf.posts_crossbars === null && s.firstHalf.woodwork !== null) {
      s.firstHalf.posts_crossbars = s.firstHalf.woodwork;
    } else if (s.firstHalf.woodwork === null && s.firstHalf.posts_crossbars !== null) {
      s.firstHalf.woodwork = s.firstHalf.posts_crossbars;
    }
  }

  return {
    home,
    away,
    team,
    source: rawBaselines?.source || 'sqlite_history',
    generatedAtCat: rawBaselines?.generatedAtCat || formatZambiaDateTimeCAT(new Date()),
  };
}

/**
 * Builds canonical stage-scoped match context extending any existing match
 * context object without mutating or removing existing properties.
 *
 * @param {object} [params]
 * @param {string} [params.fixtureId]
 * @param {Record<string, any> | null} [params.baseContext]
 * @param {Record<string, any> | null} [params.historicalBaselines]
 * @param {Array<Record<string, any>>} [params.oddsSnapshots]
 * @param {string | null} [params.fetchedAtCat]
 */
export function buildCanonicalMatchContext({
  fixtureId = '',
  baseContext = null,
  historicalBaselines = null,
  oddsSnapshots = [],
  fetchedAtCat = null,
} = {}) {
  const safeBase = baseContext && typeof baseContext === 'object' ? baseContext : {};
  const resolvedFixtureId = String(
    fixtureId || safeBase.matchId || safeBase.fixtureId || safeBase.id || '',
  ).trim();
  const safeFetchedAtCat =
    fetchedAtCat ||
    (safeBase.fetched_at ? formatZambiaDateTimeCAT(safeBase.fetched_at) : formatZambiaDateTimeCAT(new Date()));

  const normalizedBaselines = normalizeTeamPropBaselines(
    historicalBaselines || safeBase.stage1_historical?.team_prop_baselines || null,
  );

  const rawSnapshots = Array.isArray(oddsSnapshots) && oddsSnapshots.length > 0
    ? oddsSnapshots
    : Array.isArray(safeBase.stage2_api?.team_prop_snapshots)
      ? safeBase.stage2_api.team_prop_snapshots
      : [];

  const teamPropMarkets = buildFixtureTeamsPropsMarkets({
    fixtureId: resolvedFixtureId,
    snapshots: rawSnapshots,
    historicalBaselines: normalizedBaselines,
    fetchedAtCat: safeFetchedAtCat,
  });

  return {
    ...safeBase,
    stage1_historical: {
      ...(safeBase.stage1_historical || {}),
      team_prop_baselines: normalizedBaselines,
    },
    stage2_api: {
      ...(safeBase.stage2_api || {}),
      team_prop_markets: teamPropMarkets,
      team_prop_summary: {
        totalMarkets: teamPropMarkets.length,
        openMarkets: teamPropMarkets.filter((m) => !m.is_locked).length,
        lockedMarkets: teamPropMarkets.filter((m) => m.is_locked).length,
        fetchedAtCat: safeFetchedAtCat,
      },
    },
  };
}

export default {
  normalizeTeamPropBaselines,
  buildCanonicalMatchContext,
};
