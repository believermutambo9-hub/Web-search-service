/**
 * Apex 90 Fast Prediction Engine (`services/fastPredictionEngine.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Delegates quantitative modeling to Quantitative Layer 1 & 2 (`dixonColesEngine.js` +
 * `eloRatingService.js`):
 * - Dynamic Elo strength layer (+65 home advantage + 5-match trajectory delta)
 * - Time-decayed Dixon–Coles bivariate Poisson 0–7 x 0–7 matrix (rho = -0.06)
 * - Parallel "Two Scouts, One Verdict" pre-match gate (Scout A math + Scout B 2500ms injury/lineup search)
 * - Self-learning calibration offsets from `calibrationService.js`
 * - Strict binary predictability gate: calibratedCertainty >= 76 AND >= 8 weighted matches per team
 */

import {
  DIXON_COLES_RHO,
  DIXON_COLES_XI,
  MAX_GOALS_MATRIX,
  MIN_PREDICTABLE_CERTAINTY,
  MIN_WEIGHTED_MATCHES_PER_TEAM,
  buildDixonColesMatrix,
  computeMatchDecayWeight,
  dixonColesTau,
  evaluateDixonColesFixture,
  getCachedTeamNewsRisk,
  getDixonColesHealthSummary,
  inspectContextRiskSignals,
  poissonPmf,
  poissonTailGe,
  runScoutAReadiness,
  runScoutBInjurySearch,
  runTwoScoutsPreMatchGate,
  summarizeWeightedVenueStats,
} from './dixonColesEngine.js';
import { APEX90_BRAND } from './logger.js';
import { findMarketsInQuery } from './marketCatalog.js';

export {
  DIXON_COLES_RHO,
  DIXON_COLES_XI,
  MAX_GOALS_MATRIX,
  MIN_PREDICTABLE_CERTAINTY,
  MIN_WEIGHTED_MATCHES_PER_TEAM,
  buildDixonColesMatrix,
  computeMatchDecayWeight,
  dixonColesTau,
  getCachedTeamNewsRisk,
  getDixonColesHealthSummary,
  inspectContextRiskSignals,
  poissonPmf,
  poissonTailGe,
  runScoutAReadiness,
  runScoutBInjurySearch,
  runTwoScoutsPreMatchGate,
  summarizeWeightedVenueStats,
};

/**
 * Extracts home and away team names from natural-language prediction queries
 * (supports English, Nyanja, Bemba, mixed Zambian phrasing, and appended market catalog names).
 */
