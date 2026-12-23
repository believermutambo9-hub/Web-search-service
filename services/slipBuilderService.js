/**
 * Apex 90 High-Confidence Slip Builder Service (`services/slipBuilderService.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Evaluates strictly upcoming football fixtures concurrently across Football APIs,
 * SQLite historical memory (`match_history`), and live match context, applies
 * `verifyPredictionReadiness` + empirical multi-market probability gates, selects
 * at most ONE highest-probability market per match (no filler legs), ranks legs
 * by composite Slip Score, and archives every leg into `prediction_ledger` for
 * automatic post-match settlement.
 */

import crypto from 'node:crypto';
import { applyCalibrationAdjustment, normalizeLeagueKey } from './calibrationService.js';
import {
  fetchEspnUpcomingFixturesGlobal,
  getFixturesAndLiveScores,
  getMatchPredictionContext,
} from './footballDataService.js';
import {
  DIXON_COLES_RHO,
  MIN_PREDICTABLE_CERTAINTY,
  buildDixonColesMatrix,
  generateFastPrediction,
  inspectContextRiskSignals,
  poissonPmf,
  poissonTailGe,
  runTwoScoutsPreMatchGate,
  summarizeWeightedVenueStats,
  verifyPredictionReadiness,
} from './fastPredictionEngine.js';
import { getMatchupEloEdge } from './eloRatingService.js';
import { listUpcomingMatches } from './ingestionPipeline.ts';
import { getLiveMatches } from './liveTrackerService.js';
import { APEX90_BRAND, logger } from './logger.js';
import {
  ALL_MARKETS,
  MARKET_CATEGORIES,
  TEAMS_PROPS_MARKETS,
  evaluateCatalogMarket,
  getMarketByIdOrName,
  isTeamPropMarketKey,
} from './marketCatalog.js';
import {
  buildCanonicalMatchId,
  getMarketOddsSnapshots,
  getScheduledUpcomingFromMemory,
  getTeamPropHistoricalBaselines,
  logPredictionToMemory,
  normalizeTeamKey,
  teamsMatch,
} from './memoryService.js';
import { buildCanonicalMatchContext } from './matchContext.js';
import { resolveStageConflicts, resolveTeamPropMarketConflict } from './resolveStageConflicts.js';
import { runPacedBatch, sleepMs } from './providerPacer.js';
import { searchWeb } from './webSearchService.js';
import {
  DEFAULT_LOCALE,
  TIMEZONE,
  ZAMBIA_CURRENCY,
  addZambiaDays,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  getZambiaDailyWindow,
} from './zambiaTime.js';

export { verifyPredictionReadiness };

const BLOCKED_FIXTURE_STATUSES = new Set([
  'LIVE',
  'IN_PLAY',
  'PAUSED',
  '1H',
  'HT',
  '2H',
  'ET',
  'PEN',
  'BT',
  'INT',
  'FT',
  'FINISHED',
  'AET',
  'PEN_FT',
  'AWD',
  'WO',
  'POSTPONED',
  'PST',
  'CANC',
  'CANCELLED',
  'ABD',
  'SUSP',
]);

const CATALOG_CATEGORY_IDS = new Set(MARKET_CATEGORIES.map((c) => c.id));

const VALID_MARKET_MODES = new Set([
  'safest_overall',
  'all',
  'goals_only',
  'goals',
  'double_chance_1x2',
  'double_chance',
  '1x2',
  'halves',
  'handicap',
  'corners_cards',
  'corners',
  'cards',
  'teams_props',
  ...CATALOG_CATEGORY_IDS,
]);

const SLIP_CACHE_TTL_MS = 2 * 60 * 1000;
const slipCache = new Map();

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function normalizeTeamToken(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|ssc|bk|fk|nk|ud|rc|rcd|ca|cd|vfb|vfl|tsg|sv)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMatchPairKey(homeTeam, awayTeam) {
  return `${normalizeTeamKey(homeTeam)}::${normalizeTeamKey(awayTeam)}`;
}

function addDaysIso(isoDate, deltaDays) {
  return addZambiaDays(isoDate, deltaDays);
}

function computePoissonGrid(lambdaHome, lambdaAway) {
  return buildDixonColesMatrix(lambdaHome, lambdaAway, {
    rho: DIXON_COLES_RHO,
    maxGoals: 7,
  });
}

export function normalizeSlipMarketMode(raw) {
  const clean = String(raw || 'safest_overall').trim().toLowerCase();
  if (clean === 'teams_props' || clean === 'team_props' || clean === 'teams') return 'teams_props';
  if (VALID_MARKET_MODES.has(clean)) return clean;
  if (clean.includes('player')) return 'player_props';
  if (clean.includes('shot') || clean.includes('tackle') || clean.includes('foul')) return 'shots_tackles_fouls';
  if (clean.includes('throw') || clean.includes('offside') || clean.includes('goal kick') || clean.includes('post')) return 'corners_set_pieces';
  if (clean.includes('booking') || clean.includes('sending')) return 'cards_bookings';
  if (clean.includes('ht/ft') || clean.includes('correct score')) return 'halves_htft_cs';
  if (clean.includes('goal') || clean.includes('btts')) return 'goals_only';
  if (clean.includes('double') && clean.includes('1x2')) return 'double_chance_1x2';
  if (clean.includes('double')) return 'double_chance';
  if (clean.includes('corner') && clean.includes('card')) return 'corners_cards';
  if (clean.includes('corner')) return 'corners';
  if (clean.includes('card')) return 'cards';
  if (clean.includes('half') || clean.includes('halves')) return 'halves';
  if (clean.includes('handicap')) return 'handicap';
  if (clean === '1x2') return '1x2';
  return 'safest_overall';
}

// `verifyPredictionReadiness` is imported and re-exported from `./fastPredictionEngine.js`.

/**
 * Empirical Market Probability Calculator:
 * - Exponential time-decay weighting + strict Home-at-Home / Away-at-Away venue splits
 * - 0–5 scoreline Poisson grid blended 50/50 with weighted empirical hit rates
 * - Self-learning calibration offsets + raised inclusion bars from `calibrationService`
 * - Low-variance market prioritization (`Over 1.5`, `1X`/`X2`, `Team Over 0.5 Goals`)
 */
