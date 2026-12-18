import { randomUUID } from 'node:crypto';
import { Type } from '@google/genai';
import type {
  AccuracyTrendPoint,
  AgentSimulationSummary,
  BayesianSignal,
  BayesianUpdateTrace,
  BrainSubmodule,
  CalibrationBin,
  DataQualityReport,
  ForecastDriftReport,
  ForecastingModelId,
  ForecastRecord,
  HistoricalAccuracyTrend,
  LogisticClassificationResult,
  MatchupExamFactor,
  MatchupMarketOption,
  MatchupSafetyAnalysis,
  ModelBenchmarkMetrics,
  ModelComparisonReport,
  MonteCarloSummary,
  OracleCalibrationStats,
  PredictionOutput,
  SafetyFactorContribution,
  SeasonalityReport,
  SensitivityDriver,
  StatisticalHypothesisTest,
  StressTestScenario,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  TimeSeriesAnomaly,
  TimeSeriesHorizonPoint,
  TimeSeriesTrend,
} from '../types.ts';
import { InMemoryForecastStore, type ForecastStore } from '../stores/jsonStores.ts';

const PREDICTION_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    scenarios: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          outcome: { type: Type.STRING, description: 'Expected downstream outcome.' },
          probability: { type: Type.NUMBER, description: 'Probability from 0.0 to 1.0.' },
          impact: { type: Type.STRING, description: 'Must be one of: low, medium, high.' },
          leadingIndicator: {
            type: Type.STRING,
            description: 'Early observable metric or signal indicating this scenario is unfolding.',
          },
          mitigation: { type: Type.STRING, description: 'Concrete safeguard or mitigation.' },
        },
        required: ['outcome', 'probability', 'impact', 'leadingIndicator', 'mitigation'],
      },
    },
    risks: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Primary failure modes or unintended side effects.',
    },
    recommendedNextStep: {
      type: Type.STRING,
      description: 'Single highest-leverage next step for the host application.',
    },
    overallConfidence: {
      type: Type.NUMBER,
      description: 'Overall forecast confidence from 0.0 to 1.0.',
    },
  },
  required: ['scenarios', 'risks', 'recommendedNextStep', 'overallConfidence'],
};

const MATCHUP_PREDICTION_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    ...(PREDICTION_SCHEMA.properties as Record<string, unknown>),
    matchupAnalysis: {
      type: Type.OBJECT,
      properties: {
        matchupTitle: { type: Type.STRING },
        sportOrGame: { type: Type.STRING },
        checklist: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              factor: { type: Type.STRING },
              status: {
                type: Type.STRING,
                description: 'Must be one of: favorable, neutral, caution, missing_live_data.',
              },
              finding: { type: Type.STRING },
            },
            required: ['factor', 'status', 'finding'],
          },
        },
        marketOptions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              market: { type: Type.STRING },
              selection: { type: Type.STRING },
              decimalOdds: { type: Type.NUMBER },
              openingDecimalOdds: { type: Type.NUMBER },
              oddsMovement: {
                type: Type.STRING,
                description: 'Must be one of: shortening, drifting, stable.',
              },
              historicalWinRate: { type: Type.NUMBER },
              estimatedProbability: { type: Type.NUMBER },
              downsideRiskNote: { type: Type.STRING },
              keyRiskFactors: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['market', 'selection', 'estimatedProbability', 'downsideRiskNote'],
          },
        },
        missingLiveDataWarnings: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
      },
      required: ['matchupTitle', 'sportOrGame', 'checklist', 'marketOptions'],
    },
  },
  required: ['scenarios', 'risks', 'recommendedNextStep', 'overallConfidence', 'matchupAnalysis'],
};

export function evaluateFootballPredictionEvidence(input: unknown): {
  allowed: boolean;
  match: Record<string, unknown>;
  missingInputs: string[];
  marketOddsAvailable: boolean;
} {
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const evidence = record.evidence && typeof record.evidence === 'object' && !Array.isArray(record.evidence)
    ? record.evidence as Record<string, unknown>
    : {};
  const fixture = evidence.fixture && typeof evidence.fixture === 'object' && !Array.isArray(evidence.fixture)
    ? evidence.fixture as Record<string, unknown>
    : {};
  const match = record.match && typeof record.match === 'object' && !Array.isArray(record.match)
    ? record.match as Record<string, unknown>
    : {};
  const teamSamples = evidence.teamSamples && typeof evidence.teamSamples === 'object' && !Array.isArray(evidence.teamSamples)
    ? evidence.teamSamples as Record<string, unknown>
    : {};
  const homeSamples = Number(teamSamples.home ?? (evidence.home as Record<string, unknown> | undefined)?.matchesPlayed) || 0;
  const awaySamples = Number(teamSamples.away ?? (evidence.away as Record<string, unknown> | undefined)?.matchesPlayed) || 0;
  const kickoffMs = Date.parse(String(fixture.kickoffTime || ''));
  const homeTeam = String(match.homeTeam || fixture.homeTeam || '').trim();
  const awayTeam = String(match.awayTeam || fixture.awayTeam || '').trim();
  const fixtureTeamsMatch = Boolean(
    homeTeam && awayTeam &&
    String(fixture.homeTeam || '').trim().toLowerCase() === homeTeam.toLowerCase() &&
    String(fixture.awayTeam || '').trim().toLowerCase() === awayTeam.toLowerCase()
  );
  const fixtureVerified = Boolean(
    record.predictionAvailable === true &&
    fixture.id &&
    Number.isFinite(kickoffMs) &&
    kickoffMs > Date.now() &&
    fixtureTeamsMatch
  );
  const historyVerified = homeSamples >= 5 && awaySamples >= 5;
  const missingInputs = Array.isArray(record.missingInputs)
    ? record.missingInputs.filter((value): value is string => typeof value === 'string').slice(0, 12)
    : [];
  if (!fixtureVerified && missingInputs.length === 0) {
    missingInputs.push('No verified future fixture with confirmed teams and kickoff time. No match prediction is issued.');
  }
  if (!historyVerified && !missingInputs.some(value => value.includes('five completed matches'))) {
    missingInputs.push('Insufficient verified recent team history (at least five completed matches per team required). No match prediction is issued.');
  }
  return {
    allowed: fixtureVerified && historyVerified,
    match,
    missingInputs,
    marketOddsAvailable: Boolean(evidence.marketOdds),
  };
}

const IMPACT_WEIGHT: Record<'low' | 'medium' | 'high', number> = {
  low: 0.25,
  medium: 0.55,
  high: 1.0,
};

/**
 * Exact Bayesian probability update given prior P(H), likelihood P(E|H), and P(E|~H).
 */
export function bayesianUpdate(
  prior: number,
  likelihoodGivenHypothesis: number,
  likelihoodGivenFalse: number
): number {
  const pH = Math.min(0.9999, Math.max(0.0001, prior));
  const pEH = Math.min(0.9999, Math.max(0.0001, likelihoodGivenHypothesis));
  const pEnotH = Math.min(0.9999, Math.max(0.0001, likelihoodGivenFalse));
  const marginal = pEH * pH + pEnotH * (1 - pH);
  return marginal === 0 ? pH : Number(((pEH * pH) / marginal).toFixed(4));
}

/**
 * Sequential Bayesian log-odds updating across multiple independent evidence signals.
 */
export function bayesianSequentialUpdate(
  prior: number,
  signals: BayesianSignal[]
): BayesianUpdateTrace {
  const startPrior = Math.min(0.9999, Math.max(0.0001, prior));
  let current = startPrior;
  let lrProduct = 1;
  const steps: BayesianUpdateTrace['steps'] = [];

  for (const sig of signals) {
    const pT = Math.min(0.9999, Math.max(0.0001, sig.likelihoodGivenTrue));
    const pF = Math.min(0.9999, Math.max(0.0001, sig.likelihoodGivenFalse));
    const lr = pT / pF;
    lrProduct *= lr;
    const next = bayesianUpdate(current, pT, pF);
    steps.push({
      label: sig.label,
      priorBefore: Number(current.toFixed(4)),
      posteriorAfter: next,
      likelihoodRatio: Number(lr.toFixed(4)),
    });
    current = next;
  }

  const logit = (p: number) => Math.log(p / (1 - p));
  const logOddsDelta = logit(Math.min(0.9999, Math.max(0.0001, current))) - logit(startPrior);

  return {
    prior: Number(startPrior.toFixed(4)),
    posterior: Number(current.toFixed(4)),
    likelihoodRatioProduct: Number(lrProduct.toFixed(4)),
    logOddsDelta: Number(logOddsDelta.toFixed(4)),
    steps,
  };
}

/**
 * Applies smooth temperature shrinkage calibration when historical forecast calibration
 * shows systematic overconfidence or elevated Brier error.
 */
export function calibrateProbability(
  rawProbability: number,
  stats: OracleCalibrationStats
): number {
  const clamped = Math.min(0.995, Math.max(0.005, rawProbability));
  if (stats.resolvedCount < 3) {
    return Number(clamped.toFixed(4));
  }

  let temperature = 1.0;
  if (stats.calibrationBias === 'overconfident' || stats.calibrationStatus === 'needs_recalibration') {
    temperature = 0.8;
  } else if (stats.calibrationBias === 'underconfident') {
    temperature = 1.12;
  }

  const logOdds = Math.log(clamped / (1 - clamped));
  const calibrated = 1 / (1 + Math.exp(-(logOdds * temperature)));
  return Number(Math.min(0.995, Math.max(0.005, calibrated)).toFixed(4));
}

/**
 * Deterministic seeded PRNG (Mulberry32) so Monte Carlo simulations are reproducible.
 */
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-9, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Marsaglia & Tsang Gamma(shape, 1) sampler for exact Beta uncertainty modeling.
 */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-9, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    const z = sampleStandardNormal(rng);
    const v = Math.pow(1 + c * z, 3);
    if (v <= 0) continue;
    const u = Math.max(1e-9, rng());
    if (u < 1 - 0.0331 * Math.pow(z, 4)) return d * v;
    if (Math.log(u) < 0.5 * z * z + d * (1 - v + Math.log(v))) return d * v;
  }
}

function sampleBeta(mean: number, concentration: number, rng: () => number): number {
  const p = Math.min(0.995, Math.max(0.005, mean));
  const alpha = Math.max(0.3, p * concentration);
  const beta = Math.max(0.3, (1 - p) * concentration);
  const g1 = sampleGamma(alpha, rng);
  const g2 = sampleGamma(beta, rng);
  const denom = g1 + g2;
  return denom <= 0 ? p : g1 / denom;
}

function pearsonCorrelation(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumY += ys[i];
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const denom = Math.sqrt(denX * denY);
  return denom <= 1e-12 ? 0 : num / denom;
}

/**
 * Runs Beta-perturbed Monte Carlo simulation over scenarios to compute full tail-risk
 * percentiles (P10..P99), VaR 95%, Conditional VaR 95% (Expected Shortfall),
 * 95% confidence interval, and variance-based sensitivity drivers.
 */
