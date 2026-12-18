import { and, asc, desc, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { matches, predictionsLedger, teams } from '../src/db/schema.ts';
import { getMatchPredictionContext } from './footballDataService.js';
import { findLiveMatchContext } from './liveTrackerService.js';
import { logger } from './logger.js';
import { buildHistoricalContext, getTeamHistoricalMatches } from './memoryService.js';
import {
  buildDeterministicMatchId,
  ingestMatchContextIntoMemory,
  normalizeCompetitionName,
  normalizeTeamIdentity,
  upsertNormalizedMatch,
} from './ingestionPipeline.ts';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';

export type DecisionTier = 'STRONG PICK' | 'LEAN' | 'NO PICK';

export interface RollingTeamFeatures {
  teamId: string;
  teamName: string;
  sampleSize: number;
  elo: number;
  restDays: number | null;
  expGoalsFor3: number;
  expGoalsAgainst3: number;
  expPoints3: number;
  expGoalsFor5: number;
  expGoalsAgainst5: number;
  expPoints5: number;
  expGoalsFor10: number;
  expGoalsAgainst10: number;
  expPoints10: number;
  splitAttack: number;
  splitDefense: number;
  cleanSheetRate: number;
  bttsRate: number;
  over25Rate: number;
  injuryPenalty: number;
  recentForm: Array<'W' | 'D' | 'L'>;
}

export interface CalibratedMatchPrediction {
  matchId: string;
  ledgerId: number;
  competition: string;
  kickoffUtc: string;
  homeTeam: {
    teamId: string;
    name: string;
    short: string;
    elo: number;
    sampleSize: number;
    form: Array<'W' | 'D' | 'L'>;
    restDays: number | null;
  };
  awayTeam: {
    teamId: string;
    name: string;
    short: string;
    elo: number;
    sampleSize: number;
    form: Array<'W' | 'D' | 'L'>;
    restDays: number | null;
  };
  decision: DecisionTier;
  decisionBadgeLabel: string;
  skipReason: string;
  selectedMarket: string;
  selectedSelection: string;
  confidence: number;
  probabilities: {
    home: number;
    draw: number;
    away: number;
    bttsYes: number;
    bttsNo: number;
    over25: number;
    under25: number;
  };
  fairOdds: {
    home: number;
    draw: number;
    away: number;
    bttsYes: number;
    over25: number;
  };
  expectedGoals: {
    home: number;
    away: number;
  };
  statsCompleteness: number;
  easiestOutcome: {
    marketCategory: string;
    selection: string;
    probability: number;
    fairOdds: number;
    difficultyTier: 'Safest Banker' | 'High-Safety Easy' | 'Moderate Lean';
    reason: string;
  };
  easyAlternatives: Array<{
    marketCategory: string;
    selection: string;
    probability: number;
    fairOdds: number;
    reason: string;
  }>;
  intelligencePillars: {
    brain: string;
    historical: string;
    footballApi: string;
    webSearch: string;
  };
  calibrationMetrics: {
    walkForwardMatches: number;
    walkForwardBrier: number | null;
    walkForwardLogLoss: number | null;
    leagueHistoricalAccuracy: number | null;
    leagueHistoricalSample: number;
    adaptiveThresholdBoost: number;
  };
  supportingMetrics: Array<{ label: string; value: string }>;
  explanation: string;
  predictionCard: Record<string, unknown>;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function factorial(n: number): number {
  let out = 1;
  for (let i = 2; i <= n; i += 1) out *= i;
  return out;
}

function poissonPmf(k: number, lambda: number): number {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  return (Math.exp(-lambda) * Math.pow(lambda, k)) / factorial(k);
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-clamp(z, -20, 20)));
}

function logit(p: number): number {
  const safe = clamp(p, 0.001, 0.999);
  return Math.log(safe / (1 - safe));
}

function softmax3(zH: number, zD: number, zA: number): [number, number, number] {
  const m = Math.max(zH, zD, zA);
  const eH = Math.exp(zH - m);
  const eD = Math.exp(zD - m);
  const eA = Math.exp(zA - m);
  const sum = eH + eD + eA;
  return [eH / sum, eD / sum, eA / sum];
}

function computeExponentialStats(
  records: Array<{ gf: number; ga: number; pts: number; kickoffMs: number }>,
  limit: number,
  decayLambda = 0.18,
) {
  const slice = records.slice(0, limit);
  if (slice.length === 0) {
    return { gf: 1.3, ga: 1.25, pts: 1.35 };
  }
  let wSum = 0;
  let gfSum = 0;
  let gaSum = 0;
  let ptsSum = 0;
  for (let i = 0; i < slice.length; i += 1) {
    const w = Math.exp(-decayLambda * i);
    wSum += w;
    gfSum += slice[i].gf * w;
    gaSum += slice[i].ga * w;
    ptsSum += slice[i].pts * w;
  }
  return {
    gf: gfSum / wSum,
    ga: gaSum / wSum,
    pts: ptsSum / wSum,
  };
}

/**
 * Computes time-decayed chronological rolling features strictly BEFORE `referenceUtc`
 * so no future match outcomes can ever leak into pre-kickoff predictions.
 */
async function buildRollingFeaturesBefore(
  teamId: string,
  teamName: string,
  referenceUtc: Date,
  isHomeSide: boolean,
  injuryPenalty = 0,
): Promise<RollingTeamFeatures> {
  const [teamRow] = await db
    .select()
    .from(teams)
    .where(eq(teams.teamId, teamId))
    .limit(1);

  const pastMatches = await db
    .select()
    .from(matches)
    .where(
      and(
        eq(matches.status, 'FINISHED'),
        lt(matches.kickoffUtc, referenceUtc),
        or(eq(matches.homeTeamId, teamId), eq(matches.awayTeamId, teamId)),
      ),
    )
    .orderBy(desc(matches.kickoffUtc))
    .limit(20);

  const normalizedRecords: Array<{
    gf: number;
    ga: number;
    pts: number;
    isHome: boolean;
    result: 'W' | 'D' | 'L';
    kickoffMs: number;
  }> = [];

  const seenDates = new Set<string>();
  for (const m of pastMatches) {
    if (m.homeGoals === null || m.awayGoals === null) continue;
    const isHome = m.homeTeamId === teamId;
    const gf = isHome ? m.homeGoals : m.awayGoals;
    const ga = isHome ? m.awayGoals : m.homeGoals;
    const result: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf === ga ? 'D' : 'L';
    const pts = result === 'W' ? 3 : result === 'D' ? 1 : 0;
    const dateKey = m.kickoffUtc.toISOString().slice(0, 10);
    seenDates.add(dateKey);
    normalizedRecords.push({
      gf,
      ga,
      pts,
      isHome,
      result,
      kickoffMs: m.kickoffUtc.getTime(),
    });
  }

  // Enrich from worldwide SQLite historical memory (`football_memory.db`) when Postgres history is sparse
  if (normalizedRecords.length < 15) {
    const sqliteHistory = getTeamHistoricalMatches(
      teamName,
      20,
      referenceUtc.toISOString().slice(0, 10),
    );
    for (const h of sqliteHistory) {
      const dateKey = String(h.date || '').slice(0, 10);
      if (!dateKey || seenDates.has(dateKey)) continue;
      const ms = Date.parse(`${dateKey}T12:00:00Z`);
      if (Number.isNaN(ms)) continue;
      seenDates.add(dateKey);
      const gf = Number(h.goalsFor);
      const ga = Number(h.goalsAgainst);
      const result: 'W' | 'D' | 'L' = gf > ga ? 'W' : gf === ga ? 'D' : 'L';
      const pts = result === 'W' ? 3 : result === 'D' ? 1 : 0;
      normalizedRecords.push({
        gf,
        ga,
        pts,
        isHome: Boolean(h.isHome),
        result,
        kickoffMs: ms,
      });
    }
    normalizedRecords.sort((a, b) => b.kickoffMs - a.kickoffMs);
  }

  const lastMatchMs = normalizedRecords[0]?.kickoffMs ?? null;
  const restDays =
    lastMatchMs !== null
      ? Math.max(1, Math.round((referenceUtc.getTime() - lastMatchMs) / 86400_000))
      : null;

  const w3 = computeExponentialStats(normalizedRecords, 3);
  const w5 = computeExponentialStats(normalizedRecords, 5);
  const w10 = computeExponentialStats(normalizedRecords, 10);

  const splitRecords = normalizedRecords.filter((r) => r.isHome === isHomeSide);
  const splitStats = computeExponentialStats(
    splitRecords.length > 0 ? splitRecords : normalizedRecords,
    6,
  );

  const sampleForRates = normalizedRecords.slice(0, 10);
  const nRates = Math.max(1, sampleForRates.length);
  const cleanSheetRate =
    sampleForRates.length > 0
      ? sampleForRates.filter((r) => r.ga === 0).length / nRates
      : 0.28;
  const bttsRate =
    sampleForRates.length > 0
      ? sampleForRates.filter((r) => r.gf > 0 && r.ga > 0).length / nRates
      : 0.52;
  const over25Rate =
    sampleForRates.length > 0
      ? sampleForRates.filter((r) => r.gf + r.ga >= 3).length / nRates
      : 0.52;

  return {
    teamId,
    teamName,
    sampleSize: normalizedRecords.length,
    elo: teamRow?.currentElo ?? 1500,
    restDays,
    expGoalsFor3: Number(w3.gf.toFixed(3)),
    expGoalsAgainst3: Number(w3.ga.toFixed(3)),
    expPoints3: Number(w3.pts.toFixed(3)),
    expGoalsFor5: Number(w5.gf.toFixed(3)),
    expGoalsAgainst5: Number(w5.ga.toFixed(3)),
    expPoints5: Number(w5.pts.toFixed(3)),
    expGoalsFor10: Number(w10.gf.toFixed(3)),
    expGoalsAgainst10: Number(w10.ga.toFixed(3)),
    expPoints10: Number(w10.pts.toFixed(3)),
    splitAttack: Number(splitStats.gf.toFixed(3)),
    splitDefense: Number(splitStats.ga.toFixed(3)),
    cleanSheetRate: Number(cleanSheetRate.toFixed(3)),
    bttsRate: Number(bttsRate.toFixed(3)),
    over25Rate: Number(over25Rate.toFixed(3)),
    injuryPenalty,
    recentForm: normalizedRecords
      .slice(0, 5)
      .reverse()
      .map((r) => r.result),
  };
}