export function calculateEmpiricalMarkets({
  homeTeam,
  awayTeam,
  competition = '',
  kickoffUtc = '',
  homeHistory = [],
  awayHistory = [],
  h2hMeetings = [],
  matchContext = null,
  marketMode = 'safest_overall',
  targetMarket = '',
  minHitRate = 75,
}) {
  const refMs =
    kickoffUtc && !Number.isNaN(Date.parse(kickoffUtc)) ? Date.parse(kickoffUtc) : Date.now();
  const hStats = summarizeWeightedVenueStats(homeHistory, 'home', refMs);
  const aStats = summarizeWeightedVenueStats(awayHistory, 'away', refMs);
  const fastSnap = generateFastPrediction({
    homeTeam,
    awayTeam,
    competition,
    kickoffUtc,
    matchContext,
    silent: true,
  });

  // Strict venue-split xG using Home-at-Home attack/xG + Away-at-Away defense/xG
  const homeAttack = 0.55 * hStats.avgGf + 0.45 * hStats.avgXgFor;
  const awayDefense = 0.55 * aStats.avgGa + 0.45 * aStats.avgXgAgainst;
  const awayAttack = 0.55 * aStats.avgGf + 0.45 * aStats.avgXgFor;
  const homeDefense = 0.55 * hStats.avgGa + 0.45 * hStats.avgXgAgainst;

  const eloEdge = getMatchupEloEdge(homeTeam, awayTeam);
  const eloFactor = clamp(eloEdge.trajectoryAdjustedDiff / 900, -0.35, 0.35);
  const homeEloMult = Math.exp(eloFactor);
  const awayEloMult = Math.exp(-eloFactor);

  let lambdaHome = clamp(
    (0.46 * homeAttack + 0.36 * awayDefense + 0.18 * (fastSnap?.expectedGoals?.home ?? 1.45) + 0.06) *
      (0.5 + 0.5 * homeEloMult),
    0.35,
    3.8,
  );
  let lambdaAway = clamp(
    (0.46 * awayAttack + 0.36 * homeDefense + 0.18 * (fastSnap?.expectedGoals?.away ?? 1.15) - 0.04) *
      (0.5 + 0.5 * awayEloMult),
    0.25,
    3.4,
  );

  // Subtle standings & live form nudge when Football API standings exist
  const hStand = matchContext?.standings?.home;
  const aStand = matchContext?.standings?.away;
  if (hStand?.played >= 4 && aStand?.played >= 4) {
    const hPpg = hStand.points / hStand.played;
    const aPpg = aStand.points / aStand.played;
    const ppgDelta = clamp(hPpg - aPpg, -1.2, 1.2);
    lambdaHome = clamp(lambdaHome + ppgDelta * 0.22, 0.35, 3.9);
    lambdaAway = clamp(lambdaAway - ppgDelta * 0.18, 0.25, 3.5);
  }

  const poisson = computePoissonGrid(lambdaHome, lambdaAway);

  // H2H empirical nudges when >= 3 stored meetings
  const h2hLen = Array.isArray(h2hMeetings) ? h2hMeetings.length : 0;
  let h2hOver15 = null;
  let h2hOver25 = null;
  let h2hBtts = null;
  if (h2hLen >= 3) {
    let o15 = 0;
    let o25 = 0;
    let btts = 0;
    for (const m of h2hMeetings) {
      const tot = Number(m.home_score ?? 0) + Number(m.away_score ?? 0);
      if (tot >= 2) o15 += 1;
      if (tot >= 3) o25 += 1;
      if (Number(m.home_score ?? 0) > 0 && Number(m.away_score ?? 0) > 0) btts += 1;
    }
    h2hOver15 = o15 / h2hLen;
    h2hOver25 = o25 / h2hLen;
    h2hBtts = btts / h2hLen;
  }

  const empHomeWin = clamp(0.5 * hStats.winRate + 0.5 * (1 - aStats.nonLossRate), 0.08, 0.9);
  const empAwayWin = clamp(0.5 * aStats.winRate + 0.5 * (1 - hStats.nonLossRate), 0.08, 0.9);
  const emp1X = clamp(0.56 * hStats.nonLossRate + 0.44 * (1 - aStats.winRate), 0.15, 0.95);
  const empX2 = clamp(0.56 * aStats.nonLossRate + 0.44 * (1 - hStats.winRate), 0.15, 0.95);
  const emp12 = clamp(1 - Math.min(0.32, Math.max(0.14, 1 - emp1X - empX2 + 1) * 0.25), 0.45, 0.91);

  const empO15 =
    h2hOver15 !== null
      ? 0.42 * hStats.over15Rate + 0.42 * aStats.over15Rate + 0.16 * h2hOver15
      : 0.5 * hStats.over15Rate + 0.5 * aStats.over15Rate;
  const empO25 =
    h2hOver25 !== null
      ? 0.42 * hStats.over25Rate + 0.42 * aStats.over25Rate + 0.16 * h2hOver25
      : 0.5 * hStats.over25Rate + 0.5 * aStats.over25Rate;
  const empU35 = 0.5 * hStats.under35Rate + 0.5 * aStats.under35Rate;
  const empBtts =
    h2hBtts !== null
      ? 0.42 * hStats.bttsRate + 0.42 * aStats.bttsRate + 0.16 * h2hBtts
      : 0.5 * hStats.bttsRate + 0.5 * aStats.bttsRate;

  // 65% Dixon–Coles 0–7 matrix + 35% venue-split time-decayed empirical rates
  const probHomeWin = Number((clamp(0.65 * poisson.pHome + 0.35 * empHomeWin, 0.06, 0.92) * 100).toFixed(1));
  const probAwayWin = Number((clamp(0.65 * poisson.pAway + 0.35 * empAwayWin, 0.06, 0.92) * 100).toFixed(1));
  const probDraw = Number((clamp(poisson.pDraw, 0.1, 0.42) * 100).toFixed(1));
  const prob1X = Number((clamp(0.65 * poisson.pDouble1X + 0.35 * emp1X, 0.2, 0.96) * 100).toFixed(1));
  const probX2 = Number((clamp(0.65 * poisson.pDoubleX2 + 0.35 * empX2, 0.2, 0.96) * 100).toFixed(1));
  const prob12 = Number((clamp(0.65 * poisson.pDouble12 + 0.35 * emp12, 0.4, 0.93) * 100).toFixed(1));
  const probO15 = Number((clamp(0.65 * poisson.pOver15 + 0.35 * empO15, 0.35, 0.96) * 100).toFixed(1));
  const probU35 = Number((clamp(0.65 * poisson.pUnder35 + 0.35 * empU35, 0.35, 0.95) * 100).toFixed(1));
  const probO25 = Number((clamp(0.65 * poisson.pOver25 + 0.35 * empO25, 0.15, 0.9) * 100).toFixed(1));
  const probU25 = Number((100 - probO25).toFixed(1));
  const probBttsYes = Number((clamp(0.65 * poisson.pBttsYes + 0.35 * empBtts, 0.15, 0.9) * 100).toFixed(1));
  const probBttsNo = Number((100 - probBttsYes).toFixed(1));
  const probHomeO05 = Number(
    (
      clamp(
        0.65 * poisson.pHomeOver05 + 0.35 * (0.58 * hStats.scoredAtLeast1Rate + 0.42 * aStats.concededAtLeast1Rate),
        0.35,
        0.96,
      ) * 100
    ).toFixed(1),
  );
  const probAwayO05 = Number(
    (
      clamp(
        0.65 * poisson.pAwayOver05 + 0.35 * (0.58 * aStats.scoredAtLeast1Rate + 0.42 * hStats.concededAtLeast1Rate),
        0.3,
        0.94,
      ) * 100
    ).toFixed(1),
  );
  const prob1hO05 = Number((clamp(0.5 * poisson.pFirstHalfOver05 + 0.5 * empO15, 0.4, 0.92) * 100).toFixed(1));
  const prob1hU15 = Number((clamp(poisson.pFirstHalfUnder15, 0.4, 0.91) * 100).toFixed(1));
  const probHomePlus15 = Number(
    (clamp(0.5 * poisson.pHomePlus15 + 0.5 * (1 - hStats.lostBy2PlusRate), 0.4, 0.95) * 100).toFixed(1),
  );
  const probAwayPlus15 = Number(
    (clamp(0.5 * poisson.pAwayPlus15 + 0.5 * (1 - aStats.lostBy2PlusRate), 0.4, 0.95) * 100).toFixed(1),
  );

  const cornerPool = [...(hStats.cornerSamples || []), ...(aStats.cornerSamples || [])];
  const cardPool = [...(hStats.cardSamples || []), ...(aStats.cardSamples || [])];
  const avgCorners =
    cornerPool.length >= 6
      ? cornerPool.reduce((s, v) => s + v, 0) / cornerPool.length
      : null;
  const avgCards =
    cardPool.length >= 6
      ? cardPool.reduce((s, v) => s + v, 0) / cardPool.length
      : null;

  const contextRisk = inspectContextRiskSignals({
    homeTeam,
    awayTeam,
    competition,
    kickoffUtc,
    homeHistory,
    awayHistory,
    sources: matchContext?.sources || [],
  });
  const isDerby = contextRisk.isDerbyOrSixPointer;

  const candidates = [
    {
      group: '1x2',
      market: '1X2',
      selection: `${homeTeam} Win`,
      empiricalHitRate: probHomeWin,
      rationale: `${homeTeam} home-only win rate ${Math.round(hStats.winRate * 100)}% vs ${awayTeam} away-only non-loss ${Math.round(aStats.nonLossRate * 100)}%, xG ${lambdaHome.toFixed(2)}-${lambdaAway.toFixed(2)}.`,
    },
    {
      group: '1x2',
      market: '1X2',
      selection: `${awayTeam} Win`,
      empiricalHitRate: probAwayWin,
      rationale: `${awayTeam} away-only win rate ${Math.round(aStats.winRate * 100)}% vs ${homeTeam} home-only vulnerability, xG ${lambdaHome.toFixed(2)}-${lambdaAway.toFixed(2)}.`,
    },
    {
      group: '1x2',
      market: '1X2',
      selection: 'Draw',
      empiricalHitRate: probDraw,
      rationale: `Balanced venue-split expected goal profile (${lambdaHome.toFixed(2)} vs ${lambdaAway.toFixed(2)} xG).`,
    },
    {
      group: 'double_chance',
      market: 'Double Chance',
      selection: `1X (${homeTeam} or Draw)`,
      empiricalHitRate: prob1X,
      rationale: `${homeTeam} unbeaten at home ${Math.round(hStats.nonLossRate * 100)}% (${hStats.venueCount} home games); ${awayTeam} wins ${Math.round(aStats.winRate * 100)}% away.`,
    },
    {
      group: 'double_chance',
      market: 'Double Chance',
      selection: `X2 (Draw or ${awayTeam})`,
      empiricalHitRate: probX2,
      rationale: `${awayTeam} unbeaten away ${Math.round(aStats.nonLossRate * 100)}% (${aStats.venueCount} away games); ${homeTeam} wins ${Math.round(hStats.winRate * 100)}% at home.`,
    },
    {
      group: 'double_chance',
      market: 'Double Chance',
      selection: `12 (${homeTeam} or ${awayTeam})`,
      empiricalHitRate: prob12,
      rationale: `Decisive matchup asymmetry with low stalemate projection (${probDraw}% draw chance).`,
    },
    {
      group: 'goals',
      market: 'Goals',
      selection: 'Over 1.5 Goals',
      empiricalHitRate: probO15,
      rationale: `Home O1.5 ${Math.round(hStats.over15Rate * 100)}% + Away O1.5 ${Math.round(aStats.over15Rate * 100)}%${h2hOver15 !== null ? ` + H2H ${Math.round(h2hOver15 * 100)}%` : ''}, combined ${Number(lambdaHome + lambdaAway).toFixed(2)} xG.`,
    },
    {
      group: 'goals',
      market: 'Goals',
      selection: 'Under 3.5 Goals',
      empiricalHitRate: probU35,
      rationale: `Home U3.5 ${Math.round(hStats.under35Rate * 100)}% + Away U3.5 ${Math.round(aStats.under35Rate * 100)}%, combined ${Number(lambdaHome + lambdaAway).toFixed(2)} xG.`,
    },
    {
      group: 'goals',
      market: 'Goals',
      selection: 'Over 2.5 Goals',
      empiricalHitRate: probO25,
      rationale: `Home O2.5 ${Math.round(hStats.over25Rate * 100)}% + Away O2.5 ${Math.round(aStats.over25Rate * 100)}%, combined ${Number(lambdaHome + lambdaAway).toFixed(2)} xG.`,
    },
    {
      group: 'goals',
      market: 'Goals',
      selection: 'Under 2.5 Goals',
      empiricalHitRate: probU25,
      rationale: `Low-scoring venue-split profile (${Number(lambdaHome + lambdaAway).toFixed(2)} combined xG).`,
    },
    {
      group: 'goals',
      market: 'BTTS',
      selection: 'BTTS Yes',
      empiricalHitRate: probBttsYes,
      rationale: `Venue-split BTTS rates: ${homeTeam} ${Math.round(hStats.bttsRate * 100)}%, ${awayTeam} ${Math.round(aStats.bttsRate * 100)}%.`,
    },
    {
      group: 'goals',
      market: 'BTTS',
      selection: 'BTTS No',
      empiricalHitRate: probBttsNo,
      rationale: `Clean-sheet split projects against both teams scoring.`,
    },
    {
      group: 'goals',
      market: 'Team Goals',
      selection: `${homeTeam} Over 0.5 Goals`,
      empiricalHitRate: probHomeO05,
      rationale: `${homeTeam} scored at home in ${Math.round(hStats.scoredAtLeast1Rate * 100)}% of ${hStats.venueCount} home matches (${lambdaHome.toFixed(2)} xG).`,
    },
    {
      group: 'goals',
      market: 'Team Goals',
      selection: `${awayTeam} Over 0.5 Goals`,
      empiricalHitRate: probAwayO05,
      rationale: `${awayTeam} scored away in ${Math.round(aStats.scoredAtLeast1Rate * 100)}% of ${aStats.venueCount} away matches (${lambdaAway.toFixed(2)} xG).`,
    },
    {
      group: 'halves',
      market: '1st Half',
      selection: '1st Half Over 0.5 Goals',
      empiricalHitRate: prob1hO05,
      rationale: `Combined ${Number(lambdaHome + lambdaAway).toFixed(2)} xG creates strong 1st-half goal pressure.`,
    },
    {
      group: 'halves',
      market: '1st Half',
      selection: '1st Half Under 1.5 Goals',
      empiricalHitRate: prob1hU15,
      rationale: `Contained opening-half tempo supports 0-1 goals before halftime.`,
    },
    {
      group: 'handicap',
      market: 'Handicap',
      selection: `${homeTeam} +1.5 Asian Handicap`,
      empiricalHitRate: probHomePlus15,
      rationale: `${homeTeam} avoids 2+ goal home defeats in ${Math.round((1 - hStats.lostBy2PlusRate) * 100)}% of stored matches.`,
    },
    {
      group: 'handicap',
      market: 'Handicap',
      selection: `${awayTeam} +1.5 Asian Handicap`,
      empiricalHitRate: probAwayPlus15,
      rationale: `${awayTeam} avoids 2+ goal away defeats in ${Math.round((1 - aStats.lostBy2PlusRate) * 100)}% of stored matches.`,
    },
  ];

  if (avgCorners !== null) {
    const empCornersO75 = cornerPool.filter((c) => c >= 8).length / cornerPool.length;
    const empCornersO85 = cornerPool.filter((c) => c >= 9).length / cornerPool.length;
    const empCornersU115 = cornerPool.filter((c) => c <= 11).length / cornerPool.length;
    const probCornersO75 = Number((clamp(0.5 * poissonTailGe(8, avgCorners) + 0.5 * empCornersO75, 0.25, 0.94) * 100).toFixed(1));
    const probCornersO85 = Number((clamp(0.5 * poissonTailGe(9, avgCorners) + 0.5 * empCornersO85, 0.2, 0.92) * 100).toFixed(1));
    const probCornersU115 = Number((clamp(0.5 * (1 - poissonTailGe(12, avgCorners)) + 0.5 * empCornersU115, 0.25, 0.93) * 100).toFixed(1));

    candidates.push(
      {
        group: 'corners',
        market: 'Corners',
        selection: 'Over 7.5 Corners',
        empiricalHitRate: probCornersO75,
        rationale: `${cornerPool.length} stored corner logs avg ${avgCorners.toFixed(1)}/match (Over 7.5 hit ${Math.round(empCornersO75 * 100)}%).`,
      },
      {
        group: 'corners',
        market: 'Corners',
        selection: 'Over 8.5 Corners',
        empiricalHitRate: probCornersO85,
        rationale: `${cornerPool.length} stored corner logs avg ${avgCorners.toFixed(1)}/match (Over 8.5 hit ${Math.round(empCornersO85 * 100)}%).`,
      },
      {
        group: 'corners',
        market: 'Corners',
        selection: 'Under 11.5 Corners',
        empiricalHitRate: probCornersU115,
        rationale: `${cornerPool.length} stored corner logs avg ${avgCorners.toFixed(1)}/match (Under 11.5 hit ${Math.round(empCornersU115 * 100)}%).`,
      },
    );
  }

  if (avgCards !== null) {
    const empCardsO25 = cardPool.filter((c) => c >= 3).length / cardPool.length;
    const empCardsU55 = cardPool.filter((c) => c <= 5).length / cardPool.length;
    const probCardsO25 = Number((clamp(0.5 * poissonTailGe(3, avgCards) + 0.5 * empCardsO25, 0.25, 0.93) * 100).toFixed(1));
    const probCardsU55 = Number((clamp(0.5 * (1 - poissonTailGe(6, avgCards)) + 0.5 * empCardsU55, 0.25, 0.93) * 100).toFixed(1));

    candidates.push(
      {
        group: 'cards',
        market: 'Cards',
        selection: 'Over 2.5 Total Cards',
        empiricalHitRate: probCardsO25,
        rationale: `${cardPool.length} stored discipline logs avg ${avgCards.toFixed(1)} cards/match (Over 2.5 hit ${Math.round(empCardsO25 * 100)}%).`,
      },
      {
        group: 'cards',
        market: 'Cards',
        selection: 'Under 5.5 Total Cards',
        empiricalHitRate: probCardsU55,
        rationale: `${cardPool.length} stored discipline logs avg ${avgCards.toFixed(1)} cards/match (Under 5.5 hit ${Math.round(empCardsU55 * 100)}%).`,
      },
    );
  }

  const mode = normalizeSlipMarketMode(marketMode);
  const resolvedTargetSpec = targetMarket
    ? getMarketByIdOrName(targetMarket)
    : !VALID_MARKET_MODES.has(String(marketMode || '').trim().toLowerCase())
      ? getMarketByIdOrName(marketMode)
      : null;

  // Dedicated specific catalog market evaluation (from all 220 registered markets)
  if (resolvedTargetSpec) {
    const catEval = evaluateCatalogMarket({
      market: resolvedTargetSpec,
      homeTeam,
      awayTeam,
      lambdaHome,
      lambdaAway,
      hStats,
      aStats,
      cornerPool,
      cardPool,
      matchContext,
    });

    if (!catEval.predictable) {
      return {
        bestPick: null,
        predictable: false,
        unavailableBadge: '⛔ NOT PREDICTABLE',
        unavailableReason: catEval.reason,
        targetMarket: resolvedTargetSpec,
        expectedGoals: {
          home: Number(lambdaHome.toFixed(2)),
          away: Number(lambdaAway.toFixed(2)),
        },
        elo: {
          homeElo: eloEdge.homeElo,
          awayElo: eloEdge.awayElo,
          homeDelta5: eloEdge.homeDelta5,
          awayDelta5: eloEdge.awayDelta5,
          homeTrend: eloEdge.homeTrend,
          awayTrend: eloEdge.awayTrend,
        },
        exactScoreTop3: poisson.exactScoreTop3 || [],
        alternatives: [],
        allModeBest: null,
      };
    }

    const calibratedTarget = (catEval.options || [])
      .map((opt) => {
        const cal = applyCalibrationAdjustment({
          market: resolvedTargetSpec.name,
          selection: opt.selection,
          league: competition,
          rawProbability: opt.probability,
          baseMinBar: minHitRate,
          logAdjustment: false,
        });
        return {
          group: resolvedTargetSpec.categoryId,
          market: resolvedTargetSpec.name,
          selection: opt.selection,
          rawEmpiricalHitRate: opt.probability,
          empiricalHitRate: cal.adjustedProbability,
          calibrationOffset: cal.offsetApplied,
          effectiveMinBar: cal.effectiveMinBar,
          rankingScore: cal.adjustedProbability,
          rationale: opt.rationale,
        };
      })
      .sort((a, b) => b.rankingScore - a.rankingScore);

    const qualifiedTarget = calibratedTarget.filter((c) => c.empiricalHitRate >= c.effectiveMinBar);
    return {
      bestPick: qualifiedTarget[0] || null,
      predictable: true,
      targetMarket: resolvedTargetSpec,
      expectedGoals: {
        home: Number(lambdaHome.toFixed(2)),
        away: Number(lambdaAway.toFixed(2)),
      },
      elo: {
        homeElo: eloEdge.homeElo,
        awayElo: eloEdge.awayElo,
        homeDelta5: eloEdge.homeDelta5,
        awayDelta5: eloEdge.awayDelta5,
        homeTrend: eloEdge.homeTrend,
        awayTrend: eloEdge.awayTrend,
      },
      exactScoreTop3: poisson.exactScoreTop3 || [],
      alternatives: qualifiedTarget.slice(1, 3),
      allModeBest: calibratedTarget[0] || null,
    };
  }

  // Strict TEAMS_PROPS (27-market) mode gated by resolveStageConflicts (Zero Guesses / PASS)
  if (mode === 'teams_props' || (resolvedTargetSpec && isTeamPropMarketKey(resolvedTargetSpec.id))) {
    const fixtureIdForProps = String(
      matchContext?.matchId ||
        matchContext?.fixtureId ||
        buildCanonicalMatchId({ date: kickoffUtc, homeTeam, awayTeam }),
    );
    const baselines =
      matchContext?.stage1_historical?.team_prop_baselines ||
      getTeamPropHistoricalBaselines({ homeTeam, awayTeam, limit: 25 });
    const storedSnapshots = getMarketOddsSnapshots({
      fixtureId: fixtureIdForProps,
      group: 'TEAMS_PROPS',
    });
    const enrichedCtx = buildCanonicalMatchContext({
      fixtureId: fixtureIdForProps,
      baseContext: matchContext,
      historicalBaselines: baselines,
      oddsSnapshots: storedSnapshots,
    });
    const conflictAudit = resolveStageConflicts({
      matchContext: enrichedCtx,
      dataStatus: matchContext?.dataStatus || 'OK',
      isCompleteCheck: true,
      requestedMarketKey: resolvedTargetSpec?.market_key || resolvedTargetSpec?.id || null,
    });

    const targetKeys = resolvedTargetSpec && isTeamPropMarketKey(resolvedTargetSpec.id)
      ? [resolvedTargetSpec.market_key || resolvedTargetSpec.id]
      : TEAMS_PROPS_MARKETS.map((m) => m.market_key);

    const openCandidates = [];
    const lockedReasons = [];
    for (const key of targetKeys) {
      const guard = resolveTeamPropMarketConflict({
        marketKey: key,
        stage1Baselines: enrichedCtx.stage1_historical.team_prop_baselines,
        stage2TeamPropMarkets: enrichedCtx.stage2_api.team_prop_markets,
        dataStatus: matchContext?.dataStatus || 'OK',
      });
      if (!guard.autoPublishAllowed) {
        if (guard.reasons[0]) lockedReasons.push(`${key}: ${guard.reasons[0]}`);
        continue;
      }
      const mkt = enrichedCtx.stage2_api.team_prop_markets.find((m) => m.market_key === key);
      if (!mkt) continue;
      for (const lineObj of mkt.lines || []) {
        if (lineObj.is_locked || lineObj.over_odds === null || lineObj.under_odds === null) continue;
        const pOver = Number((clamp(poissonTailGe(Math.ceil(lineObj.line_value + 0.0001), guard.baselineValue), 0.12, 0.92) * 100).toFixed(1));
        const pUnder = Number((100 - pOver).toFixed(1));
        const pickOver = pOver >= pUnder;
        const bestProb = pickOver ? pOver : pUnder;
        openCandidates.push({
          group: 'teams_props',
          market: mkt.name,
          market_key: mkt.market_key,
          line_value: lineObj.line_value,
          selection: `${pickOver ? 'Over' : 'Under'} ${lineObj.line_value} (${mkt.side_scope})`,
          rawEmpiricalHitRate: bestProb,
          empiricalHitRate: bestProb,
          calibrationOffset: 0,
          effectiveMinBar: minHitRate,
          rankingScore: bestProb,
          odds: pickOver ? lineObj.over_odds : lineObj.under_odds,
          provider_source: lineObj.provider_source,
          provenance: lineObj.provenance,
          rationale: `Verified ${mkt.provider_source} odds + SQLite baseline ${guard.baselineValue} (${guard.sampleCount} samples).`,
        });
      }
    }

    if (openCandidates.length === 0) {
      return {
        bestPick: null,
        predictable: false,
        verdictAction: 'PASS',
        status: 'LOCKED',
        unavailableBadge: 'LOCKED / PASS',
        unavailableReason:
          lockedReasons[0] ||
          `PASS / LOCKED — No TEAMS_PROPS lines cleared both verified provider odds and historical baseline gates for ${homeTeam} vs ${awayTeam}.`,
        stageConflicts: conflictAudit,
        expectedGoals: {
          home: Number(lambdaHome.toFixed(2)),
          away: Number(lambdaAway.toFixed(2)),
        },
        elo: {
          homeElo: eloEdge.homeElo,
          awayElo: eloEdge.awayElo,
          homeDelta5: eloEdge.homeDelta5,
          awayDelta5: eloEdge.awayDelta5,
          homeTrend: eloEdge.homeTrend,
          awayTrend: eloEdge.awayTrend,
        },
        exactScoreTop3: poisson.exactScoreTop3 || [],
        alternatives: [],
        allModeBest: null,
      };
    }

    openCandidates.sort((a, b) => b.rankingScore - a.rankingScore);
    const qualifiedProps = openCandidates.filter((c) => c.empiricalHitRate >= c.effectiveMinBar);
    return {
      bestPick: qualifiedProps[0] || null,
      predictable: qualifiedProps.length > 0,
      stageConflicts: conflictAudit,
      expectedGoals: {
        home: Number(lambdaHome.toFixed(2)),
        away: Number(lambdaAway.toFixed(2)),
      },
      elo: {
        homeElo: eloEdge.homeElo,
        awayElo: eloEdge.awayElo,
        homeDelta5: eloEdge.homeDelta5,
        awayDelta5: eloEdge.awayDelta5,
        homeTrend: eloEdge.homeTrend,
        awayTrend: eloEdge.awayTrend,
      },
      exactScoreTop3: poisson.exactScoreTop3 || [],
      alternatives: qualifiedProps.slice(1, 3),
      allModeBest: openCandidates[0] || null,
    };
  }

  // Category-level evaluation for the 7 catalog categories
  if (CATALOG_CATEGORY_IDS.has(mode)) {
    const catMarkets = ALL_MARKETS.filter((m) => m.categoryId === mode);
    const evaluatedCategory = [];
    const unavailableReasons = [];

    for (const spec of catMarkets) {
      const ev = evaluateCatalogMarket({
        market: spec,
        homeTeam,
        awayTeam,
        lambdaHome,
        lambdaAway,
        hStats,
        aStats,
        cornerPool,
        cardPool,
        matchContext,
      });
      if (!ev.predictable) {
        if (ev.reason) unavailableReasons.push(ev.reason);
        continue;
      }
      for (const opt of ev.options || []) {
        const cal = applyCalibrationAdjustment({
          market: spec.name,
          selection: opt.selection,
          league: competition,
          rawProbability: opt.probability,
          baseMinBar: minHitRate,
          logAdjustment: false,
        });
        evaluatedCategory.push({
          group: mode,
          market: spec.name,
          selection: opt.selection,
          rawEmpiricalHitRate: opt.probability,
          empiricalHitRate: cal.adjustedProbability,
          calibrationOffset: cal.offsetApplied,
          effectiveMinBar: isDerby && spec.id === '1x2' ? Math.max(cal.effectiveMinBar, 74) : cal.effectiveMinBar,
          rankingScore: cal.adjustedProbability,
          rationale: opt.rationale,
        });
      }
    }

    if (evaluatedCategory.length === 0) {
      return {
        bestPick: null,
        predictable: false,
        unavailableBadge: '⛔ NOT PREDICTABLE',
        unavailableReason:
          unavailableReasons[0] ||
          `⛔ NOT PREDICTABLE — Category "${mode}" requires granular player/event feeds absent for ${homeTeam} vs ${awayTeam}.`,
        expectedGoals: {
          home: Number(lambdaHome.toFixed(2)),
          away: Number(lambdaAway.toFixed(2)),
        },
        elo: {
          homeElo: eloEdge.homeElo,
          awayElo: eloEdge.awayElo,
          homeDelta5: eloEdge.homeDelta5,
          awayDelta5: eloEdge.awayDelta5,
          homeTrend: eloEdge.homeTrend,
          awayTrend: eloEdge.awayTrend,
        },
        exactScoreTop3: poisson.exactScoreTop3 || [],
        alternatives: [],
        allModeBest: null,
      };
    }

    evaluatedCategory.sort((a, b) => b.rankingScore - a.rankingScore);
    const qualifiedCat = evaluatedCategory.filter((c) => c.empiricalHitRate >= c.effectiveMinBar);
    return {
      bestPick: qualifiedCat[0] || null,
      predictable: true,
      expectedGoals: {
        home: Number(lambdaHome.toFixed(2)),
        away: Number(lambdaAway.toFixed(2)),
      },
      elo: {
        homeElo: eloEdge.homeElo,
        awayElo: eloEdge.awayElo,
        homeDelta5: eloEdge.homeDelta5,
        awayDelta5: eloEdge.awayDelta5,
        homeTrend: eloEdge.homeTrend,
        awayTrend: eloEdge.awayTrend,
      },
      exactScoreTop3: poisson.exactScoreTop3 || [],
      alternatives: qualifiedCat.slice(1, 3),
      allModeBest: evaluatedCategory[0] || null,
    };
  }

  const filteredByMode = candidates
    .map((c) => {
      // Apply self-learning calibration offset & raised inclusion bar
      const cal = applyCalibrationAdjustment({
        market: c.market,
        selection: c.selection,
        league: competition,
        rawProbability: c.empiricalHitRate,
        baseMinBar: minHitRate,
        logAdjustment: false,
      });

      // Prioritize low-variance, high-floor markets (Over 1.5, 1X/X2 Double Chance, Team Over 0.5)
      // over risky straight 1X2, 12, Handicaps, and volatile Cards props in safest_overall.
      let easeWeight = 1.0;
      if (mode === 'safest_overall' || mode === 'all') {
        if (c.selection === 'Over 1.5 Goals') easeWeight = 1.08;
        else if (c.selection.startsWith('1X') || c.selection.startsWith('X2')) easeWeight = 1.06;
        else if (c.market === 'Team Goals') easeWeight = 1.03;
        else if (c.selection.startsWith('12')) easeWeight = 0.86;
        else if (c.market === '1X2') easeWeight = isDerby ? 0.78 : 0.89;
        else if (c.market === 'Handicap') easeWeight = 0.84;
        else if (c.market === 'Cards') easeWeight = 0.82;
        else if (c.market === 'Corners') easeWeight = 0.88;
      }

      return {
        ...c,
        rawEmpiricalHitRate: c.empiricalHitRate,
        empiricalHitRate: cal.adjustedProbability,
        calibrationOffset: cal.offsetApplied,
        effectiveMinBar: isDerby && c.market === '1X2' ? Math.max(cal.effectiveMinBar, 74) : cal.effectiveMinBar,
        rankingScore: cal.adjustedProbability * easeWeight,
      };
    })
    .filter((c) => {
      if (mode === 'safest_overall' || mode === 'all') return true;
      if (mode === 'goals_only' || mode === 'goals') {
        return c.group === 'goals' && (c.market === 'Goals' || c.market === 'BTTS' || c.market === 'Team Goals');
      }
      if (mode === 'double_chance_1x2') {
        return c.group === 'double_chance' || c.group === '1x2';
      }
      if (mode === 'corners_cards') {
        return c.group === 'corners' || c.group === 'cards';
      }
      return c.group === mode;
    });

  const qualified = filteredByMode
    .filter((c) => c.empiricalHitRate >= c.effectiveMinBar)
    .sort((a, b) => b.rankingScore - a.rankingScore);

  return {
    bestPick: qualified[0] || null,
    predictable: filteredByMode.length > 0,
    expectedGoals: {
      home: Number(lambdaHome.toFixed(2)),
      away: Number(lambdaAway.toFixed(2)),
    },
    elo: {
      homeElo: eloEdge.homeElo,
      awayElo: eloEdge.awayElo,
      homeDelta5: eloEdge.homeDelta5,
      awayDelta5: eloEdge.awayDelta5,
      homeTrend: eloEdge.homeTrend,
      awayTrend: eloEdge.awayTrend,
    },
    exactScoreTop3: poisson.exactScoreTop3 || [],
    alternatives: qualified.slice(1, 3),
    allModeBest:
      filteredByMode.length > 0
        ? [...filteredByMode].sort((a, b) => b.rankingScore - a.rankingScore)[0]
        : null,
  };
}