export function runMonteCarloSimulation(
  scenarios: PredictionOutput['scenarios'],
  trials = 3000,
  seed = 1337
): MonteCarloSummary {
  if (scenarios.length === 0) {
    return {
      trials: 0,
      meanRiskExposure: 0,
      stdDev: 0,
      p10: 0,
      p25: 0,
      p50: 0,
      p75: 0,
      p90: 0,
      p95: 0,
      p99: 0,
      valueAtRisk95: 0,
      conditionalVaR95: 0,
      confidenceInterval95: [0, 0],
      sensitivityDrivers: [],
    };
  }

  const rng = createRng(seed);
  const outcomes: number[] = [];
  const scenarioSeries: number[][] = scenarios.map(() => []);

  for (let i = 0; i < trials; i++) {
    let exposure = 0;
    for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
      const sc = scenarios[sIdx];
      // Beta-distributed parameter uncertainty (kappa=18 effective observations)
      const pSample = sampleBeta(sc.probability, 18, rng);
      let contribution = 0;
      if (rng() < pSample) {
        // Lognormal-style severity multiplier around impact weight
        const severityFactor = Math.exp(sampleStandardNormal(rng) * 0.14);
        contribution = IMPACT_WEIGHT[sc.impact] * Math.min(1.5, Math.max(0.65, severityFactor));
        exposure += contribution;
      }
      scenarioSeries[sIdx].push(contribution);
    }
    const normalized = Math.min(1, exposure / Math.max(1, scenarios.length));
    outcomes.push(normalized);
  }

  // Sensitivity drivers computed on original trial ordering before sorting
  const rawDrivers = scenarios.map((sc, idx) => {
    const r = pearsonCorrelation(scenarioSeries[idx], outcomes);
    const r2 = r * r;
    return {
      outcome: sc.outcome,
      correlation: Number(r.toFixed(4)),
      rawShare: r2,
    };
  });
  const totalShare = rawDrivers.reduce((acc, d) => acc + d.rawShare, 0) || 1;
  const sensitivityDrivers: SensitivityDriver[] = rawDrivers
    .map((d) => ({
      outcome: d.outcome,
      correlation: d.correlation,
      varianceContribution: Number((d.rawShare / totalShare).toFixed(4)),
    }))
    .sort((a, b) => b.varianceContribution - a.varianceContribution)
    .slice(0, 5);

  const sorted = [...outcomes].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
  const variance =
    sorted.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / sorted.length;
  const stdDev = Math.sqrt(variance);
  const stdErr = stdDev / Math.sqrt(sorted.length);

  const quantile = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const var95 = quantile(0.95);
  const tailStart = Math.max(0, Math.floor(0.95 * sorted.length));
  const tailSlice = sorted.slice(tailStart);
  const cvar95 =
    tailSlice.length > 0
      ? tailSlice.reduce((acc, v) => acc + v, 0) / tailSlice.length
      : var95;

  return {
    trials,
    meanRiskExposure: Number(mean.toFixed(4)),
    stdDev: Number(stdDev.toFixed(4)),
    p10: Number(quantile(0.1).toFixed(4)),
    p25: Number(quantile(0.25).toFixed(4)),
    p50: Number(quantile(0.5).toFixed(4)),
    p75: Number(quantile(0.75).toFixed(4)),
    p90: Number(quantile(0.9).toFixed(4)),
    p95: Number(var95.toFixed(4)),
    p99: Number(quantile(0.99).toFixed(4)),
    valueAtRisk95: Number(var95.toFixed(4)),
    conditionalVaR95: Number(cvar95.toFixed(4)),
    confidenceInterval95: [
      Number(Math.max(0, mean - 1.96 * stdErr).toFixed(4)),
      Number(Math.min(1, mean + 1.96 * stdErr).toFixed(4)),
    ],
    sensitivityDrivers,
  };
}

/**
 * Ensemble Time-Series Forecaster combining:
 * 1. Ordinary Least Squares (OLS) linear trend & R^2 goodness of fit
 * 2. Holt Double Exponential Smoothing (level + trend)
 * 3. Multi-horizon step forecasts (t+1, t+2, t+3, t+5) with expanding 95% intervals
 * 4. Z-score anomaly detection & momentum acceleration detection
 */
export function analyzeTimeSeries(series: number[]): TimeSeriesTrend | undefined {
  if (!Array.isArray(series) || series.length < 3) return undefined;
  const clean = series.filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (clean.length < 3) return undefined;

  const n = clean.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += clean[i];
    sumXY += i * clean[i];
    sumX2 += i * i;
  }

  const meanY = sumY / n;
  const denom = n * sumX2 - sumX * sumX;
  const slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;

  const residuals = clean.map((y, i) => y - (slope * i + intercept));
  const ssRes = residuals.reduce((acc, r) => acc + r * r, 0);
  const ssTot = clean.reduce((acc, y) => acc + Math.pow(y - meanY, 2), 0);
  const rSquared = ssTot <= 1e-12 ? 1 : Math.max(0, Math.min(1, 1 - ssRes / ssTot));
  const residualVar = ssRes / Math.max(1, n - 2);
  const volatility = Math.sqrt(residualVar);

  // Holt Double Exponential Smoothing
  const alpha = 0.45;
  const beta = 0.25;
  let level = clean[0];
  let holtTrend = clean[1] - clean[0];
  for (let i = 1; i < n; i++) {
    const prevLevel = level;
    level = alpha * clean[i] + (1 - alpha) * (level + holtTrend);
    holtTrend = beta * (level - prevLevel) + (1 - beta) * holtTrend;
  }

  // Blend Holt & OLS weighted by R^2 stability
  const olsWeight = Math.min(0.7, Math.max(0.3, rSquared));
  const holtWeight = 1 - olsWeight;

  const horizons = [1, 2, 3, 5];
  const horizonForecasts: TimeSeriesHorizonPoint[] = horizons.map((step) => {
    const olsEst = slope * (n - 1 + step) + intercept;
    const holtEst = level + step * holtTrend;
    const estimate = olsWeight * olsEst + holtWeight * holtEst;
    const spread = 1.96 * volatility * Math.sqrt(step);
    return {
      step,
      estimate: Number(estimate.toFixed(4)),
      holtEstimate: Number(holtEst.toFixed(4)),
      olsEstimate: Number(olsEst.toFixed(4)),
      interval95: [
        Number((estimate - spread).toFixed(4)),
        Number((estimate + spread).toFixed(4)),
      ],
    };
  });

  // Z-score anomaly detection on OLS residuals (or raw deviations if variance=0)
  const anomalies: TimeSeriesAnomaly[] = [];
  if (volatility > 1e-9) {
    for (let i = 0; i < n; i++) {
      const z = residuals[i] / volatility;
      if (Math.abs(z) >= 2.0) {
        anomalies.push({
          index: i,
          value: Number(clean[i].toFixed(4)),
          zScore: Number(z.toFixed(2)),
          direction: z > 0 ? 'spike_high' : 'drop_low',
        });
      }
    }
  }

  // Momentum acceleration detection comparing recent vs earlier velocity
  let momentum: TimeSeriesTrend['momentum'] = 'steady';
  if (n >= 4) {
    const mid = Math.floor(n / 2);
    const earlySlope = (clean[mid] - clean[0]) / Math.max(1, mid);
    const lateSlope = (clean[n - 1] - clean[mid]) / Math.max(1, n - 1 - mid);
    const delta = Math.abs(lateSlope) - Math.abs(earlySlope);
    const thresh = Math.max(0.05 * Math.abs(meanY), 0.1);
    if (delta > thresh) momentum = 'accelerating';
    else if (delta < -thresh) momentum = 'decelerating';
  }

  const nextHorizon = horizonForecasts[0];
  const direction: TimeSeriesTrend['direction'] =
    slope > 0.02 * Math.max(1, Math.abs(meanY))
      ? 'upward'
      : slope < -0.02 * Math.max(1, Math.abs(meanY))
        ? 'downward'
        : 'stable';

  return {
    observations: n,
    slope: Number(slope.toFixed(4)),
    rSquared: Number(rSquared.toFixed(4)),
    direction,
    momentum,
    volatility: Number(volatility.toFixed(4)),
    nextEstimate: nextHorizon.estimate,
    interval95: nextHorizon.interval95,
    horizonForecasts,
    anomalies,
  };
}

/**
 * Analyzes long-term forecast accuracy patterns across resolved historical records
 * using Brier accuracy (1 - brierScore), trailing rolling average, cumulative baseline,
 * OLS linear regression trend, Holt+OLS projection, and Z-score anomaly detection.
 */
export function analyzeHistoricalAccuracyTrend(
  forecasts: ForecastRecord[],
  rollingWindowSize = 3
): HistoricalAccuracyTrend {
  const resolved = forecasts
    .map((f, originalIdx) => ({ f, originalIdx }))
    .filter(
      ({ f }) => f.resolved && typeof f.brierScore === 'number' && Number.isFinite(f.brierScore)
    );

  // Order chronologically ascending; tie-break by reverse original index since forecasts are unshifted
  resolved.sort((a, b) => {
    const ta = new Date(a.f.resolvedAt ?? a.f.createdAt).getTime();
    const tb = new Date(b.f.resolvedAt ?? b.f.createdAt).getTime();
    if (ta !== tb) return ta - tb;
    return b.originalIdx - a.originalIdx;
  });

  if (resolved.length === 0) {
    return {
      observations: 0,
      trajectory: 'insufficient_data',
      momentum: 'steady',
      slopePerForecast: 0,
      rSquared: 0,
      rollingWindowSize,
      latestAccuracy: null,
      latestRollingAccuracy: null,
      cumulativeAccuracy: null,
      projectedNextAccuracy: null,
      projectedInterval95: null,
      anomalyCount: 0,
      points: [],
    };
  }

  const accuracySeries = resolved.map(({ f }) =>
    Number(Math.min(1, Math.max(0, 1 - (f.brierScore ?? 0))).toFixed(4))
  );

  const n = accuracySeries.length;
  const ts = n >= 3 ? analyzeTimeSeries(accuracySeries) : undefined;
  const meanX = (n - 1) / 2;
  const meanY = accuracySeries.reduce((acc, v) => acc + v, 0) / n;
  const intercept = ts ? meanY - ts.slope * meanX : meanY;
  const anomalyMap = new Map<number, TimeSeriesAnomaly>();
  if (ts) {
    for (const a of ts.anomalies) {
      anomalyMap.set(a.index, a);
    }
  }

  let runningSum = 0;
  const points: AccuracyTrendPoint[] = resolved.map(({ f }, idx) => {
    const acc = accuracySeries[idx];
    runningSum += acc;
    const winStart = Math.max(0, idx - rollingWindowSize + 1);
    const winSlice = accuracySeries.slice(winStart, idx + 1);
    const rolling = winSlice.reduce((s, v) => s + v, 0) / winSlice.length;
    const anomaly = anomalyMap.get(idx);
    const olsVal = ts ? Math.min(1, Math.max(0, ts.slope * idx + intercept)) : undefined;

    return {
      index: idx + 1,
      forecastId: f.id,
      statement: f.statement,
      timestamp: f.resolvedAt ?? f.createdAt,
      brierScore: Number((f.brierScore ?? 0).toFixed(4)),
      accuracyScore: acc,
      rollingAccuracy: Number(rolling.toFixed(4)),
      cumulativeAccuracy: Number((runningSum / (idx + 1)).toFixed(4)),
      olsFittedAccuracy: olsVal !== undefined ? Number(olsVal.toFixed(4)) : undefined,
      isAnomaly: anomaly ? true : undefined,
      zScore: anomaly?.zScore,
    };
  });

  const latest = points[points.length - 1];
  const trajectory: HistoricalAccuracyTrend['trajectory'] = !ts
    ? 'insufficient_data'
    : ts.direction === 'upward'
      ? 'improving'
      : ts.direction === 'downward'
        ? 'degrading'
        : 'stable';

  const clamp01 = (v: number) => Number(Math.min(1, Math.max(0, v)).toFixed(4));

  return {
    observations: n,
    trajectory,
    momentum: ts?.momentum ?? 'steady',
    slopePerForecast: ts?.slope ?? 0,
    rSquared: ts?.rSquared ?? 0,
    rollingWindowSize,
    latestAccuracy: latest.accuracyScore,
    latestRollingAccuracy: latest.rollingAccuracy,
    cumulativeAccuracy: latest.cumulativeAccuracy,
    projectedNextAccuracy: ts ? clamp01(ts.nextEstimate) : null,
    projectedInterval95: ts ? [clamp01(ts.interval95[0]), clamp01(ts.interval95[1])] : null,
    anomalyCount: ts?.anomalies.length ?? 0,
    points,
  };
}

