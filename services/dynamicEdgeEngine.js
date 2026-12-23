/**
 * Apex 90 Dynamic Edge-Weighting Engine (`services/dynamicEdgeEngine.js`)
 *
 * Moves beyond simple over/under filters by evaluating relative statistical
 * value across all available football markets (goals, shots, shots on target,
 * corners, offsides, fouls, tackles) strictly against bookmaker implied odds.
 *
 * Workflow:
 * 1. Calculate Independent Baselines BEFORE reading bookmaker odds.
 * 2. Convert bookmaker decimal odds into implied probabilities and compute
 *    Variance = [Historical / Live Baseline Rate] - [Market Implied Rate].
 * 3. Enforce the Edge Confidence Gate (default >= 4.0% delta, `0.04`).
 *    When met, surface ONLY the single market key with the highest variance.
 * 4. Emit the exact canonical verdict string:
 *    - "DECISION: PUBLISH | EDGE: [Market Name / Line] | CONFIDENCE: HIGH."
 *    - "DECISION: PASS | REASON: Unpredictable / Variance below edge threshold."
 */

import { poissonTailGe } from './dixonColesEngine.js';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';

export const DEFAULT_EDGE_THRESHOLD = 0.04; // 4.0% statistical variance gate

const MARKET_SIDE_MAP = Object.freeze({
  home_shots_ou: { side: 'home', metric: 'shots', scope: 'FT', label: 'Home Shots' },
  away_shots_ou: { side: 'away', metric: 'shots', scope: 'FT', label: 'Away Shots' },
  home_shots_on_target_ou: { side: 'home', metric: 'shots_on_target', scope: 'FT', label: 'Home Shots on Target' },
  away_shots_on_target_ou: { side: 'away', metric: 'shots_on_target', scope: 'FT', label: 'Away Shots on Target' },
  home_offsides_ou: { side: 'home', metric: 'offsides', scope: 'FT', label: 'Home Offsides' },
  away_offsides_ou: { side: 'away', metric: 'offsides', scope: 'FT', label: 'Away Offsides' },
  home_fouls_ou: { side: 'home', metric: 'fouls', scope: 'FT', label: 'Home Fouls' },
  away_fouls_ou: { side: 'away', metric: 'fouls', scope: 'FT', label: 'Away Fouls' },
  home_tackles_ou: { side: 'home', metric: 'tackles', scope: 'FT', label: 'Home Tackles' },
  away_tackles_ou: { side: 'away', metric: 'tackles', scope: 'FT', label: 'Away Tackles' },
  home_posts_crossbars_ou: { side: 'home', metric: 'posts_crossbars', scope: 'FT', label: 'Home Woodwork' },
  away_posts_crossbars_ou: { side: 'away', metric: 'posts_crossbars', scope: 'FT', label: 'Away Woodwork' },
  away_goal_kicks_ou: { side: 'away', metric: 'goal_kicks', scope: 'FT', label: 'Away Goal Kicks' },
  home_throw_ins_ou: { side: 'home', metric: 'throw_ins', scope: 'FT', label: 'Home Throw-Ins' },
  away_throw_ins_ou: { side: 'away', metric: 'throw_ins', scope: 'FT', label: 'Away Throw-Ins' },
  h1_home_shots_ou: { side: 'home', metric: 'shots', scope: '1H', label: '1H Home Shots' },
  h1_away_shots_ou: { side: 'away', metric: 'shots', scope: '1H', label: '1H Away Shots' },
  h1_home_shots_on_target_ou: { side: 'home', metric: 'shots_on_target', scope: '1H', label: '1H Home SOT' },
  h1_away_shots_on_target_ou: { side: 'away', metric: 'shots_on_target', scope: '1H', label: '1H Away SOT' },
  h1_home_offsides_ou: { side: 'home', metric: 'offsides', scope: '1H', label: '1H Home Offsides' },
  h1_away_offsides_ou: { side: 'away', metric: 'offsides', scope: '1H', label: '1H Away Offsides' },
  h1_home_fouls_ou: { side: 'home', metric: 'fouls', scope: '1H', label: '1H Home Fouls' },
  h1_away_fouls_ou: { side: 'away', metric: 'fouls', scope: '1H', label: '1H Away Fouls' },
  h1_home_goal_kicks_ou: { side: 'home', metric: 'goal_kicks', scope: '1H', label: '1H Home Goal Kicks' },
  h1_home_throw_ins_ou: { side: 'home', metric: 'throw_ins', scope: '1H', label: '1H Home Throw-Ins' },
  h1_away_throw_ins_ou: { side: 'away', metric: 'throw_ins', scope: '1H', label: '1H Away Throw-Ins' },
  // Match & team goal/corner markets
  match_goals_ou: { side: 'match', metric: 'goals', scope: 'FT', label: 'Match Goals' },
  home_goals_ou: { side: 'home', metric: 'goals', scope: 'FT', label: 'Home Goals' },
  away_goals_ou: { side: 'away', metric: 'goals', scope: 'FT', label: 'Away Goals' },
  match_corners_ou: { side: 'match', metric: 'corners', scope: 'FT', label: 'Match Corners' },
  home_corners_ou: { side: 'home', metric: 'corners', scope: 'FT', label: 'Home Corners' },
  away_corners_ou: { side: 'away', metric: 'corners', scope: 'FT', label: 'Away Corners' },
});

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function roundPct(prob01) {
  return Number((prob01 * 100).toFixed(2));
}