function isStrictUpcomingFixture(fixture, targetDate, strictDateOnly, activeLiveKeys, opts = {}) {
  const home = String(fixture?.homeTeam || '').trim();
  const away = String(fixture?.awayTeam || '').trim();
  if (!home || !away) return { ok: false, reason: 'missing_teams', bucket: 'quarantined' };

  const statusUpper = String(fixture?.status || '').trim().toUpperCase();
  if (BLOCKED_FIXTURE_STATUSES.has(statusUpper)) {
    return { ok: false, reason: `status_${statusUpper.toLowerCase()}`, bucket: 'live_or_ft' };
  }
  if (fixture?.score !== null && fixture?.score !== undefined && String(fixture.score).trim() !== '') {
    return { ok: false, reason: 'already_has_score', bucket: 'live_or_ft' };
  }

  const pairKey = buildMatchPairKey(home, away);
  const revPairKey = buildMatchPairKey(away, home);
  if (activeLiveKeys.has(pairKey) || activeLiveKeys.has(revPairKey)) {
    return { ok: false, reason: 'currently_live_or_finished', bucket: 'live_or_ft' };
  }

  const utcStr = String(fixture?.utcDate || '').trim();
  const kickoffMs = Date.parse(utcStr);
  if (!utcStr || Number.isNaN(kickoffMs)) {
    return { ok: false, reason: 'missing_valid_kickoff', bucket: 'quarantined' };
  }
  if (kickoffMs <= Date.now() - 5 * 60_000) {
    return { ok: false, reason: 'kickoff_already_passed', bucket: 'live_or_ft' };
  }

  const dtObj = new Date(kickoffMs);
  const fixtureDateIso = formatZambiaDate(dtObj);
  if (strictDateOnly && targetDate && fixtureDateIso !== targetDate) {
    return { ok: false, reason: 'outside_requested_date', bucket: 'window' };
  }
  if (Number.isFinite(opts?.maxKickoffMs) && kickoffMs > opts.maxKickoffMs) {
    return { ok: false, reason: 'outside_window_hours', bucket: 'window' };
  }

  return { ok: true, fixtureDateIso, kickoffIso: dtObj.toISOString() };
}

