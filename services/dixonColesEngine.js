/**
 * Apex 90 Quantitative Layer 1 & 2:
 * Time-Decayed Dixon–Coles Bivariate Poisson Engine + Parallel "Two Scouts, One Verdict" Gate
 * (`services/dixonColesEngine.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Features:
 *   - Exponential time-decay weighting: `exp(-xi * daysAgo)` over `match_history`
 *   - Dynamic Elo integration (+65 home advantage + 5-match trajectory delta)
 *   - Full 0–7 x 0–7 bivariate Poisson scoreline matrix with Dixon–Coles tau adjustment (rho = -0.06)
 *   - Coherent single-matrix derivation of 1X2, Double Chance, O/U (0.5/1.5/2.5/3.5), BTTS,
 *     1st/2nd Half Goals, Asian Handicap, Team Totals, Exact Score Top-3, plus Corners/Cards
 *   - League-specific self-learning calibration via `calibrationService.js`
 *   - Parallel "Two Scouts, One Verdict" pre-match gate (`Promise.allSettled`):
 *       Scout A: Deterministic Math Engine (Elo + Dixon–Coles + H2H/Venue verification, <15ms)
 *       Scout B: 2500ms timeout-guarded cached web search for team news/injuries/lineups/suspensions
 */

import { applyCalibrationAdjustment, getCalibrationReport } from './calibrationService.js';
import { getMatchupEloEdge } from './eloRatingService.js';
import { findLiveMatchContext, formatLiveMatchForPrompt } from './liveTrackerService.js';
import { APEX90_BRAND, logger } from './logger.js';
import {
  buildHistoricalContext,
  getTeamHistoricalMatches,
  teamsMatch,
} from './memoryService.js';
import { searchWeb } from './webSearchService.js';
import { formatZambiaDate } from './zambiaTime.js';

export const MIN_PREDICTABLE_CERTAINTY = 76;
export const MIN_WEIGHTED_MATCHES_PER_TEAM = 8;
export const DIXON_COLES_XI = 0.0045;
export const DIXON_COLES_RHO = -0.06;
export const MAX_GOALS_MATRIX = 7;
export const SCOUT_B_TIMEOUT_MS = 2500;

const TEAM_NEWS_CACHE_TTL_MS = 30 * 60 * 1000;
const teamNewsRiskCache = new Map();

const KNOWN_DERBY_PAIRS = [
  ['arsenal', 'tottenham hotspur'],
  ['arsenal', 'chelsea'],
  ['liverpool', 'everton'],
  ['liverpool', 'manchester united'],
  ['manchester united', 'manchester city'],
  ['real madrid', 'barcelona'],
  ['real madrid', 'atletico madrid'],
  ['inter milan', 'ac milan'],
  ['inter milan', 'juventus'],
  ['ac milan', 'juventus'],
  ['roma', 'lazio'],
  ['bayern munich', 'borussia dortmund'],
  ['celtic', 'rangers'],
  ['paris saint germain', 'marseille'],
  ['ajax', 'feyenoord'],
  ['benfica', 'porto'],
  ['boca juniors', 'river plate'],
  ['zesco united', 'nkana'],
  ['power dynamos', 'nkana'],
  ['kaizer chiefs', 'orlando pirates'],
  ['al ahly', 'zamalek'],
];

const FACTORIALS = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function factorial(n) {
  if (n >= 0 && n < FACTORIALS.length) return FACTORIALS[n];
  let out = 1;
  for (let i = 2; i <= n; i += 1) out *= i;
  return out;
}

export function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  return (Math.exp(-lambda) * Math.pow(lambda, k)) / factorial(k);
}

export function poissonTailGe(minCount, lambda) {
  let cumulativeLt = 0;
  for (let k = 0; k < minCount; k += 1) {
    cumulativeLt += poissonPmf(k, lambda);
  }
  return clamp(1 - cumulativeLt, 0.02, 0.97);
}

/**
 * Exponential time-decay weight `exp(-xi * daysAgo)`.
 * Falls back cleanly to index-based decay only when date is unparseable.
 */
export function computeMatchDecayWeight(indexFromLatest, matchDateStr, referenceMs = Date.now(), xi = DIXON_COLES_XI) {
  let daysAgo = indexFromLatest * 6;
  if (matchDateStr) {
    const parsed = Date.parse(`${String(matchDateStr).slice(0, 10)}T12:00:00Z`);
    if (!Number.isNaN(parsed)) {
      daysAgo = Math.max(0, (referenceMs - parsed) / 86_400_000);
    }
  }
  // Apply smooth exponential time-decay exp(-xi * daysAgo) with slight recency emphasis for latest 5
  const rawExp = Math.exp(-xi * daysAgo);
  const recencyBoost = indexFromLatest < 5 ? 1.05 : 1.0;
  return clamp(rawExp * recencyBoost, 0.08, 1.05);
}

/**
 * Dixon–Coles (1997) tau low-score correlation adjustment.
 * With rho ≈ -0.06, raises probability of 0-0 and 1-1 tight draws and corrects 1-0 / 0-1 bias.
 */
export function dixonColesTau(homeGoals, awayGoals, lambdaHome, lambdaAway, rho = DIXON_COLES_RHO) {
  if (homeGoals === 0 && awayGoals === 0) {
    return Math.max(0.05, 1 - lambdaHome * lambdaAway * rho);
  }
  if (homeGoals === 0 && awayGoals === 1) {
    return Math.max(0.05, 1 + lambdaHome * rho);
  }
  if (homeGoals === 1 && awayGoals === 0) {
    return Math.max(0.05, 1 + lambdaAway * rho);
  }
  if (homeGoals === 1 && awayGoals === 1) {
    return Math.max(0.05, 1 - rho);
  }
  return 1.0;
}

/**
 * Builds the full 0–7 x 0–7 Dixon–Coles normalized scoreline matrix and derives
 * every football market coherently from that single probability distribution.
 */