function fitOlsForecasts(prefix: number[], steps: number[]): { preds: number[]; rSquared: number; residualStd: number } {
  const n = prefix.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += prefix[i];
    sumXY += i * prefix[i];
    sumX2 += i * i;
  }
  const meanY = sumY / n;
  const denom = n * sumX2 - sumX * sumX;
  const slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  const ssRes = prefix.reduce((acc, y, i) => acc + Math.pow(y - (slope * i + intercept), 2), 0);
  const ssTot = prefix.reduce((acc, y) => acc + Math.pow(y - meanY, 2), 0);
  const rSquared = ssTot <= 1e-12 ? 1 : Math.max(0, Math.min(1, 1 - ssRes / ssTot));
  const residualStd = Math.sqrt(ssRes / Math.max(1, n - 2));
  return {
    preds: steps.map((s) => slope * (n - 1 + s) + intercept),
    rSquared,
    residualStd,
  };
}

function fitHoltForecasts(prefix: number[], steps: number[], alpha = 0.45, beta = 0.25): number[] {
  const n = prefix.length;
  let level = prefix[0];
  let trend = n > 1 ? prefix[1] - prefix[0] : 0;
  for (let i = 1; i < n; i++) {
    const prev = level;
    level = alpha * prefix[i] + (1 - alpha) * (level + trend);
    trend = beta * (level - prev) + (1 - beta) * trend;
  }
  return steps.map((s) => level + s * trend);
}

/**
 * Runs a true rolling walk-forward backtest comparing five quantitative forecasting models
 * against the exact same numeric dataset, plus optional calibration baseline comparison.
 */
export function compareForecastingModels(
  series: number[],
  forecasts: ForecastRecord[] = []
): ModelComparisonReport {
  const clean = series.filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (clean.length < 4) {
    throw new Error('At least 4 numeric observations are required to run walk-forward model comparison.');
  }

  const n = clean.length;
  const startIdx = Math.min(n - 1, Math.max(2, Math.floor(n / 3)));

  const modelSpecs: Array<{
    modelId: ForecastingModelId;
    modelName: string;
    family: string;
    predict: (prefix: number[], steps: number[]) => number[];
  }> = [
    {
      modelId: 'genesis_ensemble',
      modelName: 'GENESIS Hybrid Ensemble',
      family: 'R²-weighted OLS + Holt',
      predict: (prefix, steps) => {
        const ols = fitOlsForecasts(prefix, steps);
        const holt = fitHoltForecasts(prefix, steps);
        const wOls = Math.min(0.7, Math.max(0.3, ols.rSquared));
        return steps.map((_, idx) => wOls * ols.preds[idx] + (1 - wOls) * holt[idx]);
      },
    },
    {
      modelId: 'holt_smoothing',
      modelName: 'Holt Double Exponential',
      family: 'Adaptive level + trend',
      predict: (prefix, steps) => fitHoltForecasts(prefix, steps),
    },
    {
      modelId: 'ols_linear',
      modelName: 'OLS Linear Regression',
      family: 'Global parametric trend',
      predict: (prefix, steps) => fitOlsForecasts(prefix, steps).preds,
    },
    {
      modelId: 'moving_average_3',
      modelName: '3-Point Moving Average',
      family: 'Short-window smoother',
      predict: (prefix, steps) => {
        const win = prefix.slice(-3);
        const avg = win.reduce((s, v) => s + v, 0) / win.length;
        return steps.map(() => avg);
      },
    },
    {
      modelId: 'naive_persistence',
      modelName: 'Naive Persistence',
      family: 'Random walk baseline',
      predict: (prefix, steps) => {
        const last = prefix[prefix.length - 1];
        return steps.map(() => last);
      },
    },
  ];

  const horizons = [1, 2, 3, 5];

  const evaluated: ModelBenchmarkMetrics[] = modelSpecs.map((spec) => {
    const t0 = performance.now();
    const predictions: ModelBenchmarkMetrics['predictions'] = [];
    let absErrSum = 0;
    let sqErrSum = 0;
    let apeSum = 0;
    let dirCorrect = 0;

    for (let t = startIdx; t < n; t++) {
      const prefix = clean.slice(0, t);
      const predicted = spec.predict(prefix, [1])[0];
      const actual = clean[t];
      const err = actual - predicted;
      const absErr = Math.abs(err);
      absErrSum += absErr;
      sqErrSum += err * err;
      apeSum += absErr / Math.max(Math.abs(actual), 1e-6);

      const prevActual = clean[t - 1];
      const predDelta = predicted - prevActual;
      const actualDelta = actual - prevActual;
      if (
        (predDelta >= 0 && actualDelta >= 0) ||
        (predDelta < 0 && actualDelta < 0)
      ) {
        dirCorrect += 1;
      }

      predictions.push({
        index: t,
        actual: Number(actual.toFixed(4)),
        predicted: Number(predicted.toFixed(4)),
        absError: Number(absErr.toFixed(4)),
      });
    }

    const evalCount = Math.max(1, predictions.length);
    const rmse = Math.sqrt(sqErrSum / evalCount);
    const mae = absErrSum / evalCount;
    const mapePct = (apeSum / evalCount) * 100;
    const directionalAccuracyPct = (dirCorrect / evalCount) * 100;

    // 95% empirical error interval coverage across walk-forward points
    const bandWidth = Math.max(1e-6, 1.96 * rmse);
    const covered = predictions.filter((p) => p.absError <= bandWidth).length;
    const interval95CoveragePct = (covered / evalCount) * 100;

    const fullHorizons = spec.predict(clean, horizons);
    const elapsedMs = Math.max(0.01, performance.now() - t0);

    return {
      modelId: spec.modelId,
      modelName: spec.modelName,
      family: spec.family,
      mae: Number(mae.toFixed(4)),
      rmse: Number(rmse.toFixed(4)),
      mapePct: Number(mapePct.toFixed(2)),
      directionalAccuracyPct: Number(directionalAccuracyPct.toFixed(1)),
      interval95CoveragePct: Number(interval95CoveragePct.toFixed(1)),
      nextStepEstimate: Number(fullHorizons[0].toFixed(4)),
      horizonForecasts: horizons.map((step, i) => ({
        step,
        estimate: Number(fullHorizons[i].toFixed(4)),
      })),
      predictions,
      rank: 1,
      isWinner: false,
      computeTimeMs: Number(elapsedMs.toFixed(3)),
    };
  });

  evaluated.sort((a, b) => a.rmse - b.rmse);
  evaluated.forEach((m, idx) => {
    m.rank = idx + 1;
    m.isWinner = idx === 0;
  });

  const resolvedForecasts = forecasts.filter(
    (f) => f.resolved && typeof f.brierScore === 'number'
  );
  let calibrationBaselineComparison: ModelComparisonReport['calibrationBaselineComparison'];
  if (resolvedForecasts.length > 0) {
    let calBrier = 0;
    let rawBrier = 0;
    let calLL = 0;
    let rawLL = 0;
    for (const f of resolvedForecasts) {
      const y = f.actualOccurred ? 1 : 0;
      const pCal = Math.min(0.999, Math.max(0.001, f.predictedProbability));
      const pRaw = Math.min(
        0.999,
        Math.max(0.001, typeof f.rawProbability === 'number' ? f.rawProbability : f.predictedProbability)
      );
      calBrier += Math.pow(f.predictedProbability - y, 2);
      rawBrier += Math.pow(pRaw - y, 2);
      calLL += -(y * Math.log(pCal) + (1 - y) * Math.log(1 - pCal));
      rawLL += -(y * Math.log(pRaw) + (1 - y) * Math.log(1 - pRaw));
    }
    const count = resolvedForecasts.length;
    calibrationBaselineComparison = {
      evaluatedForecasts: count,
      calibratedBrier: Number((calBrier / count).toFixed(4)),
      rawBrier: Number((rawBrier / count).toFixed(4)),
      uniformBaselineBrier: 0.25,
      calibratedLogLoss: Number((calLL / count).toFixed(4)),
      rawLogLoss: Number((rawLL / count).toFixed(4)),
    };
  }

  return {
    datasetLength: n,
    evaluationPoints: evaluated[0]?.predictions.length ?? 0,
    dataset: clean.map((v) => Number(v.toFixed(4))),
    winnerModelId: evaluated[0].modelId,
    winnerModelName: evaluated[0].modelName,
    models: evaluated,
    calibrationBaselineComparison,
  };
}

function extractNumericSeriesFromPayload(payload?: Record<string, unknown>): {
  cleanSeries?: number[];
  rawSeries?: Array<number | null>;
} {
  if (!payload) return {};
  for (const val of Object.values(payload)) {
    if (
      Array.isArray(val) &&
      val.length >= 3 &&
      val.some((x) => typeof x === 'number' && Number.isFinite(x)) &&
      val.every((x) => x === null || x === undefined || (typeof x === 'number' && Number.isFinite(x)))
    ) {
      const raw = val as Array<number | null>;
      const { imputed } = validateAndImputeSeries(raw);
      return { cleanSeries: imputed, rawSeries: raw };
    }
  }
  return {};
}

/**
 * Handles missing-data linear interpolation, 3-sigma outlier counting, and data quality profiling.
 */
export function validateAndImputeSeries(
  rawSeries: Array<number | null | undefined>,
  sourceFreshness: DataQualityReport['freshnessStatus'] = 'unspecified'
): { imputed: number[]; quality: DataQualityReport } {
  const validIndices: number[] = [];
  for (let i = 0; i < rawSeries.length; i++) {
    const v = rawSeries[i];
    if (typeof v === 'number' && Number.isFinite(v)) validIndices.push(i);
  }

  if (validIndices.length === 0) {
    return {
      imputed: [],
      quality: {
        rawObservations: rawSeries.length,
        validObservations: 0,
        imputedCount: 0,
        outlierCount: 0,
        completenessScore: 0,
        sourceReliability: 'low',
        freshnessStatus: sourceFreshness,
      },
    };
  }

  const imputed: number[] = [];
  let imputedCount = 0;
  for (let i = 0; i < rawSeries.length; i++) {
    const v = rawSeries[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      imputed.push(v);
    } else {
      imputedCount += 1;
      const prevIdx = [...validIndices].reverse().find((idx) => idx < i);
      const nextIdx = validIndices.find((idx) => idx > i);
      if (prevIdx !== undefined && nextIdx !== undefined) {
        const ratio = (i - prevIdx) / (nextIdx - prevIdx);
        const val = (rawSeries[prevIdx] as number) + ratio * ((rawSeries[nextIdx] as number) - (rawSeries[prevIdx] as number));
        imputed.push(Number(val.toFixed(4)));
      } else {
        const edgeIdx = prevIdx ?? nextIdx ?? validIndices[0];
        imputed.push(rawSeries[edgeIdx] as number);
      }
    }
  }

  const mean = imputed.reduce((a, b) => a + b, 0) / imputed.length;
  const std = Math.sqrt(imputed.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / imputed.length);
  const outlierCount = std > 1e-9 ? imputed.filter((v) => Math.abs((v - mean) / std) >= 2.5).length : 0;
  const completeness = validIndices.length / Math.max(1, rawSeries.length);

  return {
    imputed,
    quality: {
      rawObservations: rawSeries.length,
      validObservations: validIndices.length,
      imputedCount,
      outlierCount,
      completenessScore: Number(completeness.toFixed(3)),
      sourceReliability: completeness >= 0.9 ? 'high' : completeness >= 0.7 ? 'moderate' : 'low',
      freshnessStatus: sourceFreshness,
    },
  };
}

/**
 * Computes Sample Autocorrelation Function (ACF) across lags 1..floor(n/2) to detect periodic cycles.
 */