/**
 * Walk-forward time-series logistic + boosted residual learner over historical finished matches.
 * Strictly predicts match `t` using parameters learned on matches `< t`, preventing data leakage.
 */
let walkForwardCache: {
  expiresAt: number;
  value: {
    walkForwardMatches: number;
    walkForwardBrier: number | null;
    walkForwardLogLoss: number | null;
    plattScaleA: number;
    plattShiftB: number;
    ensembleWeights: {
      eloSlope: number;
      formSlope: number;
      attackDefSlope: number;
      drawIntercept: number;
    };
  };
} | null = null;

async function evaluateWalkForwardCalibration(): Promise<{
  walkForwardMatches: number;
  walkForwardBrier: number | null;
  walkForwardLogLoss: number | null;
  plattScaleA: number;
  plattShiftB: number;
  ensembleWeights: {
    eloSlope: number;
    formSlope: number;
    attackDefSlope: number;
    drawIntercept: number;
  };
}> {
  if (walkForwardCache && Date.now() < walkForwardCache.expiresAt) {
    return walkForwardCache.value;
  }

  const finished = await db
    .select()
    .from(matches)
    .where(eq(matches.status, 'FINISHED'))
    .orderBy(asc(matches.kickoffUtc))
    .limit(400);

  if (finished.length < 15) {
    const emptyRes = {
      walkForwardMatches: finished.length,
      walkForwardBrier: null,
      walkForwardLogLoss: null,
      plattScaleA: 0.92,
      plattShiftB: 0.0,
      ensembleWeights: {
        eloSlope: 0.0042,
        formSlope: 0.36,
        attackDefSlope: 0.42,
        drawIntercept: -0.34,
      },
    };
    walkForwardCache = { expiresAt: Date.now() + 60_000, value: emptyRes };
    return emptyRes;
  }

  // Chronological Elo + rolling form walk-forward evaluation
  const elo = new Map<string, number>();
  const recentPts = new Map<string, number[]>();
  const recentGd = new Map<string, number[]>();

  let wElo = 0.0042;
  let wForm = 0.35;
  let wGd = 0.38;
  let bDraw = -0.32;

  let brierSum = 0;
  let logLossSum = 0;
  let evalCount = 0;
  const calibrationPairs: Array<{ rawLogit: number; y: number }> = [];

  for (let idx = 0; idx < finished.length; idx += 1) {
    const m = finished[idx];
    if (m.homeGoals === null || m.awayGoals === null) continue;

    const hElo = elo.get(m.homeTeamId) ?? 1500;
    const aElo = elo.get(m.awayTeamId) ?? 1500;
    const hPtsArr = recentPts.get(m.homeTeamId) ?? [1.5];
    const aPtsArr = recentPts.get(m.awayTeamId) ?? [1.3];
    const hGdArr = recentGd.get(m.homeTeamId) ?? [0.1];
    const aGdArr = recentGd.get(m.awayTeamId) ?? [0.0];

    const hForm = hPtsArr.reduce((a, b) => a + b, 0) / hPtsArr.length;
    const aForm = aPtsArr.reduce((a, b) => a + b, 0) / aPtsArr.length;
    const hGd = hGdArr.reduce((a, b) => a + b, 0) / hGdArr.length;
    const aGd = aGdArr.reduce((a, b) => a + b, 0) / aGdArr.length;

    const eloDiff = hElo + 65 - aElo;
    const formDiff = hForm - aForm;
    const gdDiff = hGd - aGd;

    const zH = 0.25 + wElo * eloDiff + wForm * formDiff + wGd * gdDiff;
    const zA = -0.25 - wElo * eloDiff - wForm * formDiff - wGd * gdDiff;
    const zD = bDraw - 0.0012 * Math.abs(eloDiff);

    const [pH, pD, pA] = softmax3(zH, zD, zA);
    const yH = m.homeGoals > m.awayGoals ? 1 : 0;
    const yD = m.homeGoals === m.awayGoals ? 1 : 0;
    const yA = m.homeGoals < m.awayGoals ? 1 : 0;

    if (idx >= 10) {
      const brier = Math.pow(pH - yH, 2) + Math.pow(pD - yD, 2) + Math.pow(pA - yA, 2);
      const actualP = clamp(yH ? pH : yD ? pD : pA, 0.01, 0.99);
      brierSum += brier / 3;
      logLossSum += -Math.log(actualP);
      evalCount += 1;
      const topP = Math.max(pH, pD, pA);
      const topHit =
        (topP === pH && yH === 1) || (topP === pD && yD === 1) || (topP === pA && yA === 1)
          ? 1
          : 0;
      calibrationPairs.push({ rawLogit: logit(topP), y: topHit });
    }

    // Online SGD update step (gradient boosted residual nudge)
    const lr = 0.02;
    const errH = yH - pH;
    const errA = yA - pA;
    const errD = yD - pD;
    wElo = clamp(wElo + lr * 0.0001 * (errH - errA) * eloDiff, 0.0015, 0.008);
    wForm = clamp(wForm + lr * (errH - errA) * formDiff, 0.1, 0.8);
    wGd = clamp(wGd + lr * (errH - errA) * gdDiff, 0.1, 0.8);
    bDraw = clamp(bDraw + lr * errD, -0.75, 0.15);

    // Update chronological state AFTER evaluating match t
    const expH = 1 / (1 + Math.pow(10, (aElo - (hElo + 65)) / 400));
    const actH = yH === 1 ? 1 : yD === 1 ? 0.5 : 0;
    elo.set(m.homeTeamId, hElo + 24 * (actH - expH));
    elo.set(m.awayTeamId, aElo - 24 * (actH - expH));

    recentPts.set(m.homeTeamId, [yH ? 3 : yD ? 1 : 0, ...hPtsArr].slice(0, 5));
    recentPts.set(m.awayTeamId, [yA ? 3 : yD ? 1 : 0, ...aPtsArr].slice(0, 5));
    recentGd.set(m.homeTeamId, [m.homeGoals - m.awayGoals, ...hGdArr].slice(0, 5));
    recentGd.set(m.awayTeamId, [m.awayGoals - m.homeGoals, ...aGdArr].slice(0, 5));
  }

  // Fit 1D Platt temperature scaling (`a`, `b`) on walk-forward calibration pairs
  let plattA = 0.94;
  let plattB = -0.04;
  if (calibrationPairs.length >= 10) {
    for (let epoch = 0; epoch < 30; epoch += 1) {
      let gA = 0;
      let gB = 0;
      for (const pair of calibrationPairs) {
        const pred = sigmoid(plattA * pair.rawLogit + plattB);
        const diff = pred - pair.y;
        gA += diff * pair.rawLogit;
        gB += diff;
      }
      plattA = clamp(plattA - (0.04 * gA) / calibrationPairs.length, 0.6, 1.35);
      plattB = clamp(plattB - (0.04 * gB) / calibrationPairs.length, -0.45, 0.45);
    }
  }

  const result = {
    walkForwardMatches: finished.length,
    walkForwardBrier: evalCount > 0 ? Number((brierSum / evalCount).toFixed(4)) : null,
    walkForwardLogLoss: evalCount > 0 ? Number((logLossSum / evalCount).toFixed(4)) : null,
    plattScaleA: Number(plattA.toFixed(3)),
    plattShiftB: Number(plattB.toFixed(3)),
    ensembleWeights: {
      eloSlope: wElo,
      formSlope: wForm,
      attackDefSlope: wGd,
      drawIntercept: bDraw,
    },
  };
  walkForwardCache = { expiresAt: Date.now() + 60_000, value: result };
  return result;
}

function poissonTailGe(threshold: number, lambda: number): number {
  let cdf = 0;
  for (let k = 0; k < threshold; k += 1) {
    cdf += poissonPmf(k, lambda);
  }
  return clamp(1 - cdf, 0.02, 0.98);
}