function isValidDecimalOdd(odd) {
  const num = toFiniteNumber(odd);
  return num !== null && num > 1.0 && num <= 100.0 ? num : null;
}

/**
 * Step 1: Build completely independent per-90 & 1H baselines BEFORE inspecting
 * any bookmaker odds. Missing data stays strictly `null` (zero fabricated rates).
 *
 * @param {object} [params]
 * @param {Record<string, any> | null} [params.teamPropBaselines]
 * @param {Record<string, any> | null} [params.matchBaselines]
 * @param {Record<string, any> | null} [params.liveStats]
 */
export function computeIndependentBaselines({
  teamPropBaselines = null,
  matchBaselines = null,
  liveStats = null,
} = {}) {
  const safeMetric = (histVal, sampleCount, liveVal = null, elapsedMin = null) => {
    const h = toFiniteNumber(histVal);
    const n = Number(sampleCount || 0);
    const hasLiveRate =
      liveVal !== null &&
      Number.isFinite(Number(liveVal)) &&
      elapsedMin !== null &&
      Number(elapsedMin) >= 15;
    const projectedLivePer90 = hasLiveRate
      ? (Number(liveVal) / Number(elapsedMin)) * 90
      : null;

    let rate = null;
    let source = 'unavailable';
    if (h !== null && n > 0 && projectedLivePer90 !== null) {
      // Weight historical baseline higher early in match; blend up to 40% live pace late
      const liveWeight = Math.min(0.4, Number(elapsedMin) / 225);
      rate = Number(((1 - liveWeight) * h + liveWeight * projectedLivePer90).toFixed(2));
      source = 'historical+live_pace';
    } else if (h !== null && n > 0) {
      rate = Number(h.toFixed(2));
      source = 'sqlite_historical';
    } else if (projectedLivePer90 !== null && Number(elapsedMin) >= 25) {
      rate = Number(projectedLivePer90.toFixed(2));
      source = 'live_pace_only';
    }
    return {
      rate,
      sampleCount: n,
      historicalRate: h !== null && n > 0 ? Number(h.toFixed(2)) : null,
      livePacePer90: projectedLivePer90 !== null ? Number(projectedLivePer90.toFixed(2)) : null,
      available: rate !== null,
      source,
    };
  };

  const elapsed = toFiniteNumber(liveStats?.elapsed ?? liveStats?.minute);
  const tpHome = teamPropBaselines?.home;
  const tpAway = teamPropBaselines?.away;

  const home = {
    goals: safeMetric(
      matchBaselines?.homeGoalsAvg,
      matchBaselines?.homeGoalsSamples,
      liveStats?.goals?.home,
      elapsed,
    ),
    shots: safeMetric(
      tpHome?.per90?.shots,
      tpHome?.sampleCounts?.shots,
      liveStats?.shots?.home,
      elapsed,
    ),
    shots_on_target: safeMetric(
      tpHome?.per90?.shots_on_target,
      tpHome?.sampleCounts?.shots_on_target,
      liveStats?.shotsOnTarget?.home,
      elapsed,
    ),
    corners: safeMetric(
      matchBaselines?.homeCornersAvg,
      matchBaselines?.homeCornersSamples,
      liveStats?.corners?.home,
      elapsed,
    ),
    offsides: safeMetric(
      tpHome?.per90?.offsides,
      tpHome?.sampleCounts?.offsides,
      liveStats?.offsides?.home,
      elapsed,
    ),
    fouls: safeMetric(
      tpHome?.per90?.fouls,
      tpHome?.sampleCounts?.fouls,
      liveStats?.fouls?.home,
      elapsed,
    ),
    tackles: safeMetric(
      tpHome?.per90?.tackles,
      tpHome?.sampleCounts?.tackles,
      liveStats?.tackles?.home,
      elapsed,
    ),
    goal_kicks: safeMetric(tpHome?.per90?.goal_kicks, tpHome?.sampleCounts?.goal_kicks),
    throw_ins: safeMetric(tpHome?.per90?.throw_ins, tpHome?.sampleCounts?.throw_ins),
    posts_crossbars: safeMetric(
      tpHome?.per90?.posts_crossbars ?? tpHome?.per90?.woodwork,
      tpHome?.sampleCounts?.posts_crossbars ?? tpHome?.sampleCounts?.woodwork,
    ),
  };

  const away = {
    goals: safeMetric(
      matchBaselines?.awayGoalsAvg,
      matchBaselines?.awayGoalsSamples,
      liveStats?.goals?.away,
      elapsed,
    ),
    shots: safeMetric(
      tpAway?.per90?.shots,
      tpAway?.sampleCounts?.shots,
      liveStats?.shots?.away,
      elapsed,
    ),
    shots_on_target: safeMetric(
      tpAway?.per90?.shots_on_target,
      tpAway?.sampleCounts?.shots_on_target,
      liveStats?.shotsOnTarget?.away,
      elapsed,
    ),
    corners: safeMetric(
      matchBaselines?.awayCornersAvg,
      matchBaselines?.awayCornersSamples,
      liveStats?.corners?.away,
      elapsed,
    ),
    offsides: safeMetric(
      tpAway?.per90?.offsides,
      tpAway?.sampleCounts?.offsides,
      liveStats?.offsides?.away,
      elapsed,
    ),
    fouls: safeMetric(
      tpAway?.per90?.fouls,
      tpAway?.sampleCounts?.fouls,
      liveStats?.fouls?.away,
      elapsed,
    ),
    tackles: safeMetric(
      tpAway?.per90?.tackles,
      tpAway?.sampleCounts?.tackles,
      liveStats?.tackles?.away,
      elapsed,
    ),
    goal_kicks: safeMetric(tpAway?.per90?.goal_kicks, tpAway?.sampleCounts?.goal_kicks),
    throw_ins: safeMetric(tpAway?.per90?.throw_ins, tpAway?.sampleCounts?.throw_ins),
    posts_crossbars: safeMetric(
      tpAway?.per90?.posts_crossbars ?? tpAway?.per90?.woodwork,
      tpAway?.sampleCounts?.posts_crossbars ?? tpAway?.sampleCounts?.woodwork,
    ),
  };

  const matchGoalsAvailable = home.goals.available && away.goals.available;
  const matchCornersAvailable = home.corners.available && away.corners.available;

  const match = {
    goals: matchGoalsAvailable
      ? {
          rate: Number((home.goals.rate + away.goals.rate).toFixed(2)),
          sampleCount: Math.min(home.goals.sampleCount, away.goals.sampleCount),
          available: true,
          source: home.goals.source,
        }
      : { rate: null, sampleCount: 0, available: false, source: 'unavailable' },
    corners: matchCornersAvailable
      ? {
          rate: Number((home.corners.rate + away.corners.rate).toFixed(2)),
          sampleCount: Math.min(home.corners.sampleCount, away.corners.sampleCount),
          available: true,
          source: home.corners.source,
        }
      : { rate: null, sampleCount: 0, available: false, source: 'unavailable' },
  };

  const firstHalf = {
    home: {
      shots: safeMetric(tpHome?.firstHalf?.shots, tpHome?.sampleCounts?.shots_1h),
      shots_on_target: safeMetric(tpHome?.firstHalf?.shots_on_target, tpHome?.sampleCounts?.shots_on_target_1h),
      offsides: safeMetric(tpHome?.firstHalf?.offsides, tpHome?.sampleCounts?.offsides_1h),
      fouls: safeMetric(tpHome?.firstHalf?.fouls, tpHome?.sampleCounts?.fouls_1h),
      goal_kicks: safeMetric(tpHome?.firstHalf?.goal_kicks, tpHome?.sampleCounts?.goal_kicks_1h),
      throw_ins: safeMetric(tpHome?.firstHalf?.throw_ins, tpHome?.sampleCounts?.throw_ins_1h),
    },
    away: {
      shots: safeMetric(tpAway?.firstHalf?.shots, tpAway?.sampleCounts?.shots_1h),
      shots_on_target: safeMetric(tpAway?.firstHalf?.shots_on_target, tpAway?.sampleCounts?.shots_on_target_1h),
      offsides: safeMetric(tpAway?.firstHalf?.offsides, tpAway?.sampleCounts?.offsides_1h),
      fouls: safeMetric(tpAway?.firstHalf?.fouls, tpAway?.sampleCounts?.fouls_1h),
      throw_ins: safeMetric(tpAway?.firstHalf?.throw_ins, tpAway?.sampleCounts?.throw_ins_1h),
    },
  };

  return { home, away, match, firstHalf };
}