export function detectSeasonalityAcf(series: number[]): SeasonalityReport {
  const clean = series.filter((n) => typeof n === 'number' && Number.isFinite(n));
  if (clean.length < 6) {
    return {
      detected: false,
      dominantPeriod: null,
      autocorrelationStrength: 0,
      lagCorrelations: [],
    };
  }

  const n = clean.length;
  const mean = clean.reduce((a, b) => a + b, 0) / n;
  const denom = clean.reduce((a, b) => a + Math.pow(b - mean, 2), 0);
  if (denom <= 1e-12) {
    return {
      detected: false,
      dominantPeriod: null,
      autocorrelationStrength: 0,
      lagCorrelations: [],
    };
  }

  const maxLag = Math.min(24, Math.floor(n / 2));
  const lagCorrelations: Array<{ lag: number; acf: number }> = [];
  let bestLag: number | null = null;
  let bestAcf = 0;

  for (let lag = 1; lag <= maxLag; lag++) {
    let num = 0;
    for (let t = 0; t < n - lag; t++) {
      num += (clean[t] - mean) * (clean[t + lag] - mean);
    }
    const acf = Number((num / denom).toFixed(4));
    lagCorrelations.push({ lag, acf });
    if (lag >= 2 && acf > bestAcf) {
      bestAcf = acf;
      bestLag = lag;
    }
  }

  const detected = bestLag !== null && bestAcf >= 0.42;
  return {
    detected,
    dominantPeriod: detected ? bestLag : null,
    autocorrelationStrength: Number(bestAcf.toFixed(4)),
    lagCorrelations: lagCorrelations.slice(0, 12),
  };
}

/**
 * Logistic binary classification scorer with log-odds and confidence interval.
 */
export function predictBinaryClassification(
  features: number[],
  weights: number[],
  intercept = 0
): LogisticClassificationResult {
  const len = Math.min(features.length, weights.length);
  let z = intercept;
  for (let i = 0; i < len; i++) {
    z += features[i] * weights[i];
  }
  const clampedZ = Math.max(-20, Math.min(20, z));
  const prob = 1 / (1 + Math.exp(-clampedZ));
  const se = Math.sqrt(Math.max(1e-4, prob * (1 - prob)) / Math.max(4, len + 2));
  return {
    probability: Number(prob.toFixed(4)),
    predictedClass: prob >= 0.5 ? 1 : 0,
    logOdds: Number(clampedZ.toFixed(4)),
    confidenceInterval95: [
      Number(Math.max(0, prob - 1.96 * se).toFixed(4)),
      Number(Math.min(1, prob + 1.96 * se).toFixed(4)),
    ],
  };
}

function approxNormalTwoTailedPValue(zAbs: number): number {
  // Abramowitz & Stegun erfc approximation for two-tailed normal/t large-sample p-value
  const x = zAbs / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erfc =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
    Math.exp(-x * x);
  return Math.max(0, Math.min(1, erfc));
}

/**
 * Runs a Welch two-sample t-test (or one-sample t-test against hypothesized mean)
 * returning test statistic, Welch-Satterthwaite degrees of freedom, p-value estimate, and Cohen's d.
 */
export function runHypothesisTest(
  sampleA: number[],
  sampleBOrNullMean: number[] | number
): StatisticalHypothesisTest;
export function runHypothesisTest(input: {
  groupA: number[];
  groupB?: number[];
  nullMean?: number;
}): StatisticalHypothesisTest;
export function runHypothesisTest(
  sampleAOrInput: number[] | { groupA: number[]; groupB?: number[]; nullMean?: number },
  sampleBOrNullMean?: number[] | number
): StatisticalHypothesisTest {
  const rawSampleA = Array.isArray(sampleAOrInput) ? sampleAOrInput : sampleAOrInput.groupA;
  const resolvedTarget = Array.isArray(sampleAOrInput)
    ? sampleBOrNullMean
    : sampleAOrInput.groupB ?? sampleAOrInput.nullMean;

  const a = rawSampleA.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (a.length < 2) {
    throw new Error('Hypothesis test requires at least 2 numeric observations in sampleA.');
  }
  const meanA = a.reduce((s, v) => s + v, 0) / a.length;
  const varA = a.reduce((s, v) => s + Math.pow(v - meanA, 2), 0) / (a.length - 1);

  if (typeof resolvedTarget === 'number') {
    const se = Math.sqrt(Math.max(1e-12, varA) / a.length);
    const t = (meanA - resolvedTarget) / se;
    const df = a.length - 1;
    const pVal = approxNormalTwoTailedPValue(Math.abs(t));
    const d = (meanA - resolvedTarget) / Math.sqrt(Math.max(1e-12, varA));
    return {
      testType: 'one_sample_t_test',
      testStatistic: Number(t.toFixed(4)),
      degreesOfFreedom: df,
      pValueEstimate: Number(pVal.toFixed(4)),
      effectSize: Number(d.toFixed(4)),
      rejectNullAt05: pVal < 0.05,
      interpretation:
        pVal < 0.05
          ? `Reject H0 at alpha=0.05 (t=${t.toFixed(2)}, p≈${pVal.toFixed(4)}, Cohen d=${d.toFixed(2)}).`
          : `Fail to reject H0 at alpha=0.05 (t=${t.toFixed(2)}, p≈${pVal.toFixed(4)}).`,
    };
  }

  if (!Array.isArray(resolvedTarget)) {
    throw new Error('Hypothesis test requires either a comparison sample array (groupB) or numeric nullMean.');
  }
  const b = resolvedTarget.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (b.length < 2) {
    throw new Error('Two-sample Welch t-test requires at least 2 observations in sampleB.');
  }
  const meanB = b.reduce((s, v) => s + v, 0) / b.length;
  const varB = b.reduce((s, v) => s + Math.pow(v - meanB, 2), 0) / (b.length - 1);
  const seA = varA / a.length;
  const seB = varB / b.length;
  const seSum = Math.max(1e-12, seA + seB);
  const t = (meanA - meanB) / Math.sqrt(seSum);
  const df =
    (seSum * seSum) /
    (Math.pow(seA, 2) / Math.max(1, a.length - 1) + Math.pow(seB, 2) / Math.max(1, b.length - 1));
  const pooledStd = Math.sqrt(((a.length - 1) * varA + (b.length - 1) * varB) / (a.length + b.length - 2));
  const d = (meanA - meanB) / Math.max(1e-9, pooledStd);
  const pVal = approxNormalTwoTailedPValue(Math.abs(t));

  return {
    testType: 'welch_t_test',
    testStatistic: Number(t.toFixed(4)),
    degreesOfFreedom: Number(df.toFixed(2)),
    pValueEstimate: Number(pVal.toFixed(4)),
    effectSize: Number(d.toFixed(4)),
    rejectNullAt05: pVal < 0.05,
    interpretation:
      pVal < 0.05
        ? `Significant difference between groups (Welch t=${t.toFixed(2)}, df=${df.toFixed(1)}, p≈${pVal.toFixed(4)}, d=${d.toFixed(2)}).`
        : `No statistically significant difference at alpha=0.05 (Welch t=${t.toFixed(2)}, p≈${pVal.toFixed(4)}).`,
  };
}

/**
 * Deterministic counterfactual stress testing across scenario portfolios.
 */
export function runStressTests(
  scenarios: PredictionOutput['scenarios'],
  baseline: MonteCarloSummary
): StressTestScenario[] {
  if (scenarios.length === 0) return [];

  const adverseShock = scenarios.map((sc) => ({
    ...sc,
    probability: sc.impact === 'high' ? Math.min(0.95, sc.probability * 1.35) : Math.min(0.95, sc.probability * 1.15),
  }));
  const mcAdverse = runMonteCarloSimulation(adverseShock, 1500, 4242);

  const severeTailShock = scenarios.map((sc) => ({
    ...sc,
    impact: (sc.impact === 'medium' ? 'high' : sc.impact) as 'low' | 'medium' | 'high',
    probability: Math.min(0.95, sc.probability + 0.15),
  }));
  const mcTail = runMonteCarloSimulation(severeTailShock, 1500, 5252);

  const mitigationCounterfactual = scenarios.map((sc) => ({
    ...sc,
    probability: sc.impact === 'high' ? Math.max(0.05, sc.probability * 0.6) : sc.probability * 0.8,
  }));
  const mcMitigated = runMonteCarloSimulation(mitigationCounterfactual, 1500, 6262);

  return [
    {
      name: 'Adverse Probability Surge (+35% high-impact)',
      shockDescription: 'High-impact failure probabilities increase by 35% relative to baseline.',
      stressedMeanExposure: mcAdverse.meanRiskExposure,
      stressedVaR95: mcAdverse.valueAtRisk95,
      deltaOverBaseline: Number((mcAdverse.meanRiskExposure - baseline.meanRiskExposure).toFixed(4)),
    },
    {
      name: 'Compound Tail Escalation (+15pp & impact upgrade)',
      shockDescription: 'Simultaneous severity escalation and correlated +15pp probability shift.',
      stressedMeanExposure: mcTail.meanRiskExposure,
      stressedVaR95: mcTail.valueAtRisk95,
      deltaOverBaseline: Number((mcTail.meanRiskExposure - baseline.meanRiskExposure).toFixed(4)),
    },
    {
      name: 'Counterfactual: Active Mitigation (-40% high-impact)',
      shockDescription: 'What-if intervention deploying safeguards that cut high-impact odds by 40%.',
      stressedMeanExposure: mcMitigated.meanRiskExposure,
      stressedVaR95: mcMitigated.valueAtRisk95,
      deltaOverBaseline: Number((mcMitigated.meanRiskExposure - baseline.meanRiskExposure).toFixed(4)),
    },
  ];
}

/**
 * Deterministic multi-agent contagion / adoption simulation with tipping-point tracking.
 */
export function runAgentBasedSimulation(input: {
  agentsCount?: number;
  steps?: number;
  initialActiveRate?: number;
  contagionRate?: number;
  recoveryRate?: number;
  seed?: number;
} = {}): AgentSimulationSummary {
  const agentsCount = Math.min(500, Math.max(20, Math.round(input.agentsCount ?? 100)));
  const steps = Math.min(60, Math.max(5, Math.round(input.steps ?? 20)));
  const initialActive = Math.min(0.8, Math.max(0.02, input.initialActiveRate ?? 0.12));
  const contagion = Math.min(0.9, Math.max(0.05, input.contagionRate ?? 0.32));
  const recovery = Math.min(0.8, Math.max(0.02, input.recoveryRate ?? 0.14));

  const ensembleRuns: number[] = [];
  let peakRate = 0;
  let firstTippingStep: number | null = null;
  const rng = createRng(input.seed ?? 9001);

  for (let run = 0; run < 12; run++) {
    const active = Array.from({ length: agentsCount }, () => rng() < initialActive);
    for (let step = 1; step <= steps; step++) {
      const currentRate = active.filter(Boolean).length / agentsCount;
      if (currentRate > peakRate) peakRate = currentRate;
      if (firstTippingStep === null && currentRate >= 0.5) {
        firstTippingStep = step;
      }

      const next = [...active];
      for (let i = 0; i < agentsCount; i++) {
        if (active[i]) {
          if (rng() < recovery) next[i] = false;
        } else {
          // Coupled interaction hazard proportional to global active fraction
          if (rng() < contagion * currentRate) next[i] = true;
        }
      }
      for (let i = 0; i < agentsCount; i++) active[i] = next[i];
    }
    ensembleRuns.push(active.filter(Boolean).length / agentsCount);
  }

  ensembleRuns.sort((a, b) => a - b);
  const meanFinal = ensembleRuns.reduce((a, b) => a + b, 0) / ensembleRuns.length;

  return {
    agentsCount,
    steps,
    finalAdoptionOrActiveRate: Number(meanFinal.toFixed(4)),
    peakContagionOrLoadRate: Number(peakRate.toFixed(4)),
    tippingPointReachedStep: firstTippingStep,
    p10Rate: Number(ensembleRuns[Math.floor(0.1 * ensembleRuns.length)].toFixed(4)),
    p90Rate: Number(ensembleRuns[Math.min(ensembleRuns.length - 1, Math.floor(0.9 * ensembleRuns.length))].toFixed(4)),
  };
}