function parseWebFixtureCandidates(searchResult, fallbackDate) {
  const sources = Array.isArray(searchResult?.sources) ? searchResult.sources : [];
  const rawText = `${searchResult?.llmContext || ''}\n${sources.map((s) => `${s.title} ${s.snippet}`).join('\n')}`;
  const out = [];
  const regex = /\b([A-Z][A-Za-z0-9'.&\-\s]{2,26}?)\s+(?:vs\.?|v)\s+([A-Z][A-Za-z0-9'.&\-\s]{2,26}?)(?=[,\n;|.(]|$)/g;
  for (const m of rawText.matchAll(regex)) {
    const h = m[1].trim();
    const a = m[2].trim();
    if (h.split(' ').length > 4 || a.split(' ').length > 4) continue;
    if (h.toLowerCase() === a.toLowerCase()) continue;
    out.push({
      competition: 'Web Verified Fixture',
      utcDate: `${fallbackDate}T19:45:00Z`,
      status: 'SCHEDULED',
      homeTeam: h,
      awayTeam: a,
      score: null,
      provider: 'web-search-fixtures',
    });
    if (out.length >= 12) break;
  }
  return out;
}

const SLIP_GATE_THRESHOLDS = {
  STRICT: { certainty: Math.max(76, MIN_PREDICTABLE_CERTAINTY), minWeighted: 8 },
  RELAXED: { certainty: 65, minWeighted: 6 },
};

/**
 * Generates an Apex 90 High-Confidence Bet Slip with reconciled diagnostics,
 * partial coverage support, configurable STRICT/RELAXED fallback gate, and
 * widening controls (windowHours / includeAllTrackedLeagues).
 * @param {{
 *   size?: number;
 *   date?: string;
 *   leagues?: string[] | string;
 *   marketMode?: string;
 *   targetMarket?: string;
 *   minHitRate?: number;
 *   bypassCache?: boolean;
 *   gateMode?: 'STRICT' | 'RELAXED' | string;
 *   allowRelaxedFallback?: boolean;
 *   windowHours?: number;
 *   autoWidenWindow?: boolean;
 *   includeAllTrackedLeagues?: boolean;
 * }} [params]
 */
async function generateHighConfidenceSlipForWindow({
  size = 5,
  date = '',
  leagues = [],
  marketMode = 'safest_overall',
  targetMarket = '',
  minHitRate = 0,
  bypassCache = false,
  gateMode = 'STRICT',
  allowRelaxedFallback = true,
  windowHours = 48,
  includeAllTrackedLeagues = undefined,
} = {}) {
  const parsedSize = Math.round(Number(size));
  const requestedSize = Number.isFinite(parsedSize) && parsedSize >= 1 ? parsedSize : 5;
  const cleanDateProvided = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim());
  const targetDate = cleanDateProvided ? date.trim() : formatZambiaDate();
  const dailyWindow = getZambiaDailyWindow(targetDate);
  const rawLeagueFilters = Array.isArray(leagues)
    ? leagues.map((l) => String(l || '').trim()).filter(Boolean)
    : typeof leagues === 'string' && leagues.trim()
      ? leagues.split(',').map((l) => l.trim()).filter(Boolean)
      : [];
  const effectiveIncludeAllLeagues =
    typeof includeAllTrackedLeagues === 'boolean'
      ? includeAllTrackedLeagues
      : rawLeagueFilters.length === 0;
  const leagueFilters = effectiveIncludeAllLeagues ? [] : rawLeagueFilters;

  const normalizedGateMode =
    String(gateMode || 'STRICT').trim().toUpperCase() === 'RELAXED' ? 'RELAXED' : 'STRICT';
  const effectiveAllowFallback =
    normalizedGateMode === 'RELAXED' ? true : Boolean(allowRelaxedFallback);

  const parsedWindowHours = Number(windowHours);
  const effectiveWindowHours = Number.isFinite(parsedWindowHours)
    ? clamp(Math.round(parsedWindowHours), 6, 168)
    : 48;
  const maxKickoffMs = cleanDateProvided
    ? undefined
    : Date.now() + effectiveWindowHours * 3600_000;
  const extraDaysToFetch = cleanDateProvided
    ? 0
    : Math.min(7, Math.max(1, Math.ceil(effectiveWindowHours / 24)));

  const rawModeTrim = String(marketMode || 'safest_overall').trim();
  const resolvedTargetSpec = targetMarket
    ? getMarketByIdOrName(targetMarket)
    : !VALID_MARKET_MODES.has(rawModeTrim.toLowerCase())
      ? getMarketByIdOrName(rawModeTrim)
      : null;
  const normalizedMode = normalizeSlipMarketMode(rawModeTrim);
  const parsedMinHit = Number(minHitRate);
  const effectiveMinHitRate = Number.isFinite(parsedMinHit) ? clamp(parsedMinHit, 0, 99) : 0;

  const cacheKey = JSON.stringify({
    requestedSize,
    targetDate,
    strictDate: cleanDateProvided,
    leagueFilters: leagueFilters.map((l) => l.toLowerCase()).sort(),
    effectiveIncludeAllLeagues,
    normalizedMode,
    targetMarket: resolvedTargetSpec?.id || '',
    effectiveMinHitRate,
    normalizedGateMode,
    effectiveAllowFallback,
    effectiveWindowHours,
  });

  if (!bypassCache && slipCache.has(cacheKey)) {
    const hit = slipCache.get(cacheKey);
    if (Date.now() - hit.createdAt < SLIP_CACHE_TTL_MS) {
      return { ...hit.payload, cached: true };
    }
    slipCache.delete(cacheKey);
  }

  const withTimeout = (promise, ms, fallbackValue = null) =>
    Promise.race([
      Promise.resolve(promise).catch(() => fallbackValue),
      new Promise((resolve) => setTimeout(() => resolve(fallbackValue), ms)),
    ]);

  // 1. Gather upcoming candidate fixtures concurrently from Football APIs, ESPN global slate & SQLite
  const espnDayPromises = [
    withTimeout(fetchEspnUpcomingFixturesGlobal({ date: targetDate, leagues: leagueFilters, limit: 120 }), 10000, []),
  ];
  if (!cleanDateProvided) {
    for (let d = 1; d <= Math.min(extraDaysToFetch, 2); d += 1) {
      espnDayPromises.push(
        withTimeout(fetchEspnUpcomingFixturesGlobal({ date: addDaysIso(targetDate, d), leagues: leagueFilters, limit: 80 }), 10000, []),
      );
    }
  }

  const discoveryPromises = [
    ...espnDayPromises,
    withTimeout(getFixturesAndLiveScores({ date: targetDate, league: leagueFilters[0] || '', bypassCache }), 8000, null),
    withTimeout(listUpcomingMatches({ limit: 80, refresh: false }), 4000, []),
    Promise.resolve(getScheduledUpcomingFromMemory({ fromDate: targetDate, limit: 160 })),
  ];

  const discoverySettled = await Promise.allSettled(discoveryPromises);
  const rawPool = [];
  const combinedSources = [];
  const seenSourceUrls = new Set();

  const addSource = (src) => {
    if (!src?.url || seenSourceUrls.has(src.url)) return;
    seenSourceUrls.add(src.url);
    combinedSources.push({
      title: String(src.title || 'Football Fixtures Feed'),
      url: String(src.url),
      snippet: String(src.snippet || ''),
      favicon:
        src.favicon ||
        `https://www.google.com/s2/favicons?domain=${encodeURIComponent(new URL(src.url).hostname)}&sz=64`,
      provider: String(src.provider || 'espn-soccer-api'),
    });
  };

  for (let i = 0; i < discoverySettled.length; i += 1) {
    const res = discoverySettled[i];
    if (res.status !== 'fulfilled' || !res.value) continue;
    const val = res.value;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (!item) continue;
        rawPool.push({
          competition: item.competition || 'Global Football',
          utcDate: item.utcDate || item.date || '',
          status: item.status || 'SCHEDULED',
          homeTeam: item.homeTeam || item.home_team || '',
          awayTeam: item.awayTeam || item.away_team || '',
          score: item.score ?? null,
          provider: item.provider || 'structured-feed',
        });
      }
    } else if (Array.isArray(val.fixtures)) {
      for (const item of val.fixtures) {
        rawPool.push(item);
      }
      if (Array.isArray(val.sources)) {
        val.sources.slice(0, 4).forEach(addSource);
      }
    }
  }

  addSource({
    title: `ESPN Global Soccer Schedules (${targetDate})`,
    url: 'https://www.espn.com/soccer/scoreboard',
    snippet: 'Zero-key live scoreboards, scheduled kickoffs, standings, and recent team schedules across 19 leagues.',
    provider: 'espn-soccer-api',
  });

  // Track active live/finished pairs so no live or recently ended match leaks in
  const activeLiveMatches = getLiveMatches({ includeRecentFinished: true });
  const activeLiveKeys = new Set();
  for (const lm of activeLiveMatches) {
    activeLiveKeys.add(buildMatchPairKey(lm.homeTeam, lm.awayTeam));
  }

  // Reconciled discovery buckets keyed by unique fixture pair so every discovered fixture lands in exactly one bucket
  const dedupedUpcoming = new Map();
  const excludedLiveOrFtKeys = new Set();
  const excludedByWindowKeys = new Set();
  const excludedByLeagueKeys = new Set();
  const quarantinedDiscoveryKeys = new Set();
  const seenRawPairs = new Set();
  let rawFeedRecords = 0;
  let duplicatesMerged = 0;

  const removeFromExcluded = (key) => {
    excludedLiveOrFtKeys.delete(key);
    excludedByWindowKeys.delete(key);
    excludedByLeagueKeys.delete(key);
    quarantinedDiscoveryKeys.delete(key);
  };

  const ingestCandidate = (fix) => {
    rawFeedRecords += 1;
    const hRaw = String(fix?.homeTeam || '').trim();
    const aRaw = String(fix?.awayTeam || '').trim();
    const pairKey = hRaw && aRaw
      ? buildMatchPairKey(hRaw, aRaw)
      : `__invalid_${rawFeedRecords}`;

    if (seenRawPairs.has(pairKey)) {
      duplicatesMerged += 1;
    } else {
      seenRawPairs.add(pairKey);
    }

    if (dedupedUpcoming.has(pairKey)) {
      const existing = dedupedUpcoming.get(pairKey);
      if (existing.provider === 'sqlite-memory' && fix.provider !== 'sqlite-memory') {
        const upgradeCheck = isStrictUpcomingFixture(fix, targetDate, cleanDateProvided, activeLiveKeys, { maxKickoffMs });
        if (upgradeCheck.ok) {
          dedupedUpcoming.set(pairKey, {
            ...fix,
            utcDate: upgradeCheck.kickoffIso,
            matchDate: upgradeCheck.fixtureDateIso,
          });
        }
      }
      return;
    }

    if (leagueFilters.length > 0) {
      const compLower = String(fix.competition || '').toLowerCase();
      const matchesLeague = leagueFilters.some((lf) => compLower.includes(lf.toLowerCase()));
      if (!matchesLeague) {
        if (!excludedLiveOrFtKeys.has(pairKey)) excludedByLeagueKeys.add(pairKey);
        return;
      }
    }

    const check = isStrictUpcomingFixture(fix, targetDate, cleanDateProvided, activeLiveKeys, { maxKickoffMs });
    if (!check.ok) {
      if (check.bucket === 'live_or_ft') {
        excludedByWindowKeys.delete(pairKey);
        excludedByLeagueKeys.delete(pairKey);
        quarantinedDiscoveryKeys.delete(pairKey);
        excludedLiveOrFtKeys.add(pairKey);
      } else if (check.bucket === 'window') {
        if (!excludedLiveOrFtKeys.has(pairKey)) excludedByWindowKeys.add(pairKey);
      } else {
        if (!excludedLiveOrFtKeys.has(pairKey) && !excludedByWindowKeys.has(pairKey)) {
          quarantinedDiscoveryKeys.add(pairKey);
        }
      }
      return;
    }

    removeFromExcluded(pairKey);
    dedupedUpcoming.set(pairKey, {
      ...fix,
      utcDate: check.kickoffIso,
      matchDate: check.fixtureDateIso,
    });
  };

  for (const f of rawPool) ingestCandidate(f);

  // Fetch extra future days when thin slate & windowHours widens past day+2
  if (!cleanDateProvided && dedupedUpcoming.size < requestedSize * 3 && extraDaysToFetch >= 3) {
    for (let d = 3; d <= extraDaysToFetch; d += 1) {
      try {
        const extraFixtures = await withTimeout(
          fetchEspnUpcomingFixturesGlobal({ date: addDaysIso(targetDate, d), leagues: leagueFilters, limit: 80 }),
          10000,
          [],
        );
        for (const f of extraFixtures || []) ingestCandidate(f);
        if (dedupedUpcoming.size >= requestedSize * 4) break;
      } catch {
        // Non-fatal
      }
    }
  }

  // If structured feeds yield fewer candidates than needed, query live web search for fixtures
  if (dedupedUpcoming.size < requestedSize) {
    try {
      const leagueHint = leagueFilters.length > 0 ? leagueFilters.join(' ') : 'Premier League Champions League La Liga Bundesliga Serie A';
      const webRes = await withTimeout(
        searchWeb(`${leagueHint} football fixtures schedule ${targetDate}`, {
          focus: 'fixtures',
          topic: 'news',
          maxResults: 6,
          deepAnalysis: false,
          verifyLimit: 0,
          timeoutMs: 3200,
          totalBudgetMs: 3200,
          bypassCache,
        }),
        3500,
        null,
      );
      if (Array.isArray(webRes?.sources)) {
        webRes.sources.slice(0, 4).forEach(addSource);
      }
      for (const wf of parseWebFixtureCandidates(webRes, targetDate)) {
        ingestCandidate(wf);
      }
    } catch {
      // Non-fatal web discovery fallback
    }
  }

  const upcomingCandidates = [...dedupedUpcoming.values()]
    .sort((a, b) => Date.parse(a.utcDate) - Date.parse(b.utcDate))
    .slice(0, 100);

  // Use RELAXED certainty threshold during discovery/pre-fetch when fallback is permitted so strong borderline games reach confirmation
  const strictThreshold = SLIP_GATE_THRESHOLDS.STRICT;
  const relaxedThreshold = SLIP_GATE_THRESHOLDS.RELAXED;
  const effectiveSlipCertainty = effectiveAllowFallback ? relaxedThreshold.certainty : strictThreshold.certainty;
  const maxPerLeague = requestedSize >= 8 ? 3 : 2;

  // 2. First pass: concurrent historical + empirical evaluation across all discovered candidates
  const firstPassSettled = await Promise.allSettled(
    upcomingCandidates.map(async (fix) => {
      const readiness = verifyPredictionReadiness({
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: fix.competition,
        kickoffUtc: fix.utcDate,
        size: requestedSize,
        minCertainty: effectiveSlipCertainty,
        includeHistoricalBlock: false,
        silent: true,
      });

      const marketEval = calculateEmpiricalMarkets({
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: fix.competition,
        kickoffUtc: fix.utcDate,
        homeHistory: readiness.homeHistory,
        awayHistory: readiness.awayHistory,
        h2hMeetings: readiness.h2hMeetings,
        marketMode: normalizedMode,
        targetMarket: resolvedTargetSpec?.name || targetMarket,
        minHitRate: effectiveMinHitRate,
      });

      return { fix, readiness, marketEval };
    }),
  );

  const shortlist = [];
  const unhydratedTail = [];
  const firstPassUnavailableReasons = [];
  for (const r of firstPassSettled) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    const { fix, readiness, marketEval } = r.value;
    if (marketEval.predictable === false && marketEval.unavailableReason) {
      firstPassUnavailableReasons.push(marketEval.unavailableReason);
    }
    const chosen = marketEval.bestPick || marketEval.allModeBest;
    if (!chosen) {
      if (readiness.homeSample < 3 || readiness.awaySample < 3) {
        unhydratedTail.push({ fix, readiness, marketEval, chosen: null });
      }
      continue;
    }
    shortlist.push({ fix, readiness, marketEval, chosen });
  }

  // Prioritize matches clearing readiness & minHitRate first, then highest empirical hit rate & certainty
  shortlist.sort((a, b) => {
    const aPass = a.readiness.passed && a.chosen.empiricalHitRate >= effectiveMinHitRate ? 1 : 0;
    const bPass = b.readiness.passed && b.chosen.empiricalHitRate >= effectiveMinHitRate ? 1 : 0;
    if (aPass !== bPass) return bPass - aPass;
    const scoreA =
      0.55 * a.chosen.empiricalHitRate +
      0.3 * a.readiness.certaintyScore +
      0.15 * Math.min(100, a.readiness.h2hCount * 16.67);
    const scoreB =
      0.55 * b.chosen.empiricalHitRate +
      0.3 * b.readiness.certaintyScore +
      0.15 * Math.min(100, b.readiness.h2hCount * 16.67);
    return scoreB - scoreA;
  });

  // 3. Live Context + Paced "Two Scouts, One Verdict" Pre-Match Gate on top shortlist + unhydrated fixtures
  const maxConfirm = Math.max(requestedSize * 4, 24);
  const confirmSlice = [...shortlist, ...unhydratedTail].slice(0, maxConfirm);
  const confirmDeadlineMs = Date.now() + 12000;

  // Hydrate ALL confirmSlice matches (especially those lacking local SQLite history) in paced chunks of 4
  const ctxMap = new Map();
  const contextTargets = confirmSlice.slice(0, maxConfirm);

  const preFetchContextsPromise = (async () => {
    for (let i = 0; i < contextTargets.length; i += 4) {
      if (Date.now() >= confirmDeadlineMs) break;
      if (i > 0) await sleepMs(180);
      const chunk = contextTargets.slice(i, i + 4);
      const remainingMs = Math.max(1200, confirmDeadlineMs - Date.now());
      await Promise.all(
        chunk.map(async ({ fix }) => {
          const ctx = await withTimeout(
            getMatchPredictionContext({
              homeTeam: fix.homeTeam,
              awayTeam: fix.awayTeam,
              competition: fix.competition,
              date: fix.matchDate,
              bypassCache: Boolean(bypassCache),
              skipWebSearch: true,
            }),
            Math.min(4500, remainingMs),
            null,
          );
          ctxMap.set(buildMatchPairKey(fix.homeTeam, fix.awayTeam), ctx);
        }),
      );
    }
  })();

  const dailyWebPromise = withTimeout(
    searchWeb(`football team news injuries lineups ${targetDate}`, {
      focus: 'injuries',
      topic: 'news',
      maxResults: 4,
      deepAnalysis: false,
      verifyLimit: 0,
      timeoutMs: 3000,
      totalBudgetMs: 3000,
      bypassCache: Boolean(bypassCache),
    }),
    3200,
    null,
  );

  const [, dailyWebRes] = await Promise.all([preFetchContextsPromise, dailyWebPromise]);

  const confirmedSettled = await Promise.allSettled(
    confirmSlice.map(async ({ fix }) => {
      const pairKey = buildMatchPairKey(fix.homeTeam, fix.awayTeam);
      const ctx = ctxMap.get(pairKey) || null;

      const gateVerdict = await runTwoScoutsPreMatchGate({
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: ctx?.competition || fix.competition,
        kickoffUtc: ctx?.kickoffUtc || fix.utcDate,
        matchContext: ctx,
        minCertainty: effectiveSlipCertainty,
        bypassCache: Boolean(bypassCache),
        skipScoutB: true,
        silent: true,
      });

      const mergedSources = [
        ...(Array.isArray(ctx?.sources) ? ctx.sources : []),
        ...(Array.isArray(gateVerdict?.sources) ? gateVerdict.sources : []),
      ];
      mergedSources.slice(0, 2).forEach(addSource);

      const mergedContext = {
        ...(ctx || {}),
        sources: mergedSources,
      };

      const readiness = {
        passed: gateVerdict.predictable,
        certaintyScore: gateVerdict.certaintyScore,
        rawCertaintyScore: gateVerdict.rawCertaintyScore,
        homeSample: gateVerdict.sampleDepth.homeMatches,
        awaySample: gateVerdict.sampleDepth.awayMatches,
        homeWeightedSample: gateVerdict.sampleDepth.homeWeightedMatches,
        awayWeightedSample: gateVerdict.sampleDepth.awayWeightedMatches,
        h2hCount: gateVerdict.sampleDepth.h2hMeetings,
        h2hMeetings: [],
        homeHistory: [],
        awayHistory: [],
        appliedPenalties: gateVerdict.appliedPenalties || [],
        reasons: gateVerdict.skipReasons || [],
        elo: gateVerdict.elo,
        exactScoreTop3: gateVerdict.exactScoreTop3,
        scoutMetrics: gateVerdict.scoutMetrics,
      };

      const readinessFull = verifyPredictionReadiness({
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: ctx?.competition || fix.competition,
        kickoffUtc: ctx?.kickoffUtc || fix.utcDate,
        size: requestedSize,
        minCertainty: effectiveSlipCertainty,
        matchContext: mergedContext,
        includeHistoricalBlock: false,
        silent: true,
      });
      readiness.h2hMeetings = readinessFull.h2hMeetings;
      readiness.homeHistory = readinessFull.homeHistory;
      readiness.awayHistory = readinessFull.awayHistory;
      readiness.passed = readinessFull.passed && gateVerdict.predictable;

      const marketEval = calculateEmpiricalMarkets({
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: ctx?.competition || fix.competition,
        kickoffUtc: ctx?.kickoffUtc || fix.utcDate,
        homeHistory: readiness.homeHistory,
        awayHistory: readiness.awayHistory,
        h2hMeetings: readiness.h2hMeetings,
        matchContext: mergedContext,
        marketMode: normalizedMode,
        targetMarket: resolvedTargetSpec?.name || targetMarket,
        minHitRate: effectiveMinHitRate,
      });

      return { fix, ctx: mergedContext, readiness, marketEval };
    }),
  );

  if (Array.isArray(dailyWebRes?.sources)) {
    dailyWebRes.sources.slice(0, 4).forEach(addSource);
  }

  // 4. Composite Slip Ranking — Two-tier STRICT / RELAXED fallback with hard abstains for missing/stale data
  const strictQualifiedLegs = [];
  const relaxedQualifiedLegs = [];
  const abstainedLegs = [];
  const rejectedTrapGames = [];
  let quarantinedAtEval = 0;
  let excludedByGateCount = 0;
  const unavailableReasons = [...firstPassUnavailableReasons];
  const usedMatches = new Set();
  const usedMatchPairs = [];

  for (const res of confirmedSettled) {
    if (res.status !== 'fulfilled' || !res.value) continue;
    const { fix, ctx, readiness, marketEval } = res.value;
    if (marketEval.predictable === false && marketEval.unavailableReason) {
      unavailableReasons.push(marketEval.unavailableReason);
    }

    const minWeightedSample = Math.min(
      Number(readiness.homeWeightedSample || 0),
      Number(readiness.awayWeightedSample || 0),
    );
    const hasMissingOrStaleData =
      readiness.homeSample < 1 ||
      readiness.awaySample < 1 ||
      minWeightedSample < 1 ||
      marketEval.predictable === false;

    const picked = marketEval.bestPick || marketEval.allModeBest;
    if (hasMissingOrStaleData || !picked) {
      quarantinedAtEval += 1;
      const dataGaps = [];
      if (readiness.homeSample < 1) dataGaps.push('missing_home_history');
      if (readiness.awaySample < 1) dataGaps.push('missing_away_history');
      if (minWeightedSample < 1) dataGaps.push('stale_or_insufficient_weighted_sample');
      if (marketEval.predictable === false) dataGaps.push('market_stats_unavailable');
      if (!picked) dataGaps.push('no_verified_market_pick');
      const abstainReason =
        marketEval.unavailableReason ||
        readiness.reasons?.[0] ||
        'Missing or stale verified inputs';
      abstainedLegs.push({
        status: 'ABSTAIN',
        homeTeam: fix.homeTeam,
        awayTeam: fix.awayTeam,
        competition: ctx?.competition || fix.competition,
        kickoffUtc: ctx?.kickoffUtc || fix.utcDate,
        reason: abstainReason,
        data_gaps: dataGaps,
      });
      logger.predict(
        `${fix.homeTeam} vs ${fix.awayTeam}`,
        'Quarantined (missing/stale history or unavailable market stats — hard ABSTAIN)',
        `${readiness.certaintyScore}%`,
        'SLIP_HARD_ABSTAIN',
      );
      continue;
    }

    const pairKey = buildMatchPairKey(fix.homeTeam, fix.awayTeam);
    const isFuzzyDup = usedMatchPairs.some(
      (p) => teamsMatch(p.homeTeam, fix.homeTeam) && teamsMatch(p.awayTeam, fix.awayTeam),
    );
    if (usedMatches.has(pairKey) || isFuzzyDup) continue;

    const passesStrict =
      readiness.certaintyScore >= strictThreshold.certainty &&
      minWeightedSample >= strictThreshold.minWeighted &&
      readiness.passed;
    const passesRelaxed =
      readiness.certaintyScore >= relaxedThreshold.certainty &&
      minWeightedSample >= relaxedThreshold.minWeighted;

    const gateTier =
      normalizedGateMode === 'STRICT' && passesStrict
        ? 'STRICT'
        : normalizedGateMode === 'RELAXED' && passesStrict
          ? 'STRICT'
          : effectiveAllowFallback && passesRelaxed
            ? 'RELAXED'
            : null;

    if (!gateTier) {
      excludedByGateCount += 1;
      rejectedTrapGames.push(
        `${fix.homeTeam} vs ${fix.awayTeam} (certainty=${readiness.certaintyScore}%, weighted=${readiness.homeWeightedSample}/${readiness.awayWeightedSample})`
      );
      logger.predict(
        `${fix.homeTeam} vs ${fix.awayTeam}`,
        `Excluded from slip (${readiness.reasons[0] || `certainty ${readiness.certaintyScore}% / weighted ${minWeightedSample.toFixed(1)}`})`,
        `${readiness.certaintyScore}%`,
        'SLIP_GATE_REJECT',
      );
      continue;
    }

    const calApplied = applyCalibrationAdjustment({
      market: picked.market,
      selection: picked.selection,
      league: ctx?.competition || fix.competition,
      rawProbability: picked.rawEmpiricalHitRate ?? picked.empiricalHitRate,
      baseMinBar: effectiveMinHitRate,
      logAdjustment: true,
    });

    if (picked.empiricalHitRate < calApplied.effectiveMinBar) {
      excludedByGateCount += 1;
      logger.predict(
        `${fix.homeTeam} vs ${fix.awayTeam}`,
        `Excluded ${picked.selection} (${picked.empiricalHitRate}% < calibrated min ${calApplied.effectiveMinBar}%)`,
        `${readiness.certaintyScore}%`,
        'CALIBRATION_SKIP',
      );
      continue;
    }

    usedMatches.add(pairKey);
    usedMatchPairs.push({ homeTeam: fix.homeTeam, awayTeam: fix.awayTeam });

    const h2hSampleStrength = Math.min(100, readiness.h2hCount * 16.67);
    const empiricalHitRate = picked.empiricalHitRate;
    const slipScore = Number(
      (
        0.55 * empiricalHitRate +
        0.3 * readiness.certaintyScore +
        0.15 * h2hSampleStrength
      ).toFixed(2),
    );

    const canonicalMatchId = buildCanonicalMatchId({
      date: fix.utcDate,
      homeTeam: fix.homeTeam,
      awayTeam: fix.awayTeam,
    });

    const isBelowThreshold = gateTier === 'RELAXED';
    const legRecord = {
      matchId: canonicalMatchId,
      match: `${fix.homeTeam} vs ${fix.awayTeam}`,
      homeTeam: fix.homeTeam,
      awayTeam: fix.awayTeam,
      competition: ctx?.competition || fix.competition,
      kickoffUtc: ctx?.kickoffUtc || fix.utcDate,
      kickoffCat: formatZambiaDateTimeCAT(ctx?.kickoffUtc || fix.utcDate),
      market: picked.market,
      selection: picked.selection,
      empiricalHitRate,
      calibrationOffset: picked.calibrationOffset || 0,
      fairOdds: Number((100 / Math.max(5, empiricalHitRate)).toFixed(2)),
      certaintyScore: readiness.certaintyScore,
      appliedPenalties: readiness.appliedPenalties,
      slipScore,
      gate_tier: gateTier,
      below_threshold: isBelowThreshold,
      threshold_note: isBelowThreshold
        ? `Below STRICT threshold (certainty>=${strictThreshold.certainty} & weighted>=${strictThreshold.minWeighted}); included via RELAXED gate (certainty>=${relaxedThreshold.certainty} & weighted>=${relaxedThreshold.minWeighted}).`
        : null,
      sampleDepth: {
        homeMatches: readiness.homeSample,
        awayMatches: readiness.awaySample,
        homeWeightedMatches: readiness.homeWeightedSample,
        awayWeightedMatches: readiness.awayWeightedSample,
        h2hMeetings: readiness.h2hCount,
      },
      expectedGoals: marketEval.expectedGoals,
      elo: readiness.elo || marketEval.elo || null,
      exactScoreTop3: readiness.exactScoreTop3 || marketEval.exactScoreTop3 || [],
      structuredProvider: ctx?.structuredProvider || fix.provider || 'espn-soccer-api',
      rationale: picked.rationale,
      alternatives: marketEval.alternatives,
    };

    if (gateTier === 'STRICT') strictQualifiedLegs.push(legRecord);
    else relaxedQualifiedLegs.push(legRecord);
  }

  strictQualifiedLegs.sort((a, b) => b.slipScore - a.slipScore);
  relaxedQualifiedLegs.sort((a, b) => b.slipScore - a.slipScore);

  // Also count first-pass shortlist items that were NOT in confirmSlice into excluded_by_gate so counters are transparent
  const evaluatedInConfirm = confirmedSettled.filter((r) => r.status === 'fulfilled' && r.value).length;
  const skippedBeyondConfirm = Math.max(0, upcomingCandidates.length - evaluatedInConfirm);

  // Enforce strict league diversity cap: max 2 legs per league on <=5 slip, max 3 on >=8 slip
  // Fill STRICT legs first, then RELAXED fallback legs if enabled and slip still has open slots
  const selectedRaw = [];
  const leagueCounts = new Map();
  let leagueCappedCount = 0;

  const trySelectFromTier = (tierLegs) => {
    for (const leg of tierLegs) {
      if (selectedRaw.length >= requestedSize) break;
      const lgKey = normalizeLeagueKey(leg.competition).toLowerCase();
      const curCount = leagueCounts.get(lgKey) || 0;
      if (curCount >= maxPerLeague) {
        leagueCappedCount += 1;
        logger.predict(
          leg.match,
          `League diversity cap (${curCount}/${maxPerLeague} in ${leg.competition})`,
          `${leg.empiricalHitRate}%`,
          'LEAGUE_CAP_SKIP',
        );
        continue;
      }
      leagueCounts.set(lgKey, curCount + 1);
      selectedRaw.push(leg);
    }
  };

  trySelectFromTier(strictQualifiedLegs);
  if (selectedRaw.length < requestedSize && effectiveAllowFallback) {
    trySelectFromTier(relaxedQualifiedLegs);
  }

  const selectedLegs = selectedRaw.map((leg, index) => ({
    legNumber: index + 1,
    ...leg,
  }));

  const qualifiedCount = selectedLegs.length;
  const strictSelectedCount = selectedLegs.filter((l) => l.gate_tier === 'STRICT').length;
  const relaxedSelectedCount = selectedLegs.filter((l) => l.gate_tier === 'RELAXED').length;
  const coverageStatus =
    qualifiedCount >= requestedSize ? 'FULL' : qualifiedCount > 0 ? 'PARTIAL' : 'EMPTY';
  const gateModeUsed =
    relaxedSelectedCount > 0 && strictSelectedCount > 0
      ? 'MIXED'
      : relaxedSelectedCount > 0
        ? 'RELAXED'
        : normalizedGateMode;

  const dateCompact = targetDate.replace(/-/g, '');
  const hashDigest = crypto
    .createHash('sha1')
    .update(`${targetDate}:${requestedSize}:${normalizedMode}:${gateModeUsed}:${selectedLegs.map((l) => l.matchId).join('|')}`)
    .digest('hex')
    .slice(0, 6)
    .toUpperCase();
  const slipId = `SLIP-${dateCompact}-${requestedSize}G-${hashDigest}`;

  const averageLegHitRate =
    qualifiedCount > 0
      ? Number(
          (selectedLegs.reduce((sum, l) => sum + l.empiricalHitRate, 0) / qualifiedCount).toFixed(1),
        )
      : 0;

  const combinedEmpiricalProbability =
    qualifiedCount > 0
      ? Number(
          (
            selectedLegs.reduce((prod, l) => prod * (l.empiricalHitRate / 100), 1) * 100
          ).toFixed(2),
        )
      : 0;

  const combinedFairOdds =
    qualifiedCount > 0
      ? Number(selectedLegs.reduce((prod, l) => prod * l.fairOdds, 1).toFixed(2))
      : 0;

  // Reconciled diagnostics object
  const discoveryExcludedLive = excludedLiveOrFtKeys.size;
  const discoveryExcludedWindow = excludedByWindowKeys.size;
  const discoveryExcludedLeague = excludedByLeagueKeys.size;
  const discoveryQuarantined = quarantinedDiscoveryKeys.size;
  const upcomingEligible = dedupedUpcoming.size;
  const discoveredTotal =
    upcomingEligible +
    discoveryExcludedLive +
    discoveryExcludedWindow +
    discoveryExcludedLeague +
    discoveryQuarantined;

  const diagnostics = {
    discovered_total: discoveredTotal,
    raw_feed_records: rawFeedRecords,
    duplicates_merged: duplicatesMerged,
    upcoming_eligible: upcomingEligible,
    excluded_live_or_ft: discoveryExcludedLive,
    excluded_by_window: discoveryExcludedWindow,
    excluded_by_league: discoveryExcludedLeague,
    excluded_by_gate: excludedByGateCount,
    skipped_beyond_shortlist: skippedBeyondConfirm,
    quarantined: discoveryQuarantined + quarantinedAtEval,
    quarantined_discovery: discoveryQuarantined,
    quarantined_data_abstain: quarantinedAtEval,
    league_capped: leagueCappedCount,
    strict_qualified: strictQualifiedLegs.length,
    relaxed_qualified: relaxedQualifiedLegs.length,
    strict_selected: strictSelectedCount,
    relaxed_selected: relaxedSelectedCount,
    reconciled_discovery_ok:
      discoveredTotal ===
      upcomingEligible + discoveryExcludedLive + discoveryExcludedWindow + discoveryExcludedLeague + discoveryQuarantined,
  };

  const uniqueUnavailable = [...new Set(unavailableReasons)];
  let shortfallReason = null;
  if (coverageStatus === 'EMPTY') {
    const emptyReasons = [];
    if (upcomingEligible === 0) {
      emptyReasons.push(`0 upcoming eligible fixtures in ${effectiveWindowHours}h window`);
    }
    if (excludedByGateCount > 0) {
      emptyReasons.push(`${excludedByGateCount} excluded by ${effectiveAllowFallback ? 'RELAXED' : 'STRICT'} certainty/weighted gate`);
    }
    if (diagnostics.quarantined > 0) {
      emptyReasons.push(`${diagnostics.quarantined} quarantined for missing/stale inputs`);
    }
    if (discoveryExcludedLive > 0) {
      emptyReasons.push(`${discoveryExcludedLive} live/finished excluded`);
    }
    if (uniqueUnavailable.length > 0) {
      emptyReasons.push(uniqueUnavailable[0]);
    }
    shortfallReason =
      emptyReasons.length > 0
        ? `No qualifying fixtures found: ${emptyReasons.join(', ')}. ${
            effectiveWindowHours >= 168
              ? 'Try enabling RELAXED fallback or checking back closer to kickoff.'
              : 'Try widening windowHours or enabling all tracked leagues.'
          }`
        : 'No upcoming fixtures passed verification gates right now.';
  } else if (coverageStatus === 'PARTIAL') {
    const gapReasons = [];
    if (upcomingEligible < requestedSize) {
      gapReasons.push(`only ${upcomingEligible} upcoming fixtures eligible in ${effectiveWindowHours}h window`);
    }
    if (excludedByGateCount > 0) {
      gapReasons.push(`${excludedByGateCount} excluded by gate`);
    }
    if (diagnostics.quarantined > 0) {
      gapReasons.push(`${diagnostics.quarantined} quarantined (missing/stale data)`);
    }
    if (leagueCappedCount > 0) {
      gapReasons.push(`${leagueCappedCount} skipped by league diversity cap (max ${maxPerLeague}/league)`);
    }
    if (relaxedSelectedCount > 0) {
      gapReasons.push(`${relaxedSelectedCount} filled via RELAXED fallback (flagged below STRICT threshold)`);
    }
    if (uniqueUnavailable.length > 0) {
      gapReasons.push(uniqueUnavailable[0]);
    }
    shortfallReason =
      `Partial slip: ${qualifiedCount}/${requestedSize} legs qualified` +
      (gapReasons.length > 0 ? ` (${gapReasons.join(', ')})` : '') +
      '.';
  } else if (relaxedSelectedCount > 0) {
    shortfallReason = `${relaxedSelectedCount} of ${qualifiedCount} legs used RELAXED fallback gate (certainty>=${relaxedThreshold.certainty} & weighted>=${relaxedThreshold.minWeighted}) and are flagged below STRICT threshold.`;
  }

  // 5. Archive every qualified leg automatically into SQLite prediction_ledger
  let archivedCount = 0;
  for (const leg of selectedLegs) {
    const saved = logPredictionToMemory({
      matchId: leg.matchId,
      homeTeam: leg.homeTeam,
      awayTeam: leg.awayTeam,
      matchDate: leg.kickoffUtc,
      league: leg.competition,
      predictedMarket: leg.market,
      predictedSelection: leg.selection,
      confidence: leg.empiricalHitRate,
      slipId,
      slipSize: requestedSize,
    });
    if (saved) archivedCount += 1;

    logger.predict(
      leg.match,
      `${leg.market}: ${leg.selection} (${leg.competition}) [${leg.gate_tier}]`,
      `${leg.empiricalHitRate}%`,
      `${slipId}#${leg.legNumber}`,
    );
  }

  logger.memory(
    'SLIP_ARCHIVE',
    archivedCount,
    `${slipId} (${qualifiedCount}/${requestedSize} legs, status=${coverageStatus}, gate=${gateModeUsed}, window=${effectiveWindowHours}h, mode=${normalizedMode})`,
  );

  const payload = {
    ok: true,
    ruleset_version: 'v1',
    brand: `${APEX90_BRAND.name} ⚡`,
    tagline: APEX90_BRAND.tagline,
    slipId,
    generatedAt: new Date().toISOString(),
    generatedAtCat: formatZambiaDateTimeCAT(new Date()),
    targetDate,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    dailyWindow,
    marketMode: normalizedMode,
    targetMarket: resolvedTargetSpec?.name || null,
    targetMarketCategory: resolvedTargetSpec?.categoryName || null,
    unavailableNotice: qualifiedCount === 0 && uniqueUnavailable.length > 0 ? uniqueUnavailable[0] : null,
    minHitRate: effectiveMinHitRate,
    requestedSize,
    qualifiedCount,
    coverage_status: coverageStatus,
    shortfall_reason: shortfallReason,
    shortfallNote: shortfallReason,
    gate_mode: normalizedGateMode,
    gate_mode_used: gateModeUsed,
    allow_relaxed_fallback: effectiveAllowFallback,
    below_threshold_count: relaxedSelectedCount,
    window_hours: effectiveWindowHours,
    include_all_tracked_leagues: effectiveIncludeAllLeagues,
    diagnostics,
    evaluatedCandidates: upcomingEligible,
    averageLegHitRate,
    combinedEmpiricalProbability,
    combinedFairOdds,
    archivedLegsCount: archivedCount,
    legs: selectedLegs,
    abstained_legs: abstainedLegs,
    sources: combinedSources.slice(0, 12),
    cached: false,
  };

  slipCache.set(cacheKey, { createdAt: Date.now(), payload });
  return payload;
}