export function buildDixonColesMatrix(
  lambdaHome,
  lambdaAway,
  {
    rho = DIXON_COLES_RHO,
    maxGoals = MAX_GOALS_MATRIX,
    baseGoalsHome = 0,
    baseGoalsAway = 0,
  } = {},
) {
  const safeLH = clamp(Number(lambdaHome) || 1.35, 0.08, 4.5);
  const safeLA = clamp(Number(lambdaAway) || 1.15, 0.08, 4.5);
  const isInPlayOffset = baseGoalsHome > 0 || baseGoalsAway > 0;

  const cells = [];
  let totalMass = 0;

  for (let h = 0; h <= maxGoals; h += 1) {
    const ph = poissonPmf(h, safeLH);
    for (let a = 0; a <= maxGoals; a += 1) {
      const pa = poissonPmf(a, safeLA);
      const tau = isInPlayOffset ? 1.0 : dixonColesTau(h, a, safeLH, safeLA, rho);
      const rawP = Math.max(0, ph * pa * tau);
      totalMass += rawP;
      cells.push({
        remHome: h,
        remAway: a,
        homeGoals: baseGoalsHome + h,
        awayGoals: baseGoalsAway + a,
        rawP,
      });
    }
  }

  const norm = totalMass > 0 ? totalMass : 1;
  let pHome = 0;
  let pDraw = 0;
  let pAway = 0;
  let pOver05 = 0;
  let pOver15 = 0;
  let pOver25 = 0;
  let pOver35 = 0;
  let pBttsYes = 0;
  let pHomeOver05 = 0;
  let pAwayOver05 = 0;
  let pHomeOver15 = 0;
  let pAwayOver15 = 0;

  // Asian Handicap accumulators
  let pHomeMinus05 = 0;
  let pAwayMinus05 = 0;
  let pHomeMinus15 = 0;
  let pAwayMinus15 = 0;
  let pHomePlus15 = 0;
  let pAwayPlus15 = 0;

  const scorelines = [];

  for (const cell of cells) {
    const p = cell.rawP / norm;
    const h = cell.homeGoals;
    const a = cell.awayGoals;
    const total = h + a;

    scorelines.push({
      score: `${h}-${a}`,
      homeGoals: h,
      awayGoals: a,
      probability: p,
    });

    if (h > a) pHome += p;
    else if (h === a) pDraw += p;
    else pAway += p;

    if (total >= 1) pOver05 += p;
    if (total >= 2) pOver15 += p;
    if (total >= 3) pOver25 += p;
    if (total >= 4) pOver35 += p;
    if (h > 0 && a > 0) pBttsYes += p;
    if (h >= 1) pHomeOver05 += p;
    if (a >= 1) pAwayOver05 += p;
    if (h >= 2) pHomeOver15 += p;
    if (a >= 2) pAwayOver15 += p;

    if (h - 0.5 > a) pHomeMinus05 += p;
    if (a - 0.5 > h) pAwayMinus05 += p;
    if (h - 1.5 > a) pHomeMinus15 += p;
    if (a - 1.5 > h) pAwayMinus15 += p;
    if (h + 1.5 > a) pHomePlus15 += p;
    if (a + 1.5 > h) pAwayPlus15 += p;
  }

  // Exact Score Top-3
  scorelines.sort((x, y) => y.probability - x.probability);
  const exactScoreTop3 = scorelines.slice(0, 3).map((s) => ({
    score: s.score,
    probabilityPct: Number((s.probability * 100).toFixed(1)),
    fairOdds: Number((1 / Math.max(0.01, s.probability)).toFixed(2)),
  }));

  // 1st Half & 2nd Half coherent bivariate distributions (44% 1H share, 56% 2H share)
  const lambda1hHome = clamp(safeLH * 0.44, 0.04, 2.2);
  const lambda1hAway = clamp(safeLA * 0.44, 0.04, 2.2);
  const lambda2hHome = clamp(safeLH * 0.56, 0.05, 2.6);
  const lambda2hAway = clamp(safeLA * 0.56, 0.05, 2.6);

  let p1h00 = 0;
  let p1h10 = 0;
  let p1h01 = 0;
  let p1hNorm = 0;
  for (let h = 0; h <= 4; h += 1) {
    for (let a = 0; a <= 4; a += 1) {
      const p =
        poissonPmf(h, lambda1hHome) *
        poissonPmf(a, lambda1hAway) *
        dixonColesTau(h, a, lambda1hHome, lambda1hAway, rho);
      p1hNorm += p;
      if (h === 0 && a === 0) p1h00 += p;
      if (h === 1 && a === 0) p1h10 += p;
      if (h === 0 && a === 1) p1h01 += p;
    }
  }
  const p1hZero = p1h00 / (p1hNorm || 1);
  const p1hOneOrLess = (p1h00 + p1h10 + p1h01) / (p1hNorm || 1);
  const p1hOver05 = clamp(1 - p1hZero, 0.18, 0.94);
  const p1hUnder15 = clamp(p1hOneOrLess, 0.25, 0.92);

  let p2hZero = 0;
  let p2hNorm = 0;
  for (let h = 0; h <= 4; h += 1) {
    for (let a = 0; a <= 4; a += 1) {
      const p =
        poissonPmf(h, lambda2hHome) *
        poissonPmf(a, lambda2hAway) *
        dixonColesTau(h, a, lambda2hHome, lambda2hAway, rho);
      p2hNorm += p;
      if (h === 0 && a === 0) p2hZero += p;
    }
  }
  const p2hOver05 = clamp(1 - p2hZero / (p2hNorm || 1), 0.25, 0.95);

  const decisiveSum = pHome + pAway || 1;
  const pHomeDnb = clamp(pHome / decisiveSum, 0.08, 0.94);
  const pAwayDnb = clamp(pAway / decisiveSum, 0.06, 0.92);

  return {
    lambdaHome: Number(safeLH.toFixed(2)),
    lambdaAway: Number(safeLA.toFixed(2)),
    rho,
    maxGoals,
    totalMass: Number(totalMass.toFixed(6)),
    pHome,
    pDraw,
    pAway,
    pDouble1X: clamp(pHome + pDraw, 0.08, 0.98),
    pDoubleX2: clamp(pAway + pDraw, 0.08, 0.98),
    pDouble12: clamp(pHome + pAway, 0.25, 0.96),
    pOver05: clamp(pOver05, 0.2, 0.99),
    pUnder05: clamp(1 - pOver05, 0.01, 0.8),
    pOver15: clamp(pOver15, 0.15, 0.97),
    pUnder15: clamp(1 - pOver15, 0.03, 0.85),
    pOver25: clamp(pOver25, 0.08, 0.95),
    pUnder25: clamp(1 - pOver25, 0.05, 0.92),
    pOver35: clamp(pOver35, 0.03, 0.9),
    pUnder35: clamp(1 - pOver35, 0.1, 0.97),
    pBttsYes: clamp(pBttsYes, 0.08, 0.92),
    pBttsNo: clamp(1 - pBttsYes, 0.08, 0.92),
    pHomeOver05: clamp(pHomeOver05, 0.15, 0.96),
    pAwayOver05: clamp(pAwayOver05, 0.12, 0.95),
    pHomeOver15: clamp(pHomeOver15, 0.08, 0.88),
    pAwayOver15: clamp(pAwayOver15, 0.06, 0.85),
    pFirstHalfOver05: p1hOver05,
    pFirstHalfUnder15: p1hUnder15,
    pSecondHalfOver05: p2hOver05,
    pHomeDnb,
    pAwayDnb,
    pHomeMinus05: clamp(pHomeMinus05, 0.05, 0.92),
    pAwayMinus05: clamp(pAwayMinus05, 0.05, 0.92),
    pHomeMinus15: clamp(pHomeMinus15, 0.03, 0.85),
    pAwayMinus15: clamp(pAwayMinus15, 0.03, 0.85),
    pHomePlus15: clamp(pHomePlus15, 0.2, 0.97),
    pAwayPlus15: clamp(pAwayPlus15, 0.2, 0.97),
    exactScoreTop3,
  };
}

/**
 * Summarizes time-decayed venue-specific statistics (`exp(-xi * daysAgo)`),
 * xG / SOT proxies, weighted Corners/Cards distributions, and variance flags.
 */