/**
 * Detects calibration / accuracy drift comparing recent resolved forecasts vs historical baseline.
 */
export function detectForecastDrift(forecasts: ForecastRecord[]): ForecastDriftReport {
  const resolved = forecasts
    .filter((f) => f.resolved && typeof f.brierScore === 'number')
    .sort((a, b) => new Date(a.resolvedAt ?? a.createdAt).getTime() - new Date(b.resolvedAt ?? b.createdAt).getTime());

  if (resolved.length < 4) {
    return {
      status: 'insufficient_data',
      recentBrier: null,
      baselineBrier: null,
      brierShift: null,
      recalibrationRecommended: false,
      note: 'At least 4 resolved forecasts are required to evaluate drift.',
    };
  }

  const split = Math.max(2, Math.floor(resolved.length / 2));
  const baselineSlice = resolved.slice(0, split);
  const recentSlice = resolved.slice(split);

  const baselineBrier =
    baselineSlice.reduce((s, f) => s + (f.brierScore ?? 0), 0) / baselineSlice.length;
  const recentBrier =
    recentSlice.reduce((s, f) => s + (f.brierScore ?? 0), 0) / recentSlice.length;
  const shift = recentBrier - baselineBrier;

  const status: ForecastDriftReport['status'] =
    shift >= 0.08 ? 'drift_detected' : shift >= 0.03 ? 'warning' : 'stable';

  return {
    status,
    recentBrier: Number(recentBrier.toFixed(4)),
    baselineBrier: Number(baselineBrier.toFixed(4)),
    brierShift: Number(shift.toFixed(4)),
    recalibrationRecommended: status !== 'stable',
    note:
      status === 'drift_detected'
        ? `Recent Brier error (${recentBrier.toFixed(3)}) degraded by +${shift.toFixed(3)} vs baseline; trigger recalibration.`
        : status === 'warning'
          ? `Mild Brier upward shift (+${shift.toFixed(3)}); monitor out-of-sample error.`
          : `Calibration stable (shift ${shift >= 0 ? '+' : ''}${shift.toFixed(3)}).`,
  };
}

function extractBayesianSignalsFromPayload(payload?: Record<string, unknown>): {
  prior?: number;
  signals?: BayesianSignal[];
} {
  if (!payload) return {};
  const prior =
    typeof payload.priorProbability === 'number' &&
    payload.priorProbability > 0 &&
    payload.priorProbability < 1
      ? payload.priorProbability
      : undefined;

  const rawSignals = Array.isArray(payload.evidenceSignals) ? payload.evidenceSignals : undefined;
  const signals = rawSignals
    ?.filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .filter(
      (s) =>
        typeof s.label === 'string' &&
        typeof s.likelihoodGivenTrue === 'number' &&
        typeof s.likelihoodGivenFalse === 'number'
    )
    .map((s) => ({
      label: String(s.label),
      likelihoodGivenTrue: Number(s.likelihoodGivenTrue),
      likelihoodGivenFalse: Number(s.likelihoodGivenFalse),
    }));

  return { prior, signals: signals && signals.length > 0 ? signals : undefined };
}

/**
 * Parses decimal (e.g. 1.45), American (e.g. -180, +140), or fractional (e.g. 4/5) odds
 * into decimal odds (>= 1.01). Returns undefined if invalid.
 */
export function parseBettingOddsToDecimal(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= -100) {
      return Number((1 + 100 / Math.abs(raw)).toFixed(3));
    }
    if (raw >= 100) {
      return Number((1 + raw / 100).toFixed(3));
    }
    if (raw > 1.0 && raw < 100) {
      return Number(raw.toFixed(3));
    }
    return undefined;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    const fracMatch = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
    if (fracMatch) {
      const num = Number(fracMatch[1]);
      const den = Number(fracMatch[2]);
      if (den > 0 && num > 0) {
        return Number((1 + num / den).toFixed(3));
      }
      return undefined;
    }

    if (/^[+-]\d+$/.test(trimmed)) {
      const val = Number(trimmed);
      if (val <= -100) return Number((1 + 100 / Math.abs(val)).toFixed(3));
      if (val >= 100) return Number((1 + val / 100).toFixed(3));
    }

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      return parseBettingOddsToDecimal(numeric);
    }
  }

  return undefined;
}

/**
 * Detects whether an intent or payload is examining a game/matchup for safer betting options.
 */
export function detectGameOrBettingIntent(
  intent: string,
  payload?: Record<string, unknown>
): boolean {
  if (payload) {
    if (
      payload.matchup !== undefined ||
      payload.bettingOptions !== undefined ||
      payload.markets !== undefined ||
      payload.odds !== undefined ||
      payload.game !== undefined
    ) {
      return true;
    }
  }

  const lower = intent.toLowerCase();
  if (
    /\b(bet|betting|wager|sportsbook|bookmaker|moneyline|double chance|draw no bet|asian handicap|handicap|point spread|over\/under|btts|both teams to score|parlay|accumulator|safest option|safest bet|safe bet)\b/i.test(
      lower
    )
  ) {
    return true;
  }

  const hasMatchup = /\b(vs\.?|versus|against|@)\b/i.test(lower);
  const hasSportOrGame =
    /\b(game|match|matchup|fixture|nba|nfl|mlb|nhl|epl|premier league|champions league|la liga|serie a|ufc|mma|tennis|atp|wta|soccer|football|basketball|baseball|hockey|cricket|esports)\b/i.test(
      lower
    );
  return hasMatchup && hasSportOrGame;
}

export interface RawMatchupOptionInput {
  market: string;
  selection: string;
  odds?: unknown;
  decimalOdds?: number;
  openingOdds?: unknown;
  openingDecimalOdds?: number;
  oddsMovement?: 'shortening' | 'drifting' | 'stable';
  historicalWinRate?: number;
  injuryNote?: string;
  estimatedProbability: number;
  downsideRiskNote?: string;
  keyRiskFactors?: string[];
}

/**
 * Evaluates candidate betting markets like a risk-averse human analyst:
 * calculates implied probability, uncertainty-adjusted conservative probability floor,
 * structural variance buffer (preferring hedged options over parlays/longshots),
 * Safety/Confidence Score with key informing factors (historical win rate, injury updates, odds movement),
 * expected value edge, and enforces a "No Bet / Pass" discipline when edge or data is weak.
 */