function computePoissonMatrix(lambdaHome: number, lambdaAway: number) {
  let pHome = 0;
  let pDraw = 0;
  let pAway = 0;
  let pBttsYes = 0;
  let pOver05 = 0;
  let pOver15 = 0;
  let pOver25 = 0;
  let pUnder35 = 0;
  let pUnder45 = 0;
  let pHomePlus15 = 0;
  let pAwayPlus15 = 0;
  let pHomeTeamOver05 = 0;
  let pAwayTeamOver05 = 0;
  let pHomeTeamOver15 = 0;
  let pHomeTeamUnder15 = 0;
  let pAwayTeamUnder15 = 0;
  let pAwayTeamOver15 = 0;

  for (let h = 0; h <= 7; h += 1) {
    const ph = poissonPmf(h, lambdaHome);
    for (let a = 0; a <= 7; a += 1) {
      const pa = poissonPmf(a, lambdaAway);
      let p = ph * pa;
      // Dixon-Coles low-score correlation
      const rho = -0.06;
      if (h === 0 && a === 0) p *= 1 - lambdaHome * lambdaAway * rho;
      else if (h === 1 && a === 0) p *= 1 + lambdaAway * rho;
      else if (h === 0 && a === 1) p *= 1 + lambdaHome * rho;
      else if (h === 1 && a === 1) p *= 1 - rho;

      if (h > a) pHome += p;
      else if (h === a) pDraw += p;
      else pAway += p;

      if (h > 0 && a > 0) pBttsYes += p;
      if (h + a >= 1) pOver05 += p;
      if (h + a >= 2) pOver15 += p;
      if (h + a >= 3) pOver25 += p;
      if (h + a <= 3) pUnder35 += p;
      if (h + a <= 4) pUnder45 += p;
      if (h + 1.5 > a) pHomePlus15 += p;
      if (a + 1.5 > h) pAwayPlus15 += p;
      if (h >= 1) pHomeTeamOver05 += p;
      if (a >= 1) pAwayTeamOver05 += p;
      if (h >= 2) pHomeTeamOver15 += p;
      if (h <= 1) pHomeTeamUnder15 += p;
      if (a <= 1) pAwayTeamUnder15 += p;
      if (a >= 2) pAwayTeamOver15 += p;
    }
  }

  const total = pHome + pDraw + pAway || 1;
  const norm = (v: number) => clamp(v / total, 0.04, 0.96);
  const firstHalfLambda = (lambdaHome + lambdaAway) * 0.44;
  const pFirstHalfOver05 = clamp(1 - Math.exp(-firstHalfLambda), 0.25, 0.90);
  const pFirstHalfUnder15 = clamp(
    (1 + firstHalfLambda) * Math.exp(-firstHalfLambda),
    0.25,
    0.92,
  );

  return {
    pHome: pHome / total,
    pDraw: pDraw / total,
    pAway: pAway / total,
    pBttsYes: clamp(pBttsYes / total, 0.08, 0.92),
    pOver05: norm(pOver05),
    pOver15: norm(pOver15),
    pOver25: clamp(pOver25 / total, 0.08, 0.92),
    pUnder35: norm(pUnder35),
    pUnder45: norm(pUnder45),
    pHomePlus15: norm(pHomePlus15),
    pAwayPlus15: norm(pAwayPlus15),
    pHomeTeamOver05: norm(pHomeTeamOver05),
    pAwayTeamOver05: norm(pAwayTeamOver05),
    pHomeTeamOver15: norm(pHomeTeamOver15),
    pHomeTeamUnder15: norm(pHomeTeamUnder15),
    pAwayTeamUnder15: norm(pAwayTeamUnder15),
    pAwayTeamOver15: norm(pAwayTeamOver15),
    pFirstHalfOver05,
    pFirstHalfUnder15,
  };
}

/**
 * Adaptive Pre-Prediction Feedback Query:
 * Looks at the last 40 graded predictions in the target league & overall ledger.
 * If recent accuracy < 50% or Brier > 0.24, tightens Evidence Gate thresholds automatically.
 */
async function getAdaptiveFeedbackAdjustment(competition: string): Promise<{
  leagueAccuracy: number | null;
  leagueSample: number;
  adaptiveThresholdBoost: number;
}> {
  const recentGraded = await db
    .select()
    .from(predictionsLedger)
    .where(
      and(
        eq(predictionsLedger.competition, competition),
        isNotNull(predictionsLedger.wasCorrect),
      ),
    )
    .orderBy(desc(predictionsLedger.gradedAt))
    .limit(40);

  const actionable = recentGraded.filter((r) => r.decision !== 'NO PICK');
  if (actionable.length < 4) {
    return {
      leagueAccuracy: null,
      leagueSample: actionable.length,
      adaptiveThresholdBoost: 0,
    };
  }

  const hits = actionable.filter((r) => r.wasCorrect === true).length;
  const accuracy = hits / actionable.length;
  const avgBrier =
    actionable.reduce((sum, r) => sum + (r.brierScore ?? 0.22), 0) / actionable.length;

  let boost = 0;
  if (accuracy < 0.45 || avgBrier > 0.25) {
    boost = 0.06;
  } else if (accuracy < 0.54 || avgBrier > 0.22) {
    boost = 0.03;
  } else if (accuracy >= 0.68 && actionable.length >= 10) {
    boost = -0.02;
  }

  return {
    leagueAccuracy: Number((accuracy * 100).toFixed(1)),
    leagueSample: actionable.length,
    adaptiveThresholdBoost: boost,
  };
}