const DEFAULT_AUTO_WIDEN_STEPS = [24, 48, 72, 168];

/**
 * Generates an Apex 90 high-confidence bet slip and automatically widens `windowHours`
 * (e.g., 24h -> 48h -> 72h -> 168h) whenever qualifying fixtures fall short of `size`
 * and no explicit strict `date` is pinned.
 *
 * @param {{
 *   size?: number;
 *   date?: string;
 *   leagues?: string[] | string;
 *   marketMode?: string;
 *   targetMarket?: string;
 *   minHitRate?: number;
 *   bypassCache?: boolean;
 *   gateMode?: 'STRICT' | 'RELAXED' | string;
 *   allowRelaxedFallback?: boolean;
 *   windowHours?: number;
 *   autoWidenWindow?: boolean;
 *   includeAllTrackedLeagues?: boolean;
 * }} [params]
 */
export async function generateHighConfidenceSlip(params = {}) {
  const {
    date = '',
    windowHours = 24,
    autoWidenWindow = true,
  } = params;

  const cleanDateProvided = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim());
  const parsedWindowHours = Number(windowHours);
  const initialWindowHours = Number.isFinite(parsedWindowHours)
    ? clamp(Math.round(parsedWindowHours), 6, 168)
    : 24;

  if (cleanDateProvided || autoWidenWindow === false) {
    const single = await generateHighConfidenceSlipForWindow({
      ...params,
      windowHours: initialWindowHours,
    });
    return {
      ...single,
      requested_window_hours: initialWindowHours,
      auto_widened: false,
      auto_widen_steps_tried: [initialWindowHours],
      auto_widen_notice: null,
    };
  }

  const expansionSteps = [
    initialWindowHours,
    ...DEFAULT_AUTO_WIDEN_STEPS.filter((h) => h > initialWindowHours),
  ];

  const stepsTried = [];
  let best = null;

  for (const stepHours of expansionSteps) {
    stepsTried.push(stepHours);
    const attempt = await generateHighConfidenceSlipForWindow({
      ...params,
      windowHours: stepHours,
    });

    if (!best) {
      best = attempt;
    } else {
      const attemptQualified = Number(attempt.qualifiedCount || 0);
      const bestQualified = Number(best.qualifiedCount || 0);
      const attemptStrict = Number(attempt.diagnostics?.strict_selected || 0);
      const bestStrict = Number(best.diagnostics?.strict_selected || 0);
      const attemptEligible = Number(attempt.diagnostics?.upcoming_eligible || 0);
      const bestEligible = Number(best.diagnostics?.upcoming_eligible || 0);

      if (
        attemptQualified > bestQualified ||
        (attemptQualified === bestQualified && attemptStrict > bestStrict) ||
        (attemptQualified === bestQualified &&
          attemptStrict === bestStrict &&
          attemptEligible >= bestEligible)
      ) {
        best = attempt;
      }
    }

    if (attempt.coverage_status === 'FULL') {
      break;
    }
  }

  const effectiveWindow = Number(best.window_hours || initialWindowHours);
  const autoWidened = effectiveWindow > initialWindowHours;
  const stepsLabel = `${stepsTried.join('h → ')}h`;

  let autoWidenNotice = null;
  if (autoWidened) {
    if (best.coverage_status === 'FULL') {
      autoWidenNotice = `Lookahead window automatically widened from ${initialWindowHours}h to ${effectiveWindow}h (tried ${stepsLabel}) because fewer than ${best.requestedSize} qualifying fixtures were available in ${initialWindowHours}h — all ${best.requestedSize} legs filled.`;
    } else if (best.coverage_status === 'PARTIAL') {
      autoWidenNotice = `Lookahead window automatically widened from ${initialWindowHours}h to ${effectiveWindow}h (tried ${stepsLabel}) because fewer than ${best.requestedSize} qualifying fixtures were found in ${initialWindowHours}h — showing ${best.qualifiedCount}/${best.requestedSize} best verified legs.`;
    } else {
      autoWidenNotice = `Lookahead window automatically widened from ${initialWindowHours}h to ${effectiveWindow}h (tried ${stepsLabel}), but no fixtures passed certainty and data gates yet.`;
    }
  }

  return {
    ...best,
    requested_window_hours: initialWindowHours,
    window_hours: effectiveWindow,
    auto_widened: autoWidened,
    auto_widen_steps_tried: stepsTried,
    auto_widen_notice: autoWidenNotice,
  };
}