/**
 * Computes Poisson Over / Under probabilities from an independent baseline rate.
 */
function computeOverProbFromPoisson(lambda, lineValue) {
  const safeLambda = Math.max(0.01, Number(lambda));
  const thresholdInt = Math.floor(Number(lineValue)) + 1;
  return Math.max(0.01, Math.min(0.99, poissonTailGe(thresholdInt, safeLambda)));
}

/**
 * Rule 1: Data Ingestion & Validation Gate.
 * Checks strictly that fixture metadata, team names, unlocked market odds/lines,
 * and verified stage-1 team baselines are present before ANY probability or
 * variance calculation runs. Missing/null essentials trigger an automatic PASS.
 *
 * @param {object} [params]
 * @param {string} [params.fixtureId]
 * @param {string} [params.homeTeam]
 * @param {string} [params.awayTeam]
 * @param {Record<string, any> | null} [params.teamPropBaselines]
 * @param {Record<string, any> | null} [params.matchBaselines]
 * @param {Record<string, any> | null} [params.liveStats]
 * @param {Array<Record<string, any>>} [params.marketOdds]
 * @param {string} [params.dataStatus]
 */
export function validateProductionPayload({
  fixtureId = '',
  homeTeam = '',
  awayTeam = '',
  teamPropBaselines = null,
  matchBaselines = null,
  liveStats = null,
  marketOdds = [],
  dataStatus = 'OK',
} = {}) {
  const cleanFixtureId = String(fixtureId || '').trim();
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();

  const hasFixtureMetadata = Boolean(cleanFixtureId);
  const hasTeamNames = Boolean(cleanHome && cleanAway);

  const oddsRows = Array.isArray(marketOdds) ? marketOdds : [];
  let recognizedLineCount = 0;
  let unlockedOddsCount = 0;

  for (const row of oddsRows) {
    if (!row || typeof row !== 'object') continue;
    const marketKey = String(row.market_key || row.marketKey || '').trim().toLowerCase();
    const lineValue = toFiniteNumber(row.line_value ?? row.lineValue);
    if (marketKey && MARKET_SIDE_MAP[marketKey] && lineValue !== null) {
      recognizedLineCount += 1;
      const isLocked = Boolean(row.is_locked ?? row.isLocked);
      const overOdd = isValidDecimalOdd(row.over_odds ?? row.overOdds);
      const underOdd = isValidDecimalOdd(row.under_odds ?? row.underOdds);
      if (!isLocked && (overOdd !== null || underOdd !== null)) {
        unlockedOddsCount += 1;
      }
    }
  }

  const hasMarketLines = recognizedLineCount > 0;
  const hasOdds = unlockedOddsCount > 0;

  const hasNumericInObj = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    return Object.values(obj).some((v) => toFiniteNumber(v) !== null);
  };

  const elapsed = toFiniteNumber(liveStats?.elapsed ?? liveStats?.minute);
  const hasLiveBaseline =
    elapsed !== null &&
    elapsed >= 25 &&
    (hasNumericInObj(liveStats?.goals) ||
      hasNumericInObj(liveStats?.shots) ||
      hasNumericInObj(liveStats?.shotsOnTarget) ||
      hasNumericInObj(liveStats?.corners) ||
      hasNumericInObj(liveStats?.offsides) ||
      hasNumericInObj(liveStats?.fouls) ||
      hasNumericInObj(liveStats?.tackles));

  const hasTeamBaselines = Boolean(
    hasNumericInObj(teamPropBaselines?.home?.per90) ||
      hasNumericInObj(teamPropBaselines?.away?.per90) ||
      hasNumericInObj(teamPropBaselines?.home?.firstHalf) ||
      hasNumericInObj(teamPropBaselines?.away?.firstHalf) ||
      toFiniteNumber(matchBaselines?.homeGoalsAvg) !== null ||
      toFiniteNumber(matchBaselines?.awayGoalsAvg) !== null ||
      toFiniteNumber(matchBaselines?.homeCornersAvg) !== null ||
      toFiniteNumber(matchBaselines?.awayCornersAvg) !== null ||
      hasLiveBaseline,
  );

  const hasVerifiedStatus = dataStatus !== 'NO_DATA' && dataStatus !== 'UNVERIFIED';

  const missing = [];
  if (!hasFixtureMetadata) missing.push('fixture_metadata');
  if (!hasTeamNames) missing.push('team_names');
  if (!hasMarketLines) missing.push('market_lines');
  if (!hasOdds) missing.push('odds');
  if (!hasTeamBaselines) missing.push('team_baselines');
  if (!hasVerifiedStatus) missing.push(`data_status:${dataStatus}`);

  return {
    passed: missing.length === 0,
    auto_pass: missing.length > 0,
    checks: {
      fixture_metadata: hasFixtureMetadata,
      team_names: hasTeamNames,
      market_lines: hasMarketLines,
      odds: hasOdds,
      team_baselines: hasTeamBaselines,
      data_status_verified: hasVerifiedStatus,
    },
    counts: {
      raw_odds_rows: oddsRows.length,
      recognized_lines: recognizedLineCount,
      unlocked_odds_lines: unlockedOddsCount,
    },
    missing_essentials: missing,
  };
}