export function summarizeWeightedVenueStats(
  matches,
  targetVenue = 'all',
  referenceMs = Date.now(),
) {
  const allList = Array.isArray(matches) ? matches : [];
  if (allList.length === 0) {
    return {
      n: 0,
      venueCount: 0,
      weightedSample: 0,
      venueWeightedSample: 0,
      avgGf: 1.25,
      avgGa: 1.25,
      avgXgFor: 1.25,
      avgXgAgainst: 1.25,
      avgSotFor: null,
      avgSotAgainst: null,
      cleanSheetRate: 0.28,
      winRate: 0.36,
      nonLossRate: 0.64,
      over15Rate: 0.72,
      over25Rate: 0.48,
      under35Rate: 0.74,
      bttsRate: 0.48,
      scoredAtLeast1Rate: 0.7,
      concededAtLeast1Rate: 0.7,
      lostBy2PlusRate: 0.18,
      avgCorners: null,
      avgCards: null,
      cornerSamples: [],
      cardSamples: [],
      sotSamples: [],
      shotsTotalSamples: [],
      shotsForSamples: [],
      foulSamples: [],
      offsideSamples: [],
      bookingPointsSamples: [],
      avgShotsFor: null,
      avgFoulsTotal: null,
      avgOffsidesTotal: null,
      weightedCornerEntries: [],
      weightedCardEntries: [],
      marginStdDev: 0,
      pointsStdDev: 0,
      isErratic: false,
      lastMatchDate: null,
    };
  }

  let totalWeightedSample = 0;
  let o15Weight = 0;
  let o25Weight = 0;
  let u35Weight = 0;
  let bttsWeight = 0;

  const recentWindow = allList.slice(0, 10);
  const marginValues = [];
  const marginWeights = [];
  const pointsValues = [];
  let hasWinInLast5 = false;
  let hasLossInLast5 = false;

  const weightedCornerEntries = [];
  const weightedCardEntries = [];
  const corners = [];
  const cards = [];
  const sots = [];
  const shotsTotals = [];
  const shotsFors = [];
  const fouls = [];
  const offsides = [];
  const bookingPoints = [];

  for (let i = 0; i < allList.length; i += 1) {
    const m = allList[i];
    const w = computeMatchDecayWeight(i, m.date, referenceMs);
    const s = Number(m.goalsFor ?? 0);
    const c = Number(m.goalsAgainst ?? 0);
    totalWeightedSample += w;
    if (s + c >= 2) o15Weight += w;
    if (s + c >= 3) o25Weight += w;
    if (s + c <= 3) u35Weight += w;
    if (s > 0 && c > 0) bttsWeight += w;

    if (typeof m.cornersTotal === 'number' && Number.isFinite(m.cornersTotal) && m.cornersTotal >= 0) {
      corners.push(m.cornersTotal);
      weightedCornerEntries.push({ value: m.cornersTotal, weight: w });
    }
    if (typeof m.cardsTotal === 'number' && Number.isFinite(m.cardsTotal) && m.cardsTotal >= 0) {
      cards.push(m.cardsTotal);
      weightedCardEntries.push({ value: m.cardsTotal, weight: w });
    }
    if (typeof m.sotFor === 'number' && Number.isFinite(m.sotFor) && m.sotFor >= 0) {
      sots.push(m.sotFor);
    }
    if (typeof m.shotsTotal === 'number' && Number.isFinite(m.shotsTotal) && m.shotsTotal >= 0) {
      shotsTotals.push(m.shotsTotal);
    }
    if (typeof m.shotsFor === 'number' && Number.isFinite(m.shotsFor) && m.shotsFor >= 0) {
      shotsFors.push(m.shotsFor);
    }
    if (typeof m.foulsTotal === 'number' && Number.isFinite(m.foulsTotal) && m.foulsTotal >= 0) {
      fouls.push(m.foulsTotal);
    }
    if (typeof m.offsidesTotal === 'number' && Number.isFinite(m.offsidesTotal) && m.offsidesTotal >= 0) {
      offsides.push(m.offsidesTotal);
    }
    if (typeof m.bookingPointsTotal === 'number' && Number.isFinite(m.bookingPointsTotal) && m.bookingPointsTotal >= 0) {
      bookingPoints.push(m.bookingPointsTotal);
    }

    if (i < recentWindow.length) {
      marginValues.push(s - c);
      marginWeights.push(w);
      pointsValues.push(s > c ? 3 : s === c ? 1 : 0);
      if (i < 5) {
        if (s > c) hasWinInLast5 = true;
        if (s < c) hasLossInLast5 = true;
      }
    }
  }

  const rwWeightSum = marginWeights.reduce((a, b) => a + b, 0) || 1;
  const meanMargin =
    marginValues.reduce((acc, val, idx) => acc + val * marginWeights[idx], 0) / rwWeightSum;
  const varianceMargin =
    marginValues.reduce(
      (acc, val, idx) => acc + marginWeights[idx] * Math.pow(val - meanMargin, 2),
      0,
    ) / rwWeightSum;
  const marginStdDev = Number(Math.sqrt(varianceMargin).toFixed(2));

  const meanPts =
    pointsValues.reduce((acc, val, idx) => acc + val * marginWeights[idx], 0) / rwWeightSum;
  const variancePts =
    pointsValues.reduce(
      (acc, val, idx) => acc + marginWeights[idx] * Math.pow(val - meanPts, 2),
      0,
    ) / rwWeightSum;
  const pointsStdDev = Number(Math.sqrt(variancePts).toFixed(2));

  const isErratic =
    recentWindow.length >= 5 &&
    (marginStdDev >= 1.95 ||
      (pointsStdDev >= 1.38 && hasWinInLast5 && hasLossInLast5 && marginStdDev >= 1.68));

  // Strict Home-at-Home or Away-at-Away filter
  const venueFiltered =
    targetVenue === 'home'
      ? allList.filter((m) => m.isHome === true)
      : targetVenue === 'away'
        ? allList.filter((m) => m.isHome === false)
        : allList;

  const pool = venueFiltered.length >= 3 ? venueFiltered : allList;

  let wSum = 0;
  let gfSum = 0;
  let gaSum = 0;
  let xgForSum = 0;
  let xgAgainstSum = 0;
  let xgWeight = 0;
  let sotForSum = 0;
  let sotAgainstSum = 0;
  let sotWeight = 0;
  let csWeight = 0;
  let winWeight = 0;
  let nonLossWeight = 0;
  let scored1Weight = 0;
  let conceded1Weight = 0;
  let lostBy2Weight = 0;

  for (let i = 0; i < pool.length; i += 1) {
    const m = pool[i];
    const w = computeMatchDecayWeight(i, m.date, referenceMs);
    const s = Number(m.goalsFor ?? 0);
    const c = Number(m.goalsAgainst ?? 0);

    wSum += w;
    gfSum += s * w;
    gaSum += c * w;
    if (c === 0) csWeight += w;
    if (s > c) winWeight += w;
    if (s >= c) nonLossWeight += w;
    if (s >= 1) scored1Weight += w;
    if (c >= 1) conceded1Weight += w;
    if (c - s >= 2) lostBy2Weight += w;

    if (typeof m.xgFor === 'number' && Number.isFinite(m.xgFor)) {
      const xgA =
        typeof m.xgAgainst === 'number' && Number.isFinite(m.xgAgainst) ? m.xgAgainst : c;
      xgForSum += m.xgFor * w;
      xgAgainstSum += xgA * w;
      xgWeight += w;
    } else if (typeof m.sotFor === 'number' && Number.isFinite(m.sotFor)) {
      const sotA =
        typeof m.sotAgainst === 'number' && Number.isFinite(m.sotAgainst) ? m.sotAgainst : 3.5;
      const xgProxyFor = 0.29 * m.sotFor + 0.35;
      const xgProxyAgainst = 0.29 * sotA + 0.35;
      xgForSum += xgProxyFor * w * 0.7;
      xgAgainstSum += xgProxyAgainst * w * 0.7;
      xgWeight += w * 0.7;
    }

    if (typeof m.sotFor === 'number' && Number.isFinite(m.sotFor)) {
      sotForSum += m.sotFor * w;
      sotAgainstSum += (typeof m.sotAgainst === 'number' ? m.sotAgainst : 3.5) * w;
      sotWeight += w;
    }
  }

  const denom = wSum || 1;
  const avgGf = Number((gfSum / denom).toFixed(3));
  const avgGa = Number((gaSum / denom).toFixed(3));
  const avgXgFor = xgWeight > 0 ? Number((xgForSum / xgWeight).toFixed(3)) : avgGf;
  const avgXgAgainst = xgWeight > 0 ? Number((xgAgainstSum / xgWeight).toFixed(3)) : avgGa;

  const avgCorners =
    weightedCornerEntries.length >= 3
      ? weightedCornerEntries.reduce((s, e) => s + e.value * e.weight, 0) /
        (weightedCornerEntries.reduce((s, e) => s + e.weight, 0) || 1)
      : null;
  const avgCards =
    weightedCardEntries.length >= 3
      ? weightedCardEntries.reduce((s, e) => s + e.value * e.weight, 0) /
        (weightedCardEntries.reduce((s, e) => s + e.weight, 0) || 1)
      : null;

  return {
    n: allList.length,
    venueCount: venueFiltered.length,
    weightedSample: Number(totalWeightedSample.toFixed(2)),
    venueWeightedSample: Number(wSum.toFixed(2)),
    avgGf,
    avgGa,
    avgXgFor,
    avgXgAgainst,
    avgSotFor: sotWeight > 0 ? Number((sotForSum / sotWeight).toFixed(2)) : null,
    avgSotAgainst: sotWeight > 0 ? Number((sotAgainstSum / sotWeight).toFixed(2)) : null,
    cleanSheetRate: clamp(csWeight / denom, 0.05, 0.85),
    winRate: clamp(winWeight / denom, 0.05, 0.9),
    nonLossRate: clamp(nonLossWeight / denom, 0.15, 0.95),
    over15Rate: clamp(o15Weight / (totalWeightedSample || 1), 0.35, 0.95),
    over25Rate: clamp(o25Weight / (totalWeightedSample || 1), 0.15, 0.9),
    under35Rate: clamp(u35Weight / (totalWeightedSample || 1), 0.3, 0.94),
    bttsRate: clamp(bttsWeight / (totalWeightedSample || 1), 0.15, 0.9),
    scoredAtLeast1Rate: clamp(scored1Weight / denom, 0.25, 0.96),
    concededAtLeast1Rate: clamp(conceded1Weight / denom, 0.2, 0.94),
    lostBy2PlusRate: clamp(lostBy2Weight / denom, 0.04, 0.72),
    avgCorners,
    avgCards,
    avgShotsFor:
      shotsFors.length >= 3
        ? Number((shotsFors.reduce((s, v) => s + v, 0) / shotsFors.length).toFixed(2))
        : null,
    avgFoulsTotal:
      fouls.length >= 3
        ? Number((fouls.reduce((s, v) => s + v, 0) / fouls.length).toFixed(2))
        : null,
    avgOffsidesTotal:
      offsides.length >= 3
        ? Number((offsides.reduce((s, v) => s + v, 0) / offsides.length).toFixed(2))
        : null,
    cornerSamples: corners,
    cardSamples: cards,
    sotSamples: sots,
    shotsTotalSamples: shotsTotals,
    shotsForSamples: shotsFors,
    foulSamples: fouls,
    offsideSamples: offsides,
    bookingPointsSamples: bookingPoints,
    weightedCornerEntries,
    weightedCardEntries,
    marginStdDev,
    pointsStdDev,
    isErratic,
    lastMatchDate: allList[0]?.date || null,
  };
}

function isKnownDerbyMatch(homeTeam, awayTeam) {
  return KNOWN_DERBY_PAIRS.some(
    ([a, b]) =>
      (teamsMatch(homeTeam, a) && teamsMatch(awayTeam, b)) ||
      (teamsMatch(homeTeam, b) && teamsMatch(awayTeam, a)),
  );
}

/**
 * Inspects team news snippets, fixture congestion (<72h), rotation risks, and derby volatility.
 */