export function parseTeamsFromQuery(query = '') {
  let raw = String(query || '')
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return { homeTeam: '', awayTeam: '' };

  // Strip explicit trailing market delimiter ("Lorient vs Lille — Double Chance & Over/Under 1.5")
  const dashSplit = raw.match(/^(.{3,95}?)\s+[—–|:]\s+(.+)$/);
  if (dashSplit && /\b(?:vs\.?|versus|against|v)\b/i.test(dashSplit[1])) {
    raw = dashSplit[1].trim();
  }

  // Strip any catalog market names from the query before splitting teams
  try {
    const matchedMarkets = findMarketsInQuery(raw, 4);
    for (const m of matchedMarkets) {
      const escaped = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      raw = raw.replace(new RegExp(`(?:\\s*(?:—|–|-|:|,|for|on|in|with|market)?\\s*)?\\b${escaped}\\b`, 'gi'), ' ');
    }
    raw = raw.replace(/\s+/g, ' ').replace(/[-—–:,]+$/g, '').trim();
  } catch {
    // Non-fatal
  }

  // Strip trailing parenthetical league hint if not inside team name
  raw = raw.replace(/\s*\([^)]{2,45}\)\s*$/g, '').trim();

  const cleanTeamSide = (side, isLeft) => {
    let s = String(side || '').trim();
    if (isLeft) {
      s = s.replace(
        /^(?:please\s+|can\s+you\s+|nifuna\s+|ndifuna\s+|ndefwaya\s+|tiuzeni\s+(?:za\s+)?)*(?:predict|analyze|analyse|preview|check|evaluate|give\s+me(?:\s+(?:a|an|the))?\s*(?:prediction|odds|picks?|analysis|market)?\s*(?:for|on|ya|za)?|what\s+do\s+you\s+think\s+about|who\s+(?:will\s+)?wins?\s+(?:between|in)?|(?:ndani|nani)\s+(?:awina|alewina|akawina)\s+(?:pa|between)?|over\s*\d+(?:\.\d+)?(?:\s+goals)?\s+(?:in|for|pa)|under\s*\d+(?:\.\d+)?(?:\s+goals)?\s+(?:in|for|pa)|btts\s+(?:in|for|pa)|(?:prediction|ma\s+odds|ama\s+odds|odds)\s+(?:for|on|ya|za)|double\s+chance\s+(?:for|in|ya)|match\s+(?:preview|prediction|analysis)\s+(?:for|of|ya))\s+/i,
        '',
      );
      s = s.replace(/^(?:for|in|on|between|ya|za|pa)\s+/i, '');
    } else {
      let prev;
      do {
        prev = s;
        s = s
          .replace(
            /\s+(?:match|game|fixture|prediction|preview|analysis|odds|stats|market|markets|tonight|today|tomorrow|this\s+weekend|right\s+now|over\s*\d+(?:\.\d+)?(?:\s+goals)?|under\s*\d+(?:\.\d+)?(?:\s+goals)?|btts|both\s+teams\s+to\s+score|double\s+chance|1x2|lero|lelo|usiku|bwino|mukwai|zikomo|natotela)$/i,
            '',
          )
          .replace(/\s*[—–\-:|]+$/g, '')
          .trim();
      } while (s !== prev);
    }
    return s.replace(/^["'`]+|["'`]+$/g, '').trim();
  };

  const vsMatch = raw.match(/^(.{2,65}?)\s+(?:vs\.?|versus|against|v)\s+(.{2,65}?)$/i);
  if (vsMatch) {
    return {
      homeTeam: cleanTeamSide(vsMatch[1], true),
      awayTeam: cleanTeamSide(vsMatch[2], false),
    };
  }

  const betweenMatch = raw.match(
    /\bbetween\s+([A-Za-z0-9'.&\-\s]{2,40}?)\s+and\s+([A-Za-z0-9'.&\-\s]{2,40}?)(?:\s+(?:tonight|today|tomorrow|match|game|prediction|odds))?$/i,
  );
  if (betweenMatch) {
    return {
      homeTeam: cleanTeamSide(betweenMatch[1], true),
      awayTeam: cleanTeamSide(betweenMatch[2], false),
    };
  }

  return { homeTeam: '', awayTeam: '' };
}

/**
 * Compatibility wrapper for Scout B web-search team news & injury risk check.
 */
export async function evaluateTeamNewsAndContextRiskAsync(params = {}) {
  return runScoutBInjurySearch(params);
}

/**
 * Compatibility wrapper for Scout A deterministic sample/risk readiness check.
 */
export function verifyPredictionReadiness(params = {}) {
  return runScoutAReadiness(params);
}

/**
 * Synchronous Dixon–Coles + Elo + Empirical prediction snapshot.
 */
export function generateFastPrediction(params = {}) {
  const query = params?.query || '';
  let cleanHome = String(params?.homeTeam || '').trim();
  let cleanAway = String(params?.awayTeam || '').trim();
  if ((!cleanHome || !cleanAway) && query) {
    const parsed = parseTeamsFromQuery(query);
    if (!cleanHome && parsed.homeTeam) cleanHome = parsed.homeTeam;
    if (!cleanAway && parsed.awayTeam) cleanAway = parsed.awayTeam;
  }

  return evaluateDixonColesFixture({
    ...params,
    homeTeam: cleanHome,
    awayTeam: cleanAway,
  });
}

/**
 * Asynchronous Two-Scouts ("Scout A Math + Scout B 2500ms Injury/Lineup Web Search") gate.
 */
export async function generateFastPredictionAsync(params = {}) {
  const query = params?.query || '';
  let cleanHome = String(params?.homeTeam || '').trim();
  let cleanAway = String(params?.awayTeam || '').trim();
  if ((!cleanHome || !cleanAway) && query) {
    const parsed = parseTeamsFromQuery(query);
    if (!cleanHome && parsed.homeTeam) cleanHome = parsed.homeTeam;
    if (!cleanAway && parsed.awayTeam) cleanAway = parsed.awayTeam;
  }

  return runTwoScoutsPreMatchGate({
    ...params,
    homeTeam: cleanHome,
    awayTeam: cleanAway,
  });
}

/**
 * Formats an Apex 90 Dixon–Coles + Elo verdict into crisp upfront markdown.
 * Guarantees Sentence 1 is the binary verdict and suppresses any bet pick when NOT PREDICTABLE.
 */
export function formatFastPredictionMarkdown(fastResult, extraAnalysisNote = '', language = 'en-ZM') {
  if (!fastResult) return '';

  if (!fastResult.predictable) {
    const headline =
      fastResult.verdictHeadline ||
      `⛔ NOT PREDICTABLE (Certainty: ${fastResult.certaintyScore ?? 0}%) — Skip ${fastResult.homeTeam} vs ${fastResult.awayTeam}.`;
    const bullets = (Array.isArray(fastResult.skipReasons) && fastResult.skipReasons.length > 0
      ? fastResult.skipReasons
      : [fastResult.skipReason || 'Insufficient verified historical match evidence.']
    )
      .slice(0, 2)
      .map((r) => `- ${r}`);

    const skipClosing =
      language === 'ny'
        ? 'Pewani game iyi (Skip) — palibe ma stats okwanira otsimikizira bet.'
        : language === 'bem'
          ? 'Lekeni uyu mupila (Skip) — takuli ifishinka fyalinga ifya kubikapo bet.'
          : 'Skip this match — do not place a bet until verified statistical & lineup conditions meet Apex 90 thresholds.';

    return [headline, '', ...bullets, '', skipClosing].join('\n');
  }

  const m = fastResult.markets || {};
  const elo = fastResult.elo || {};
  const topPick = fastResult.topPick;

  const headline =
    fastResult.verdictHeadline ||
    `✅ PREDICTABLE (Certainty: ${fastResult.certaintyScore}%) — ${fastResult.homeTeam} vs ${fastResult.awayTeam}.`;

  if (!topPick) {
    return `⛔ NOT PREDICTABLE — ${fastResult.homeTeam} vs ${fastResult.awayTeam} (no qualifying single outcome).`;
  }

  const singleOutcomeLine =
    language === 'ny'
      ? `**Chigamulo Chimodzi Chokha (Single Outcome):** **${topPick.market} — ${topPick.selection}** (**${topPick.hitRate}%**)`
      : language === 'bem'
        ? `**Icisankho Cimo Fye (Single Outcome):** **${topPick.market} — ${topPick.selection}** (**${topPick.hitRate}%**)`
        : `**Single Outcome:** **${topPick.market} — ${topPick.selection}** (**${topPick.hitRate}%**)`;

  const reasoningText = m.easiestOutcome?.reason ||
    (elo.homeElo && elo.awayElo
      ? `Elo ${fastResult.homeTeam} ${elo.homeElo} vs ${fastResult.awayTeam} ${elo.awayElo}, Dixon–Coles xG ${fastResult.expectedGoals?.home ?? '-'}-${fastResult.expectedGoals?.away ?? '-'}.`
      : '');

  const lines = [
    headline,
    '',
    singleOutcomeLine,
    ...(reasoningText ? [`> *Evidence:* ${reasoningText}`] : []),
  ];

  const cleanExtra = String(extraAnalysisNote || '').trim();
  if (cleanExtra) {
    lines.push('', cleanExtra);
  }

  lines.push('', `_${APEX90_BRAND.name} · ${APEX90_BRAND.tagline}_`);
  return lines.join('\n');
}