export async function runCalibratedPrediction(params: {
  homeTeam: string;
  awayTeam: string;
  competition?: string;
  kickoffUtc?: string;
  refreshLive?: boolean;
  bypassCache?: boolean;
  precomputedMatchContext?: Awaited<ReturnType<typeof getMatchPredictionContext>> | null;
}): Promise<CalibratedMatchPrediction> {
  const homeIdent = normalizeTeamIdentity(params.homeTeam);
  const awayIdent = normalizeTeamIdentity(params.awayTeam);
  let competition = normalizeCompetitionName(params.competition || 'Global Football');

  let kickoffDate = params.kickoffUtc ? new Date(params.kickoffUtc) : new Date(Date.now() + 3600_000);
  if (Number.isNaN(kickoffDate.getTime())) {
    kickoffDate = new Date(Date.now() + 3600_000);
  }

  // Fuse Football API (Football-Data / API-Football / ESPN) + 3-Channel Web Search
  let liveContext: Awaited<ReturnType<typeof getMatchPredictionContext>> | null =
    params.precomputedMatchContext ?? null;
  let contextLimitations: string[] = [];
  let sourceList: Array<{ title: string; url: string; domain: string }> = [];
  let homeInjuryPenalty = 0;
  let awayInjuryPenalty = 0;

  if (!liveContext && params.refreshLive !== false) {
    try {
      liveContext = await Promise.race([
        getMatchPredictionContext({
          homeTeam: homeIdent.canonicalName,
          awayTeam: awayIdent.canonicalName,
          competition: competition === 'Global Football' ? '' : competition,
          date: kickoffDate.toISOString().slice(0, 10),
          bypassCache: Boolean(params.bypassCache),
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 7500)),
      ]);
    } catch (err) {
      logger.warn('runCalibratedPrediction live context warning', err);
    }
  }

  if (liveContext) {
    try {
      if (liveContext.competition && liveContext.competition !== 'Unspecified Competition') {
        competition = normalizeCompetitionName(liveContext.competition);
      }
      if (liveContext.kickoffUtc) {
        const parsedKickoff = new Date(liveContext.kickoffUtc);
        if (!Number.isNaN(parsedKickoff.getTime())) {
          kickoffDate = parsedKickoff;
        }
      }
      if (Array.isArray(liveContext.limitations)) {
        contextLimitations = liveContext.limitations;
      }
      if (Array.isArray(liveContext.sources)) {
        sourceList = (liveContext.sources as Array<{ title?: string; url?: string }>)
          .slice(0, 8)
          .filter((s) => typeof s.url === 'string' && s.url.length > 0)
          .map((s) => {
            let domain = 'web';
            try {
              domain = new URL(String(s.url)).hostname.replace(/^www\./, '');
            } catch {
              domain = 'web';
            }
            return { title: String(s.title || domain), url: String(s.url), domain };
          });
      }
      const ctxLower = String(liveContext.llmContext || '').toLowerCase();
      const homeNeedle = homeIdent.canonicalName.toLowerCase();
      const awayNeedle = awayIdent.canonicalName.toLowerCase();
      const escapedHome = homeNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedAway = awayNeedle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (
        ctxLower.includes(`${homeNeedle} ruled out`) ||
        ctxLower.includes(`${homeNeedle} injury`) ||
        new RegExp(`${escapedHome}[^.\\n]{0,80}(ruled out|suspended|sidelined|misses out|injury blow|injured)`).test(ctxLower)
      ) {
        homeInjuryPenalty = 0.14;
      }
      if (
        ctxLower.includes(`${awayNeedle} ruled out`) ||
        ctxLower.includes(`${awayNeedle} injury`) ||
        new RegExp(`${escapedAway}[^.\\n]{0,80}(ruled out|suspended|sidelined|misses out|injury blow|injured)`).test(ctxLower)
      ) {
        awayInjuryPenalty = 0.14;
      }

      if (!params.precomputedMatchContext) {
        await ingestMatchContextIntoMemory({
          homeTeam: homeIdent.canonicalName,
          awayTeam: awayIdent.canonicalName,
          competition,
          kickoffUtc: liveContext.kickoffUtc,
          homeForm: liveContext.homeForm,
          awayForm: liveContext.awayForm,
          h2h: liveContext.h2h,
          structuredProvider: liveContext.structuredProvider,
        });
      }
    } catch (err) {
      logger.warn('runCalibratedPrediction context parse warning', err);
    }
  }

  // Persist scheduled fixture placeholder cleanly
  const deterministicMatchId = buildDeterministicMatchId(
    competition,
    kickoffDate,
    homeIdent.canonicalName,
    awayIdent.canonicalName,
  );
  await upsertNormalizedMatch({
    matchId: deterministicMatchId,
    competition,
    kickoffUtc: kickoffDate,
    status: kickoffDate.getTime() > Date.now() ? 'SCHEDULED' : 'IN_PLAY',
    homeName: homeIdent.canonicalName,
    awayName: awayIdent.canonicalName,
    stats: {
      missingPlayersHome: homeInjuryPenalty > 0 ? ['Key squad fitness flagged'] : [],
      missingPlayersAway: awayInjuryPenalty > 0 ? ['Key squad fitness flagged'] : [],
    },
    sourceProvider: liveContext?.structuredProvider || 'engine',
  });

  // 1. Chronological feature vectors (strictly `< kickoffDate`)
  const [homeFeat, awayFeat, calibration, adaptive] = await Promise.all([
    buildRollingFeaturesBefore(
      homeIdent.teamId,
      homeIdent.canonicalName,
      kickoffDate,
      true,
      homeInjuryPenalty,
    ),
    buildRollingFeaturesBefore(
      awayIdent.teamId,
      awayIdent.canonicalName,
      kickoffDate,
      false,
      awayInjuryPenalty,
    ),
    evaluateWalkForwardCalibration(),
    getAdaptiveFeedbackAdjustment(competition),
  ]);

  // Factor live Football API standings PPG gap when available
  const standHome = liveContext?.standings?.home;
  const standAway = liveContext?.standings?.away;
  const standPpgHome =
    standHome && Number(standHome.played) > 0 ? Number(standHome.points) / Number(standHome.played) : null;
  const standPpgAway =
    standAway && Number(standAway.played) > 0 ? Number(standAway.points) / Number(standAway.played) : null;
  const standingEloShift =
    standPpgHome !== null && standPpgAway !== null
      ? clamp((standPpgHome - standPpgAway) * 85, -75, 75)
      : 0;

  // 2. Poisson + Dixon-Coles goal expectancy
  const leagueAvgGoals = 1.38;
  const homeAttackFactor = (0.55 * homeFeat.splitAttack + 0.45 * homeFeat.expGoalsFor5) / leagueAvgGoals;
  const awayDefenseFactor = (0.55 * awayFeat.splitDefense + 0.45 * awayFeat.expGoalsAgainst5) / leagueAvgGoals;
  const awayAttackFactor = (0.55 * awayFeat.splitAttack + 0.45 * awayFeat.expGoalsFor5) / leagueAvgGoals;
  const homeDefenseFactor = (0.55 * homeFeat.splitDefense + 0.45 * homeFeat.expGoalsAgainst5) / leagueAvgGoals;

  const eloDiff = homeFeat.elo + 65 + standingEloShift - awayFeat.elo;
  const eloGoalShift = clamp(eloDiff / 1400, -0.25, 0.25);
  const fatigueHome = homeFeat.restDays !== null && homeFeat.restDays <= 3 ? 0.93 : 1.0;
  const fatigueAway = awayFeat.restDays !== null && awayFeat.restDays <= 3 ? 0.93 : 1.0;

  const lambdaHome = clamp(
    leagueAvgGoals * homeAttackFactor * awayDefenseFactor * (1 + eloGoalShift) * (1 - homeInjuryPenalty) * fatigueHome,
    0.45,
    3.4,
  );
  const lambdaAway = clamp(
    leagueAvgGoals * awayAttackFactor * homeDefenseFactor * (1 - eloGoalShift * 0.85) * (1 - awayInjuryPenalty) * fatigueAway,
    0.35,
    3.1,
  );

  const preMatchPoisson = computePoissonMatrix(lambdaHome, lambdaAway);

  // Check if this match is currently playing live in the real-time tracker
  const liveMatch = findLiveMatchContext({
    homeTeam: homeIdent.canonicalName,
    awayTeam: awayIdent.canonicalName,
  });

  let poisson = preMatchPoisson;
  let effectiveProbHome = 0;
  let effectiveProbDraw = 0;
  let effectiveProbAway = 0;
  let effectiveProbBttsYes = 0;
  let effectiveProbOver25 = 0;

  if (liveMatch?.isLive) {
    const elapsed = clamp(
      Number(liveMatch.elapsedMinute ?? (liveMatch.status === 'HT' ? 45 : 35)),
      1,
      90,
    );
    const remFrac = clamp((90 - elapsed) / 90, 0.05, 0.98);
    const curH = liveMatch.score.home;
    const curA = liveMatch.score.away;
    const remH = clamp(lambdaHome * remFrac, 0.05, 2.8);
    const remA = clamp(lambdaAway * remFrac, 0.05, 2.8);
    const remPoisson = computePoissonMatrix(remH, remA);

    let pH = 0;
    let pD = 0;
    let pA = 0;
    let pBtts = 0;
    let pO25 = 0;
    for (let gh = 0; gh <= 6; gh += 1) {
      const ph = poissonPmf(gh, remH);
      for (let ga = 0; ga <= 6; ga += 1) {
        const p = ph * poissonPmf(ga, remA);
        const fh = curH + gh;
        const fa = curA + ga;
        if (fh > fa) pH += p;
        else if (fh === fa) pD += p;
        else pA += p;
        if (fh > 0 && fa > 0) pBtts += p;
        if (fh + fa >= 3) pO25 += p;
      }
    }
    const tot = pH + pD + pA || 1;
    effectiveProbHome = Number(((pH / tot) * 100).toFixed(1));
    effectiveProbDraw = Number(((pD / tot) * 100).toFixed(1));
    effectiveProbAway = Number((100 - effectiveProbHome - effectiveProbDraw).toFixed(1));
    effectiveProbBttsYes = Number((clamp(pBtts * 100, 1, 99)).toFixed(1));
    effectiveProbOver25 = Number((clamp(pO25 * 100, 1, 99)).toFixed(1));
    poisson = remPoisson;
  } else {
    // 3. Walk-forward logistic/boosted ensemble probabilities
    const formDiff = homeFeat.expPoints5 - awayFeat.expPoints5;
    const gdDiff =
      homeFeat.expGoalsFor5 - homeFeat.expGoalsAgainst5 - (awayFeat.expGoalsFor5 - awayFeat.expGoalsAgainst5);

    const zH =
      0.22 +
      calibration.ensembleWeights.eloSlope * eloDiff +
      calibration.ensembleWeights.formSlope * formDiff +
      calibration.ensembleWeights.attackDefSlope * gdDiff;
    const zA =
      -0.22 -
      calibration.ensembleWeights.eloSlope * eloDiff -
      calibration.ensembleWeights.formSlope * formDiff -
      calibration.ensembleWeights.attackDefSlope * gdDiff;
    const zD = calibration.ensembleWeights.drawIntercept - 0.0011 * Math.abs(eloDiff);

    const [ensH, ensD, ensA] = softmax3(zH, zD, zA);

    // Blend statistical Poisson baseline (55%) + walk-forward ensemble (45%)
    const rawHome = 0.55 * poisson.pHome + 0.45 * ensH;
    const rawDraw = 0.55 * poisson.pDraw + 0.45 * ensD;
    const rawAway = 0.55 * poisson.pAway + 0.45 * ensA;

    // Apply Platt temperature calibration toward empirical calibration curve
    const calHomeRaw = sigmoid(calibration.plattScaleA * logit(rawHome) + calibration.plattShiftB * 0.5);
    const calDrawRaw = sigmoid(calibration.plattScaleA * logit(rawDraw) + calibration.plattShiftB * 0.5);
    const calAwayRaw = sigmoid(calibration.plattScaleA * logit(rawAway) + calibration.plattShiftB * 0.5);
    const calSum = calHomeRaw + calDrawRaw + calAwayRaw || 1;

    effectiveProbHome = Number(((calHomeRaw / calSum) * 100).toFixed(1));
    effectiveProbDraw = Number(((calDrawRaw / calSum) * 100).toFixed(1));
    effectiveProbAway = Number((100 - effectiveProbHome - effectiveProbDraw).toFixed(1));

    // Calibrated BTTS and Over 2.5 blending Poisson + historical team tendencies
    const rawBtts = 0.65 * poisson.pBttsYes + 0.35 * ((homeFeat.bttsRate + awayFeat.bttsRate) / 2);
    effectiveProbBttsYes = Number((clamp(sigmoid(calibration.plattScaleA * logit(rawBtts)), 0.12, 0.88) * 100).toFixed(1));
    const rawOver25 = 0.65 * poisson.pOver25 + 0.35 * ((homeFeat.over25Rate + awayFeat.over25Rate) / 2);
    effectiveProbOver25 = Number((clamp(sigmoid(calibration.plattScaleA * logit(rawOver25)), 0.12, 0.88) * 100).toFixed(1));
  }

  const formDiff = homeFeat.expPoints5 - awayFeat.expPoints5;
  const probHome = effectiveProbHome;
  const probDraw = effectiveProbDraw;
  const probAway = effectiveProbAway;
  const probBttsYes = effectiveProbBttsYes;
  const probOver25 = effectiveProbOver25;

  const probBttsNo = Number((100 - probBttsYes).toFixed(1));
  const probUnder25 = Number((100 - probOver25).toFixed(1));

  // Stats Completeness score
  const minSample = Math.min(homeFeat.sampleSize, awayFeat.sampleSize);
  const completenessScore = Math.round(
    clamp(
      35 +
        Math.min(40, minSample * 8) +
        (competition !== 'Global Football' ? 10 : 0) +
        (liveContext?.standings ? 10 : 0) +
        (sourceList.length > 0 ? 5 : 0),
      15,
      100,
    ),
  );

  // Pull empirical corners, cards & H2H memory from worldwide SQLite archive
  const homeSqlHist = getTeamHistoricalMatches(homeIdent.canonicalName, 25);
  const awaySqlHist = getTeamHistoricalMatches(awayIdent.canonicalName, 25);
  const historicalMemoryCtx = buildHistoricalContext({
    homeTeam: homeIdent.canonicalName,
    awayTeam: awayIdent.canonicalName,
    competition,
  }) as {
    hasHistory: boolean;
    block: string;
    h2hCount?: number;
    h2hMeetings?: Array<{ home_score: number; away_score: number }>;
  };

  const cornerSamples = [...homeSqlHist, ...awaySqlHist]
    .map((m) => m.cornersTotal)
    .filter((v): v is number => typeof v === 'number' && v >= 0);
  const expectedCorners =
    cornerSamples.length > 0
      ? clamp(cornerSamples.reduce((a, b) => a + b, 0) / cornerSamples.length, 6.0, 13.5)
      : clamp(8.6 + (lambdaHome + lambdaAway - 2.3) * 0.9, 7.2, 11.8);

  const cardSamples = [...homeSqlHist, ...awaySqlHist]
    .map((m) => m.cardsTotal)
    .filter((v): v is number => typeof v === 'number' && v >= 0);
  const expectedCards =
    cardSamples.length > 0
      ? clamp(cardSamples.reduce((a, b) => a + b, 0) / cardSamples.length, 2.0, 6.8)
      : 4.1;

  // Derive comprehensive market probabilities across ALL 10 football market families
  const pDouble1X = clamp((probHome + probDraw) / 100, 0.12, 0.95);
  const pDoubleX2 = clamp((probAway + probDraw) / 100, 0.12, 0.95);
  const pDouble12 = clamp((probHome + probAway) / 100, 0.25, 0.92);
  const nonDrawMass = Math.max(10, probHome + probAway);
  const pHomeDnb = clamp(probHome / nonDrawMass, 0.12, 0.92);
  const pAwayDnb = clamp(probAway / nonDrawMass, 0.12, 0.92);
  const pOver15 = clamp(
    0.72 * poisson.pOver15 + 0.28 * clamp((probOver25 / 100) + 0.24, 0.40, 0.93),
    0.35,
    0.94,
  );
  const pUnder35 = clamp(
    0.72 * poisson.pUnder35 + 0.28 * clamp(1 - probOver25 / 100 + 0.22, 0.38, 0.93),
    0.35,
    0.94,
  );
  const pOver05 = clamp(poisson.pOver05, 0.65, 0.96);
  const pCornersOver75 = poissonTailGe(8, expectedCorners);
  const pCornersUnder115 = clamp(1 - poissonTailGe(12, expectedCorners), 0.25, 0.92);
  const pCardsOver25 = poissonTailGe(3, expectedCards);
  const pCardsUnder55 = clamp(1 - poissonTailGe(6, expectedCards), 0.25, 0.92);

  interface MarketCandidate {
    market: string;
    selection: string;
    prob: number;
    easePriority: number;
    easeWhy: string;
  }

  const allMarketsPool: MarketCandidate[] = [
    {
      market: '1X2',
      selection: `${homeIdent.canonicalName} Win`,
      prob: probHome / 100,
      easePriority: probHome >= 66 ? 1.01 : 0.96,
      easeWhy: `${homeIdent.canonicalName} carries stronger win projection (${probHome.toFixed(1)}%) with Elo edge ${eloDiff >= 0 ? '+' : ''}${Math.round(eloDiff)}.`,
    },
    {
      market: '1X2',
      selection: `${awayIdent.canonicalName} Win`,
      prob: probAway / 100,
      easePriority: probAway >= 66 ? 1.01 : 0.96,
      easeWhy: `${awayIdent.canonicalName} holds a decisive away win edge (${probAway.toFixed(1)}%).`,
    },
    {
      market: '1X2',
      selection: 'Draw',
      prob: probDraw / 100,
      easePriority: 0.85,
      easeWhy: `Closely matched Elo/form profiles elevate stalemate probability (${probDraw.toFixed(1)}%).`,
    },
    {
      market: 'Double Chance',
      selection: `${homeIdent.canonicalName} or Draw (1X)`,
      prob: pDouble1X,
      easePriority: 1.07,
      easeWhy: `Covers both ${homeIdent.canonicalName} victory and draw (${(pDouble1X * 100).toFixed(1)}%), eliminating draw-upset variance.`,
    },
    {
      market: 'Double Chance',
      selection: `${awayIdent.canonicalName} or Draw (X2)`,
      prob: pDoubleX2,
      easePriority: 1.07,
      easeWhy: `Covers both ${awayIdent.canonicalName} victory and draw (${(pDoubleX2 * 100).toFixed(1)}%) against home upset risk.`,
    },
    {
      market: 'Double Chance',
      selection: `${homeIdent.canonicalName} or ${awayIdent.canonicalName} (12)`,
      prob: pDouble12,
      easePriority: 0.97,
      easeWhy: `Low stalemate probability leaves either side winning at ${(pDouble12 * 100).toFixed(1)}%.`,
    },
    {
      market: 'Draw No Bet',
      selection: `${homeIdent.canonicalName} DNB`,
      prob: pHomeDnb,
      easePriority: 1.01,
      easeWhy: `Draw refunds stake; in non-draw outcomes ${homeIdent.canonicalName} wins ${(pHomeDnb * 100).toFixed(1)}% of the time.`,
    },
    {
      market: 'Draw No Bet',
      selection: `${awayIdent.canonicalName} DNB`,
      prob: pAwayDnb,
      easePriority: 1.01,
      easeWhy: `Draw refunds stake; in non-draw outcomes ${awayIdent.canonicalName} wins ${(pAwayDnb * 100).toFixed(1)}% of the time.`,
    },
    {
      market: 'Goals Total',
      selection: 'Over 1.5 Goals',
      prob: pOver15,
      easePriority: 1.06,
      easeWhy: `Combined expected goals (${(lambdaHome + lambdaAway).toFixed(2)} xG) support at least 2 total goals (${(pOver15 * 100).toFixed(1)}%) regardless of who wins.`,
    },
    {
      market: 'Goals Total',
      selection: 'Under 3.5 Goals',
      prob: pUnder35,
      easePriority: 1.04,
      easeWhy: `Contained goal expectancy (${(lambdaHome + lambdaAway).toFixed(2)} xG) keeps total goals at 3 or fewer in ${(pUnder35 * 100).toFixed(1)}% of scenarios.`,
    },
    {
      market: 'Goals Total',
      selection: 'Over 2.5 Goals',
      prob: probOver25 / 100,
      easePriority: 0.97,
      easeWhy: `High-tempo attacking metrics push Over 2.5 Goals to ${probOver25.toFixed(1)}%.`,
    },
    {
      market: 'Goals Total',
      selection: 'Under 2.5 Goals',
      prob: probUnder25 / 100,
      easePriority: 0.97,
      easeWhy: `Low-scoring defensive match profile backs Under 2.5 Goals at ${probUnder25.toFixed(1)}%.`,
    },
    {
      market: 'Team Goals',
      selection: `${homeIdent.canonicalName} Over 0.5 Goals`,
      prob: poisson.pHomeTeamOver05,
      easePriority: 1.05,
      easeWhy: `${homeIdent.canonicalName} xG (${lambdaHome.toFixed(2)}) yields a ${(poisson.pHomeTeamOver05 * 100).toFixed(1)}% chance to score at least once.`,
    },
    {
      market: 'Team Goals',
      selection: `${awayIdent.canonicalName} Over 0.5 Goals`,
      prob: poisson.pAwayTeamOver05,
      easePriority: 1.03,
      easeWhy: `${awayIdent.canonicalName} xG (${lambdaAway.toFixed(2)}) gives ${(poisson.pAwayTeamOver05 * 100).toFixed(1)}% chance to find the net.`,
    },
    {
      market: 'Team Goals',
      selection: `${homeIdent.canonicalName} Under 1.5 Goals`,
      prob: poisson.pHomeTeamUnder15,
      easePriority: 0.99,
      easeWhy: `Away containment limits ${homeIdent.canonicalName} to under 2 goals in ${(poisson.pHomeTeamUnder15 * 100).toFixed(1)}% of projections.`,
    },
    {
      market: 'Team Goals',
      selection: `${awayIdent.canonicalName} Under 1.5 Goals`,
      prob: poisson.pAwayTeamUnder15,
      easePriority: 1.0,
      easeWhy: `Home defensive strength limits ${awayIdent.canonicalName} to under 2 goals in ${(poisson.pAwayTeamUnder15 * 100).toFixed(1)}% of projections.`,
    },
    {
      market: 'BTTS',
      selection: 'BTTS: Yes',
      prob: probBttsYes / 100,
      easePriority: 0.96,
      easeWhy: `Both attacks hold strong scoring profiles (${probBttsYes.toFixed(1)}% BTTS Yes).`,
    },
    {
      market: 'BTTS',
      selection: 'BTTS: No',
      prob: probBttsNo / 100,
      easePriority: 0.96,
      easeWhy: `Asymmetric clean-sheet/scoring profile backs BTTS: No at ${probBttsNo.toFixed(1)}%.`,
    },
    {
      market: '1st Half',
      selection: '1st Half Over 0.5 Goals',
      prob: poisson.pFirstHalfOver05,
      easePriority: 0.99,
      easeWhy: `Early scoring tempo points to at least 1 first-half goal (${(poisson.pFirstHalfOver05 * 100).toFixed(1)}%).`,
    },
    {
      market: '1st Half',
      selection: '1st Half Under 1.5 Goals',
      prob: poisson.pFirstHalfUnder15,
      easePriority: 0.99,
      easeWhy: `Tight opening half keeps first-half scoring at 0-1 goals in ${(poisson.pFirstHalfUnder15 * 100).toFixed(1)}% of simulations.`,
    },
    {
      market: 'Handicap',
      selection: `${homeIdent.canonicalName} +1.5 Asian Handicap`,
      prob: poisson.pHomePlus15,
      easePriority: 0.94,
      easeWhy: `${homeIdent.canonicalName} avoids losing by 2+ goals in ${(poisson.pHomePlus15 * 100).toFixed(1)}% of model runs.`,
    },
    {
      market: 'Handicap',
      selection: `${awayIdent.canonicalName} +1.5 Asian Handicap`,
      prob: poisson.pAwayPlus15,
      easePriority: 0.94,
      easeWhy: `${awayIdent.canonicalName} stays within 1 goal or wins/draws (${(poisson.pAwayPlus15 * 100).toFixed(1)}%).`,
    },
    ...(cornerSamples.length >= 3
      ? [
          {
            market: 'Corners',
            selection:
              pCornersOver75 >= pCornersUnder115 ? 'Over 7.5 Corners' : 'Under 11.5 Corners',
            prob: Math.max(pCornersOver75, pCornersUnder115),
            easePriority: 0.97,
            easeWhy: `Historical database average is ${expectedCorners.toFixed(1)} corners/match across ${cornerSamples.length} stored logs.`,
          },
        ]
      : []),
    ...(cardSamples.length >= 3
      ? [
          {
            market: 'Cards',
            selection: pCardsOver25 >= pCardsUnder55 ? 'Over 2.5 Total Cards' : 'Under 5.5 Total Cards',
            prob: Math.max(pCardsOver25, pCardsUnder55),
            easePriority: 0.94,
            easeWhy: `Historical card rate averages ${expectedCards.toFixed(1)} cards/match across ${cardSamples.length} stored logs.`,
          },
        ]
      : []),
  ];

  // Pick the #1 Easiest Result Outcome across ALL markets available:
  // Prioritize practical high-probability outcomes (63%..93%) so ultra-low-yield 1.03 traps don't drown real playable bankers.
  const practicalEasyPool = allMarketsPool.filter((m) => m.prob >= 0.63 && m.prob <= 0.93);
  const easySearchPool = practicalEasyPool.length > 0 ? practicalEasyPool : allMarketsPool;
  const easiestRanked = [...easySearchPool].sort(
    (a, b) => b.prob * b.easePriority - a.prob * a.easePriority,
  );
  const chosenEasy = easiestRanked[0] || {
    market: 'Goals Total',
    selection: 'Over 0.5 Goals',
    prob: pOver05,
    easePriority: 1.0,
    easeWhy: `Fallback minimal goal market (${(pOver05 * 100).toFixed(1)}%).`,
  };

  // Top 3 Easiest Outcomes from distinct market categories for easy comparison
  const easyAlternatives: Array<{
    marketCategory: string;
    selection: string;
    probability: number;
    fairOdds: number;
    reason: string;
  }> = [];
  const usedEasyMarkets = new Set<string>([chosenEasy.market]);
  for (const cand of easiestRanked.slice(1)) {
    if (usedEasyMarkets.has(cand.market)) continue;
    usedEasyMarkets.add(cand.market);
    easyAlternatives.push({
      marketCategory: cand.market,
      selection: cand.selection,
      probability: Number((cand.prob * 100).toFixed(1)),
      fairOdds: Number((1 / Math.max(0.05, cand.prob)).toFixed(2)),
      reason: cand.easeWhy,
    });
    if (easyAlternatives.length >= 3) break;
  }

  const easiestProbPct = Number((chosenEasy.prob * 100).toFixed(1));
  const easiestOutcome = {
    marketCategory: chosenEasy.market,
    selection: chosenEasy.selection,
    probability: easiestProbPct,
    fairOdds: Number((1 / Math.max(0.05, chosenEasy.prob)).toFixed(2)),
    difficultyTier: (easiestProbPct >= 78
      ? 'Safest Banker'
      : easiestProbPct >= 68
        ? 'High-Safety Easy'
        : 'Moderate Lean') as 'Safest Banker' | 'High-Safety Easy' | 'Moderate Lean',
    reason: chosenEasy.easeWhy,
  };

  // Build transparent 4-Pillar Intelligence summary
  const footballApiLabel = liveContext?.structuredProvider
    ? `${liveContext.structuredProvider}${
        standHome && standAway
          ? ` (#${standHome.position} ${standHome.points}pts vs #${standAway.position} ${standAway.points}pts)`
          : ' (Live standings, form & H2H)'
      }`
    : 'Web-verified fixtures fallback (no structured API match)';
  const h2hNum = historicalMemoryCtx.h2hCount ?? 0;
  const historicalLabel = `${homeSqlHist.length}g / ${awaySqlHist.length}g global archive${
    h2hNum > 0 ? ` + ${h2hNum} H2H` : ''
  }${cornerSamples.length >= 3 ? ` + ${expectedCorners.toFixed(1)} corners/g` : ''}`;
  const injuryFlagsCount = (homeInjuryPenalty > 0 ? 1 : 0) + (awayInjuryPenalty > 0 ? 1 : 0);
  const webSearchLabel =
    sourceList.length > 0
      ? `${sourceList.length} live sources (stats, odds & lineups${injuryFlagsCount > 0 ? `; ${injuryFlagsCount} fitness alert` : ''})`
      : 'No live web sources attached';
  const intelligencePillars = {
    brain: `Elo ${eloDiff >= 0 ? '+' : ''}${Math.round(eloDiff)} · xG ${lambdaHome.toFixed(2)}-${lambdaAway.toFixed(2)} (${calibration.walkForwardMatches} walk-forward)`,
    historical: historicalLabel,
    footballApi: footballApiLabel,
    webSearch: webSearchLabel,
  };

  // Rank decisive primary markets (1X2 / BTTS / Over-Under 2.5 / Goals) for Best Evidence Pick
  const primaryRanked = allMarketsPool
    .filter(
      (c) =>
        c.market === '1X2' ||
        c.market === 'BTTS' ||
        (c.market === 'Goals Total' &&
          (c.selection === 'Over 2.5 Goals' || c.selection === 'Under 2.5 Goals')),
    )
    .sort((a, b) => b.prob - a.prob);
  const topCandidate = primaryRanked[0];

  // Build diverse All-Market table showing Easiest Outcome + Best Value + top candidates across different categories
  const marketTableSeen = new Set<string>();
  const diverseMarketCandidates: MarketCandidate[] = [];
  for (const item of [chosenEasy, topCandidate, ...[...allMarketsPool].sort((a, b) => b.prob - a.prob)]) {
    if (!item || marketTableSeen.has(item.selection)) continue;
    marketTableSeen.add(item.selection);
    diverseMarketCandidates.push(item);
    if (diverseMarketCandidates.length >= 8) break;
  }

  // 4. Unrestricted Actionable Selection (always produces STRONG PICK or LEAN)
  const strongThreshold = clamp(0.60 + adaptive.adaptiveThresholdBoost, 0.54, 0.70);
  const eloFavorsHome = eloDiff > 45;
  const eloFavorsAway = eloDiff < -45;
  const formFavorsHome = formDiff > 0.35;
  const formFavorsAway = formDiff < -0.35;
  const signalContradiction =
    (eloFavorsHome && formFavorsAway) || (eloFavorsAway && formFavorsHome);

  let decision: DecisionTier = 'LEAN';
  const skipReason = '';
  let explanation = '';

  if (topCandidate.prob >= strongThreshold && !signalContradiction) {
    decision = 'STRONG PICK';
    explanation = `${topCandidate.selection} leads at ${(topCandidate.prob * 100).toFixed(1)}% calibrated probability. Easiest outcome across all markets: ${easiestOutcome.selection} (${easiestOutcome.probability}%, Fair ${easiestOutcome.fairOdds}).`;
  } else if (signalContradiction && easiestOutcome.probability >= 65 && chosenEasy.market !== '1X2') {
    decision = easiestOutcome.probability >= 78 ? 'STRONG PICK' : 'LEAN';
    explanation = `1X2 signals are balanced (${homeFeat.expPoints5.toFixed(2)} vs ${awayFeat.expPoints5.toFixed(2)} PPG), so the Brain selects the safer easiest market: ${easiestOutcome.selection} at ${easiestOutcome.probability}% probability (${easiestOutcome.reason})`;
  } else if (easiestOutcome.probability >= 78) {
    decision = 'STRONG PICK';
    explanation = `${easiestOutcome.selection} clears high-safety probability at ${easiestOutcome.probability}% (Fair ${easiestOutcome.fairOdds}), alongside ${topCandidate.selection} (${(topCandidate.prob * 100).toFixed(1)}%).`;
  } else {
    decision = 'LEAN';
    explanation = `${topCandidate.selection} leads primary markets at ${(topCandidate.prob * 100).toFixed(1)}% calibrated probability, while the easiest high-safety market is ${easiestOutcome.selection} (${easiestOutcome.probability}%, Fair ${easiestOutcome.fairOdds}).`;
  }

  const decisionBadgeLabel = decision;

  const effectiveBest =
    signalContradiction && easiestOutcome.probability >= 65 && chosenEasy.market !== '1X2'
      ? chosenEasy
      : topCandidate;

  const selectedMarket = effectiveBest.market;
  const selectedSelection = effectiveBest.selection;
  const confidencePct = Number((effectiveBest.prob * 100).toFixed(1));

  const supportingMetrics = [
    { label: 'Model Elo Diff', value: `${eloDiff >= 0 ? '+' : ''}${Math.round(eloDiff)}` },
    { label: 'Poisson xG', value: `${lambdaHome.toFixed(2)} - ${lambdaAway.toFixed(2)}` },
    { label: 'Weighted Form (5g)', value: `${homeFeat.expPoints5.toFixed(2)} vs ${awayFeat.expPoints5.toFixed(2)} PPG` },
    { label: 'Sample Depth', value: `${homeFeat.sampleSize}g / ${awayFeat.sampleSize}g` },
    { label: 'Data Completeness', value: `${completenessScore}/100` },
    {
      label: 'Easiest Market',
      value: `${easiestOutcome.selection} (${easiestOutcome.probability}%)`,
    },
  ];

  // Log prediction to predictions_ledger BEFORE kickoff
  const existingLedger = await db
    .select()
    .from(predictionsLedger)
    .where(
      and(
        eq(predictionsLedger.matchId, deterministicMatchId),
        isNull(predictionsLedger.gradedAt),
      ),
    )
    .limit(1);

  const ledgerPayload = {
    matchId: deterministicMatchId,
    competition,
    homeTeamId: homeIdent.teamId,
    awayTeamId: awayIdent.teamId,
    homeName: homeIdent.canonicalName,
    awayName: awayIdent.canonicalName,
    kickoffUtc: kickoffDate,
    decision,
    selectedMarket,
    selectedSelection,
    skipReason,
    confidence: confidencePct,
    probHome,
    probDraw,
    probAway,
    probBttsYes,
    probOver25,
    eloDiff: Number(eloDiff.toFixed(1)),
    expectedGoalsHome: Number(lambdaHome.toFixed(2)),
    expectedGoalsAway: Number(lambdaAway.toFixed(2)),
    statsCompleteness: completenessScore,
    featuresJson: JSON.stringify({
      homeFeat,
      awayFeat,
      poisson,
      easiestOutcome,
      hasHistoricalBlock: historicalMemoryCtx.hasHistory,
    }),
    explanation,
    evidenceJson: JSON.stringify({
      supportingMetrics,
      easiestOutcome,
      calibrationMetrics: {
        walkForwardMatches: calibration.walkForwardMatches,
        walkForwardBrier: calibration.walkForwardBrier,
        walkForwardLogLoss: calibration.walkForwardLogLoss,
        leagueHistoricalAccuracy: adaptive.leagueAccuracy,
        leagueHistoricalSample: adaptive.leagueSample,
        adaptiveThresholdBoost: adaptive.adaptiveThresholdBoost,
      },
      topLeanMarket: effectiveBest.market,
      topLeanSelection: effectiveBest.selection,
      topLeanProb: confidencePct,
    }),
  };

  let ledgerId = 0;
  if (existingLedger[0]) {
    const updated = await db
      .update(predictionsLedger)
      .set(ledgerPayload)
      .where(eq(predictionsLedger.id, existingLedger[0].id))
      .returning({ id: predictionsLedger.id });
    ledgerId = updated[0]?.id ?? existingLedger[0].id;
  } else {
    const inserted = await db
      .insert(predictionsLedger)
      .values(ledgerPayload)
      .returning({ id: predictionsLedger.id });
    ledgerId = inserted[0]?.id ?? 0;
  }

  const fairOdds = {
    home: Number((100 / Math.max(1, probHome)).toFixed(2)),
    draw: Number((100 / Math.max(1, probDraw)).toFixed(2)),
    away: Number((100 / Math.max(1, probAway)).toFixed(2)),
    bttsYes: Number((100 / Math.max(1, probBttsYes)).toFixed(2)),
    over25: Number((100 / Math.max(1, probOver25)).toFixed(2)),
  };

  const kickoffDisplay = liveMatch?.isLive
    ? `LIVE ${liveMatch.elapsedMinute ?? liveMatch.status}' · ${liveMatch.score.home}-${liveMatch.score.away}`
    : formatZambiaDateTimeCAT(kickoffDate);

  const predictionCard = {
    competition,
    kickoff: kickoffDisplay,
    riskLevel: decision === 'STRONG PICK' ? 'Low' : decision === 'LEAN' ? 'Medium' : 'High',
    decision,
    decisionBadgeLabel,
    skipReason,
    calibratedMarkets: {
      bttsYes: probBttsYes,
      bttsNo: probBttsNo,
      over25: probOver25,
      under25: probUnder25,
      expectedGoalsHome: Number(lambdaHome.toFixed(2)),
      expectedGoalsAway: Number(lambdaAway.toFixed(2)),
      statsCompleteness: completenessScore,
    },
    supportingMetrics,
    homeTeam: {
      name: homeIdent.canonicalName,
      short: homeIdent.shortName,
      form: homeFeat.recentForm,
    },
    awayTeam: {
      name: awayIdent.canonicalName,
      short: awayIdent.shortName,
      form: awayFeat.recentForm,
    },
    probabilities: {
      home: Math.round(probHome),
      draw: Math.round(probDraw),
      away: Math.max(1, 100 - Math.round(probHome) - Math.round(probDraw)),
    },
    picks: {
      primary: {
        label: '1X2 Lean',
        value:
          probHome >= probAway && probHome >= probDraw
            ? `${homeIdent.canonicalName} Win`
            : probAway >= probHome && probAway >= probDraw
              ? `${awayIdent.canonicalName} Win`
              : 'Draw',
        confidence: `${Math.max(probHome, probDraw, probAway).toFixed(1)}%`,
      },
      btts: {
        label: 'BTTS',
        value: probBttsYes >= 50 ? 'Yes' : 'No',
        confidence: `${Math.max(probBttsYes, probBttsNo).toFixed(1)}%`,
      },
      goals: {
        label: 'Goals O/U 2.5',
        value: probOver25 >= 50 ? 'Over 2.5' : 'Under 2.5',
        confidence: `${Math.max(probOver25, probUnder25).toFixed(1)}%`,
      },
    },
    bestEvidencePick: {
      marketCategory: selectedMarket,
      selection: selectedSelection,
      confidence: `${confidencePct}%`,
      evidenceRationale: explanation,
    },
    easiestOutcome: {
      marketCategory: easiestOutcome.marketCategory,
      selection: easiestOutcome.selection,
      confidence: `${easiestOutcome.probability}%`,
      fairOdds: String(easiestOutcome.fairOdds),
      difficultyTier: easiestOutcome.difficultyTier,
      reason: easiestOutcome.reason,
    },
    easyAlternatives,
    intelligencePillars,
    allAnalyzedMarkets: diverseMarketCandidates.map((item) => ({
      category: item.market,
      selection: item.selection,
      confidence: `${(item.prob * 100).toFixed(1)}%`,
      verdict:
        item.selection === easiestOutcome.selection
          ? 'Easiest Outcome'
          : item.selection === effectiveBest.selection
            ? decision
            : item.prob >= 0.5
              ? 'Playable'
              : 'Lean',
    })),
    analysis: explanation,
    sources: sourceList,
  };

  return {
    matchId: deterministicMatchId,
    ledgerId,
    competition,
    kickoffUtc: kickoffDate.toISOString(),
    homeTeam: {
      teamId: homeIdent.teamId,
      name: homeIdent.canonicalName,
      short: homeIdent.shortName,
      elo: Math.round(homeFeat.elo),
      sampleSize: homeFeat.sampleSize,
      form: homeFeat.recentForm,
      restDays: homeFeat.restDays,
    },
    awayTeam: {
      teamId: awayIdent.teamId,
      name: awayIdent.canonicalName,
      short: awayIdent.shortName,
      elo: Math.round(awayFeat.elo),
      sampleSize: awayFeat.sampleSize,
      form: awayFeat.recentForm,
      restDays: awayFeat.restDays,
    },
    decision,
    decisionBadgeLabel,
    skipReason,
    selectedMarket,
    selectedSelection,
    confidence: confidencePct,
    probabilities: {
      home: probHome,
      draw: probDraw,
      away: probAway,
      bttsYes: probBttsYes,
      bttsNo: probBttsNo,
      over25: probOver25,
      under25: probUnder25,
    },
    fairOdds,
    expectedGoals: {
      home: Number(lambdaHome.toFixed(2)),
      away: Number(lambdaAway.toFixed(2)),
    },
    statsCompleteness: completenessScore,
    easiestOutcome,
    easyAlternatives,
    intelligencePillars,
    calibrationMetrics: {
      walkForwardMatches: calibration.walkForwardMatches,
      walkForwardBrier: calibration.walkForwardBrier,
      walkForwardLogLoss: calibration.walkForwardLogLoss,
      leagueHistoricalAccuracy: adaptive.leagueAccuracy,
      leagueHistoricalSample: adaptive.leagueSample,
      adaptiveThresholdBoost: adaptive.adaptiveThresholdBoost,
    },
    supportingMetrics,
    explanation,
    predictionCard,
  };
}