export function inspectContextRiskSignals({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  kickoffUtc = '',
  homeHistory = [],
  awayHistory = [],
  sources = [],
  extraText = '',
} = {}) {
  const targetMs =
    kickoffUtc && !Number.isNaN(Date.parse(kickoffUtc)) ? Date.parse(kickoffUtc) : Date.now();
  const combinedText = [
    extraText,
    ...(Array.isArray(sources) ? sources.map((s) => `${s?.title || ''} ${s?.snippet || ''}`) : []),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  let injuryPenalty = 0;
  let congestionPenalty = 0;
  const reasons = [];

  const severeAbsenceRegex =
    /\b(ruled out|out injured|sidelined|miss(?:es|ing) (?:the )?(?:match|clash|game)|suspended|acl|hamstring injury)\b/;
  const keyRoleRegex =
    /\b(striker|top scorer|forward|number 9|goalkeeper|keeper|gk|captain|skipper|star|playmaker|key defender)\b/g;

  const sentencePool = combinedText.split(/(?<=[.!?\n])\s+/);
  let severeMatches = 0;
  for (const sent of sentencePool) {
    if (severeAbsenceRegex.test(sent)) {
      const roleHits = sent.match(keyRoleRegex);
      if (roleHits && roleHits.length > 0) {
        severeMatches += roleHits.length;
      }
    }
  }
  if (severeMatches >= 2) {
    injuryPenalty = 15;
    reasons.push('Multiple confirmed key/star player absences (-15% certainty)');
  } else if (
    severeMatches === 1 ||
    (severeAbsenceRegex.test(combinedText) &&
      /\b(?:injury blow|major doubt|key absence|star out)\b/.test(combinedText))
  ) {
    injuryPenalty = 12;
    reasons.push('Confirmed key starter/striker/goalkeeper injury risk (-12% certainty)');
  } else if (/\b(?:injury doubts?|late fitness test|illness doubt|sweating on fitness)\b/.test(combinedText)) {
    injuryPenalty = 10;
    reasons.push('Lineup uncertainty / late fitness doubts (-10% certainty)');
  }

  const checkCongestion = (hist, label) => {
    const latest = hist?.[0]?.date;
    if (!latest) return false;
    const latestMs = Date.parse(`${String(latest).slice(0, 10)}T15:00:00Z`);
    if (Number.isNaN(latestMs)) return false;
    const hoursBetween = (targetMs - latestMs) / 3_600_000;
    if (hoursBetween >= 0 && hoursBetween < 72) {
      return `${label} played ${Math.round(hoursBetween)}h ago (<72h recovery)`;
    }
    return false;
  };

  const homeCongestion = checkCongestion(homeHistory, homeTeam || 'Home');
  const awayCongestion = checkCongestion(awayHistory, awayTeam || 'Away');
  const textCongestion = /\b(fixture congestion|3 games in \d+ days|short turnaround|48 hours|72 hours)\b/.test(
    combinedText,
  );
  const rotationRisk = /\b(dead rubber|already qualified|already eliminated|heavy rotation|rest key players|b-team|youth lineup)\b/.test(
    combinedText,
  );

  if (homeCongestion || awayCongestion || textCongestion || rotationRisk) {
    congestionPenalty = 10;
    if (homeCongestion || awayCongestion) {
      reasons.push(
        `Fixture congestion: ${[homeCongestion, awayCongestion].filter(Boolean).join('; ')} (-10% certainty)`,
      );
    } else if (rotationRisk) {
      reasons.push('Dead-rubber / heavy cup rotation risk detected (-10% certainty)');
    } else {
      reasons.push('Heavy fixture congestion reported in team news (-10% certainty)');
    }
  }

  const isDerbyOrSixPointer =
    isKnownDerbyMatch(homeTeam, awayTeam) ||
    /\b(derby|local rivals|fierce rivalry|relegation six[- ]pointer|relegation battle|must[- ]win relegation|title decider)\b/i.test(
      `${competition} ${combinedText}`,
    );

  if (isDerbyOrSixPointer) {
    reasons.push('Derby / relegation six-pointer volatility: tightening 1X2 thresholds');
  }

  return {
    injuryPenalty,
    congestionPenalty,
    isDerbyOrSixPointer,
    reasons,
    totalContextPenalty: injuryPenalty + congestionPenalty,
  };
}

function getTeamNewsCacheKey(homeTeam, awayTeam, dateIso) {
  return `${String(homeTeam || '').toLowerCase().trim()}::${String(awayTeam || '').toLowerCase().trim()}::${dateIso}`;
}

export function getCachedTeamNewsRisk(homeTeam, awayTeam, dateIso = formatZambiaDate()) {
  const key = getTeamNewsCacheKey(homeTeam, awayTeam, dateIso);
  const hit = teamNewsRiskCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.createdAt > TEAM_NEWS_CACHE_TTL_MS) {
    teamNewsRiskCache.delete(key);
    return null;
  }
  return hit;
}

/**
 * Scout B helper: 2500ms timeout-guarded cached web search for
 * `"{homeTeam} vs {awayTeam} team news injuries lineup suspension {YYYY-MM-DD}"`.
 */