/**
 * Formats an Apex 90 bet slip into crisp Markdown table + copy-ready summary block for chat replies.
 */
export function formatSlipAsMarkdown(slip, language = 'en-ZM') {
  if (!slip || !Array.isArray(slip.legs)) {
    return 'Unable to assemble an Apex 90 bet slip at this time.';
  }

  const windowLabel = `${slip.targetDate || formatZambiaDate()} (00:00–23:59 CAT · Africa/Lusaka)`;
  const header = `### ${slip.brand} — ${slip.requestedSize}-Game High-Confidence Slip (\`${slip.slipId}\`)`;
  const metaLine = [
    `**Qualified Legs:** ${slip.qualifiedCount}/${slip.requestedSize}`,
    `**Avg Leg Hit Rate:** ${slip.averageLegHitRate}%`,
    `**Combined Prob:** ${slip.combinedEmpiricalProbability}%`,
    `**Window:** ${windowLabel}`,
    `**Market Filter:** ${slip.marketMode}`,
  ].join(' · ');

  const langIntro =
    language === 'ny'
      ? `Nachi slip yanu ya lero (${windowLabel}) — ma game oyenera okha okha:`
      : language === 'bem'
        ? `Iyi e slip yenu ya lelo (${windowLabel}) — ama game ayali bwino fye:`
        : '';

  if (slip.legs.length === 0) {
    return [
      header,
      metaLine,
      langIntro,
      slip.auto_widen_notice ? `> **Window Auto-Widened:** ${slip.auto_widen_notice}` : '',
      '',
      `> ${slip.shortfallNote || 'No upcoming fixtures passed the strict certainty & empirical hit-rate gates right now.'}`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  const rows = slip.legs.map((leg) => {
    const kickoffShort = leg.kickoffCat || formatZambiaDateTimeCAT(leg.kickoffUtc);
    return `| ${leg.legNumber} | ${leg.match} | ${leg.competition} | ${kickoffShort} | ${leg.market} | **${leg.selection}** | ${leg.empiricalHitRate}% | ${leg.certaintyScore}/100 |`;
  });

  const table = [
    '| # | Matchup | League | Kickoff (CAT) | Market | Selection | Empirical Hit | Certainty |',
    '|---|---------|--------|---------------|--------|-----------|---------------|-----------|',
    ...rows,
  ].join('\n');

  const copySummary = [
    '```text',
    `APEX 90 ⚡ ${slip.requestedSize}-GAME SLIP (${slip.slipId}) · ${windowLabel}`,
    ...slip.legs.map(
      (l) =>
        `${l.legNumber}. ${l.match} (${l.kickoffCat || formatZambiaDateTimeCAT(l.kickoffUtc)}) — ${l.selection} [${l.market}] (${l.empiricalHitRate}%)`,
    ),
    `Avg Hit: ${slip.averageLegHitRate}% | Combined Prob: ${slip.combinedEmpiricalProbability}% | Fair Acca Odds: ${slip.combinedFairOdds} | Stake e.g. ZMW 50 -> Payout ZMW ${(50 * Math.max(1, slip.combinedFairOdds || 1)).toFixed(2)}`,
    '```',
  ].join('\n');

  const sourceRefs =
    Array.isArray(slip.sources) && slip.sources.length > 0
      ? `\nVerified Feeds: ${slip.sources.slice(0, 4).map((s, idx) => `[${idx + 1}]`).join(' ')}`
      : '';

  return [
    header,
    metaLine,
    langIntro,
    slip.auto_widen_notice ? `\n> **Window Auto-Widened:** ${slip.auto_widen_notice}` : '',
    slip.shortfallNote ? `\n> **Honest Gate Notice:** ${slip.shortfallNote}` : '',
    '',
    table,
    '',
    '**Copy-Ready Bet Slip:**',
    copySummary,
    sourceRefs,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Formats an Apex 90 bet slip for WhatsApp sharing (supports standard Goals/DC
 * slips and `TEAMS_PROPS` mode cleanly with explicit PASS/LOCKED notices).
 */
export function formatSlipAsWhatsApp(slip, language = 'en-ZM') {
  if (!slip || !Array.isArray(slip.legs)) {
    return 'APEX 90 — Unable to assemble slip right now.';
  }
  const windowLabel = `${slip.targetDate || formatZambiaDate()} (CAT)`;
  const modeLabel = String(slip.marketMode || 'safest_overall').toUpperCase() === 'TEAMS_PROPS'
    ? 'TEAMS_PROPS (27-Market Filter)'
    : String(slip.marketMode || 'safest_overall').toUpperCase();

  const headerLines = [
    `*APEX 90* — ${slip.requestedSize}-Game Verified Slip`,
    `ID: \`${slip.slipId}\` | ${windowLabel}`,
    `Mode: *${modeLabel}*`,
    `Qualified: ${slip.qualifiedCount}/${slip.requestedSize} | Avg Hit: ${slip.averageLegHitRate}%`,
  ];

  if (language === 'ny') {
    headerLines.push('_Ma game oyenera okha okha — Zero Guesses._');
  } else if (language === 'bem') {
    headerLines.push('_Ama game ayali bwino fye — Zero Guesses._');
  }

  if (slip.legs.length === 0) {
    return [
      ...headerLines,
      '',
      `PASS / LOCKED: ${slip.shortfallNote || 'No fixtures passed both verified API odds and historical baseline gates.'}`,
    ].join('\n');
  }

  const legLines = slip.legs.map((leg) => {
    const ko = leg.kickoffCat || formatZambiaDateTimeCAT(leg.kickoffUtc);
    const oddsTag = leg.odds ? ` @ ${leg.odds}` : '';
    const provTag = leg.provider_source ? ` [${leg.provider_source}]` : '';
    return `${leg.legNumber}. *${leg.match}* (${ko})\n   ${leg.market}: *${leg.selection}*${oddsTag} (${leg.empiricalHitRate}%)${provTag}`;
  });

  return [
    ...headerLines,
    '---',
    ...legLines,
    '---',
    `Combined Prob: ${slip.combinedEmpiricalProbability}% | Fair Odds: ${slip.combinedFairOdds}`,
    slip.auto_widen_notice ? `Window Notice: ${slip.auto_widen_notice}` : '',
    slip.shortfallNote ? `Note: ${slip.shortfallNote}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