/**
 * Step 2–4: Evaluates relative value across all markets with both verified
 * independent baselines and unlocked bookmaker odds, enforces the edge gate
 * (default >= 4% delta), and surfaces ONLY the single highest-edge market key.
 * Strictly short-circuits to automatic PASS without running calculations when
 * any essential payload (fixture metadata, teams, lines, odds, baselines) is missing.
 *
 * @param {object} [params]
 * @param {string} [params.fixtureId]
 * @param {string} [params.homeTeam]
 * @param {string} [params.awayTeam]
 * @param {Record<string, any> | null} [params.teamPropBaselines]
 * @param {Record<string, any> | null} [params.matchBaselines]
 * @param {Record<string, any> | null} [params.liveStats]
 * @param {Array<Record<string, any>>} [params.marketOdds]
 * @param {number} [params.edgeThreshold]
 * @param {number} [params.minSamples]
 * @param {string} [params.dataStatus]
 * @param {boolean} [params.includeAuditCandidates]
 */
export function evaluateFixtureDynamicEdge({
  fixtureId = '',
  homeTeam = '',
  awayTeam = '',
  teamPropBaselines = null,
  matchBaselines = null,
  liveStats = null,
  marketOdds = [],
  edgeThreshold = DEFAULT_EDGE_THRESHOLD,
  minSamples = 6,
  dataStatus = 'OK',
  includeAuditCandidates = false,
} = {}) {
  const threshold = Number.isFinite(Number(edgeThreshold)) && Number(edgeThreshold) > 0
    ? Number(edgeThreshold)
    : DEFAULT_EDGE_THRESHOLD;
  const requiredSamples = Math.max(1, Number(minSamples) || 6);

  // RULE 1: Data Ingestion & Validation — short-circuit to automatic PASS
  // without guessing or running ANY probability/variance calculations if any
  // essential payload (fixture metadata, team names, market lines, odds, or
  // team baselines) is missing or null.
  const validation = validateProductionPayload({
    fixtureId,
    homeTeam,
    awayTeam,
    teamPropBaselines,
    matchBaselines,
    liveStats,
    marketOdds,
    dataStatus,
  });

  if (!validation.passed) {
    const missingLabel = validation.missing_essentials.join(', ');
    return {
      ok: true,
      fixture_id: String(fixtureId || ''),
      homeTeam: homeTeam || null,
      awayTeam: awayTeam || null,
      evaluated_at_cat: formatZambiaDateTimeCAT(new Date()),
      dataStatus,
      threshold_pct: roundPct(threshold),
      decision: 'PASS',
      auto_pass: true,
      calculations_executed: false,
      confidence: null,
      verdict: `DECISION: PASS | REASON: Unpredictable / Missing essential payload (${missingLabel}).`,
      validation,
      selected_edge: null,
      audit: {
        total_evaluated_lines: 0,
        qualifying_count: 0,
        markets_checked: [],
        skipped: {
          lockedOrMissingOdds: Math.max(0, validation.counts.raw_odds_rows - validation.counts.unlocked_odds_lines),
          missingBaseline: validation.checks.team_baselines ? 0 : 1,
          insufficientSamples: 0,
          belowThreshold: 0,
        },
        top_rejected_variance_pct: null,
      },
      baselines: null,
    };
  }

  // RULE 2 (Part A): Compute independent baselines BEFORE examining any bookmaker odds
  const baselines = computeIndependentBaselines({
    teamPropBaselines,
    matchBaselines,
    liveStats,
  });

  // STEP 2: Convert bookmaker lines into implied probabilities & compute variance
  const evaluatedCandidates = [];
  const skippedSummary = {
    lockedOrMissingOdds: 0,
    missingBaseline: 0,
    insufficientSamples: 0,
    belowThreshold: 0,
  };

  for (const row of Array.isArray(marketOdds) ? marketOdds : []) {
    if (!row || typeof row !== 'object') continue;
    const marketKey = String(row.market_key || row.marketKey || '').trim().toLowerCase();
    const meta = MARKET_SIDE_MAP[marketKey];
    if (!meta) continue;

    const lineValue = toFiniteNumber(row.line_value ?? row.lineValue);
    if (lineValue === null) {
      skippedSummary.lockedOrMissingOdds += 1;
      continue;
    }

    const isLocked = Boolean(row.is_locked ?? row.isLocked);
    const overOdd = isValidDecimalOdd(row.over_odds ?? row.overOdds);
    const underOdd = isValidDecimalOdd(row.under_odds ?? row.underOdds);
    if (isLocked || (!overOdd && !underOdd)) {
      skippedSummary.lockedOrMissingOdds += 1;
      continue;
    }

    const baselineEntry =
      meta.scope === '1H'
        ? baselines.firstHalf?.[meta.side]?.[meta.metric]
        : meta.side === 'match'
          ? baselines.match?.[meta.metric]
          : baselines[meta.side]?.[meta.metric];

    if (!baselineEntry || !baselineEntry.available || baselineEntry.rate === null) {
      skippedSummary.missingBaseline += 1;
      continue;
    }

    const minReq = meta.scope === '1H' ? 1 : requiredSamples;
    if (baselineEntry.sampleCount < minReq) {
      skippedSummary.insufficientSamples += 1;
      continue;
    }

    const pOver = computeOverProbFromPoisson(baselineEntry.rate, lineValue);
    const pUnder = 1 - pOver;
    const rawOverImp = overOdd ? 1 / overOdd : null;
    const rawUnderImp = underOdd ? 1 / underOdd : null;
    const overround = rawOverImp !== null && rawUnderImp !== null ? rawOverImp + rawUnderImp : null;

    const sideChecks = [];
    if (rawOverImp !== null) {
      const fairImp = overround ? rawOverImp / overround : rawOverImp;
      sideChecks.push({
        direction: 'OVER',
        odd: overOdd,
        baselineProb: pOver,
        impliedProb: rawOverImp,
        fairImpliedProb: fairImp,
        variance: pOver - rawOverImp,
        vigPct: overround ? Number(((overround - 1) * 100).toFixed(2)) : null,
      });
    }
    if (rawUnderImp !== null) {
      const fairImp = overround ? rawUnderImp / overround : rawUnderImp;
      sideChecks.push({
        direction: 'UNDER',
        odd: underOdd,
        baselineProb: pUnder,
        impliedProb: rawUnderImp,
        fairImpliedProb: fairImp,
        variance: pUnder - rawUnderImp,
        vigPct: overround ? Number(((overround - 1) * 100).toFixed(2)) : null,
      });
    }

    for (const sc of sideChecks) {
      const clearsGate = sc.variance >= threshold && dataStatus !== 'NO_DATA' && dataStatus !== 'UNVERIFIED';
      if (!clearsGate) skippedSummary.belowThreshold += 1;
      evaluatedCandidates.push({
        market_key: marketKey,
        market_name: row.market_name || meta.label,
        metric: meta.metric,
        side: meta.side,
        scope: meta.scope,
        direction: sc.direction,
        line_value: lineValue,
        line_label: `${meta.label} ${sc.direction === 'OVER' ? 'Over' : 'Under'} ${lineValue}`,
        bookmaker_odds: sc.odd,
        baseline_rate: baselineEntry.rate,
        baseline_source: baselineEntry.source,
        sample_count: baselineEntry.sampleCount,
        baseline_prob_pct: roundPct(sc.baselineProb),
        implied_prob_pct: roundPct(sc.impliedProb),
        fair_implied_prob_pct: roundPct(sc.fairImpliedProb),
        vig_pct: sc.vigPct,
        variance: Number(sc.variance.toFixed(4)),
        variance_pct: roundPct(sc.variance),
        provider_source: String(row.provider_source || row.providerSource || 'unavailable'),
        provenance: String(row.provenance || 'verified_odds'),
        clears_gate: clearsGate,
      });
    }
  }

  // STEP 3: Enforce the Edge Confidence Gate — surface ONLY the SINGLE highest-edge market key
  const qualifying = evaluatedCandidates
    .filter((c) => c.clears_gate)
    .sort((a, b) => b.variance - a.variance);

  const canPublish =
    dataStatus !== 'NO_DATA' &&
    dataStatus !== 'UNVERIFIED' &&
    qualifying.length > 0;

  const selectedEdge = canPublish ? qualifying[0] : null;

  // STEP 4: Exact Canonical Verdict
  const verdict = canPublish && selectedEdge
    ? `DECISION: PUBLISH | EDGE: ${selectedEdge.market_name} / ${selectedEdge.direction === 'OVER' ? 'Over' : 'Under'} ${selectedEdge.line_value} | CONFIDENCE: HIGH.`
    : 'DECISION: PASS | REASON: Unpredictable / Variance below edge threshold.';

  return {
    ok: true,
    fixture_id: String(fixtureId || ''),
    homeTeam: homeTeam || null,
    awayTeam: awayTeam || null,
    evaluated_at_cat: formatZambiaDateTimeCAT(new Date()),
    dataStatus,
    threshold_pct: roundPct(threshold),
    decision: canPublish ? 'PUBLISH' : 'PASS',
    auto_pass: false,
    calculations_executed: true,
    confidence: canPublish ? 'HIGH' : null,
    verdict,
    validation,
    // Strictly ONE market key surfaced when PUBLISH; null when PASS
    selected_edge: selectedEdge,
    // Diagnostic audit counts (does not leak secondary published picks)
    audit: {
      total_evaluated_lines: evaluatedCandidates.length,
      qualifying_count: qualifying.length,
      markets_checked: [...new Set(evaluatedCandidates.map((c) => c.market_key))],
      skipped: skippedSummary,
      top_rejected_variance_pct:
        !canPublish && evaluatedCandidates.length > 0
          ? Math.max(...evaluatedCandidates.map((c) => c.variance_pct))
          : null,
    },
      baselines,
    ...(includeAuditCandidates ? { _candidates: evaluatedCandidates } : {}),
  };
}