export async function runScoutBInjurySearch({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  date = formatZambiaDate(),
  kickoffUtc = '',
  homeHistory = [],
  awayHistory = [],
  bypassCache = false,
  timeoutMs = SCOUT_B_TIMEOUT_MS,
} = {}) {
  const startedAt = Date.now();
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const dateIso = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '').slice(0, 10))
    ? String(date).slice(0, 10)
    : formatZambiaDate();

  let webRes = null;
  let timedOut = false;
  let cached = false;

  const cacheHit = !bypassCache ? getCachedTeamNewsRisk(cleanHome, cleanAway, dateIso) : null;
  if (cacheHit) {
    webRes = cacheHit.webRes;
    cached = true;
  } else if (cleanHome && cleanAway) {
    const query = `${cleanHome} vs ${cleanAway} team news injuries lineup suspension ${dateIso}`;
    const budgetMs = Math.max(800, Math.min(Number(timeoutMs) || SCOUT_B_TIMEOUT_MS, 2300));
    const timeoutToken = Symbol('scout_b_timeout');
    const raceOutcome = await Promise.race([
      searchWeb(query, {
        focus: 'injuries',
        topic: 'news',
        maxResults: 4,
        deepAnalysis: false,
        verifyLimit: 0,
        timeoutMs: budgetMs,
        totalBudgetMs: budgetMs,
        bypassCache: Boolean(bypassCache),
      }).catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(timeoutToken), timeoutMs)),
    ]);

    if (raceOutcome === timeoutToken) {
      timedOut = true;
    } else {
      webRes = raceOutcome;
      teamNewsRiskCache.set(getTeamNewsCacheKey(cleanHome, cleanAway, dateIso), {
        createdAt: Date.now(),
        webRes,
      });
    }
  }

  const sources = Array.isArray(webRes?.sources) ? webRes.sources : [];
  const risk = inspectContextRiskSignals({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition,
    kickoffUtc,
    homeHistory,
    awayHistory,
    sources,
    extraText: webRes?.llmContext || '',
  });

  const liveFeedAvailable = !timedOut && (sources.length > 0 || Boolean(webRes?.llmContext));
  const statusNote = timedOut
    ? 'No live injury feed available (Scout B timed out gracefully)'
    : !liveFeedAvailable
      ? 'No live injury feed available'
      : `Scout B checked ${sources.length} team-news source(s)`;

  return {
    ...risk,
    sources,
    cached,
    timedOut,
    liveFeedAvailable,
    statusNote,
    queryDate: dateIso,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * Computes Scout A readiness & Elo + venue-split statistical sample metrics (`<15ms` once warm).
 */
export function runScoutAReadiness({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  kickoffUtc = '',
  minCertainty = MIN_PREDICTABLE_CERTAINTY,
  matchContext = null,
  includeHistoricalBlock = true,
  scoutBResult = null,
  silent = false,
} = {}) {
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const threshold =
    typeof minCertainty === 'number' && Number.isFinite(minCertainty)
      ? minCertainty
      : MIN_PREDICTABLE_CERTAINTY;

  const homeHistory = cleanHome ? getTeamHistoricalMatches(cleanHome, 50) : [];
  const awayHistory = cleanAway ? getTeamHistoricalMatches(cleanAway, 50) : [];
  const targetRefMs =
    kickoffUtc && !Number.isNaN(Date.parse(kickoffUtc)) ? Date.parse(kickoffUtc) : Date.now();

  const homeVenueStats = summarizeWeightedVenueStats(homeHistory, 'home', targetRefMs);
  const awayVenueStats = summarizeWeightedVenueStats(awayHistory, 'away', targetRefMs);
  const eloEdge =
    cleanHome && cleanAway ? getMatchupEloEdge(cleanHome, cleanAway) : null;

  const histCtx =
    cleanHome && cleanAway
      ? buildHistoricalContext({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition,
          includeBlock: includeHistoricalBlock,
        })
      : { block: '', hasHistory: false, h2hCount: 0, h2hMeetings: [] };
  const h2hMeetings = Array.isArray(histCtx?.h2hMeetings) ? histCtx.h2hMeetings : [];
  const h2hCount = h2hMeetings.length;

  const homeSample = homeHistory.length;
  const awaySample = awayHistory.length;
  const homeWeightedSample = homeVenueStats.weightedSample;
  const awayWeightedSample = awayVenueStats.weightedSample;

  // Quantitative Certainty Score (0..98 before risk penalties)
  const weightedDepthScore =
    Math.min(homeWeightedSample, 14) * 1.5 + Math.min(awayWeightedSample, 14) * 1.5; // max 42
  const venueDepthScore =
    Math.min(homeVenueStats.venueCount, 7) + Math.min(awayVenueStats.venueCount, 7); // max 14
  const h2hBonus = Math.min(h2hCount, 6) * 2; // max 12

  const recentActivityMs = 30 * 86_400_000;
  const homeFresh =
    homeVenueStats.lastMatchDate &&
    Math.abs(targetRefMs - Date.parse(homeVenueStats.lastMatchDate)) <= recentActivityMs;
  const awayFresh =
    awayVenueStats.lastMatchDate &&
    Math.abs(targetRefMs - Date.parse(awayVenueStats.lastMatchDate)) <= recentActivityMs;
  const recencyBonus = homeFresh && awayFresh ? 5 : homeFresh || awayFresh ? 2 : 0;

  const hasKickoff = Boolean(kickoffUtc && !Number.isNaN(Date.parse(kickoffUtc)));
  const hasCompetition = Boolean(
    competition && competition !== 'Global Football' && competition !== 'Football Match',
  );
  const hasLiveApi = Boolean(
    matchContext?.structuredProvider ||
      matchContext?.standings?.home ||
      matchContext?.standings?.away ||
      matchContext?.homeForm?.overallLast5?.matchesCounted > 0 ||
      matchContext?.awayForm?.overallLast5?.matchesCounted > 0,
  );
  const hasWebIntel =
    (Array.isArray(matchContext?.sources) && matchContext.sources.length > 0) ||
    (Array.isArray(scoutBResult?.sources) && scoutBResult.sources.length > 0);
  const eloKnownBonus = eloEdge?.home?.known && eloEdge?.away?.known ? 3 : 0;

  const deepArchiveFloor =
    homeWeightedSample >= 15 && awayWeightedSample >= 15 && h2hCount >= 4 && eloKnownBonus > 0
      ? 7
      : 2;

  const telemetryBonus =
    (hasLiveApi ? 11 : hasWebIntel ? 8 : deepArchiveFloor) +
    (hasKickoff ? 5 : 0) +
    (hasCompetition ? 4 : 0) +
    eloKnownBonus +
    (homeHistory.some((m) => m.cornersTotal !== null || m.xgFor !== null) ||
    awayHistory.some((m) => m.cornersTotal !== null || m.xgFor !== null)
      ? 3
      : 0);

  const rawCertainty = clamp(
    weightedDepthScore + venueDepthScore + h2hBonus + recencyBonus + telemetryBonus,
    12,
    98,
  );

  // Merge Scout B + cached team news + matchContext sources for risk check
  const dateIso = kickoffUtc ? formatZambiaDate(kickoffUtc) : formatZambiaDate();
  const cachedNews = scoutBResult ? null : getCachedTeamNewsRisk(cleanHome, cleanAway, dateIso);
  const mergedSources = [
    ...(Array.isArray(matchContext?.sources) ? matchContext.sources : []),
    ...(Array.isArray(scoutBResult?.sources) ? scoutBResult.sources : []),
    ...(cachedNews?.webRes?.sources || []),
  ];

  const contextRisk = inspectContextRiskSignals({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition,
    kickoffUtc,
    homeHistory,
    awayHistory,
    sources: mergedSources,
    extraText:
      matchContext?.teamNewsText ||
      matchContext?.injurySummary ||
      cachedNews?.webRes?.llmContext ||
      '',
  });

  const erraticTeams = [];
  if (homeVenueStats.isErratic) {
    erraticTeams.push(`${cleanHome} (stdDev=${homeVenueStats.marginStdDev})`);
  }
  if (awayVenueStats.isErratic) {
    erraticTeams.push(`${cleanAway} (stdDev=${awayVenueStats.marginStdDev})`);
  }
  const variancePenalty = erraticTeams.length > 0 ? 12 : 0;

  // Apply league calibration certainty shift if league historically underperforms
  let leagueCalibrationCertaintyOffset = 0;
  if (competition && competition !== 'Global Football') {
    const calCheck = applyCalibrationAdjustment({
      market: 'Goals',
      selection: 'Over 1.5 Goals',
      league: competition,
      rawProbability: 80,
    });
    if (calCheck.leagueOffset < -2) {
      leagueCalibrationCertaintyOffset = Math.round(clamp(calCheck.leagueOffset, -6, 0));
    }
  }

  const totalPenalty =
    variancePenalty + contextRisk.totalContextPenalty + Math.abs(leagueCalibrationCertaintyOffset);
  const calibratedCertainty = Math.round(clamp(rawCertainty - totalPenalty, 5, 98));

  const appliedPenalties = [];
  if (variancePenalty > 0) {
    appliedPenalties.push(`High recent variance in ${erraticTeams.join(' & ')} (-12% certainty)`);
  }
  if (leagueCalibrationCertaintyOffset < 0) {
    appliedPenalties.push(
      `League calibration offset on ${competition} (${leagueCalibrationCertaintyOffset}% certainty)`,
    );
  }
  appliedPenalties.push(...contextRisk.reasons);

  if (!silent && totalPenalty > 0 && cleanHome && cleanAway) {
    logger.predict(
      `${cleanHome} vs ${cleanAway}`,
      `Risk Penalties: -${totalPenalty}% (raw=${Math.round(rawCertainty)}% -> ${calibratedCertainty}%)`,
      appliedPenalties.join(' | '),
      'RISK_GATE',
    );
  }

  const reasons = [];
  if (!cleanHome || !cleanAway) {
    reasons.push('Both home and away teams could not be identified clearly.');
  }
  if (cleanHome && homeWeightedSample < MIN_WEIGHTED_MATCHES_PER_TEAM) {
    reasons.push(
      `Insufficient weighted sample for ${cleanHome} (${homeWeightedSample} < ${MIN_WEIGHTED_MATCHES_PER_TEAM} required).`,
    );
  }
  if (cleanAway && awayWeightedSample < MIN_WEIGHTED_MATCHES_PER_TEAM) {
    reasons.push(
      `Insufficient weighted sample for ${cleanAway} (${awayWeightedSample} < ${MIN_WEIGHTED_MATCHES_PER_TEAM} required).`,
    );
  }
  if (variancePenalty > 0) {
    reasons.push(`High result variance in ${erraticTeams.join(' & ')} (-12% penalty).`);
  }
  if (contextRisk.injuryPenalty > 0) {
    reasons.push(`Missing key player / lineup injury risk (-${contextRisk.injuryPenalty}% penalty).`);
  }
  if (contextRisk.congestionPenalty > 0) {
    reasons.push(`Fixture congestion or rotation risk (-${contextRisk.congestionPenalty}% penalty).`);
  }
  if (calibratedCertainty < threshold) {
    reasons.push(
      `Calibrated certainty ${calibratedCertainty}% is below the strict ${threshold}% quantitative gate.`,
    );
  }

  const passed = Boolean(
    cleanHome &&
      cleanAway &&
      homeWeightedSample >= MIN_WEIGHTED_MATCHES_PER_TEAM &&
      awayWeightedSample >= MIN_WEIGHTED_MATCHES_PER_TEAM &&
      calibratedCertainty >= threshold,
  );

  return {
    passed,
    certaintyScore: calibratedCertainty,
    calibratedCertainty,
    rawCertaintyScore: Math.round(rawCertainty),
    minCertaintyRequired: threshold,
    homeSample,
    awaySample,
    homeWeightedSample,
    awayWeightedSample,
    homeVenueSample: homeVenueStats.venueCount,
    awayVenueSample: awayVenueStats.venueCount,
    h2hCount,
    h2hMeetings,
    homeHistory,
    awayHistory,
    homeVenueStats,
    awayVenueStats,
    eloEdge,
    highVariance: variancePenalty > 0,
    isDerbyOrSixPointer: contextRisk.isDerbyOrSixPointer,
    appliedPenalties,
    totalPenalty,
    historicalBlock: histCtx?.block || '',
    hasLiveApi,
    reason: reasons.join(' '),
    reasons,
  };
}

/**
 * Computes full Dixon–Coles + Elo + Empirical Corners/Cards quantitative prediction synchronously.
 */
export function evaluateDixonColesFixture({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  kickoffUtc = '',
  matchContext = null,
  readiness = null,
  baselineXgHome = 1.45,
  baselineXgAway = 1.15,
  minCertainty = MIN_PREDICTABLE_CERTAINTY,
  scoutBResult = null,
  silent = false,
} = {}) {
  const startedAt = Date.now();
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const liveMatch = findLiveMatchContext({ homeTeam: cleanHome, awayTeam: cleanAway });

  const resolvedHome = cleanHome || liveMatch?.homeTeam || 'Home Team';
  const resolvedAway = cleanAway || liveMatch?.awayTeam || 'Away Team';
  const resolvedComp = competition || liveMatch?.competition || 'Global Football';

  const ready =
    readiness ||
    runScoutAReadiness({
      homeTeam: cleanHome || liveMatch?.homeTeam || '',
      awayTeam: cleanAway || liveMatch?.awayTeam || '',
      competition: resolvedComp,
      kickoffUtc: kickoffUtc || matchContext?.kickoffUtc || '',
      minCertainty,
      matchContext: matchContext || (liveMatch ? { structuredProvider: 'live-tracker' } : null),
      scoutBResult,
      silent,
    });

  const hVenue = ready.homeVenueStats;
  const aVenue = ready.awayVenueStats;
  const eloEdge = ready.eloEdge || getMatchupEloEdge(resolvedHome, resolvedAway);

  // Venue-specific base lambda + Elo strength adjustment
  let preXgHome = Number(baselineXgHome) || 1.45;
  let preXgAway = Number(baselineXgAway) || 1.15;

  if (hVenue.venueCount >= 2 && aVenue.venueCount >= 2) {
    const homeAttack = 0.55 * hVenue.avgGf + 0.45 * hVenue.avgXgFor;
    const awayDefense = 0.55 * aVenue.avgGa + 0.45 * aVenue.avgXgAgainst;
    const awayAttack = 0.55 * aVenue.avgGf + 0.45 * aVenue.avgXgFor;
    const homeDefense = 0.55 * hVenue.avgGa + 0.45 * hVenue.avgXgAgainst;

    // Elo differential multiplier (+65 home advantage + 5-match trajectory embedded)
    const eloFactor = clamp(eloEdge.trajectoryAdjustedDiff / 900, -0.35, 0.35);
    const homeEloMult = Math.exp(eloFactor);
    const awayEloMult = Math.exp(-eloFactor);

    const empiricalHomeXg = clamp(
      (0.52 * homeAttack + 0.48 * awayDefense + 0.06) * homeEloMult,
      0.32,
      3.8,
    );
    const empiricalAwayXg = clamp(
      (0.52 * awayAttack + 0.48 * homeDefense - 0.04) * awayEloMult,
      0.24,
      3.4,
    );
    preXgHome = Number((0.82 * empiricalHomeXg + 0.18 * preXgHome).toFixed(2));
    preXgAway = Number((0.82 * empiricalAwayXg + 0.18 * preXgAway).toFixed(2));
  } else if (eloEdge.home.known || eloEdge.away.known) {
    const eloFactor = clamp(eloEdge.trajectoryAdjustedDiff / 850, -0.35, 0.35);
    preXgHome = Number(clamp(1.38 * Math.exp(eloFactor), 0.35, 3.4).toFixed(2));
    preXgAway = Number(clamp(1.18 * Math.exp(-eloFactor), 0.25, 3.1).toFixed(2));
  }

  // Standings PPG refinement when Football API standings exist
  const hStand = matchContext?.standings?.home;
  const aStand = matchContext?.standings?.away;
  if (hStand?.played >= 4 && aStand?.played >= 4) {
    const ppgDelta = clamp(hStand.points / hStand.played - aStand.points / aStand.played, -1.2, 1.2);
    preXgHome = Number(clamp(preXgHome + ppgDelta * 0.18, 0.32, 3.9).toFixed(2));
    preXgAway = Number(clamp(preXgAway - ppgDelta * 0.15, 0.24, 3.5).toFixed(2));
  }

  const isLive = Boolean(liveMatch?.isLive);
  const elapsed = isLive
    ? clamp(Number(liveMatch.elapsedMinute ?? (liveMatch.status === 'HT' ? 45 : 35)), 1, 90)
    : 0;
  const remainingFraction = isLive ? clamp((90 - elapsed) / 90, 0.05, 0.98) : 1;
  const curH = isLive ? Number(liveMatch.score?.home ?? 0) : 0;
  const curA = isLive ? Number(liveMatch.score?.away ?? 0) : 0;

  const momH = isLive ? (liveMatch.momentum?.homePressurePct ?? 50) / 50 : 1;
  const momA = isLive ? (liveMatch.momentum?.awayPressurePct ?? 50) / 50 : 1;
  const lambdaHome = isLive
    ? clamp(preXgHome * remainingFraction * clamp(momH, 0.7, 1.35), 0.08, 2.8)
    : preXgHome;
  const lambdaAway = isLive
    ? clamp(preXgAway * remainingFraction * clamp(momA, 0.7, 1.35), 0.08, 2.8)
    : preXgAway;

  // Full 0–7 x 0–7 Dixon–Coles matrix
  const matrix = buildDixonColesMatrix(lambdaHome, lambdaAway, {
    rho: DIXON_COLES_RHO,
    maxGoals: MAX_GOALS_MATRIX,
    baseGoalsHome: curH,
    baseGoalsAway: curA,
  });

  // Blend 70% Dixon–Coles matrix + 30% venue-split empirical frequencies for pre-match stability
  const blendPct = (dcProb, empProb) => {
    const raw =
      !isLive && hVenue.venueCount >= 3 && aVenue.venueCount >= 3
        ? 0.7 * dcProb + 0.3 * empProb
        : dcProb;
    return clamp(raw * 100, 3, 97);
  };

  const empHome = clamp(0.5 * hVenue.winRate + 0.5 * (1 - aVenue.nonLossRate), 0.06, 0.9);
  const empAway = clamp(0.5 * aVenue.winRate + 0.5 * (1 - hVenue.nonLossRate), 0.06, 0.9);
  const empDraw = clamp(1 - empHome - empAway, 0.12, 0.38);

  const rawH = blendPct(matrix.pHome, empHome);
  const rawD = blendPct(matrix.pDraw, empDraw);
  const rawA = blendPct(matrix.pAway, empAway);
  const norm1X2 = rawH + rawD + rawA || 1;
  const probHome = Math.round((rawH / norm1X2) * 100);
  const probDraw = Math.round((rawD / norm1X2) * 100);
  const probAway = Math.max(1, 100 - probHome - probDraw);

  const probDouble1X = Math.min(97, probHome + probDraw);
  const probDoubleX2 = Math.min(97, probAway + probDraw);
  const probDouble12 = Math.min(96, probHome + probAway);

  const probOver05 = Math.round(clamp(matrix.pOver05 * 100, 35, 98));
  const probUnder05 = Math.max(2, 100 - probOver05);
  const probOver15 = Math.round(
    blendPct(matrix.pOver15, (hVenue.over15Rate + aVenue.over15Rate) / 2),
  );
  const probUnder15 = Math.max(3, 100 - probOver15);
  const probOver25 = Math.round(
    blendPct(matrix.pOver25, (hVenue.over25Rate + aVenue.over25Rate) / 2),
  );
  const probUnder25 = Math.max(5, 100 - probOver25);
  const probOver35 = Math.round(clamp(matrix.pOver35 * 100, 4, 90));
  const probUnder35 = Math.max(8, 100 - probOver35);
  const probBttsYes = Math.round(
    blendPct(matrix.pBttsYes, (hVenue.bttsRate + aVenue.bttsRate) / 2),
  );
  const probBttsNo = Math.max(5, 100 - probBttsYes);

  const probHomeOver05 = Math.round(
    blendPct(
      matrix.pHomeOver05,
      0.55 * hVenue.scoredAtLeast1Rate + 0.45 * aVenue.concededAtLeast1Rate,
    ),
  );
  const probAwayOver05 = Math.round(
    blendPct(
      matrix.pAwayOver05,
      0.55 * aVenue.scoredAtLeast1Rate + 0.45 * hVenue.concededAtLeast1Rate,
    ),
  );

  const prob1hOver05 = Math.round(clamp(matrix.pFirstHalfOver05 * 100, 22, 92));
  const prob1hUnder15 = Math.round(clamp(matrix.pFirstHalfUnder15 * 100, 28, 91));
  const prob2hOver05 = Math.round(clamp(matrix.pSecondHalfOver05 * 100, 30, 94));
  const lateGoalWindowProb = clamp(Math.round(42 + (probOver25 - 50) * 0.35), 25, 76);

  const probHomeDnb = Math.round(clamp(matrix.pHomeDnb * 100, 10, 93));
  const probAwayDnb = Math.max(7, 100 - probHomeDnb);
  const probHomePlus15 = Math.round(
    blendPct(matrix.pHomePlus15, 1 - hVenue.lostBy2PlusRate),
  );
  const probAwayPlus15 = Math.round(
    blendPct(matrix.pAwayPlus15, 1 - aVenue.lostBy2PlusRate),
  );
  const probHomeMinus05 = Math.round(clamp(matrix.pHomeMinus05 * 100, 6, 92));
  const probAwayMinus05 = Math.round(clamp(matrix.pAwayMinus05 * 100, 6, 92));

  // Empirical weighted Corners & Cards distributions
  const avgCornersPrior =
    hVenue.avgCorners && aVenue.avgCorners
      ? (hVenue.avgCorners + aVenue.avgCorners) / 2
      : hVenue.avgCorners ?? aVenue.avgCorners ?? 9.6;
  const avgCardsPrior =
    hVenue.avgCards && aVenue.avgCards
      ? (hVenue.avgCards + aVenue.avgCards) / 2
      : hVenue.avgCards ?? aVenue.avgCards ?? 4.1;
  const expectedCorners = isLive
    ? (liveMatch.momentum?.totalCorners ?? 0) + avgCornersPrior * remainingFraction
    : avgCornersPrior;
  const expectedCards = isLive
    ? (liveMatch.momentum?.totalCards ?? 0) + avgCardsPrior * remainingFraction
    : avgCardsPrior;

  const cornersOver85 = Math.round(poissonTailGe(9, expectedCorners) * 100);
  const cornersUnder115 = Math.round((1 - poissonTailGe(12, expectedCorners)) * 100);
  const cardsOver35 = Math.round(poissonTailGe(4, expectedCards) * 100);
  const cardsUnder55 = Math.round((1 - poissonTailGe(6, expectedCards)) * 100);

  // Build candidate market pool + apply league-specific calibration offsets
  const rawPool = [
    {
      market: 'Double Chance',
      marketCategory: 'Double Chance',
      selection: `${resolvedHome} or Draw (1X)`,
      probability: probDouble1X,
      weight: ready.isDerbyOrSixPointer ? 1.1 : 1.06,
      reason: `Dixon-Coles 1X (${probDouble1X}%) combining Elo +${HOME_ADVANTAGE_ELO_DISPLAY} home edge & venue form.`,
    },
    {
      market: 'Double Chance',
      marketCategory: 'Double Chance',
      selection: `Draw or ${resolvedAway} (X2)`,
      probability: probDoubleX2,
      weight: ready.isDerbyOrSixPointer ? 1.1 : 1.06,
      reason: `Dixon-Coles X2 (${probDoubleX2}%) covering draw or ${resolvedAway} away upset.`,
    },
    {
      market: 'Goals',
      marketCategory: 'Goals',
      selection: 'Over 1.5 Goals',
      probability: probOver15,
      weight: ready.isDerbyOrSixPointer ? 1.09 : 1.07,
      reason: `0-7 bivariate matrix + time-decayed goal profile gives ${probOver15}% for 2+ goals (${lambdaHome.toFixed(2)}+${lambdaAway.toFixed(2)} xG).`,
    },
    {
      market: 'Team Goals',
      marketCategory: 'Team Goals',
      selection: `${resolvedHome} Over 0.5 Goals`,
      probability: probHomeOver05,
      weight: 1.03,
      reason: `${resolvedHome} home scoring projection (${lambdaHome.toFixed(2)} xG) puts 1+ goal at ${probHomeOver05}%.`,
    },
    {
      market: 'Team Goals',
      marketCategory: 'Team Goals',
      selection: `${resolvedAway} Over 0.5 Goals`,
      probability: probAwayOver05,
      weight: 1.01,
      reason: `${resolvedAway} away scoring projection (${lambdaAway.toFixed(2)} xG) puts 1+ goal at ${probAwayOver05}%.`,
    },
    {
      market: 'Goals',
      marketCategory: 'Goals',
      selection: 'Under 3.5 Goals',
      probability: probUnder35,
      weight: 1.0,
      reason: `Dixon-Coles upper-tail check caps match at <=3 goals (${probUnder35}%).`,
    },
    {
      market: '1st Half',
      marketCategory: '1st Half',
      selection: '1st Half Over 0.5 Goals',
      probability: prob1hOver05,
      weight: 0.99,
      reason: `First-half Poisson split estimates 1H goal chance at ${prob1hOver05}%.`,
    },
    {
      market: '2nd Half',
      marketCategory: '2nd Half',
      selection: '2nd Half Over 0.5 Goals',
      probability: prob2hOver05,
      weight: 0.99,
      reason: `Second-half Poisson split puts 2H goal chance at ${prob2hOver05}%.`,
    },
    {
      market: 'Goals',
      marketCategory: 'Goals',
      selection: 'Over 2.5 Goals',
      probability: probOver25,
      weight: 0.98,
      reason: `Projected total xG (${(lambdaHome + lambdaAway).toFixed(2)}) supports 3+ goals (${probOver25}%).`,
    },
    {
      market: 'Goals',
      marketCategory: 'Goals',
      selection: 'Under 2.5 Goals',
      probability: probUnder25,
      weight: 0.98,
      reason: `Dixon-Coles low-score tau adjustment keeps totals <=2 at ${probUnder25}%.`,
    },
    {
      market: 'BTTS',
      marketCategory: 'BTTS',
      selection: probBttsYes >= 50 ? 'BTTS: Yes' : 'BTTS: No',
      probability: Math.max(probBttsYes, probBttsNo),
      weight: 0.96,
      reason: `Bivariate scoring matrix sets BTTS ${probBttsYes >= 50 ? 'Yes' : 'No'} at ${Math.max(probBttsYes, probBttsNo)}%.`,
    },
    {
      market: 'Handicap',
      marketCategory: 'Handicap',
      selection:
        probHomeDnb >= probAwayDnb
          ? `${resolvedHome} 0.0 Asian Handicap (DNB)`
          : `${resolvedAway} 0.0 Asian Handicap (DNB)`,
      probability: Math.max(probHomeDnb, probAwayDnb),
      weight: 0.95,
      reason: `Draw-no-bet matrix share gives ${Math.max(probHomeDnb, probAwayDnb)}% excluding stalemates.`,
    },
    {
      market: '1X2',
      marketCategory: '1X2',
      selection:
        probHome >= probAway && probHome >= probDraw
          ? `${resolvedHome} Win`
          : probAway >= probHome && probAway >= probDraw
            ? `${resolvedAway} Win`
            : 'Draw',
      probability: Math.max(probHome, probDraw, probAway),
      weight: ready.isDerbyOrSixPointer ? 0.84 : 0.95,
      reason: `Dixon-Coles + Elo 1X2 edge (${Math.max(probHome, probDraw, probAway)}%).`,
    },
  ];

  const candidatePool = rawPool.map((item) => {
    const cal = applyCalibrationAdjustment({
      market: item.market,
      selection: item.selection,
      league: resolvedComp,
      rawProbability: item.probability,
      logAdjustment: !silent,
    });
    return {
      ...item,
      rawProbability: item.probability,
      probability: Math.round(cal.adjustedProbability),
      calibrationOffset: cal.offsetApplied,
      effectiveMinBar: cal.effectiveMinBar,
    };
  });

  const filteredPractical = candidatePool.filter((c) => {
    if (ready.isDerbyOrSixPointer && c.market === '1X2' && c.probability < 68) {
      return false;
    }
    return c.probability >= 70 && c.probability <= 92;
  });

  const sortedCandidates = [...candidatePool].sort(
    (a, b) => b.probability * b.weight - a.probability * a.weight,
  );
  const strongestPractical =
    filteredPractical.sort((a, b) => b.probability * b.weight - a.probability * a.weight)[0] ||
    candidatePool
      .filter((c) => !(ready.isDerbyOrSixPointer && c.market === '1X2') && c.probability >= 70)
      .sort((a, b) => b.probability * b.weight - a.probability * a.weight)[0] ||
    null;

  const pickedEasy = strongestPractical || sortedCandidates[0];

  const certaintyScore = ready.calibratedCertainty;
  const predictable = Boolean(ready.passed && strongestPractical);

  let topPick = null;
  let skipReasons = [];
  let skipReason = null;
  let verdictHeadline = '';

  if (predictable) {
    topPick = {
      market: strongestPractical.market,
      selection: strongestPractical.selection,
      hitRate: Math.round(strongestPractical.probability),
      calibrationOffset: strongestPractical.calibrationOffset || 0,
    };
    verdictHeadline = `✅ PREDICTABLE (Certainty: ${certaintyScore}%) — Strong quantitative edge for ${resolvedHome} vs ${resolvedAway}.`;
  } else {
    skipReasons = [...ready.reasons];
    if (!strongestPractical && ready.passed) {
      skipReasons.push('No calibrated market probability cleared the 70% practical edge bar.');
    }
    if (skipReasons.length === 0) {
      skipReasons.push('Insufficient weighted historical match data to meet Apex 90 quantitative gate.');
    }
    skipReason = skipReasons.join(' ');
    verdictHeadline = `⛔ NOT PREDICTABLE (Certainty: ${certaintyScore}%) — Skip ${resolvedHome} vs ${resolvedAway}.`;
  }

  const scoutALatencyMs = Date.now() - startedAt;

  if (!silent) {
    logger.predict(
      `${resolvedHome} vs ${resolvedAway}`,
      topPick
        ? `${topPick.selection} | Elo ${eloEdge.homeElo}v${eloEdge.awayElo} | DC xG ${lambdaHome.toFixed(2)}-${lambdaAway.toFixed(2)} | scoutA=${scoutALatencyMs}ms`
        : `SKIP | Elo ${eloEdge.homeElo}v${eloEdge.awayElo} | scoutA=${scoutALatencyMs}ms`,
      `${certaintyScore}%`,
      predictable ? 'PREDICTABLE' : 'NOT_PREDICTABLE',
    );
  }

  const breakdown = {
    easiestOutcome: {
      marketCategory: pickedEasy.marketCategory,
      selection: pickedEasy.selection,
      probability: pickedEasy.probability,
      fairOdds: Number((100 / Math.max(5, pickedEasy.probability)).toFixed(2)),
      reason: pickedEasy.reason,
    },
    '1X2': {
      homeWin: probHome,
      draw: probDraw,
      awayWin: probAway,
      lean:
        probHome >= probAway && probHome >= probDraw
          ? `${resolvedHome} Win`
          : probAway >= probHome && probAway >= probDraw
            ? `${resolvedAway} Win`
            : 'Draw',
    },
    'Double Chance': {
      '1X': probDouble1X,
      X2: probDoubleX2,
      '12': probDouble12,
    },
    Goals: {
      over05: probOver05,
      under05: probUnder05,
      over15: probOver15,
      under15: probUnder15,
      over25: probOver25,
      under25: probUnder25,
      over35: probOver35,
      under35: probUnder35,
      bttsYes: probBttsYes,
      bttsNo: probBttsNo,
    },
    '1st Half': {
      status: elapsed > 45 ? 'Settled / 2H Active' : 'Active / Pre-HT',
      over05FirstHalf: prob1hOver05,
      under15FirstHalf: prob1hUnder15,
    },
    '2nd Half': {
      secondHalfGoalProb: prob2hOver05,
      highestScoringHalfLean: prob2hOver05 >= prob1hOver05 ? '2nd Half' : 'Equal / 1st Half',
    },
    Minutes: {
      goalBetween75And90: lateGoalWindowProb,
    },
    Handicap: {
      asianHome0: probHomeDnb,
      asianAway0: probAwayDnb,
      homeMinus05: probHomeMinus05,
      awayMinus05: probAwayMinus05,
      homePlus15: probHomePlus15,
      awayPlus15: probAwayPlus15,
    },
    ExactScoreTop3: matrix.exactScoreTop3,
    Corners: {
      projectedTotal: Number(expectedCorners.toFixed(1)),
      over85Prob: cornersOver85,
      under115Prob: cornersUnder115,
      lean: expectedCorners >= 9.5 ? 'Over 9.5 Corners' : 'Under 10.5 Corners',
    },
    Cards: {
      projectedTotal: Number(expectedCards.toFixed(1)),
      over35Prob: cardsOver35,
      under55Prob: cardsUnder55,
      lean: expectedCards >= 4.2 ? 'Over 3.5 Cards' : 'Under 4.5 Cards',
    },
  };

  return {
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    engine: 'elo-dixon-coles-v2',
    predictable,
    verdictHeadline,
    certaintyScore,
    calibratedCertainty: certaintyScore,
    rawCertaintyScore: ready.rawCertaintyScore,
    skipReason,
    skipReasons,
    topPick,
    appliedPenalties: ready.appliedPenalties,
    highVariance: ready.highVariance,
    isDerbyOrSixPointer: ready.isDerbyOrSixPointer,
    elo: {
      homeElo: eloEdge.homeElo,
      awayElo: eloEdge.awayElo,
      effectiveHomeElo: eloEdge.effectiveHomeElo,
      eloDiff: eloEdge.eloDiff,
      homeDelta5: eloEdge.homeDelta5,
      awayDelta5: eloEdge.awayDelta5,
      homeTrend: eloEdge.homeTrend,
      awayTrend: eloEdge.awayTrend,
    },
    dixonColes: {
      xi: DIXON_COLES_XI,
      rho: DIXON_COLES_RHO,
      matrixMaxGoals: MAX_GOALS_MATRIX,
      exactScoreTop3: matrix.exactScoreTop3,
    },
    sampleDepth: {
      homeMatches: ready.homeSample,
      awayMatches: ready.awaySample,
      homeWeightedMatches: ready.homeWeightedSample,
      awayWeightedMatches: ready.awayWeightedSample,
      homeVenueMatches: ready.homeVenueSample,
      awayVenueMatches: ready.awayVenueSample,
      h2hMeetings: ready.h2hCount,
      minCertaintyRequired: ready.minCertaintyRequired,
      minWeightedRequired: MIN_WEIGHTED_MATCHES_PER_TEAM,
    },
    isLive,
    mode: isLive ? 'in_play' : liveMatch?.isFinished ? 'post_match' : 'pre_match',
    homeTeam: resolvedHome,
    awayTeam: resolvedAway,
    competition: resolvedComp,
    liveMatch: liveMatch || null,
    livePromptContext: liveMatch ? formatLiveMatchForPrompt(liveMatch) : '',
    historicalContext: ready.historicalBlock,
    expectedGoals: {
      home: Number(preXgHome.toFixed(2)),
      away: Number(preXgAway.toFixed(2)),
    },
    remainingExpectedGoals: {
      home: Number(lambdaHome.toFixed(2)),
      away: Number(lambdaAway.toFixed(2)),
    },
    probabilities: {
      home: probHome,
      draw: probDraw,
      away: probAway,
      bttsYes: probBttsYes,
      over05: probOver05,
      over15: probOver15,
      over25: probOver25,
      over35: probOver35,
    },
    exactScoreTop3: matrix.exactScoreTop3,
    markets: breakdown,
    candidatePool,
    scoutMetrics: {
      scoutALatencyMs,
      scoutBLatencyMs: scoutBResult?.latencyMs ?? 0,
      scoutBNote: scoutBResult?.statusNote || 'Sync evaluation (Scout A only)',
    },
  };
}

const HOME_ADVANTAGE_ELO_DISPLAY = 65;

/**
 * Quantitative Layer 2: Parallel "Two Scouts, One Verdict" Pre-Match Gate.
 * Runs Scout A (Elo + Dixon-Coles + Sample verification) and Scout B (2500ms cached
 * team-news/injury web search) concurrently via `Promise.allSettled`.
 */
export async function runTwoScoutsPreMatchGate({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  kickoffUtc = '',
  matchContext = null,
  baselineXgHome = 1.45,
  baselineXgAway = 1.15,
  minCertainty = MIN_PREDICTABLE_CERTAINTY,
  bypassCache = false,
  skipScoutB = false,
  silent = false,
} = {}) {
  const startedAt = Date.now();
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const targetDate = kickoffUtc ? formatZambiaDate(kickoffUtc) : formatZambiaDate();

  const scoutAPromise = Promise.resolve().then(() => {
    const t0 = Date.now();
    const readiness = runScoutAReadiness({
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      competition,
      kickoffUtc,
      minCertainty,
      matchContext,
      silent: true,
    });
    return { readiness, latencyMs: Date.now() - t0 };
  });

  const cachedRisk = cleanHome && cleanAway && skipScoutB
    ? getCachedTeamNewsRisk(cleanHome, cleanAway, targetDate)
    : null;

  const scoutBPromise =
    cleanHome && cleanAway && !skipScoutB
      ? runScoutBInjurySearch({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition,
          date: targetDate,
          kickoffUtc,
          bypassCache: Boolean(bypassCache),
          timeoutMs: SCOUT_B_TIMEOUT_MS,
        })
      : Promise.resolve(
          cachedRisk?.webRes
            ? {
                ...inspectContextRiskSignals({
                  homeTeam: cleanHome,
                  awayTeam: cleanAway,
                  competition,
                  kickoffUtc,
                  sources: Array.isArray(cachedRisk.webRes?.sources) ? cachedRisk.webRes.sources : [],
                  extraText: cachedRisk.webRes?.llmContext || '',
                }),
                sources: Array.isArray(cachedRisk.webRes?.sources) ? cachedRisk.webRes.sources : [],
                cached: true,
                timedOut: false,
                liveFeedAvailable: true,
                statusNote: 'Cached team-news feed applied (batch gate)',
                latencyMs: 0,
              }
            : {
                injuryPenalty: 0,
                congestionPenalty: 0,
                isDerbyOrSixPointer: false,
                reasons: [],
                sources: [],
                timedOut: false,
                liveFeedAvailable: false,
                statusNote: skipScoutB ? 'Batch Scout B deferred to shared slate feed' : 'No live injury feed available',
                latencyMs: 0,
              },
        );

  const [scoutASettled, scoutBSettled] = await Promise.allSettled([scoutAPromise, scoutBPromise]);

  const scoutARes =
    scoutASettled.status === 'fulfilled'
      ? scoutASettled.value
      : {
          readiness: runScoutAReadiness({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            competition,
            kickoffUtc,
            minCertainty,
            matchContext,
            silent: true,
          }),
          latencyMs: 0,
        };

  const scoutBRes =
    scoutBSettled.status === 'fulfilled'
      ? scoutBSettled.value
      : {
          injuryPenalty: 0,
          congestionPenalty: 0,
          isDerbyOrSixPointer: false,
          reasons: [],
          sources: [],
          timedOut: true,
          liveFeedAvailable: false,
          statusNote: 'No live injury feed available',
          latencyMs: SCOUT_B_TIMEOUT_MS,
        };

  const mergedContext = {
    ...(matchContext || {}),
    sources: [
      ...(Array.isArray(matchContext?.sources) ? matchContext.sources : []),
      ...(Array.isArray(scoutBRes.sources) ? scoutBRes.sources : []),
    ],
  };

  // Re-evaluate final readiness with Scout B context merged (uses cached history / <2ms)
  const finalReadiness = runScoutAReadiness({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition,
    kickoffUtc,
    minCertainty,
    matchContext: mergedContext,
    scoutBResult: scoutBRes,
    silent,
  });

  const verdict = evaluateDixonColesFixture({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition,
    kickoffUtc,
    matchContext: mergedContext,
    readiness: finalReadiness,
    baselineXgHome,
    baselineXgAway,
    minCertainty,
    scoutBResult: scoutBRes,
    silent,
  });

  const totalLatencyMs = Date.now() - startedAt;
  verdict.scoutMetrics = {
    scoutALatencyMs: scoutARes.latencyMs,
    scoutBLatencyMs: scoutBRes.latencyMs,
    totalGateLatencyMs: totalLatencyMs,
    scoutBTimedOut: Boolean(scoutBRes.timedOut),
    liveInjuryFeedAvailable: Boolean(scoutBRes.liveFeedAvailable),
    scoutBNote: scoutBRes.statusNote,
  };
  verdict.sources = scoutBRes.sources || [];

  if (!silent) {
    logger.predict(
      `TWO_SCOUTS (${verdict.homeTeam} vs ${verdict.awayTeam})`,
      `ScoutA=${scoutARes.latencyMs}ms | ScoutB=${scoutBRes.latencyMs}ms (${scoutBRes.statusNote})`,
      `cert=${verdict.certaintyScore}%`,
      verdict.predictable ? 'VERDICT_PREDICTABLE' : 'VERDICT_SKIP',
    );
  }

  return verdict;
}

export function getDixonColesHealthSummary() {
  const calReport = getCalibrationReport();
  return {
    engine: 'Dixon-Coles Bivariate Poisson + Dynamic Elo',
    timeDecayXi: DIXON_COLES_XI,
    lowScoreRho: DIXON_COLES_RHO,
    matrixSize: `${MAX_GOALS_MATRIX + 1}x${MAX_GOALS_MATRIX + 1} (0-${MAX_GOALS_MATRIX} goals)`,
    minCertaintyGate: MIN_PREDICTABLE_CERTAINTY,
    minWeightedMatchesPerTeam: MIN_WEIGHTED_MATCHES_PER_TEAM,
    scoutBTimeoutMs: SCOUT_B_TIMEOUT_MS,
    calibrationOverall: calReport.overall,
    activeCalibrationAdjustments: calReport.calibrationAdjustments?.length || 0,
    probabilityBuckets: calReport.probabilityBuckets || [],
  };
}