function evaluateSelectionHit(
  selectionText: string,
  homeName: string,
  awayName: string,
  homeGoals: number,
  awayGoals: number,
): boolean {
  const s = selectionText.toLowerCase();
  const h = homeName.toLowerCase();
  const a = awayName.toLowerCase();

  if (s.includes('btts: yes')) return homeGoals > 0 && awayGoals > 0;
  if (s.includes('btts: no')) return homeGoals === 0 || awayGoals === 0;
  if (s.includes('over 2.5')) return homeGoals + awayGoals >= 3;
  if (s.includes('under 2.5')) return homeGoals + awayGoals <= 2;
  if (s.includes('(1x)') || s.includes('or draw (1x)')) return homeGoals >= awayGoals;
  if (s.includes('(x2)') || s.includes('or draw (x2)')) return awayGoals >= homeGoals;
  if (s.includes('draw')) return homeGoals === awayGoals;
  if (s.includes(h) && s.includes('win')) return homeGoals > awayGoals;
  if (s.includes(a) && s.includes('win')) return awayGoals > homeGoals;
  return homeGoals > awayGoals;
}

/**
 * Post-Match Grader: compares completed matches against ungraded predictions_ledger rows,
 * sets `wasCorrect`, `brierScore`, and `avoidedLoss` (for NO PICK rows).
 */