/**
 * Canonical Apex 90 Production Engine entry point enforcing the 3-stage flow:
 * 1. Data Ingestion & Validation (automatic PASS with zero calculations if missing/null)
 * 2. Implied Probability (`1 / Odds`) & Stage-1 Historical Baselines
 * 3. Variance = Baseline Prob - Implied Market Prob & Edge Threshold Gate
 *
 * @param {object} [payload]
 * @param {string} [payload.fixtureId]
 * @param {string} [payload.homeTeam]
 * @param {string} [payload.awayTeam]
 * @param {Record<string, any> | null} [payload.teamPropBaselines]
 * @param {Record<string, any> | null} [payload.matchBaselines]
 * @param {Record<string, any> | null} [payload.liveStats]
 * @param {Array<Record<string, any>>} [payload.marketOdds]
 * @param {number} [payload.edgeThreshold]
 * @param {number} [payload.minSamples]
 * @param {string} [payload.dataStatus]
 */
export function runProductionEngine(payload = {}) {
  return evaluateFixtureDynamicEdge(payload);
}

/**
 * Produces strictly typed 4-stage SSE event frames matching `src/lib/streamClient.ts`
 * (`processing` -> `baseline_comparison` -> `edge_calculation` -> `verdict`).
 * Strictly omits baseline/edge frames when Rule 1 validation short-circuits to PASS.
 *
 * @param {object} [payload]
 * @param {string} [payload.fixtureId]
 * @param {string} [payload.homeTeam]
 * @param {string} [payload.awayTeam]
 * @param {Record<string, any> | null} [payload.teamPropBaselines]
 * @param {Record<string, any> | null} [payload.matchBaselines]
 * @param {Record<string, any> | null} [payload.liveStats]
 * @param {Array<Record<string, any>>} [payload.marketOdds]
 * @param {number} [payload.edgeThreshold]
 * @param {number} [payload.minSamples]
 * @param {string} [payload.dataStatus]
 */