export function evaluateMatchupBettingSafety(input: {
  matchupTitle: string;
  sportOrGame?: string;
  checklist?: MatchupExamFactor[];
  options: RawMatchupOptionInput[];
  missingLiveDataWarnings?: string[];
  injuryUpdatesSummary?: string;
  groundedSourcesCount?: number;
  calibration?: OracleCalibrationStats;
}): MatchupSafetyAnalysis {
  const missingWarnings = Array.from(
    new Set((input.missingLiveDataWarnings ?? []).map((w) => w.trim()).filter(Boolean))
  );
  const groundedCount = input.groundedSourcesCount ?? 0;

  const missingPenaltyMargin = Math.min(0.1, missingWarnings.length * 0.025);
  const baseUncertaintyMargin = groundedCount > 0 ? 0.045 : 0.065;

  const evaluatedOptions: MatchupMarketOption[] = input.options
    .filter((opt) => typeof opt.market === 'string' && typeof opt.selection === 'string')
    .map((opt) => {
      const rawProb = Math.min(0.97, Math.max(0.03, opt.estimatedProbability));
      const estimatedProbability = input.calibration
        ? calibrateProbability(rawProb, input.calibration)
        : Number(rawProb.toFixed(4));

      const decimalOdds =
        typeof opt.decimalOdds === 'number' && opt.decimalOdds > 1
          ? Number(opt.decimalOdds.toFixed(3))
          : parseBettingOddsToDecimal(opt.odds);

      const openingDecimalOdds =
        typeof opt.openingDecimalOdds === 'number' && opt.openingDecimalOdds > 1
          ? Number(opt.openingDecimalOdds.toFixed(3))
          : parseBettingOddsToDecimal(opt.openingOdds);

      let oddsMovement: MatchupMarketOption['oddsMovement'] = opt.oddsMovement;
      if (!oddsMovement && decimalOdds !== undefined && openingDecimalOdds !== undefined) {
        const pctDiff = (decimalOdds - openingDecimalOdds) / openingDecimalOdds;
        oddsMovement = pctDiff <= -0.03 ? 'shortening' : pctDiff >= 0.03 ? 'drifting' : 'stable';
      }

      const historicalWinRate =
        typeof opt.historicalWinRate === 'number' && Number.isFinite(opt.historicalWinRate)
          ? Number(
              Math.min(
                0.98,
                Math.max(0.02, opt.historicalWinRate > 1 ? opt.historicalWinRate / 100 : opt.historicalWinRate)
              ).toFixed(4)
            )
          : undefined;

      const impliedProbability =
        decimalOdds !== undefined ? Number((1 / decimalOdds).toFixed(4)) : undefined;

      const expectedValuePct =
        decimalOdds !== undefined
          ? Number(((estimatedProbability * decimalOdds - 1) * 100).toFixed(2))
          : undefined;

      const lowerMargin = Math.min(
        0.2,
        baseUncertaintyMargin + missingPenaltyMargin + Math.sqrt(estimatedProbability * (1 - estimatedProbability)) * 0.12
      );
      const conservativeLowerBound = Number(
        Math.max(0.02, estimatedProbability - lowerMargin).toFixed(4)
      );

      const marketAndSelection = `${opt.market} ${opt.selection}`.toLowerCase();
      const isHedgedOrConservative =
        /\b(double chance|draw no bet|dnb|1x|x2|pk|alt|alternate|team total|over 0\.5|over 1\.5|under 4\.5|under 5\.5|\+\d+\.5)\b/i.test(
          marketAndSelection
        );
      const isHighVariance =
        /\b(parlay|accumulator|same game|sgp|correct score|first goal|anytime|exact|ht\/ft|half time\/full time)\b/i.test(
          marketAndSelection
        ) || estimatedProbability < 0.5;

      let safetyScore = conservativeLowerBound * 100;
      if (isHedgedOrConservative) safetyScore += 6;
      if (isHighVariance) safetyScore -= 16;
      if (expectedValuePct !== undefined) {
        if (expectedValuePct >= 1.5) safetyScore += Math.min(8, expectedValuePct * 0.7);
        else if (expectedValuePct < -4) safetyScore -= Math.min(18, Math.abs(expectedValuePct) * 1.4);
      }
      if (oddsMovement === 'shortening') safetyScore += 2.5;
      else if (oddsMovement === 'drifting') safetyScore -= 3.5;

      if (historicalWinRate !== undefined) {
        if (historicalWinRate >= estimatedProbability - 0.04) safetyScore += 3;
        else if (historicalWinRate < estimatedProbability - 0.12) safetyScore -= 4;
      }

      safetyScore -= missingWarnings.length * 2.5;
      const clampedScore = Number(Math.max(0, Math.min(99, safetyScore)).toFixed(1));

      // Composite Safety/Confidence Score incorporating data grounding & calibration certainty
      const certaintyAdjustment =
        (groundedCount > 0 ? 3 : -2) -
        missingWarnings.length * 2 +
        (input.calibration?.calibrationStatus === 'well_calibrated' ? 2 : 0);
      const safetyConfidenceScore = Number(
        Math.max(0, Math.min(99, clampedScore + certaintyAdjustment)).toFixed(1)
      );
      const confidenceRating: MatchupMarketOption['confidenceRating'] =
        safetyConfidenceScore >= 75 ? 'high' : safetyConfidenceScore >= 55 ? 'moderate' : 'low';

      const informingFactors: SafetyFactorContribution[] = [
        {
          factor: 'Historical Win Rate',
          impact:
            (historicalWinRate ?? estimatedProbability) >= 0.7
              ? 'positive'
              : (historicalWinRate ?? estimatedProbability) < 0.52
                ? 'negative'
                : 'neutral',
          weightPct: 35,
          detail:
            historicalWinRate !== undefined
              ? `Historical hit rate ${Math.round(historicalWinRate * 100)}% vs ${Math.round(
                  estimatedProbability * 100
                )}% matchup estimate (floor ${Math.round(conservativeLowerBound * 100)}%).`
              : `Calibrated probability ${Math.round(estimatedProbability * 100)}% with conservative floor ${Math.round(
                  conservativeLowerBound * 100
                )}%.`,
        },
        {
          factor: 'Team Injury Updates',
          impact:
            missingWarnings.length > 0 && groundedCount === 0
              ? 'negative'
              : opt.injuryNote || input.injuryUpdatesSummary
                ? 'neutral'
                : 'positive',
          weightPct: 25,
          detail:
            opt.injuryNote?.trim() ||
            input.injuryUpdatesSummary?.trim() ||
            (missingWarnings.length > 0
              ? missingWarnings[0]
              : 'Lineups/injury status verified with no unmodeled late scratches.'),
        },
        {
          factor: 'Odds Movement',
          impact:
            oddsMovement === 'shortening'
              ? 'positive'
              : oddsMovement === 'drifting' || (expectedValuePct !== undefined && expectedValuePct < -4)
                ? 'negative'
                : 'neutral',
          weightPct: 20,
          detail:
            openingDecimalOdds !== undefined && decimalOdds !== undefined
              ? `Line moved ${openingDecimalOdds} -> ${decimalOdds} (${oddsMovement ?? 'stable'}${
                  expectedValuePct !== undefined
                    ? `, EV ${expectedValuePct > 0 ? '+' : ''}${expectedValuePct}%`
                    : ''
                }).`
              : decimalOdds !== undefined
                ? `Current price ${decimalOdds} (implied ${Math.round((impliedProbability ?? 0) * 100)}%${
                    expectedValuePct !== undefined
                      ? `, EV ${expectedValuePct > 0 ? '+' : ''}${expectedValuePct}%`
                      : ''
                  }).`
                : 'Market odds not provided; priced strictly on structural probability floor.',
        },
        {
          factor: 'Market Hedging & Variance',
          impact: isHedgedOrConservative ? 'positive' : isHighVariance ? 'negative' : 'neutral',
          weightPct: 20,
          detail: isHedgedOrConservative
            ? `${opt.market} protects against partial outcomes (draws or tight margins), lowering tail variance.`
            : isHighVariance
              ? `${opt.market} compounds variance across outcomes, reducing reliability.`
              : `${opt.market} carries standard single-outcome exposure.`,
        },
      ];

      return {
        market: opt.market.trim(),
        selection: opt.selection.trim(),
        decimalOdds,
        openingDecimalOdds,
        oddsMovement,
        historicalWinRate,
        impliedProbability,
        estimatedProbability,
        conservativeLowerBound,
        safetyScore: clampedScore,
        safetyConfidenceScore,
        confidenceRating,
        informingFactors,
        expectedValuePct,
        downsideRiskNote:
          opt.downsideRiskNote?.trim() ||
          (isHighVariance
            ? 'Elevated variance market; vulnerable to single-event swings.'
            : 'Moderate variance; monitor confirmed starting lineups prior to kickoff/tipoff.'),
        keyRiskFactors: Array.isArray(opt.keyRiskFactors) ? opt.keyRiskFactors.slice(0, 4) : [],
      };
    })
    .sort((a, b) => b.safetyConfidenceScore - a.safetyConfidenceScore);

  const safestOption = evaluatedOptions[0] ?? null;

  let recommendedStance: MatchupSafetyAnalysis['recommendedStance'] = 'small_hedged_position';
  let noBetReason: string | undefined;

  if (!safestOption) {
    recommendedStance = 'no_bet_pass';
    noBetReason = 'No structured market options could be verified with positive safety characteristics.';
  } else if (safestOption.conservativeLowerBound < 0.58) {
    recommendedStance = 'no_bet_pass';
    noBetReason = `Even the safest market (${safestOption.market}: ${safestOption.selection}) carries a conservative lower-bound win probability of ${Math.round(
      safestOption.conservativeLowerBound * 100
    )}% (below the 58% conservative safety floor). Passing preserves bankroll.`;
  } else if (
    safestOption.expectedValuePct !== undefined &&
    safestOption.expectedValuePct < -4.5
  ) {
    recommendedStance = 'no_bet_pass';
    noBetReason = `The safest option (${safestOption.market}: ${safestOption.selection}) is overpriced relative to estimated odds (${safestOption.expectedValuePct}% EV); paying excessive juice/vig erodes long-term safety.`;
  } else if (
    missingWarnings.length >= 3 &&
    groundedCount === 0 &&
    safestOption.conservativeLowerBound < 0.68
  ) {
    recommendedStance = 'no_bet_pass';
    noBetReason = `${missingWarnings.length} critical live matchup factor(s) remain unverified without web grounding; wait for lineup/injury confirmation before risking capital.`;
  } else if (
    safestOption.conservativeLowerBound >= 0.68 &&
    (safestOption.expectedValuePct === undefined || safestOption.expectedValuePct >= -2.5)
  ) {
    recommendedStance = 'safest_conservative_option';
  }

  const checklist: MatchupExamFactor[] =
    input.checklist && input.checklist.length > 0
      ? input.checklist
      : [
          {
            factor: 'Recent Form & Tactical Matchup',
            status: 'neutral',
            finding: 'Evaluate last 5-10 games, rest days, and home/away splits.',
          },
          {
            factor: 'Injury & Starting Lineup Status',
            status: missingWarnings.length > 0 ? 'missing_live_data' : 'neutral',
            finding:
              input.injuryUpdatesSummary?.trim() ||
              (missingWarnings.length > 0
                ? missingWarnings[0]
                : 'No acute injury/availability contradictions reported in payload.'),
          },
          {
            factor: 'Market Pricing & Downside Buffer',
            status:
              recommendedStance === 'no_bet_pass'
                ? 'caution'
                : safestOption && safestOption.conservativeLowerBound >= 0.68
                  ? 'favorable'
                  : 'neutral',
            finding: safestOption
              ? `${safestOption.market} (${safestOption.selection}) Safety/Confidence ${safestOption.safetyConfidenceScore}/100 (floor ${Math.round(
                  safestOption.conservativeLowerBound * 100
                )}%).`
              : 'Insufficient market lines to verify downside buffer.',
          },
        ];

  return {
    matchupTitle: input.matchupTitle,
    sportOrGame: input.sportOrGame?.trim() || 'Matchup / Game Analysis',
    safetyConfidenceScore: safestOption ? safestOption.safetyConfidenceScore : 0,
    keyInformingFactors: safestOption ? safestOption.informingFactors : [],
    humanExaminationChecklist: checklist.slice(0, 6),
    evaluatedOptions,
    safestOption,
    recommendedStance,
    noBetReason,
    missingLiveDataWarnings: missingWarnings,
    uncertaintyDisclaimer:
      'Sports and live games carry irreducible variance; no bet is guaranteed. Probabilities are calibrated estimates and passing ("No Bet") is recommended whenever lineups, injuries, or market vig undermine your edge.',
  };
}

/**
 * Engine 3 — GENESIS ORACLE SUPREME (Ensemble Prediction, Simulation, Causal & Calibration Engine):
 * Combines LLM scenario synthesis, Beta Monte Carlo VaR/CVaR + stress testing,
 * agent-based modeling, OLS+Holt time-series, ACF seasonality, missing-data imputation,
 * Welch hypothesis testing, sequential Bayesian inference, and Brier/LogLoss/ECE drift calibration.
 */