export async function gradeFinishedPredictions(): Promise<{
  newlyGraded: number;
  gradedIds: number[];
}> {
  const ungraded = await db
    .select()
    .from(predictionsLedger)
    .where(isNull(predictionsLedger.gradedAt))
    .limit(100);

  if (ungraded.length === 0) {
    return { newlyGraded: 0, gradedIds: [] };
  }

  const gradedIds: number[] = [];

  for (const row of ungraded) {
    const [matched] = await db
      .select()
      .from(matches)
      .where(and(eq(matches.matchId, row.matchId), eq(matches.status, 'FINISHED')))
      .limit(1);

    if (!matched || matched.homeGoals === null || matched.awayGoals === null) {
      continue;
    }

    const hg = matched.homeGoals;
    const ag = matched.awayGoals;
    const outcomeCode = hg > ag ? 'H' : hg === ag ? 'D' : 'A';
    const actualOutcome = `${hg} - ${ag} (${outcomeCode})`;

    const pH = row.probHome / 100;
    const pD = row.probDraw / 100;
    const pA = row.probAway / 100;
    const yH = outcomeCode === 'H' ? 1 : 0;
    const yD = outcomeCode === 'D' ? 1 : 0;
    const yA = outcomeCode === 'A' ? 1 : 0;
    const brierScore = Number(
      ((Math.pow(pH - yH, 2) + Math.pow(pD - yD, 2) + Math.pow(pA - yA, 2)) / 3).toFixed(4),
    );

    let wasCorrect: boolean | null = null;
    let avoidedLoss: boolean | null = null;

    if (row.decision === 'NO PICK') {
      const leanHit = evaluateSelectionHit(row.selectedSelection, row.homeName, row.awayName, hg, ag);
      avoidedLoss = !leanHit;
      wasCorrect = avoidedLoss;
    } else {
      wasCorrect = evaluateSelectionHit(row.selectedSelection, row.homeName, row.awayName, hg, ag);
    }

    await db
      .update(predictionsLedger)
      .set({
        actualOutcome,
        wasCorrect,
        brierScore,
        avoidedLoss,
        gradedAt: new Date(),
      })
      .where(eq(predictionsLedger.id, row.id));

    gradedIds.push(row.id);
  }

  return { newlyGraded: gradedIds.length, gradedIds };
}