export function buildProductionStreamEvents(payload = {}) {
  const nowIso = () => new Date().toISOString();
  const baseId = String(payload.fixtureId || 'fixture').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'fixture';
  const events = [];
  let seq = 0;
  const nextId = () => {
    seq += 1;
    return `${baseId}-${seq}`;
  };

  events.push({
    stage: 'processing',
    id: nextId(),
    timestamp: nowIso(),
    step: 'ingest_validation',
    message: `Validating fixture payload and stage-1 inputs for ${payload.homeTeam || 'Home'} vs ${payload.awayTeam || 'Away'}.`,
    metadata: {
      fixtureId: String(payload.fixtureId || ''),
      oddsRows: Array.isArray(payload.marketOdds) ? payload.marketOdds.length : 0,
    },
  });

  const result = evaluateFixtureDynamicEdge({
    ...payload,
    includeAuditCandidates: true,
  });

  if (result.calculations_executed === false || result.auto_pass) {
    events.push({
      stage: 'verdict',
      id: nextId(),
      timestamp: nowIso(),
      verdict: 'PASS',
      rationale: result.verdict,
      metrics: {
        autoPass: 'true',
        calculationsExecuted: 'false',
        thresholdPct: result.threshold_pct,
        missing: result.validation?.missing_essentials?.join(', ') || 'essential_payload',
      },
    });
    return { result, events };
  }

  events.push({
    stage: 'processing',
    id: nextId(),
    timestamp: nowIso(),
    step: 'baseline_loading',
    message: `Validation passed (${result.validation?.counts?.unlocked_odds_lines || 0} unlocked lines). Comparing stage-1 baselines vs 1 / Odds.`,
    metadata: {
      unlockedLines: result.validation?.counts?.unlocked_odds_lines || 0,
      thresholdPct: result.threshold_pct,
    },
  });

  const candidates = Array.isArray(result._candidates) ? [...result._candidates] : [];
  // Emit up to 1 baseline_comparison frame per unique metric (highest variance line for that metric)
  const bestByMetric = new Map();
  for (const c of candidates) {
    const existing = bestByMetric.get(c.metric);
    if (!existing || c.variance > existing.variance) {
      bestByMetric.set(c.metric, c);
    }
  }
  for (const c of [...bestByMetric.values()].sort((a, b) => b.variance - a.variance).slice(0, 8)) {
    events.push({
      stage: 'baseline_comparison',
      id: nextId(),
      timestamp: nowIso(),
      metric: `${c.market_name} ${c.direction === 'OVER' ? 'Over' : 'Under'} ${c.line_value}`,
      currentValue: c.implied_prob_pct,
      baselineValue: c.baseline_prob_pct,
      delta: c.variance_pct,
      unit: '%',
    });
  }

  // Emit edge_calculation frames for evaluated lines (top candidate first; caps at 8 frames)
  const sortedForEdge = candidates.sort((a, b) => b.variance - a.variance);
  for (const c of sortedForEdge.slice(0, 8)) {
    events.push({
      stage: 'edge_calculation',
      id: nextId(),
      timestamp: nowIso(),
      label: `${c.market_name} / ${c.direction === 'OVER' ? 'Over' : 'Under'} ${c.line_value}`,
      edgeValue: c.variance_pct,
      threshold: result.threshold_pct,
      confidence: c.clears_gate ? c.baseline_prob_pct : undefined,
      exceedsThreshold: Boolean(c.clears_gate),
    });
  }

  // Terminal verdict frame — strictly ONE published pick when threshold cleared
  const selected = result.selected_edge;
  const verdictMetrics = selected
    ? {
        marketKey: selected.market_key,
        odds: selected.bookmaker_odds,
        baselineRate: selected.baseline_rate,
        baselineProbPct: selected.baseline_prob_pct,
        impliedProbPct: selected.implied_prob_pct,
        variancePct: selected.variance_pct,
        sampleCount: selected.sample_count,
        thresholdPct: result.threshold_pct,
      }
    : {
        thresholdPct: result.threshold_pct,
        evaluatedLines: result.audit?.total_evaluated_lines || 0,
        topRejectedVariancePct:
          result.audit?.top_rejected_variance_pct !== null && result.audit?.top_rejected_variance_pct !== undefined
            ? result.audit.top_rejected_variance_pct
            : 'n/a',
      };

  events.push({
    stage: 'verdict',
    id: nextId(),
    timestamp: nowIso(),
    verdict: result.decision === 'PUBLISH' ? 'PUBLISH' : 'PASS',
    rationale: result.verdict,
    metrics: verdictMetrics,
  });

  // Strip internal _candidates before returning result to callers
  const { _candidates: _ignored, ...cleanResult } = result;
  return { result: cleanResult, events };
}

export default {
  DEFAULT_EDGE_THRESHOLD,
  validateProductionPayload,
  computeIndependentBaselines,
  evaluateFixtureDynamicEdge,
  runProductionEngine,
  buildProductionStreamEvents,
};