export class PredictionModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'prediction';
  readonly name = 'Prediction (GENESIS Oracle)';
  readonly description =
    'Ensemble Monte Carlo VaR/CVaR, OLS+Holt time-series, anomaly detection, sequential Bayesian inference, and ECE calibration.';
  readonly version = '3.0.0';
  enabled = true;

  private readonly store: ForecastStore;
  private forecasts: ForecastRecord[];
  private forecastsGenerated = 0;

  constructor(options: { store?: ForecastStore } = {}) {
    this.store = options.store ?? new InMemoryForecastStore();
    this.forecasts = this.store.list();
  }

  recordForecast(input: {
    taskId?: string;
    statement: string;
    predictedProbability: number;
    rawProbability?: number;
    confidenceInterval: [number, number];
  }): ForecastRecord {
    const rec: ForecastRecord = {
      id: `frc_${randomUUID().slice(0, 8)}`,
      taskId: input.taskId,
      statement: input.statement,
      predictedProbability: Math.min(1, Math.max(0, input.predictedProbability)),
      rawProbability: input.rawProbability,
      confidenceInterval: input.confidenceInterval,
      createdAt: new Date().toISOString(),
      resolved: false,
    };
    this.forecasts.unshift(rec);
    if (this.forecasts.length > 200) {
      this.forecasts.length = 200;
    }
    this.store.saveAll(this.forecasts);
    return rec;
  }

  resolveOutcome(id: string, actualOccurred: boolean): ForecastRecord | null {
    const target = this.forecasts.find((f) => f.id === id);
    if (!target) return null;
    target.resolved = true;
    target.actualOccurred = actualOccurred;
    target.resolvedAt = new Date().toISOString();
    const y = actualOccurred ? 1 : 0;
    const p = Math.min(0.999, Math.max(0.001, target.predictedProbability));
    target.brierScore = Number(Math.pow(target.predictedProbability - y, 2).toFixed(4));
    target.logLoss = Number((-(y * Math.log(p) + (1 - y) * Math.log(1 - p))).toFixed(4));
    this.store.saveAll(this.forecasts);
    return target;
  }

  listForecasts(limit = 50): ForecastRecord[] {
    return this.forecasts.slice(0, limit);
  }

  getCalibrationStats(): OracleCalibrationStats {
    const accuracyTrend = analyzeHistoricalAccuracyTrend(this.forecasts);
    const resolved = this.forecasts.filter((f) => f.resolved && typeof f.brierScore === 'number');
    if (resolved.length === 0) {
      return {
        totalForecasts: this.forecasts.length,
        resolvedCount: 0,
        meanBrierScore: null,
        meanLogLoss: null,
        expectedCalibrationError: null,
        calibrationBias: 'insufficient_data',
        calibrationStatus: 'uncalibrated_no_outcomes',
        bins: [],
        accuracyTrend,
      };
    }

    const meanBrier =
      resolved.reduce((acc, f) => acc + (f.brierScore ?? 0), 0) / resolved.length;
    const meanLogLossVal =
      resolved.reduce((acc, f) => {
        if (typeof f.logLoss === 'number') return acc + f.logLoss;
        const y = f.actualOccurred ? 1 : 0;
        const p = Math.min(0.999, Math.max(0.001, f.predictedProbability));
        return acc - (y * Math.log(p) + (1 - y) * Math.log(1 - p));
      }, 0) / resolved.length;

    // 5-bin Expected Calibration Error (ECE) & bias detection
    const ranges: Array<{ label: string; min: number; max: number }> = [
      { label: '0-20%', min: 0, max: 0.2 },
      { label: '20-40%', min: 0.2, max: 0.4 },
      { label: '40-60%', min: 0.4, max: 0.6 },
      { label: '60-80%', min: 0.6, max: 0.8 },
      { label: '80-100%', min: 0.8, max: 1.01 },
    ];

    const bins: CalibrationBin[] = [];
    let eceSum = 0;
    let signedConfidenceError = 0;

    for (const r of ranges) {
      const bucket = resolved.filter(
        (f) => f.predictedProbability >= r.min && f.predictedProbability < r.max
      );
      if (bucket.length === 0) continue;
      const avgPred =
        bucket.reduce((acc, f) => acc + f.predictedProbability, 0) / bucket.length;
      const empRate =
        bucket.reduce((acc, f) => acc + (f.actualOccurred ? 1 : 0), 0) / bucket.length;
      eceSum += (bucket.length / resolved.length) * Math.abs(avgPred - empRate);
      // Extremeness relative to 0.5 vs outcome rate
      signedConfidenceError +=
        bucket.length *
        (Math.abs(avgPred - 0.5) - Math.abs(empRate - 0.5));

      bins.push({
        range: r.label,
        count: bucket.length,
        avgPredicted: Number(avgPred.toFixed(3)),
        empiricalRate: Number(empRate.toFixed(3)),
      });
    }

    const avgSignedBias = signedConfidenceError / resolved.length;
    const calibrationBias: OracleCalibrationStats['calibrationBias'] =
      resolved.length < 3
        ? 'insufficient_data'
        : avgSignedBias > 0.08
          ? 'overconfident'
          : avgSignedBias < -0.08
            ? 'underconfident'
            : 'balanced';

    return {
      totalForecasts: this.forecasts.length,
      resolvedCount: resolved.length,
      meanBrierScore: Number(meanBrier.toFixed(4)),
      meanLogLoss: Number(meanLogLossVal.toFixed(4)),
      expectedCalibrationError: Number(eceSum.toFixed(4)),
      calibrationBias,
      calibrationStatus: meanBrier <= 0.22 ? 'well_calibrated' : 'needs_recalibration',
      bins,
      accuracyTrend,
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const { task, runtime, model, thinkingMode } = context;

    const { cleanSeries: payloadSeries, rawSeries } = extractNumericSeriesFromPayload(task.payload);
    const dataQuality = rawSeries ? validateAndImputeSeries(rawSeries).quality : undefined;
    const timeSeriesTrend = payloadSeries ? analyzeTimeSeries(payloadSeries) : undefined;
    const seasonality = payloadSeries ? detectSeasonalityAcf(payloadSeries) : undefined;
    const bayesianInput = extractBayesianSignalsFromPayload(task.payload);
    const bayesianTrace =
      bayesianInput.prior !== undefined && bayesianInput.signals
        ? bayesianSequentialUpdate(bayesianInput.prior, bayesianInput.signals)
        : undefined;

    let hypothesisTest: StatisticalHypothesisTest | undefined;
    if (
      task.payload &&
      Array.isArray(task.payload.sampleA) &&
      task.payload.sampleA.length >= 2 &&
      (Array.isArray(task.payload.sampleB) || typeof task.payload.nullMean === 'number')
    ) {
      try {
        hypothesisTest = runHypothesisTest(
          task.payload.sampleA as number[],
          Array.isArray(task.payload.sampleB)
            ? (task.payload.sampleB as number[])
            : (task.payload.nullMean as number)
        );
      } catch {
        // Invalid sample lengths safely skipped
      }
    }

    const calibration = this.getCalibrationStats();
    const driftReport = detectForecastDrift(this.forecasts);
    const footballPredictionIntent = task.payload?.predictionIntent === true;
    const footballGate = footballPredictionIntent
      ? evaluateFootballPredictionEvidence(task.payload?.footballEvidence)
      : null;
    const isGameOrBettingTask = footballPredictionIntent || detectGameOrBettingIntent(task.intent, task.payload);
    const groundingSourcesCount = context.intelligence?.groundingSources?.length ?? 0;

    if (footballPredictionIntent && footballGate && !footballGate.allowed) {
      const blockedPrediction: PredictionOutput = {
        scenarios: [],
        risks: footballGate.missingInputs,
        recommendedNextStep: 'No football prediction issued. Wait for a verified future fixture and at least five completed matches for each team.',
        overallConfidence: 0,
        epistemicNote: 'GENESIS withheld this prediction because its verified-evidence gate was not satisfied.',
        relevantEvidence: [],
        uncertainties: footballGate.missingInputs,
        forecastIds: [],
      };
      context.prediction = blockedPrediction;
      return {
        module: this.kind,
        cycle: context.cycle,
        status: 'completed',
        summary: 'GENESIS withheld the football prediction because verified fixture or recent team-history evidence is insufficient.',
        data: {
          predictionAvailable: false,
          match: footballGate.match,
          missingInputs: footballGate.missingInputs,
          prediction: blockedPrediction,
        },
        durationMs: Date.now() - start,
        confidence: 0,
      };
    }

    const prompt = [
      `Original Intent: ${task.intent}`,
      context.reasoning
        ? `Proposed Conclusion:\n${context.reasoning.conclusion}\n\nProposed Actions:\n${JSON.stringify(
            context.reasoning.recommendedActions
          )}`
        : 'Reasoning summary unavailable; forecast directly from intent and payload.',
      context.intelligence?.groundingSummary
        ? `Grounded Web Context (${groundingSourcesCount} source(s)):\n${context.intelligence.groundingSummary}`
        : '',
      task.payload && Object.keys(task.payload).length > 0
        ? `Context Payload: ${JSON.stringify(task.payload)}`
        : '',
      timeSeriesTrend
        ? `Ensemble Time-Series Signal Detected: ${JSON.stringify(timeSeriesTrend)}`
        : '',
      seasonality?.detected
        ? `Seasonality Detected: period=${seasonality.dominantPeriod}, ACF=${seasonality.autocorrelationStrength}`
        : '',
      bayesianTrace
        ? `Sequential Bayesian Posterior Signal: prior=${bayesianTrace.prior} -> posterior=${bayesianTrace.posterior}`
        : '',
      calibration.meanBrierScore !== null
        ? `Historical Oracle Calibration: Brier=${calibration.meanBrierScore}, LogLoss=${calibration.meanLogLoss}, ECE=${calibration.expectedCalibrationError}, Bias=${calibration.calibrationBias}, Drift=${driftReport.status}`
        : '',
      context.phoenixRecovery
        ? `Phoenix Recovery Readiness Context: ${context.phoenixRecovery.categoryDetected}/${context.phoenixRecovery.scenarioDetected}, ${context.phoenixRecovery.availableMethods.length} remaining method(s), ${context.phoenixRecovery.estimatedSuccessProbabilityNote}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const raw = await runtime.llm.generateJson<Record<string, unknown>>(
      prompt,
      isGameOrBettingTask ? MATCHUP_PREDICTION_SCHEMA : PREDICTION_SCHEMA,
      {
        model,
        thinkingMode: thinkingMode === 'xhigh' || thinkingMode === 'high' ? 'balanced' : thinkingMode,
        systemInstruction: footballPredictionIntent
          ? 'You are GENESIS ORACLE v3, the sole football prediction engine for Zed. Use only the structured footballEvidence supplied in the task payload and the grounded sources supplied by the Research module. The evidence gate has already confirmed a future fixture and at least five completed matches for each team. Generate calibrated match scenarios from those facts; clearly separate verified facts from estimates. Never invent injuries, lineups, bookmaker odds, team statistics, kickoff times, or market prices. If bookmaker odds are not present in the evidence, leave marketOptions empty and recommend No Bet / Pass for wagering. Never claim a bet or outcome is guaranteed.'
          : isGameOrBettingTask
            ? 'You are GENESIS ORACLE v3 acting as a disciplined, risk-averse human sports/game analyst. Examine the game in question across 5 human factors: (1) recent form & tactical matchup, (2) injuries/lineups/availability uncertainty, (3) rest/home-away/schedule motivation, (4) weather/venue/pace variance, and (5) market odds & vig across conservative vs risky markets (e.g., Double Chance, Draw No Bet, Alternate Spread/Total vs Moneyline/Parlay). Your goal is to identify the SAFEST conservative option with the lowest downside risk—or honestly advise "No Bet / Pass" if live injuries, ungrounded stats, or thin edges make wagering unsafe. Never claim any bet is guaranteed.'
            : 'You are GENESIS ORACLE v3, the ensemble probabilistic forecasting and decision-theoretic simulation subsystem. Generate 2 to 4 calibrated future scenarios with realistic probabilities, observable leading indicators, execution failure modes, and high-leverage mitigations. Never present uncertain future events as guaranteed certainties.',
      }
    );

    const scenarios: PredictionOutput['scenarios'] = Array.isArray(raw.scenarios)
      ? raw.scenarios
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
          .slice(0, 4)
          .map((s) => {
            const rawProb =
              typeof s.probability === 'number' && Number.isFinite(s.probability)
                ? Math.min(1, Math.max(0, s.probability))
                : 0.5;
            const calibratedProb = calibrateProbability(rawProb, calibration);
            const impact = (s.impact === 'low' || s.impact === 'medium' || s.impact === 'high'
              ? s.impact
              : 'medium') as 'low' | 'medium' | 'high';
            const expectedImpactScore = Number(
              (calibratedProb * IMPACT_WEIGHT[impact]).toFixed(4)
            );
            return {
              outcome: typeof s.outcome === 'string' ? s.outcome : 'Unspecified outcome',
              probability: calibratedProb,
              rawProbability: rawProb,
              impact,
              expectedImpactScore,
              leadingIndicator:
                typeof s.leadingIndicator === 'string' && s.leadingIndicator.trim()
                  ? s.leadingIndicator.trim()
                  : 'Track real-time latency, error rate, and saturation alerts.',
              mitigation: typeof s.mitigation === 'string' ? s.mitigation : 'Monitor execution metrics.',
            };
          })
          .sort((a, b) => (b.expectedImpactScore ?? 0) - (a.expectedImpactScore ?? 0))
      : [];

    const overallConfidence =
      typeof raw.overallConfidence === 'number' && Number.isFinite(raw.overallConfidence)
        ? Math.min(1, Math.max(0, raw.overallConfidence))
        : 0.8;

    let matchupSafetyAnalysis: MatchupSafetyAnalysis | undefined;
    if (isGameOrBettingTask) {
      const rawMatchup =
        raw.matchupAnalysis && typeof raw.matchupAnalysis === 'object'
          ? (raw.matchupAnalysis as Record<string, unknown>)
          : {};

      const payloadOptionsRaw = Array.isArray(task.payload?.bettingOptions)
        ? task.payload.bettingOptions
        : Array.isArray(task.payload?.markets)
          ? task.payload.markets
          : [];

      const payloadOptions: RawMatchupOptionInput[] = payloadOptionsRaw
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
        .map((o) => ({
          market: typeof o.market === 'string' ? o.market : 'Market Option',
          selection: typeof o.selection === 'string' ? o.selection : 'Selection',
          odds: o.odds ?? o.decimalOdds ?? o.americanOdds,
          decimalOdds: typeof o.decimalOdds === 'number' ? o.decimalOdds : undefined,
          openingOdds: o.openingOdds ?? o.openingDecimalOdds,
          openingDecimalOdds:
            typeof o.openingDecimalOdds === 'number' ? o.openingDecimalOdds : undefined,
          oddsMovement:
            o.oddsMovement === 'shortening' ||
            o.oddsMovement === 'drifting' ||
            o.oddsMovement === 'stable'
              ? o.oddsMovement
              : undefined,
          historicalWinRate:
            typeof o.historicalWinRate === 'number' ? o.historicalWinRate : undefined,
          injuryNote: typeof o.injuryNote === 'string' ? o.injuryNote : undefined,
          estimatedProbability:
            typeof o.estimatedProbability === 'number' && Number.isFinite(o.estimatedProbability)
              ? o.estimatedProbability
              : typeof o.probability === 'number' && Number.isFinite(o.probability)
                ? o.probability
                : 0.55,
          downsideRiskNote:
            typeof o.downsideRiskNote === 'string'
              ? o.downsideRiskNote
              : typeof o.note === 'string'
                ? o.note
                : undefined,
          keyRiskFactors: Array.isArray(o.keyRiskFactors)
            ? o.keyRiskFactors.filter((k): k is string => typeof k === 'string')
            : undefined,
        }));

      const llmOptions: RawMatchupOptionInput[] = footballPredictionIntent
        ? []
        : Array.isArray(rawMatchup.marketOptions)
          ? rawMatchup.marketOptions
              .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
              .map((o) => ({
                market: typeof o.market === 'string' ? o.market : 'Market Option',
                selection: typeof o.selection === 'string' ? o.selection : 'Selection',
                decimalOdds: typeof o.decimalOdds === 'number' ? o.decimalOdds : undefined,
                openingDecimalOdds:
                  typeof o.openingDecimalOdds === 'number' ? o.openingDecimalOdds : undefined,
                oddsMovement:
                  o.oddsMovement === 'shortening' ||
                  o.oddsMovement === 'drifting' ||
                  o.oddsMovement === 'stable'
                    ? o.oddsMovement
                    : undefined,
                historicalWinRate:
                  typeof o.historicalWinRate === 'number' ? o.historicalWinRate : undefined,
                odds: o.odds,
                estimatedProbability:
                  typeof o.estimatedProbability === 'number' && Number.isFinite(o.estimatedProbability)
                    ? o.estimatedProbability
                    : 0.55,
                downsideRiskNote:
                  typeof o.downsideRiskNote === 'string' ? o.downsideRiskNote : undefined,
                keyRiskFactors: Array.isArray(o.keyRiskFactors)
                  ? o.keyRiskFactors.filter((k): k is string => typeof k === 'string')
                  : undefined,
              }))
          : [];

      const combinedOptions = footballPredictionIntent
        ? []
        : payloadOptions.length > 0 ? payloadOptions : llmOptions;

      const llmChecklist: MatchupExamFactor[] = Array.isArray(rawMatchup.checklist)
        ? rawMatchup.checklist
            .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
            .map((c) => ({
              factor: typeof c.factor === 'string' ? c.factor : 'Matchup Factor',
              status: (c.status === 'favorable' ||
              c.status === 'neutral' ||
              c.status === 'caution' ||
              c.status === 'missing_live_data'
                ? c.status
                : 'neutral') as MatchupExamFactor['status'],
              finding: typeof c.finding === 'string' ? c.finding : '',
            }))
            .filter((c) => c.finding.length > 0)
        : [];

      const missingWarnings: string[] = Array.isArray(rawMatchup.missingLiveDataWarnings)
        ? rawMatchup.missingLiveDataWarnings.filter((w): w is string => typeof w === 'string')
        : [];

      if (groundingSourcesCount === 0 && !task.payload?.lineupsVerified) {
        missingWarnings.push(
          'Live starting lineups, late injury reports, and real-time closing odds were not verified via Search grounding.'
        );
      }

      if (typeof task.payload?.injuryUncertainty === 'string' && task.payload.injuryUncertainty.trim()) {
        missingWarnings.push(task.payload.injuryUncertainty.trim());
      }

      const injuryUpdatesSummary =
        typeof task.payload?.injuryUpdates === 'string'
          ? task.payload.injuryUpdates
          : undefined;

      const matchupTitle =
        typeof task.payload?.matchup === 'string'
          ? task.payload.matchup
          : typeof rawMatchup.matchupTitle === 'string'
            ? rawMatchup.matchupTitle
            : task.intent.slice(0, 90);

      const sportOrGame =
        typeof task.payload?.sport === 'string'
          ? task.payload.sport
          : typeof rawMatchup.sportOrGame === 'string'
            ? rawMatchup.sportOrGame
            : 'Matchup Examination';

      matchupSafetyAnalysis = evaluateMatchupBettingSafety({
        matchupTitle,
        sportOrGame,
        checklist: llmChecklist,
        options: combinedOptions,
        missingLiveDataWarnings: missingWarnings,
        injuryUpdatesSummary,
        groundedSourcesCount: groundingSourcesCount,
        calibration,
      });
    }

    // Attach Safety/Confidence Score & key informing factors to every scenario recommendation
    for (const sc of scenarios) {
      const baseScenarioSafety = sc.probability * 100 * (sc.impact === 'low' ? 1.0 : sc.impact === 'medium' ? 0.92 : 0.82);
      const calibrationBoost =
        calibration.calibrationStatus === 'well_calibrated'
          ? 4
          : calibration.calibrationStatus === 'needs_recalibration'
            ? -5
            : 0;
      const confidenceBlend = (baseScenarioSafety * 0.65) + (overallConfidence * 100 * 0.35) + calibrationBoost;
      sc.safetyConfidenceScore = Number(Math.max(1, Math.min(99, confidenceBlend)).toFixed(1));
      sc.informingFactors = [
        {
          factor: 'Calibrated Outcome Likelihood',
          impact: sc.probability >= 0.7 ? 'positive' : sc.probability < 0.4 ? 'negative' : 'neutral',
          weightPct: 45,
          detail: `Calibrated probability ${Math.round(sc.probability * 100)}% with ${sc.impact} downside impact.`,
        },
        ...(matchupSafetyAnalysis?.safestOption
          ? matchupSafetyAnalysis.safestOption.informingFactors.slice(0, 2)
          : [
              {
                factor: 'Oracle Calibration & Drift',
                impact: (driftReport.status === 'stable'
                  ? 'positive'
                  : driftReport.status === 'drift_detected'
                    ? 'negative'
                    : 'neutral') as SafetyFactorContribution['impact'],
                weightPct: 30,
                detail: driftReport.note,
              },
              {
                factor: 'Quantitative Evidence Support',
                impact: (timeSeriesTrend || bayesianTrace ? 'positive' : 'neutral') as SafetyFactorContribution['impact'],
                weightPct: 25,
                detail: timeSeriesTrend
                  ? `Time-series R²=${timeSeriesTrend.rSquared} (${timeSeriesTrend.direction}).`
                  : bayesianTrace
                    ? `Bayesian posterior ${Math.round(bayesianTrace.posterior * 100)}%.`
                    : `Scenario leading signal: ${sc.leadingIndicator ?? 'Operational metrics'}`,
              },
            ]),
      ];
    }

    const monteCarlo = runMonteCarloSimulation(scenarios, 3000, Date.now() & 0xffff);
    const stressTests = runStressTests(scenarios, monteCarlo);
    const agentSimulation =
      task.payload?.agentSimConfig && typeof task.payload.agentSimConfig === 'object'
        ? runAgentBasedSimulation(task.payload.agentSimConfig as Record<string, number>)
        : undefined;

    const forecastIds: string[] = [];
    if (scenarios.length > 0) {
      const lead = scenarios[0];
      const halfWidth = Math.max(0.05, monteCarlo.stdDev);
      const saved = this.recordForecast({
        taskId: task.id,
        statement: lead.outcome,
        predictedProbability: lead.probability,
        rawProbability: lead.rawProbability,
        confidenceInterval: [
          Number(Math.max(0, lead.probability - halfWidth).toFixed(3)),
          Number(Math.min(1, lead.probability + halfWidth).toFixed(3)),
        ],
      });
      forecastIds.push(saved.id);
    }

    const topDriver = monteCarlo.sensitivityDrivers[0];
    const influentialVariables = Array.from(
      new Set([
        ...monteCarlo.sensitivityDrivers.map((d) => d.outcome),
        ...(context.reasoning?.causalGraph?.rootCauses ?? []),
      ])
    ).slice(0, 6);

    const assumptions = [
      ...(context.reasoning?.tradeoffs ?? []).slice(0, 4),
      'Beta parameter uncertainty modeled with effective concentration kappa=18.',
    ];
    const relevantEvidence = [
      ...(context.reasoning?.evidence ?? []).slice(0, 4),
      ...(timeSeriesTrend ? [`Historical numeric series (${timeSeriesTrend.observations} obs, R²=${timeSeriesTrend.rSquared}).`] : []),
      ...(bayesianTrace ? [`Sequential Bayesian update (${bayesianTrace.steps.length} signal(s), LR=${bayesianTrace.likelihoodRatioProduct}).`] : []),
      ...(hypothesisTest ? [hypothesisTest.interpretation] : []),
    ];
    const uncertainties = [
      ...(context.reasoning?.unknowns ?? []).slice(0, 4),
      ...(matchupSafetyAnalysis?.missingLiveDataWarnings ?? []).slice(0, 3),
      ...(driftReport.recalibrationRecommended ? [driftReport.note] : []),
      'Model confidence does not guarantee future realization; monitor leading indicators.',
    ];

    const defaultNextStep =
      typeof raw.recommendedNextStep === 'string'
        ? raw.recommendedNextStep
        : 'Validate output against host application constraints.';

    const matchupNextStep = matchupSafetyAnalysis
      ? matchupSafetyAnalysis.recommendedStance === 'no_bet_pass'
        ? `No Bet / Pass recommended: ${matchupSafetyAnalysis.noBetReason}`
        : matchupSafetyAnalysis.safestOption
          ? `Safest option: ${matchupSafetyAnalysis.safestOption.market} — ${matchupSafetyAnalysis.safestOption.selection} (safety score ${matchupSafetyAnalysis.safestOption.safetyScore}/100, conservative floor ${Math.round(
              matchupSafetyAnalysis.safestOption.conservativeLowerBound * 100
            )}%). Verify final lineups before committing.`
          : defaultNextStep
      : defaultNextStep;

    const prediction: PredictionOutput = {
      scenarios,
      risks: Array.isArray(raw.risks)
        ? raw.risks.filter((r): r is string => typeof r === 'string').slice(0, 6)
        : [],
      recommendedNextStep: matchupNextStep,
      overallConfidence,
      epistemicNote:
        `Probabilistic ensemble forecast across ${monteCarlo.trials.toLocaleString()} Beta-perturbed Monte Carlo trials` +
        (topDriver
          ? ` (primary variance driver: ${Math.round(topDriver.varianceContribution * 100)}% from "${topDriver.outcome.slice(0, 60)}")`
          : '') +
        '; never treat a forecast as certain solely from high model confidence.',
      horizon:
        typeof task.payload?.horizon === 'string'
          ? task.payload.horizon
          : timeSeriesTrend
            ? `Steps t+1..t+5 (${timeSeriesTrend.observations} historical obs)`
            : 'Near-to-medium operational horizon',
      assumptions,
      relevantEvidence,
      influentialVariables,
      uncertainties,
      monteCarlo,
      timeSeriesTrend,
      seasonality,
      dataQuality,
      bayesianTrace,
      hypothesisTest,
      stressTests,
      agentSimulation,
      driftReport,
      matchupSafetyAnalysis,
      forecastIds,
    };

    context.prediction = prediction;
    this.forecastsGenerated += 1;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: matchupSafetyAnalysis
        ? `Cycle ${context.cycle}: Human matchup audit (${matchupSafetyAnalysis.evaluatedOptions.length} market(s)) -> ${matchupSafetyAnalysis.recommendedStance}${
            matchupSafetyAnalysis.safestOption
              ? ` (${matchupSafetyAnalysis.safestOption.market}: ${matchupSafetyAnalysis.safestOption.selection}, floor ${Math.round(
                  matchupSafetyAnalysis.safestOption.conservativeLowerBound * 100
                )}%)`
              : ''
          }; ${monteCarlo.trials} Beta MC trials.`
        : `Cycle ${context.cycle}: Oracle ran ${monteCarlo.trials} Beta Monte Carlo trials (P50=${monteCarlo.p50}, VaR95=${monteCarlo.valueAtRisk95}, CVaR95=${monteCarlo.conditionalVaR95}${
            timeSeriesTrend ? `, R²=${timeSeriesTrend.rSquared}, ${timeSeriesTrend.anomalies.length} anomaly(s)` : ''
          }${seasonality?.detected ? `, period=${seasonality.dominantPeriod}` : ''}).`,
      data: { ...prediction },
      durationMs: Date.now() - start,
      confidence: overallConfidence,
    };
  }

  getState(): Record<string, unknown> {
    return {
      forecastsGenerated: this.forecastsGenerated,
      calibration: this.getCalibrationStats(),
    };
  }

  reset(): void {
    this.forecastsGenerated = 0;
  }
}