export async function getLedgerDashboardSummary() {
  const rows = await db
    .select()
    .from(predictionsLedger)
    .orderBy(desc(predictionsLedger.createdAt))
    .limit(150);

  const actionable = rows.filter((r) => r.decision !== 'NO PICK');
  const gradedActionable = actionable.filter((r) => r.wasCorrect !== null);
  const noPicks = rows.filter((r) => r.decision === 'NO PICK');
  const gradedNoPicks = noPicks.filter((r) => r.avoidedLoss !== null);

  const calcTierStats = (tier: DecisionTier) => {
    const tierRows = rows.filter((r) => r.decision === tier);
    const graded = tierRows.filter((r) =>
      tier === 'NO PICK' ? r.avoidedLoss !== null : r.wasCorrect !== null,
    );
    const hits = graded.filter((r) =>
      tier === 'NO PICK' ? r.avoidedLoss === true : r.wasCorrect === true,
    ).length;
    const briers = graded.filter((r) => typeof r.brierScore === 'number').map((r) => r.brierScore as number);
    return {
      tier,
      total: tierRows.length,
      graded: graded.length,
      hits,
      hitRate: graded.length > 0 ? Number(((hits / graded.length) * 100).toFixed(1)) : null,
      meanBrier:
        briers.length > 0
          ? Number((briers.reduce((a, b) => a + b, 0) / briers.length).toFixed(4))
          : null,
    };
  };

  const leagueMap = new Map<
    string,
    { total: number; graded: number; hits: number; skipped: number; briers: number[] }
  >();
  for (const r of rows) {
    const entry = leagueMap.get(r.competition) ?? {
      total: 0,
      graded: 0,
      hits: 0,
      skipped: 0,
      briers: [],
    };
    entry.total += 1;
    if (r.decision === 'NO PICK') {
      entry.skipped += 1;
    } else if (r.wasCorrect !== null) {
      entry.graded += 1;
      if (r.wasCorrect) entry.hits += 1;
      if (typeof r.brierScore === 'number') entry.briers.push(r.brierScore);
    }
    leagueMap.set(r.competition, entry);
  }

  const byLeague = Array.from(leagueMap.entries()).map(([league, s]) => ({
    league,
    total: s.total,
    graded: s.graded,
    hits: s.hits,
    skipped: s.skipped,
    hitRate: s.graded > 0 ? Number(((s.hits / s.graded) * 100).toFixed(1)) : null,
    meanBrier:
      s.briers.length > 0
        ? Number((s.briers.reduce((a, b) => a + b, 0) / s.briers.length).toFixed(4))
        : null,
  }));

  const actionableHits = gradedActionable.filter((r) => r.wasCorrect === true).length;
  const allBriers = gradedActionable
    .filter((r) => typeof r.brierScore === 'number')
    .map((r) => r.brierScore as number);

  return {
    summary: {
      totalLogged: rows.length,
      actionableLogged: actionable.length,
      gradedActionable: gradedActionable.length,
      overallHitRate:
        gradedActionable.length > 0
          ? Number(((actionableHits / gradedActionable.length) * 100).toFixed(1))
          : null,
      meanBrierScore:
        allBriers.length > 0
          ? Number((allBriers.reduce((a, b) => a + b, 0) / allBriers.length).toFixed(4))
          : null,
      noPickCount: noPicks.length,
      avoidedLossesCount: gradedNoPicks.filter((r) => r.avoidedLoss === true).length,
    },
    byTier: [calcTierStats('STRONG PICK'), calcTierStats('LEAN'), calcTierStats('NO PICK')],
    byLeague,
    rows: rows.map((r) => ({
      id: r.id,
      matchId: r.matchId,
      competition: r.competition,
      homeName: r.homeName,
      awayName: r.awayName,
      kickoffUtc: r.kickoffUtc.toISOString(),
      decision: r.decision,
      selectedMarket: r.selectedMarket,
      selectedSelection: r.selectedSelection,
      skipReason: r.skipReason,
      confidence: r.confidence,
      probHome: r.probHome,
      probDraw: r.probDraw,
      probAway: r.probAway,
      probBttsYes: r.probBttsYes,
      probOver25: r.probOver25,
      eloDiff: r.eloDiff,
      expectedGoalsHome: r.expectedGoalsHome,
      expectedGoalsAway: r.expectedGoalsAway,
      statsCompleteness: r.statsCompleteness,
      explanation: r.explanation,
      actualOutcome: r.actualOutcome,
      wasCorrect: r.wasCorrect,
      brierScore: r.brierScore,
      avoidedLoss: r.avoidedLoss,
      gradedAt: r.gradedAt ? r.gradedAt.toISOString() : null,
      createdAt: r.createdAt ? r.createdAt.toISOString() : null,
    })),
  };
}
