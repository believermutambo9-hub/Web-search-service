/**
 * Apex 90 Two-Stage Deep Match & Market Intelligence Pipeline (`services/twoStageBrain.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Stage 1 (`stage1SynthesizeMatch`):
 *   Runs and correlates 4 inputs before selecting any market:
 *     1. Historical Engine (SQLite `match_history`, Elo +65 home edge, Time-Decayed Dixon–Coles)
 *     2. Football APIs (`API_FOOTBALL_KEY` / `FOOTBALL_DATA_API_KEY` / ESPN live context)
 *     3. Web News & Team Context (Tavily / Serper / Google News RSS / DuckDuckGo with timeout guard)
 *     4. AI Brain Synthesis (`gemini-4-hydrogen` / ApexBrain matchScript reconciliation)
 *   Produces structured `matchScript` + strict `checkStatus` (`isCompleteCheck`, `missingSources`).
 *
 * Stage 2 (`stage2RankMarkets` in `services/marketMatcher.js`):
 *   Scores all 220 markets from `services/marketCatalog.js` against Stage 1 `matchScript`,
 *   enforces strict Incomplete-Check Honesty (`⏳ INCOMPLETE CHECK — DO NOT TREAT AS FINAL`),
 *   and respects the `✅ PREDICTABLE` (>= 76 certainty) vs `⛔ NOT PREDICTABLE` rule.
 */

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  evaluateDixonColesFixture,
  inspectContextRiskSignals,
  poissonTailGe,
  runScoutAReadiness,
  summarizeWeightedVenueStats,
} from './dixonColesEngine.js';
import { getMatchupEloEdge, syncEloRatings } from './eloRatingService.js';
import { parseTeamsFromQuery } from './fastPredictionEngine.js';
import {
  checkFootballApiHealth,
  fetchStrictFootballApiMatchContext,
} from './footballDataService.js';
import { ingestMatchContextIntoMemory } from './ingestionPipeline.ts';
import { APEX90_BRAND, logger } from './logger.js';
import {
  ALL_MARKETS,
  auditFixtureStatAvailability,
  getMarketByIdOrName,
  normalizeTargetMarketInput,
} from './marketCatalog.js';
import {
  formatCheckChecklistLines,
  formatIncompleteCheckMessage,
  stage2RankMarkets,
} from './marketMatcher.js';
import {
  isSuspiciousAliasCandidate,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';
import { evaluateDataStatus } from './crestResolver.js';
import {
  buildHistoricalContext,
  checkHistoricalDatabaseHealth,
  clearProviderCooldown,
  getMarketOddsSnapshots,
  getTeamCrest,
  getTeamHistoricalMatches,
  getTeamPropHistoricalBaselines,
  ingestHistoricalMatches,
  isProviderCoolingDown,
  recordProviderCooldown,
} from './memoryService.js';
import { buildCanonicalMatchContext } from './matchContext.js';
import { resolveStageConflicts } from './resolveStageConflicts.js';
import { paceProviderCall } from './providerPacer.js';
import {
  checkWebNewsProvidersHealth,
  searchStrictWebNews,
} from './webSearchService.js';
import {
  DEFAULT_LOCALE,
  TIMEZONE,
  ZAMBIA_CURRENCY,
  addZambiaDays,
  detectZambianLanguage,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  formatZambiaTimeCAT,
} from './zambiaTime.js';

const VALID_TEMPO_PROFILES = new Set([
  'low_scoring_grind',
  'high_scoring_open',
  'home_dominance',
  'away_counter',
  'tight_tactical_draw',
]);

const DEFAULT_API_TIMEOUT_MS = 8000;
const DEFAULT_NEWS_TIMEOUT_MS = 8000;
const DEFAULT_NEWS_RETRY_BACKOFF_MS = 1500;
const DEFAULT_AI_TIMEOUT_MS = 22000;
const MIN_HISTORICAL_MATCHES_PER_TEAM = 8;
const PRIMARY_AI_MODEL = process.env.APEX_AI_MODEL?.trim() || 'gemini-helium';
const FALLBACK_AI_MODEL = 'gemini-3.5-flash-lite';

let cachedStage1AiClient = null;

function getStage1AiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  if (!cachedStage1AiClient) {
    cachedStage1AiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedStage1AiClient;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function buildCornerSummary(homeTeam, awayTeam, hStats, aStats, hHist, aHist) {
  const hCornerFor = hHist
    .map((m) => m.cornersFor)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const aCornerFor = aHist
    .map((m) => m.cornersFor)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const cornerPool = [...(hStats.cornerSamples || []), ...(aStats.cornerSamples || [])];
  const avgMatchCorners =
    cornerPool.length >= 3
      ? cornerPool.reduce((s, v) => s + v, 0) / cornerPool.length
      : null;

  let expectedHomeCorners = null;
  let expectedAwayCorners = null;

  if (hCornerFor.length >= 3 && aCornerFor.length >= 3) {
    expectedHomeCorners = Number(
      (hCornerFor.reduce((s, v) => s + v, 0) / hCornerFor.length).toFixed(1),
    );
    expectedAwayCorners = Number(
      (aCornerFor.reduce((s, v) => s + v, 0) / aCornerFor.length).toFixed(1),
    );
  } else if (avgMatchCorners !== null) {
    const hAvg = typeof hStats.avgCorners === 'number' ? hStats.avgCorners : avgMatchCorners;
    const aAvg = typeof aStats.avgCorners === 'number' ? aStats.avgCorners : avgMatchCorners;
    const share = hAvg + aAvg || 1;
    const homeEdgeRatio = clamp(0.54 + ((hAvg - aAvg) / Math.max(4, share)) * 0.2, 0.38, 0.7);
    expectedHomeCorners = Number((avgMatchCorners * homeEdgeRatio).toFixed(1));
    expectedAwayCorners = Number(Math.max(1.5, avgMatchCorners - expectedHomeCorners).toFixed(1));
  }

  return {
    cornerPool,
    cornerSampleCount: cornerPool.length,
    avgMatchCorners: avgMatchCorners !== null ? Number(avgMatchCorners.toFixed(1)) : null,
    expectedHomeCorners,
    expectedAwayCorners,
    homeCorners4PlusProb:
      expectedHomeCorners !== null ? Math.round(poissonTailGe(4, expectedHomeCorners) * 100) : null,
    homeCorners5PlusProb:
      expectedHomeCorners !== null ? Math.round(poissonTailGe(5, expectedHomeCorners) * 100) : null,
    homeCorners4PlusLikely: expectedHomeCorners !== null && expectedHomeCorners >= 4.2 && cornerPool.length >= 6,
    homeCorners5PlusLikely: expectedHomeCorners !== null && expectedHomeCorners >= 5.1 && cornerPool.length >= 6,
    awayCorners4PlusLikely: expectedAwayCorners !== null && expectedAwayCorners >= 4.2 && cornerPool.length >= 6,
  };
}

function buildDeterministicMatchScript({
  homeTeam,
  awayTeam,
  verdict,
  hStats,
  aStats,
  cornerSummary,
  matchCtx,
  newsRisk,
  elo,
}) {
  const lh = Number(verdict?.expectedGoals?.home ?? 1.4);
  const la = Number(verdict?.expectedGoals?.away ?? 1.15);
  const totalXg = Number((lh + la).toFixed(2));
  const probs = verdict?.probabilities || {};
  const m = verdict?.markets || {};
  const h1 = m['1st Half'] || {};
  const goals = m.Goals || {};
  const eloGap = Number(elo?.effectiveGap ?? 0);

  const pHomeCs = Number((1 - (aStats?.scoredAtLeast1Rate ?? 0.65)).toFixed(2));
  const pAwayCs = Number((1 - (hStats?.scoredAtLeast1Rate ?? 0.7)).toFixed(2));
  const maxCleanSheetProb = Math.max(
    pHomeCs,
    pAwayCs,
    1 - (probs.bttsYes ?? 50) / 100,
  );

  let tempoProfile = 'tight_tactical_draw';
  if (totalXg <= 2.25 && (goals.under25 ?? 50) >= 54) {
    tempoProfile = 'low_scoring_grind';
  } else if (totalXg >= 2.95 || ((probs.over25 ?? 50) >= 62 && (probs.bttsYes ?? 50) >= 56)) {
    tempoProfile = 'high_scoring_open';
  } else if (eloGap >= 95 || (probs.home ?? 34) >= 56) {
    tempoProfile = 'home_dominance';
  } else if (eloGap <= -85 || (probs.away ?? 33) >= 48) {
    tempoProfile = 'away_counter';
  } else if ((probs.draw ?? 28) >= 30 || Math.abs(lh - la) <= 0.25) {
    tempoProfile = 'tight_tactical_draw';
  }

  const p1hO05 = Number(h1.over05FirstHalf ?? 66);
  const firstHalfPace =
    p1hO05 <= 58 ? 'slow_cagey' : p1hO05 >= 75 ? 'fast_early_goals' : 'balanced';

  const cardPool = [...(hStats.cardSamples || []), ...(aStats.cardSamples || [])];
  const avgCards =
    cardPool.length >= 6
      ? Number((cardPool.reduce((s, v) => s + v, 0) / cardPool.length).toFixed(1))
      : null;

  const keyDrivers = [
    `Dixon–Coles & Elo: ${homeTeam} (${elo?.homeElo ?? 1500}, xG ${lh.toFixed(2)}) vs ${awayTeam} (${elo?.awayElo ?? 1500}, xG ${la.toFixed(2)}) -> ${totalXg} total projected goals.`,
    `Goal profile: Over 1.5 ${probs.over15 ?? 70}% | Over 2.5 ${probs.over25 ?? 50}% | Under 3.5 ${goals.under35 ?? 76}% | BTTS ${probs.bttsYes ?? 50}%.`,
  ];

  if (cornerSummary.expectedHomeCorners !== null) {
    keyDrivers.push(
      `Corner pace (${cornerSummary.cornerSampleCount} logs): ${homeTeam} projects ${cornerSummary.expectedHomeCorners} corners (${cornerSummary.homeCorners4PlusProb}% for 4+), ${awayTeam} ${cornerSummary.expectedAwayCorners}.`,
    );
  }
  if (matchCtx?.standings?.home || matchCtx?.standings?.away) {
    keyDrivers.push(
      `Standings (${matchCtx.structuredProvider || 'API'}): ${homeTeam} #${matchCtx.standings.home?.position ?? '?'} (${matchCtx.standings.home?.points ?? '?'} pts) vs ${awayTeam} #${matchCtx.standings.away?.position ?? '?'} (${matchCtx.standings.away?.points ?? '?'} pts).`,
    );
  }
  if (newsRisk?.reasons?.length) {
    keyDrivers.push(`Team news & context signals: ${newsRisk.reasons.join('; ')}.`);
  }

  const summary =
    tempoProfile === 'low_scoring_grind'
      ? `Low-scoring tactical profile (${totalXg} proj goals, Under 3.5 ${goals.under35 ?? 76}%) favoring controlled goal caps and defensive structure.`
      : tempoProfile === 'high_scoring_open'
        ? `High-tempo open matchup (${totalXg} proj goals, Over 1.5 ${probs.over15 ?? 70}%) with active goal threat from both sides.`
        : tempoProfile === 'home_dominance'
          ? `${homeTeam} projects territorial dominance (xG ${lh.toFixed(2)} vs ${la.toFixed(2)}, 1X ${(probs.home ?? 45) + (probs.draw ?? 25)}%)${cornerSummary.homeCorners4PlusLikely ? ` and ${cornerSummary.expectedHomeCorners} home corners` : ''}.`
          : tempoProfile === 'away_counter'
            ? `${awayTeam} carries sharp away-counter danger (xG ${la.toFixed(2)} vs ${lh.toFixed(2)}) with strong X2 resilience.`
            : `Tightly balanced tactical contest (${totalXg} proj goals, Draw ${probs.draw ?? 28}%) where double-chance or wide goal caps offer stronger cushions.`;

  return {
    tempoProfile,
    summary,
    expectedTendencies: {
      projectedTotalGoals: totalXg,
      lambdaHome: lh,
      lambdaAway: la,
      lowTotalGoals: totalXg <= 2.35 || (goals.under25 ?? 0) >= 54,
      highTotalGoals: totalXg >= 2.95 || (probs.over25 ?? 0) >= 62,
      under25Prob: goals.under25 ?? Math.max(8, 100 - (probs.over25 ?? 50)),
      under35Prob: goals.under35 ?? 75,
      over15Prob: probs.over15 ?? 70,
      bttsYesProb: probs.bttsYes ?? 50,
      expectedHomeCorners: cornerSummary.expectedHomeCorners,
      expectedAwayCorners: cornerSummary.expectedAwayCorners,
      avgMatchCorners: cornerSummary.avgMatchCorners,
      cornerSampleCount: cornerSummary.cornerSampleCount,
      homeCorners4PlusLikely: cornerSummary.homeCorners4PlusLikely,
      homeCorners5PlusLikely: cornerSummary.homeCorners5PlusLikely,
      awayCorners4PlusLikely: cornerSummary.awayCorners4PlusLikely,
      cleanSheetLikely: maxCleanSheetProb >= 0.44,
      maxCleanSheetProb: Number(maxCleanSheetProb.toFixed(2)),
      firstHalfPace,
      firstHalfOver05Prob: p1hO05,
      expectedCardsTotal: avgCards,
      cardSampleCount: cardPool.length,
    },
    keyDrivers,
    riskFlags: Array.isArray(newsRisk?.reasons) ? newsRisk.reasons : [],
    aiSynthesized: false,
  };
}

async function runAiBrainSynthesis({
  homeTeam,
  awayTeam,
  competition,
  baselineScript,
  historicalText,
  apiSummary,
  newsSnippets,
  timeoutMs = DEFAULT_AI_TIMEOUT_MS,
}) {
  const startedAt = Date.now();
  const client = getStage1AiClient();
  if (!client) {
    return {
      status: 'missing',
      symbol: '✗',
      ok: false,
      provider: PRIMARY_AI_MODEL,
      latencyMs: Date.now() - startedAt,
      detail: 'GEMINI_API_KEY not configured on server',
      synthesized: null,
    };
  }

  const prompt = [
    `Fixture: ${homeTeam} vs ${awayTeam} (${competition || 'Football'}).`,
    `Baseline Quantitative Script: tempoProfile=${baselineScript.tempoProfile}, totalGoals=${baselineScript.expectedTendencies.projectedTotalGoals}, lambda=${baselineScript.expectedTendencies.lambdaHome}-${baselineScript.expectedTendencies.lambdaAway}, expectedHomeCorners=${baselineScript.expectedTendencies.expectedHomeCorners ?? 'N/A'}, 1H_O05=${baselineScript.expectedTendencies.firstHalfOver05Prob}%.`,
    `Verified Check 1 — Historical Data:\n${historicalText}`,
    `Verified Check 2 — Web News:\n${newsSnippets}`,
    `Verified Check 3 — Football API:\n${apiSummary}`,
    `Reconcile all three verified inputs into a concise pitch matchScript. Only select tempoProfile from: low_scoring_grind, high_scoring_open, home_dominance, away_counter, tight_tactical_draw.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const invokeModel = async (modelName, perCallTimeoutMs) => {
    const timeoutToken = Symbol('ai_stage1_timeout');
    const config = {
      systemInstruction:
        'You are the Stage 1 Match-Script Synthesizer inside Apex 90. Correlate verified historical stats, football API context, and injury/team news into an accurate, strictly grounded JSON match script without inventing missing stats.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          tempoProfile: {
            type: Type.STRING,
            description:
              'One of: low_scoring_grind, high_scoring_open, home_dominance, away_counter, tight_tactical_draw',
          },
          summary: {
            type: Type.STRING,
            description: 'Concise 1-2 sentence synthesis reconciling numbers and news.',
          },
          keyDrivers: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          riskFlags: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
      },
    };
    if (modelName === 'gemini-helium' || modelName === 'gemini-4-hydrogen') {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }

    const res = await Promise.race([
      client.models.generateContent({
        model: modelName,
        contents: prompt,
        config,
      }),
      new Promise((resolve) => setTimeout(() => resolve(timeoutToken), perCallTimeoutMs)),
    ]);

    if (res === timeoutToken) {
      const timeoutErr = new Error(`${modelName} exceeded ${perCallTimeoutMs}ms timeout`);
      timeoutErr.isTimeout = true;
      throw timeoutErr;
    }
    return res;
  };

  const candidateModels = [...new Set([PRIMARY_AI_MODEL, FALLBACK_AI_MODEL, 'gemini-4-hydrogen'])];
  const healthyModels = candidateModels.filter((m) => !isProviderCoolingDown(m));
  const orderedModels = healthyModels.length > 0 ? healthyModels : candidateModels;

  // Build resilient attempt plan: try primary -> fallback -> 1 quick retry on fast models for transient 503 spikes
  const attemptPlan = [
    ...orderedModels.map((model, idx) => ({
      model,
      delayMs: 0,
      budgetMs: Math.min(timeoutMs, idx === 0 ? 8500 : model === 'gemini-4-hydrogen' ? 9500 : 7500),
    })),
    {
      model: orderedModels[0] === FALLBACK_AI_MODEL ? PRIMARY_AI_MODEL : FALLBACK_AI_MODEL,
      delayMs: 650,
      budgetMs: 8500,
    },
  ];

  let activeModel = orderedModels[0] || PRIMARY_AI_MODEL;
  let lastError = null;
  let lastIsTimeout = false;

  for (const step of attemptPlan) {
    const elapsed = Date.now() - startedAt;
    const remainingTotal = Math.max(0, timeoutMs - elapsed);
    if (remainingTotal < 1800) break;

    if (step.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(step.delayMs, remainingTotal - 1000)));
    }

    activeModel = step.model;
    const perCallBudget = Math.max(2500, Math.min(step.budgetMs, timeoutMs - (Date.now() - startedAt)));
    try {
      await paceProviderCall(`ai:${activeModel}`, 120);
      const res = await invokeModel(activeModel, perCallBudget);
      clearProviderCooldown(activeModel);
      const rawJson = (res.text ?? '{}')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const parsed = JSON.parse(rawJson || '{}');
      return {
        status: 'ok',
        symbol: '✓',
        ok: true,
        provider: activeModel,
        cacheHit: false,
        latencyMs: Date.now() - startedAt,
        detail: `Reconciled Historical + Football API + Web News into structured matchScript (${activeModel})`,
        synthesized: {
          tempoProfile: VALID_TEMPO_PROFILES.has(parsed.tempoProfile)
            ? parsed.tempoProfile
            : baselineScript.tempoProfile,
          summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : null,
          keyDrivers: Array.isArray(parsed.keyDrivers) ? parsed.keyDrivers.map(String).filter(Boolean).slice(0, 4) : [],
          riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map(String).filter(Boolean).slice(0, 4) : [],
        },
      };
    } catch (err) {
      lastError = err;
      const errStatus = err && typeof err === 'object' ? err.status ?? err.httpStatus ?? null : null;
      const errMsg = err instanceof Error ? err.message : 'AI Brain synthesis failed';
      lastIsTimeout = Boolean(err?.isTimeout) || /timeout|timed out/i.test(errMsg);

      // Cooldown only on quota/auth blocks, never on brief 503 high-demand spikes
      if (errStatus === 429 || errStatus === 403 || errStatus === 432 || /resource_exhausted|quota/i.test(errMsg)) {
        recordProviderCooldown(activeModel, { httpStatus: errStatus, reason: errMsg });
      }

      const retryable =
        lastIsTimeout ||
        errStatus === 404 ||
        errStatus === 429 ||
        errStatus === 500 ||
        errStatus === 503 ||
        errStatus === 504 ||
        /resource_exhausted|timeout|unavailable|high demand|overloaded|rate limit|not found|json/i.test(errMsg);
      if (!retryable) {
        break;
      }
    }
  }

  const finalErrMsg = lastError instanceof Error ? lastError.message : 'AI Brain synthesis failed';
  return {
    status: lastIsTimeout ? 'timeout' : 'failed',
    symbol: lastIsTimeout ? '⏳' : '✗',
    ok: false,
    provider: activeModel,
    cacheHit: false,
    latencyMs: Date.now() - startedAt,
    detail: finalErrMsg.slice(0, 140),
    synthesized: null,
  };
}

function formatHistoricalMatchesPayload(teamName, matches = []) {
  return matches
    .slice(0, 8)
    .map(
      (m) =>
        `${m.date || '?'} (${m.isHome ? 'H' : 'A'}): ${teamName} ${m.goalsFor}-${m.goalsAgainst}`,
    )
    .join('; ');
}

/**
 * Stage 1: Multi-Source Expected Outcome & Match-Script Engine with Strict 4-Check Barrier.
 * Never silently skips timeouts or missing API keys:
 *   1. Historical Data (`match_history` SQLite, >= 8 matches per team with API auto-hydration)
 *   2. Web News (Tavily / Serper / live RSS & DuckDuckGo, 8000ms timeout + 1 retry after 1500ms backoff)
 *   3. Football API (API-Football / football-data.org ONLY, Africa/Lusaka CAT dates + normalized teams)
 *   4. AI Reasoning (invoked ONLY AFTER Checks 1, 2, 3 all return ok: true with non-empty data)
 */
export async function stage1SynthesizeMatch(fixture, options = {}) {
  const startedAt = Date.now();

  let rawQuery = '';
  let rawHomeTeam = '';
  let rawAwayTeam = '';
  let inputHomeTeam = '';
  let inputAwayTeam = '';
  let competition = '';
  let date = '';
  let kickoffUtc = '';
  let matchDateCat = '';
  let language = options?.language || '';

  if (typeof fixture === 'string') {
    rawQuery = fixture;
    const parsed = parseTeamsFromQuery(fixture);
    rawHomeTeam = parsed.homeTeam;
    rawAwayTeam = parsed.awayTeam;
    inputHomeTeam = rawHomeTeam;
    inputAwayTeam = rawAwayTeam;
  } else if (fixture && typeof fixture === 'object') {
    rawQuery = String(fixture.query || '');
    inputHomeTeam = String(fixture.homeTeam || '').trim();
    inputAwayTeam = String(fixture.awayTeam || '').trim();
    rawHomeTeam = String(fixture.rawHomeTeam || inputHomeTeam).trim();
    rawAwayTeam = String(fixture.rawAwayTeam || inputAwayTeam).trim();
    competition = String(fixture.competition || '').trim();
    date = String(fixture.date || '').trim();
    kickoffUtc = String(fixture.kickoffUtc || '').trim();
    matchDateCat = String(fixture.matchDateCat || '').trim();
    if (!date && matchDateCat) {
      const isoMatch = matchDateCat.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      if (isoMatch) date = isoMatch[1];
      else if (/\btomorrow\b/i.test(matchDateCat)) date = addZambiaDays(formatZambiaDate(), 1);
    }
    language = language || String(fixture.language || '');
    if ((!inputHomeTeam || !inputAwayTeam) && rawQuery) {
      const parsed = parseTeamsFromQuery(rawQuery);
      inputHomeTeam = inputHomeTeam || parsed.homeTeam;
      inputAwayTeam = inputAwayTeam || parsed.awayTeam;
      rawHomeTeam = rawHomeTeam || inputHomeTeam;
      rawAwayTeam = rawAwayTeam || inputAwayTeam;
    }
  }

  const leagueHint =
    competition && competition.toLowerCase() !== 'unspecified competition' ? competition : null;
  const resolvedHome = resolveCanonicalTeamName(inputHomeTeam || rawHomeTeam, leagueHint);
  const resolvedAway = resolveCanonicalTeamName(inputAwayTeam || rawAwayTeam, leagueHint);
  const homeTeam = resolvedHome.canonical || inputHomeTeam || rawHomeTeam;
  const awayTeam = resolvedAway.canonical || inputAwayTeam || rawAwayTeam;
  const homeMatchedByAlias = Boolean(
    resolvedHome.matchedByAlias || (rawHomeTeam && rawHomeTeam.toLowerCase() !== homeTeam.toLowerCase()),
  );
  const awayMatchedByAlias = Boolean(
    resolvedAway.matchedByAlias || (rawAwayTeam && rawAwayTeam.toLowerCase() !== awayTeam.toLowerCase()),
  );

  if (homeMatchedByAlias) {
    logger.alias('STAGE1_HOME', `"${rawHomeTeam}" -> "${homeTeam}"`, { comp: leagueHint || 'Auto' });
  } else if (isSuspiciousAliasCandidate(homeTeam)) {
    logger.alias('STAGE1_UNMAPPED', `Possible abbreviated home club: "${homeTeam}"`, {
      comp: leagueHint || 'Auto',
    });
  }
  if (awayMatchedByAlias) {
    logger.alias('STAGE1_AWAY', `"${rawAwayTeam}" -> "${awayTeam}"`, { comp: leagueHint || 'Auto' });
  } else if (isSuspiciousAliasCandidate(awayTeam)) {
    logger.alias('STAGE1_UNMAPPED', `Possible abbreviated away club: "${awayTeam}"`, {
      comp: leagueHint || 'Auto',
    });
  }

  const detectedLang = language || detectZambianLanguage(rawQuery || `${homeTeam} ${awayTeam}`).language;
  const todayCatIso = formatZambiaDate();
  const targetDateIso = /^\d{4}-\d{2}-\d{2}$/.test(date.slice(0, 10))
    ? date.slice(0, 10)
    : todayCatIso;
  const normalizedMatchDateCat = matchDateCat || `${targetDateIso} (CAT)`;
  const targetYear = targetDateIso.slice(0, 4) || String(new Date().getUTCFullYear());

  logger.research('STAGE1_START', `${homeTeam || '?'} vs ${awayTeam || '?'}`, {
    raw: `${rawHomeTeam || '?'} vs ${rawAwayTeam || '?'}`,
    competition: competition || 'Auto',
    dateCat: targetDateIso,
    timezone: TIMEZONE,
  });

  if (!homeTeam || !awayTeam) {
    const blockedSources = {
      historical: { status: 'failed', symbol: '❌', ok: false, reason: 'Missing fixture team names', detail: 'Missing fixture team names' },
      webNews: { status: 'failed', symbol: '❌', ok: false, reason: 'Missing fixture team names', detail: 'Missing fixture team names' },
      footballApi: { status: 'failed', symbol: '❌', ok: false, reason: 'Missing fixture team names', detail: 'Missing fixture team names' },
      aiReasoning: { status: 'blocked', symbol: '⏸️', ok: false, reason: 'waiting for failed checks above', detail: '⏸️ BLOCKED (waiting for failed checks above)' },
    };
    blockedSources.aiBrain = blockedSources.aiReasoning;
    return {
      ok: false,
      error: 'Both homeTeam and awayTeam are required for Stage 1 synthesis.',
      rawHomeTeam,
      rawAwayTeam,
      homeTeam,
      awayTeam,
      competition,
      language: detectedLang,
      checkStatus: {
        isCompleteCheck: false,
        missingSources: ['historical', 'webNews', 'footballApi', 'aiReasoning'],
        completedCount: 0,
        totalChecks: 4,
        checkedAtUtc: new Date().toISOString(),
        checkedAtCat: formatZambiaTimeCAT(new Date()),
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        sources: blockedSources,
      },
    };
  }

  const apiTimeoutMs = Number.isFinite(Number(options?.apiTimeoutMs))
    ? Number(options.apiTimeoutMs)
    : DEFAULT_API_TIMEOUT_MS;
  const newsTimeoutMs = Number.isFinite(Number(options?.newsTimeoutMs))
    ? Number(options.newsTimeoutMs)
    : DEFAULT_NEWS_TIMEOUT_MS;
  const newsRetryBackoffMs = Number.isFinite(Number(options?.newsRetryBackoffMs))
    ? Number(options.newsRetryBackoffMs)
    : DEFAULT_NEWS_RETRY_BACKOFF_MS;
  const aiTimeoutMs = Number.isFinite(Number(options?.aiTimeoutMs))
    ? Number(options.aiTimeoutMs)
    : DEFAULT_AI_TIMEOUT_MS;

  const lookupHistory =
    typeof options?._historicalLookup === 'function'
      ? options._historicalLookup
      : (team, lim) => getTeamHistoricalMatches(team, lim);

  const runFootballApiFetch =
    typeof options?._footballApiFetcher === 'function'
      ? options._footballApiFetcher
      : fetchStrictFootballApiMatchContext;

  const runStrictNewsSearch =
    typeof options?._webNewsSearcher === 'function'
      ? options._webNewsSearcher
      : searchStrictWebNews;

  const runAiSynth =
    typeof options?._aiSynthesizer === 'function'
      ? options._aiSynthesizer
      : runAiBrainSynthesis;

  // Run Check 3 (Football API) and Check 2 (Deep Web News Search) via Promise.all hard gate
  const compPhrase = leagueHint ? ` ${leagueHint}` : '';
  const newsQuery = `${homeTeam} vs ${awayTeam}${compPhrase} ${targetYear} preview team news`;

  const apiPromise = options?.skipFootballApi
    ? Promise.resolve({
        ok: false,
        status: 'failed',
        provider: 'none',
        matchContext: null,
        completedMatches: [],
        latencyMs: 0,
        reason: 'Football API check explicitly skipped',
      })
    : runFootballApiFetch({
        homeTeam,
        awayTeam,
        competition,
        date: targetDateIso,
        timeoutMs: apiTimeoutMs,
        bypassCache: Boolean(options?.bypassCache),
      }).catch((err) => ({
        ok: false,
        status: 'failed',
        provider: 'football-api',
        matchContext: null,
        completedMatches: [],
        latencyMs: 0,
        reason: err instanceof Error ? err.message : 'Football API error',
      }));

  const isFinalizedHint = Boolean(fixture?.finalized) || targetDateIso < todayCatIso;
  const newsPromise = options?.skipWebNews
    ? Promise.resolve({
        ok: false,
        status: 'failed',
        provider: 'none',
        articlesCount: 0,
        sources: [],
        llmContext: '',
        cached: false,
        cacheHit: false,
        latencyMs: 0,
        reason: 'Web news check explicitly skipped',
      })
    : runStrictNewsSearch(newsQuery, {
        homeTeam,
        awayTeam,
        competition: leagueHint || '',
        date: targetDateIso,
        finalized: isFinalizedHint,
        timeoutMs: newsTimeoutMs,
        retryCount: 1,
        retryBackoffMs: newsRetryBackoffMs,
        maxResults: 6,
        topic: 'news',
        timeRange: 'week',
        bypassCache: Boolean(options?.bypassCache),
      }).catch((err) => ({
        ok: false,
        status: 'failed',
        provider: 'web-news',
        articlesCount: 0,
        sources: [],
        llmContext: '',
        cached: false,
        cacheHit: false,
        latencyMs: 0,
        reason: err instanceof Error ? err.message : 'Web news search failed',
      }));

  const [apiRes, newsRes] = await Promise.all([apiPromise, newsPromise]);

  // Check 1: Historical SQLite match_history (+ auto-hydration from Football API if < 8 matches)
  const histStarted = Date.now();
  let hHist = lookupHistory(homeTeam, 30);
  let aHist = lookupHistory(awayTeam, 30);
  let autoHydratedCount = 0;

  const completedApiMatches = Array.isArray(apiRes?.completedMatches) ? apiRes.completedMatches : [];
  if ((hHist.length < MIN_HISTORICAL_MATCHES_PER_TEAM || aHist.length < MIN_HISTORICAL_MATCHES_PER_TEAM) && completedApiMatches.length > 0) {
    try {
      const ingestSummary = ingestHistoricalMatches(completedApiMatches);
      autoHydratedCount = Number(ingestSummary?.upserted || 0);
      if (autoHydratedCount > 0) {
        syncEloRatings();
        logger.memory(
          'AUTO_HYDRATE',
          autoHydratedCount,
          `Hydrated SQLite match_history for ${homeTeam} vs ${awayTeam}`,
        );
      }
      hHist = lookupHistory(homeTeam, 30);
      aHist = lookupHistory(awayTeam, 30);
    } catch (err) {
      logger.warn('Auto-hydration into SQLite failed', err instanceof Error ? err.message : String(err));
    }
  }

  const hStats = summarizeWeightedVenueStats(hHist, 'home');
  const aStats = summarizeWeightedVenueStats(aHist, 'away');
  const elo = getMatchupEloEdge(homeTeam, awayTeam);
  const histContext = buildHistoricalContext({ homeTeam, awayTeam, competition });
  const cornerSummary = buildCornerSummary(homeTeam, awayTeam, hStats, aStats, hHist, aHist);
  const cardPool = [...(hStats.cardSamples || []), ...(aStats.cardSamples || [])];
  const sotPool = [...(hStats.sotSamples || []), ...(aStats.sotSamples || [])];
  const shotsTotalPool = [...(hStats.shotsTotalSamples || []), ...(aStats.shotsTotalSamples || [])];
  const foulsPool = [...(hStats.foulSamples || []), ...(aStats.foulSamples || [])];
  const offsidesPool = [...(hStats.offsideSamples || []), ...(aStats.offsideSamples || [])];

  const domainSampleCounts = {
    goals: Math.min(hHist.length, aHist.length),
    homeMatches: hHist.length,
    awayMatches: aHist.length,
    corners: cornerSummary.cornerPool.length,
    cards_bookings: cardPool.length,
    shots_on_target: sotPool.length,
    shots_total: shotsTotalPool.length,
    fouls: foulsPool.length,
    offsides: offsidesPool.length,
  };

  const baseReadiness = runScoutAReadiness({
    homeTeam,
    awayTeam,
    competition,
    kickoffUtc,
    matchContext: null,
    scoutBResult: null,
    silent: true,
  });

  const hasMinHistoricalDepth =
    hHist.length >= MIN_HISTORICAL_MATCHES_PER_TEAM &&
    aHist.length >= MIN_HISTORICAL_MATCHES_PER_TEAM;

  const historicalFailureReasons = [];
  if (hHist.length < MIN_HISTORICAL_MATCHES_PER_TEAM) {
    historicalFailureReasons.push(
      `${hHist.length} matches found for "${homeTeam}" (need >= ${MIN_HISTORICAL_MATCHES_PER_TEAM})`,
    );
  }
  if (aHist.length < MIN_HISTORICAL_MATCHES_PER_TEAM) {
    historicalFailureReasons.push(
      `${aHist.length} matches found for "${awayTeam}" (need >= ${MIN_HISTORICAL_MATCHES_PER_TEAM})`,
    );
  }

  const extraStatBits = [];
  if (cornerSummary.cornerPool.length > 0) extraStatBits.push(`corners=${cornerSummary.cornerPool.length}`);
  if (cardPool.length > 0) extraStatBits.push(`cards=${cardPool.length}`);
  if (sotPool.length > 0) extraStatBits.push(`sot=${sotPool.length}`);
  const extraStatSummary = extraStatBits.length > 0 ? ` [${extraStatBits.join(', ')}]` : '';

  const historicalCheck = {
    status: hasMinHistoricalDepth ? 'ok' : 'failed',
    symbol: hasMinHistoricalDepth ? '✅' : '❌',
    ok: hasMinHistoricalDepth,
    provider: 'sqlite-elo-dixon-coles',
    cacheHit: false,
    cached: false,
    latencyMs: Date.now() - histStarted,
    homeMatches: hHist.length,
    awayMatches: aHist.length,
    domainSampleCounts,
    autoHydratedCount,
    summary: hasMinHistoricalDepth
      ? `${hHist.length} ${homeTeam} / ${aHist.length} ${awayTeam} matches${extraStatSummary}${autoHydratedCount > 0 ? ` (+${autoHydratedCount} hydrated)` : ''}`
      : null,
    reason: hasMinHistoricalDepth ? null : historicalFailureReasons.join('; '),
    detail: hasMinHistoricalDepth
      ? `${hHist.length} home / ${aHist.length} away matches (Elo ${elo.homeElo} vs ${elo.awayElo})${extraStatSummary}`
      : historicalFailureReasons.join('; '),
  };

  // Process Check 3: Football API result
  const matchCtx = apiRes?.ok && apiRes?.matchContext ? apiRes.matchContext : null;
  const hasNonEmptyApiData = Boolean(
    apiRes?.ok &&
      matchCtx &&
      (matchCtx.homeForm?.overallLast5?.matchesCounted > 0 ||
        matchCtx.awayForm?.overallLast5?.matchesCounted > 0 ||
        matchCtx.standings?.home ||
        matchCtx.standings?.away ||
        matchCtx.kickoffUtc),
  );
  const missingLineupNote =
    options?.requireLineups && !matchCtx?.lineups
      ? 'Official starting lineups not published yet'
      : '';
  const footballApiOk = Boolean(hasNonEmptyApiData && !missingLineupNote);
  const footballApiCacheHit = Boolean(footballApiOk && (apiRes?.cacheHit || apiRes?.cached));
  const footballApiReason = footballApiOk
    ? null
    : missingLineupNote || apiRes?.reason || `No fixture/form data returned for ${homeTeam} vs ${awayTeam}`;

  const footballApiProviderNotes = Array.isArray(apiRes?.providerNotes) ? apiRes.providerNotes : [];
  const footballApiFailoverNote =
    footballApiOk && apiRes?.fallbackFrom
      ? ` (failover from ${apiRes.fallbackFrom})`
      : footballApiOk && footballApiProviderNotes.length > 0
        ? ' (failover)'
        : '';
  const footballApiCheck = {
    status: footballApiOk ? 'ok' : apiRes?.status === 'timeout' ? 'timeout' : 'failed',
    symbol: footballApiOk ? '✅' : '❌',
    ok: footballApiOk,
    provider: apiRes?.provider || 'football-api',
    fallbackFrom: apiRes?.fallbackFrom || null,
    providerNotes: footballApiProviderNotes,
    cacheHit: footballApiCacheHit,
    cached: footballApiCacheHit,
    latencyMs: apiRes?.latencyMs || 0,
    summary: footballApiOk
      ? `fixture & stats loaded via ${apiRes.provider}${matchCtx.kickoffUtc ? ` · ${formatZambiaDateTimeCAT(matchCtx.kickoffUtc)}` : ''}${footballApiFailoverNote}`
      : null,
    reason: footballApiReason,
    detail: footballApiOk
      ? `${apiRes.provider}: ${matchCtx.competition || competition || 'Match Context'}${footballApiFailoverNote}`
      : footballApiReason,
  };

  // Process Check 2: Web News result
  const newsSources = Array.isArray(newsRes?.sources) ? newsRes.sources : [];
  const webNewsOk = Boolean(newsRes?.ok && newsSources.length > 0 && newsRes?.llmContext);
  const webNewsCacheHit = Boolean(webNewsOk && (newsRes?.cacheHit || newsRes?.cached));
  const webNewsReason = webNewsOk
    ? null
    : newsRes?.reason || 'No fresh team news articles returned from web news providers';
  const webNewsFailoverNote =
    webNewsOk && newsRes?.fallbackFrom ? ` (failover from ${newsRes.fallbackFrom})` : '';

  const webNewsCheck = {
    status: webNewsOk ? 'ok' : newsRes?.status === 'timeout' ? 'timeout' : 'failed',
    symbol: webNewsOk ? '✅' : '❌',
    ok: webNewsOk,
    provider: newsRes?.provider || 'web-news',
    fallbackFrom: newsRes?.fallbackFrom || null,
    articlesCount: newsSources.length,
    cacheHit: webNewsCacheHit,
    cached: webNewsCacheHit,
    latencyMs: newsRes?.latencyMs || 0,
    summary: webNewsOk
      ? `${newsSources.length} article${newsSources.length === 1 ? '' : 's'} via ${newsRes.provider}${webNewsFailoverNote}`
      : null,
    reason: webNewsReason,
    detail: webNewsOk
      ? `${newsSources.length} articles via ${newsRes.provider}${webNewsFailoverNote}`
      : webNewsReason,
  };

  const newsRisk = inspectContextRiskSignals({
    homeTeam,
    awayTeam,
    competition: matchCtx?.competition || competition,
    kickoffUtc: matchCtx?.kickoffUtc || kickoffUtc,
    homeHistory: hHist,
    awayHistory: aHist,
    sources: newsSources,
    extraText: newsRes?.llmContext || '',
  });

  // Correlate Football API + News back into Dixon–Coles matrix
  const mergedContext = {
    ...(matchCtx || {}),
    sources: [
      ...(Array.isArray(matchCtx?.sources) ? matchCtx.sources : []),
      ...newsSources,
    ],
  };

  const statAvailabilityAudit = auditFixtureStatAvailability({
    homeTeam,
    awayTeam,
    hStats,
    aStats,
    hHist,
    aHist,
    cornerPool: cornerSummary.cornerPool,
    cardPool,
    sotPool,
    shotsTotalPool,
    foulsPool,
    offsidesPool,
    matchContext: mergedContext,
  });

  const readiness = runScoutAReadiness({
    homeTeam,
    awayTeam,
    competition: matchCtx?.competition || competition,
    kickoffUtc: matchCtx?.kickoffUtc || kickoffUtc,
    matchContext: mergedContext,
    scoutBResult: {
      ...newsRisk,
      sources: newsSources,
      timedOut: webNewsCheck.status === 'timeout',
      liveFeedAvailable: webNewsCheck.ok,
      latencyMs: webNewsCheck.latencyMs,
      statusNote: webNewsCheck.detail,
    },
    silent: true,
  });

  const verdict = evaluateDixonColesFixture({
    homeTeam,
    awayTeam,
    competition: matchCtx?.competition || competition,
    kickoffUtc: matchCtx?.kickoffUtc || kickoffUtc,
    matchContext: mergedContext,
    readiness,
    silent: true,
  });

  // Non-blocking ingestion of fresh API form/H2H into SQLite memory
  if (matchCtx && (matchCtx.homeForm?.overallLast5?.matchHistory?.length || matchCtx.h2h?.recentMeetings?.length)) {
    void ingestMatchContextIntoMemory({
      homeTeam: matchCtx.homeTeam || verdict.homeTeam,
      awayTeam: matchCtx.awayTeam || verdict.awayTeam,
      competition: matchCtx.competition || verdict.competition,
      kickoffUtc: matchCtx.kickoffUtc,
      homeForm: matchCtx.homeForm,
      awayForm: matchCtx.awayForm,
      h2h: matchCtx.h2h,
      structuredProvider: matchCtx.structuredProvider,
    }).catch(() => {});
  }

  const baselineScript = buildDeterministicMatchScript({
    homeTeam: verdict.homeTeam,
    awayTeam: verdict.awayTeam,
    verdict,
    hStats,
    aStats,
    cornerSummary,
    matchCtx,
    newsRisk,
    elo,
  });

  // 4. HARD BARRIER BEFORE CHECK 4 (AI Reasoning):
  // ONLY invoke Gemini AFTER Checks 1, 2, and 3 ALL return ok: true with non-empty data.
  const preAiAllPassed = historicalCheck.ok && webNewsCheck.ok && footballApiCheck.ok;
  let aiReasoningCheck;
  let finalMatchScript = baselineScript;

  if (!preAiAllPassed) {
    aiReasoningCheck = {
      status: 'blocked',
      symbol: '⏸️',
      ok: false,
      provider: PRIMARY_AI_MODEL,
      latencyMs: 0,
      summary: null,
      reason: 'waiting for failed checks above',
      detail: '⏸️ BLOCKED (waiting for failed checks above)',
    };
  } else if (options?.skipAiSynthesis) {
    aiReasoningCheck = {
      status: 'failed',
      symbol: '❌',
      ok: false,
      provider: PRIMARY_AI_MODEL,
      latencyMs: 0,
      summary: null,
      reason: 'AI synthesis skipped',
      detail: 'AI synthesis skipped',
    };
  } else {
    const verifiedHistoricalPayload = [
      histContext.promptBlock || '',
      `${homeTeam} Recent (${hHist.length} matches): ${formatHistoricalMatchesPayload(homeTeam, hHist)}`,
      `${awayTeam} Recent (${aHist.length} matches): ${formatHistoricalMatchesPayload(awayTeam, aHist)}`,
    ]
      .filter(Boolean)
      .join('\n');

    const aiRes = await runAiSynth({
      homeTeam: verdict.homeTeam,
      awayTeam: verdict.awayTeam,
      competition: verdict.competition,
      baselineScript,
      historicalText: verifiedHistoricalPayload,
      apiSummary: matchCtx?.llmContext || '',
      newsSnippets: newsRes?.llmContext || '',
      timeoutMs: aiTimeoutMs,
    });

    aiReasoningCheck = {
      status: aiRes.ok ? 'ok' : aiRes.status || 'failed',
      symbol: aiRes.ok ? '✅' : '❌',
      ok: Boolean(aiRes.ok),
      provider: aiRes.provider || PRIMARY_AI_MODEL,
      cacheHit: Boolean(aiRes.cacheHit),
      cached: Boolean(aiRes.cacheHit),
      latencyMs: aiRes.latencyMs || 0,
      summary: aiRes.ok ? 'reconciled all 3 verified sources' : null,
      reason: aiRes.ok ? null : aiRes.detail || 'AI Reasoning failed',
      detail: aiRes.detail,
    };

    if (aiRes.ok && aiRes.synthesized) {
      finalMatchScript = {
        ...baselineScript,
        tempoProfile: aiRes.synthesized.tempoProfile,
        summary: aiRes.synthesized.summary || baselineScript.summary,
        keyDrivers: [
          ...baselineScript.keyDrivers,
          ...aiRes.synthesized.keyDrivers.filter((d) => !baselineScript.keyDrivers.includes(d)),
        ].slice(0, 6),
        riskFlags: [
          ...new Set([...baselineScript.riskFlags, ...aiRes.synthesized.riskFlags]),
        ].slice(0, 5),
        aiSynthesized: true,
      };
    }
  }

  const sourcesMap = {
    historical: historicalCheck,
    webNews: webNewsCheck,
    footballApi: footballApiCheck,
    aiReasoning: aiReasoningCheck,
    aiBrain: aiReasoningCheck,
  };

  const primaryCheckKeys = ['historical', 'webNews', 'footballApi', 'aiReasoning'];
  const missingSources = primaryCheckKeys.filter((key) => !sourcesMap[key]?.ok);
  const completedCount = primaryCheckKeys.length - missingSources.length;
  const totalChecks = primaryCheckKeys.length;
  const isCompleteCheck = missingSources.length === 0;
  const rawPct = Math.round((completedCount / totalChecks) * 100);
  const completenessPct = isCompleteCheck ? 100 : Math.min(99, rawPct);

  const checkStatus = {
    isCompleteCheck,
    missingSources,
    completedCount,
    totalChecks,
    completenessPct,
    cacheHits: {
      historical: Boolean(historicalCheck.cacheHit),
      webNews: Boolean(webNewsCheck.cacheHit),
      footballApi: Boolean(footballApiCheck.cacheHit),
      aiReasoning: Boolean(aiReasoningCheck.cacheHit),
    },
    checkedAtUtc: new Date().toISOString(),
    checkedAtCat: formatZambiaTimeCAT(new Date()),
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    sources: sourcesMap,
  };

  const diagnosticLines = formatCheckChecklistLines(checkStatus);
  const diagnosticReport = formatIncompleteCheckMessage({
    homeTeam: verdict.homeTeam,
    awayTeam: verdict.awayTeam,
    checkStatus,
    language: detectedLang,
  });

  const apiCooldownDetected =
    !footballApiOk &&
    (/cooldown|rate limit|quota/i.test(String(footballApiReason || '')) ||
      footballApiProviderNotes.some((n) => /cooldown/i.test(String(n))));

  const deepResearchLog = {
    nameResolution: {
      rawHome: rawHomeTeam || homeTeam,
      canonicalHome: verdict.homeTeam,
      rawAway: rawAwayTeam || awayTeam,
      canonicalAway: verdict.awayTeam,
      homeMatchedByAlias,
      awayMatchedByAlias,
      competition: verdict.competition || competition || 'Global Football',
      targetDateCat: targetDateIso,
    },
    sqliteCounts: {
      homeGames: hHist.length,
      awayGames: aHist.length,
      h2hGames: Number(histContext?.h2hCount || 0),
      domainSampleCounts,
    },
    webNews: {
      ok: webNewsOk,
      provider: webNewsCheck.provider,
      cacheHit: webNewsCacheHit,
      articlesCount: newsSources.length,
      topTitles: newsSources.slice(0, 4).map((s) => String(s.title || '').trim()).filter(Boolean),
      reason: webNewsReason,
    },
    footballApi: {
      status: footballApiOk
        ? footballApiCacheHit
          ? 'CACHE_HIT'
          : 'OK'
        : apiCooldownDetected
          ? 'COOLDOWN'
          : 'NO_FIXTURE_MATCH',
      ok: footballApiOk,
      provider: footballApiCheck.provider,
      cacheHit: footballApiCacheHit,
      reason: footballApiReason,
    },
    aiReasoning: {
      ok: aiReasoningCheck.ok,
      status: aiReasoningCheck.status,
      provider: aiReasoningCheck.provider,
      reason: aiReasoningCheck.reason,
    },
    blockReason: isCompleteCheck
      ? null
      : `Incomplete 4-Check Verification Gate (${missingSources.join(', ')})`,
  };

  logger.research(
    isCompleteCheck ? 'CHECKS_PASSED' : 'CHECKS_PARTIAL',
    `${verdict.homeTeam} vs ${verdict.awayTeam} | SQLite H=${hHist.length} A=${aHist.length} H2H=${deepResearchLog.sqliteCounts.h2hGames} | Web=${newsSources.length} (${webNewsCheck.provider}) | API=${deepResearchLog.footballApi.status}`,
  );

  const dataSource = matchCtx?.data_source || matchCtx?.provider || (hHist.length > 0 || aHist.length > 0 ? 'sqlite' : 'none');
  const fetchedAt = matchCtx?.fetched_at || checkStatus.checkedAtUtc || new Date().toISOString();
  const homeCrestObj = getTeamCrest({
    teamId: matchCtx?.homeTeamId ?? null,
    teamName: verdict.homeTeam,
    provider: dataSource,
  });
  const awayCrestObj = getTeamCrest({
    teamId: matchCtx?.awayTeamId ?? null,
    teamName: verdict.awayTeam,
    provider: dataSource,
  });
  const hasRealMatchData = Boolean(
    matchCtx || hHist.length > 0 || aHist.length > 0 || newsSources.length > 0,
  );
  const dataStatus = evaluateDataStatus({
    hasData: hasRealMatchData,
    dataSource,
    fetchedAt,
  });

  const fixtureKeyForProps = String(
    matchCtx?.matchId || matchCtx?.fixtureId || `${targetDateIso}__${verdict.homeTeam}__vs__${verdict.awayTeam}`,
  );
  const teamPropBaselines = getTeamPropHistoricalBaselines({
    homeTeam: verdict.homeTeam,
    awayTeam: verdict.awayTeam,
    limit: 25,
  });
  const storedTeamPropSnapshots = getMarketOddsSnapshots({
    fixtureId: fixtureKeyForProps,
    group: 'TEAMS_PROPS',
  });
  const enrichedMatchContext = buildCanonicalMatchContext({
    fixtureId: fixtureKeyForProps,
    baseContext: mergedContext,
    historicalBaselines: teamPropBaselines,
    oddsSnapshots: storedTeamPropSnapshots,
    fetchedAtCat: formatZambiaDateTimeCAT(fetchedAt),
  });
  const stageConflicts = resolveStageConflicts({
    matchContext: enrichedMatchContext,
    dataStatus,
    isCompleteCheck,
  });

  return {
    ok: true,
    rawHomeTeam: rawHomeTeam || homeTeam,
    rawAwayTeam: rawAwayTeam || awayTeam,
    homeTeam: verdict.homeTeam,
    awayTeam: verdict.awayTeam,
    homeTeamId: matchCtx?.homeTeamId ?? homeCrestObj?.team_id ?? null,
    awayTeamId: matchCtx?.awayTeamId ?? awayCrestObj?.team_id ?? null,
    homeCrestUrl: matchCtx?.homeCrestUrl || homeCrestObj?.crest_url || null,
    awayCrestUrl: matchCtx?.awayCrestUrl || awayCrestObj?.crest_url || null,
    data_source: dataSource,
    fetched_at: fetchedAt,
    dataStatus,
    competition: verdict.competition || competition || 'Global Football',
    kickoffUtc: matchCtx?.kickoffUtc || kickoffUtc || null,
    kickoffCat: (matchCtx?.kickoffUtc || kickoffUtc)
      ? formatZambiaDateTimeCAT(matchCtx?.kickoffUtc || kickoffUtc)
      : normalizedMatchDateCat || 'TBC CAT',
    language: detectedLang,
    checkStatus,
    completenessPct,
    diagnosticLines,
    diagnosticReport: isCompleteCheck ? diagnosticLines.join('\n') : diagnosticReport,
    deepResearchLog,
    matchScript: finalMatchScript,
    quantitative: {
      predictable: isCompleteCheck && verdict.predictable && hasMinHistoricalDepth,
      certaintyScore: isCompleteCheck ? verdict.certaintyScore : 0,
      calibratedCertainty: isCompleteCheck ? verdict.calibratedCertainty : 0,
      hasMinimumSample: Boolean(
        hasMinHistoricalDepth &&
          (readiness.passed ||
            (Number(readiness.homeWeightedSample || 0) >= 8 &&
              Number(readiness.awayWeightedSample || 0) >= 8)),
      ),
      lambdaHome: verdict.expectedGoals?.home ?? 1.4,
      lambdaAway: verdict.expectedGoals?.away ?? 1.15,
      eloGap: elo.effectiveGap,
      homeElo: elo.homeElo,
      awayElo: elo.awayElo,
      probabilities: verdict.probabilities,
      exactScoreTop3: isCompleteCheck ? verdict.exactScoreTop3 : [],
      totalContextPenalty: newsRisk.totalContextPenalty,
      verdictHeadline: isCompleteCheck
        ? verdict.verdictHeadline
        : `⛔ PREDICTION BLOCKED — ${verdict.homeTeam} vs ${verdict.awayTeam}`,
      skipReason: isCompleteCheck ? verdict.skipReason : diagnosticLines.join(' | '),
      verdictObject: verdict,
    },
    historical: {
      ok: historicalCheck.ok,
      homeMatches: hHist.length,
      awayMatches: aHist.length,
      weightedMatchesMin: Math.min(hStats.weightedSample || 0, aStats.weightedSample || 0),
      homeStats: hStats,
      awayStats: aStats,
      cornerPool: cornerSummary.cornerPool,
      cardPool,
      sotPool,
      shotsTotalPool,
      foulsPool,
      offsidesPool,
      domainSampleCounts,
      h2hSummary: histContext.promptBlock || '',
      h2hCount: Number(histContext?.h2hCount || 0),
    },
    statAvailabilityAudit,
    footballApi: {
      ok: footballApiCheck.ok,
      provider: footballApiCheck.provider,
      cacheHit: footballApiCheck.cacheHit,
      standings: matchCtx?.standings || null,
      homeForm: matchCtx?.homeForm || null,
      awayForm: matchCtx?.awayForm || null,
      h2h: matchCtx?.h2h || null,
      detail: footballApiCheck.detail,
    },
    webNews: {
      ok: webNewsCheck.ok,
      provider: webNewsCheck.provider,
      cacheHit: webNewsCheck.cacheHit,
      sourcesCount: newsSources.length,
      sources: newsSources,
      riskSignals: newsRisk,
      detail: webNewsCheck.detail,
    },
    matchContext: enrichedMatchContext,
    stageConflicts,
    sources: [...(matchCtx?.sources || []), ...newsSources],
    latencyMs: Date.now() - startedAt,
  };
}

function formatCatalogScanFooter(stage2, language = 'en-ZM') {
  const total = Number(stage2?.evaluatedCatalogCount || ALL_MARKETS.length);
  const eligible = Number(stage2?.eligibleCount ?? stage2?.predictableCatalogMarkets ?? 0);
  const lowSample = Number(stage2?.lowSampleCount ?? 0);
  const missingStat = Number(stage2?.missingStatDataCount ?? 0);

  if (language === 'ny') {
    return `**Kufufuza kwa Catalog Yonse:** Misika yonse ${total} m'magulu 7 yawerengedwa (${eligible} yololeka ndi umboni, ${lowSample} zochepa, ${missingStat} zosowa data ya stat).`;
  }
  if (language === 'bem') {
    return `**Ukubebeta kwa Catalog Yonse:** Ama market yonse ${total} mu magulu 7 yalibebetwa (${eligible} yali ne fishinka, ${lowSample} yanono, ${missingStat} yabulamo data ya stat).`;
  }
  return `**Full Catalog Audit:** Evaluated all **${total}** markets across 7 categories (**${eligible}** eligible on verified stats · **${lowSample}** low sample · **${missingStat}** missing stat feed).`;
}

function formatSampleGateLine(stage1, stage2) {
  const audit = stage1?.statAvailabilityAudit || stage2?.statAvailabilityAudit || {};
  const domainSummary = ['goals', 'corners', 'shots', 'cards_bookings']
    .map((key) => {
      const d = audit?.[key];
      if (!d) return null;
      const found = Number(d.foundCount ?? 0);
      const req = Number(d.requiredCount ?? 6);
      const label = key === 'cards_bookings' ? 'bookings' : key;
      const tag = found >= req ? `${found}✓` : `${found}/${req}`;
      return `${label} ${tag}`;
    })
    .filter(Boolean)
    .join(' · ');

  const sources = stage1?.checkStatus?.sources || {};
  const cacheTags = [
    sources.webNews?.cacheHit ? 'news cache' : 'live news',
    sources.footballApi?.cacheHit ? 'API cache' : 'live API',
  ].join(' · ');
  const apiDetail = String(sources.footballApi?.detail || '');
  const cooldownNote = /cooldown/i.test(apiDetail) ? ' · cooldown fallback active' : '';

  return `${domainSummary || `goals ${stage1?.historical?.homeMatches ?? 0}H/${stage1?.historical?.awayMatches ?? 0}A`} (${cacheTags}${cooldownNote})`;
}

function formatCompletedPipelineSummary(stage1, stage2, language = 'en-ZM') {
  const { homeTeam, awayTeam, competition, kickoffCat, checkStatus, matchScript } = stage1;
  const pick = stage2.selectedOutcome || stage2.singleOutcome || stage2.easiestOutcome;

  if (!checkStatus?.isCompleteCheck || !stage2.isFinalized) {
    return formatIncompleteCheckMessage({
      homeTeam,
      awayTeam,
      checkStatus,
      language,
    });
  }

  const catalogLine = formatCatalogScanFooter(stage2, language);
  const sampleGateLine = formatSampleGateLine(stage1, stage2);
  const riskSignals = Array.isArray(stage1?.webNews?.riskSignals) ? stage1.webNews.riskSignals : [];
  const lowDomains = Array.isArray(stage2?.categoryCoverage)
    ? stage2.categoryCoverage
        .filter((c) => (c.lowSampleCount || 0) + (c.missingStatDataCount || 0) > 0)
        .map((c) => `${c.categoryShortName}`)
        .slice(0, 4)
    : [];

  if (stage2.verdictStatus === 'NOT_PREDICTABLE' || !pick) {
    if (language === 'ny') {
      return `⛔ **NOT PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${kickoffCat})\nMa check onse anatha (4/4 ✅), koma ziwerengero sizikwanira threshold ya 76% ya Apex 90 (${stage2.skipReason}). Pewani game iyi.\n${catalogLine}`;
    }
    if (language === 'bem') {
      return `⛔ **NOT PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${kickoffCat})\nFyonse fyabebetwa (4/4 ✅), lelo ifishinka tafifikile pali threshold ya 76% iya Apex 90 (${stage2.skipReason}). Lekeni uyu mupila.\n${catalogLine}`;
    }
    const riskLine =
      riskSignals.length > 0
        ? riskSignals.slice(0, 2).join(' · ')
        : stage2.skipReason || 'Insufficient edge or stat depth across tracked markets.';
    return [
      `### Verdict`,
      `⛔ **NOT PREDICTABLE** — **${homeTeam} vs ${awayTeam}** (${competition} · ${kickoffCat})`,
      `No market across the 220-market catalog cleared the strict 76% Apex 90 gate.`,
      '',
      `### Confidence & Sample Gate`,
      `Calibrated peak certainty fell below 76% (${stage2.skipReason || 'edge too narrow'}). Sample check (>= 6 required): ${sampleGateLine}.`,
      '',
      `### Why It Holds (4-Check Proof)`,
      `All 4 verification pillars ran cleanly (SQLite history: ${stage1?.historical?.homeMatches ?? 0}H / ${stage1?.historical?.awayMatches ?? 0}A / ${stage1?.historical?.h2hMatches ?? 0} H2H · Web News: ${stage1?.webNews?.sourcesCount ?? 0} sources · Football API: ${checkStatus?.sources?.footballApi?.detail || 'Verified'} · AI Reasoning: ${stage1?.checkStatus?.sources?.aiReasoning?.provider || 'verified'}). ${catalogLine}`,
      '',
      `### Key Risks / Flip Conditions`,
      `${riskLine}${lowDomains.length > 0 ? ` Markets blocked by sparse feeds/samples: ${lowDomains.join(', ')}.` : ''}`,
    ].join('\n');
  }

  if (language === 'ny') {
    return [
      `✅ **PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${competition} · ${kickoffCat})`,
      `**Chigamulo Chimodzi Chokha (Single Outcome):** **${pick.market} — ${pick.selection}** (**${pick.confidence}%** · Fair **${pick.fairOdds}**)`,
      `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary}`,
      catalogLine,
      `> *Umboni:* ${pick.reasoning}`,
    ].join('\n');
  }

  if (language === 'bem') {
    return [
      `✅ **PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${competition} · ${kickoffCat})`,
      `**Icisankho Cimo Fye (Single Outcome):** **${pick.market} — ${pick.selection}** (**${pick.confidence}%** · Fair **${pick.fairOdds}**)`,
      `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary}`,
      catalogLine,
      `> *Ifishinka:* ${pick.reasoning}`,
    ].join('\n');
  }

  const riskItems = [
    ...riskSignals.slice(0, 2),
    Number(pick.cushionScore || 0) < 75
      ? `Moderate statistical cushion (${pick.cushionScore}/100) — a late red card or rotated XI can swing the line.`
      : 'Watch late starting-XI team news inside 60 minutes before kickoff CAT.',
    lowDomains.length > 0
      ? `Partial feed coverage excluded ${lowDomains.join(', ')} granular props from automatic selection.`
      : '',
  ].filter(Boolean);

  return [
    `### Verdict`,
    `✅ **PREDICTABLE** — **${homeTeam} vs ${awayTeam}** (${competition} · ${kickoffCat})`,
    `**Single Outcome:** **${pick.market} — ${pick.selection}** (**${pick.confidence}%** certainty · Fair Odds **${pick.fairOdds}**)`,
    '',
    `### Confidence & Sample Gate`,
    `Info Support **${pick.infoSupportScore}/100** · Margin Cushion **${pick.cushionScore}/100** · Sample Gate (>= 6): ${sampleGateLine}.`,
    '',
    `### Why It Holds (4-Check Proof)`,
    `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary} ${pick.reasoning}`,
    `${catalogLine}`,
    '',
    `### Key Risks / Flip Conditions`,
    riskItems.map((r) => `- ${r}`).join('\n'),
  ].join('\n');
}

/**
 * Runs the complete Stage 1 -> Stage 2 Deep Match & Market Intelligence Pipeline.
 * Enforces the strict 4-Check Barrier: if ANY check fails, blocks prediction,
 * refuses to invoke AI reasoning on incomplete data, and returns exact diagnostics.
 */
export async function runTwoStageAnalysis(fixtureOrQuery, options = {}) {
  const startedAt = Date.now();
  const rawTargetMarket = normalizeTargetMarketInput(
    options?.lockedMarket ?? options?.targetMarket ?? null,
  );
  const lockedMarketSpec = rawTargetMarket ? getMarketByIdOrName(rawTargetMarket) : null;
  const lockedMarket = lockedMarketSpec ? lockedMarketSpec.name : null;
  const marketMode = lockedMarket ? 'LOCKED_TARGET' : 'AUTO';

  const stage1 = await stage1SynthesizeMatch(fixtureOrQuery, options);

  if (!stage1.ok) {
    const diagnosticReport = formatIncompleteCheckMessage({
      homeTeam: stage1.homeTeam || 'Home',
      awayTeam: stage1.awayTeam || 'Away',
      checkStatus: stage1.checkStatus,
      language: stage1.language || 'en-ZM',
    });
    return {
      ok: false,
      predictable: false,
      verdictAction: 'PASS',
      dataStatus: 'NO_DATA',
      data_source: 'none',
      fetched_at: null,
      brand: APEX90_BRAND.name,
      timezone: TIMEZONE,
      locale: DEFAULT_LOCALE,
      currency: ZAMBIA_CURRENCY,
      marketMode,
      lockedMarket,
      error: stage1.error,
      stage1,
      stage2: null,
      checkStatus: stage1.checkStatus,
      isCompleteCheck: false,
      diagnosticReport,
      formattedSummary: diagnosticReport,
      selectedOutcome: null,
      singleOutcome: null,
      latencyMs: Date.now() - startedAt,
    };
  }

  const stage2 = stage2RankMarkets(stage1, ALL_MARKETS, { ...options, lockedMarket });
  const formattedSummary = formatCompletedPipelineSummary(stage1, stage2, stage1.language);
  const stage1DataStatus = stage1.dataStatus || 'UNVERIFIED';
  const isSourceVerified = stage1DataStatus === 'OK';
  const isComplete = Boolean(stage1.checkStatus.isCompleteCheck && isSourceVerified);
  const singleOutcome = isComplete ? (stage2.selectedOutcome || stage2.singleOutcome || null) : null;
  const predictable = Boolean(
    isComplete && stage2.verdictStatus === 'FINALIZED_PREDICTABLE' && singleOutcome,
  );
  const verdictAction = predictable ? 'PICK' : 'PASS';

  const deepResearchLog = stage1.deepResearchLog
    ? {
        ...stage1.deepResearchLog,
        dataStatus: stage1DataStatus,
        blockReason: !isSourceVerified
          ? `Source data status is ${stage1DataStatus} — Stage 4 enforces PASS.`
          : !stage1.checkStatus.isCompleteCheck
            ? stage1.deepResearchLog.blockReason ||
              `Incomplete 4-Check Verification Gate (${stage1.checkStatus.missingSources.join(', ')})`
            : !predictable
              ? stage2.skipReason || 'Calibrated certainty below 76% Apex 90 threshold'
              : null,
      }
    : null;

  if (isComplete) {
    logger.success(
      `Two-Stage Pipeline complete for ${stage1.homeTeam} vs ${stage1.awayTeam} (${stage2.verdictBadge})`,
      `Mode=${marketMode}${lockedMarket ? ` (${lockedMarket})` : ''} · Catalog ${stage2.evaluatedCatalogCount}/${stage2.catalogTotalMarkets} · ${Date.now() - startedAt}ms`,
    );
  } else {
    logger.info(
      `Two-Stage Pipeline gated prediction for ${stage1.homeTeam} vs ${stage1.awayTeam}`,
      `Status=${stage1DataStatus} · Incomplete checks: ${stage1.checkStatus.missingSources.join(', ')}`,
    );
  }

  return {
    ok: true,
    predictable,
    verdictAction,
    dataStatus: stage1DataStatus,
    data_source: stage1.data_source || 'none',
    fetched_at: stage1.fetched_at || null,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    marketMode,
    lockedMarket,
    rawHomeTeam: stage1.rawHomeTeam || stage1.homeTeam,
    rawAwayTeam: stage1.rawAwayTeam || stage1.awayTeam,
    homeTeam: stage1.homeTeam,
    awayTeam: stage1.awayTeam,
    homeTeamId: stage1.homeTeamId ?? null,
    awayTeamId: stage1.awayTeamId ?? null,
    homeCrestUrl: stage1.homeCrestUrl ?? null,
    awayCrestUrl: stage1.awayCrestUrl ?? null,
    crest_url: {
      home: stage1.homeCrestUrl ?? null,
      away: stage1.awayCrestUrl ?? null,
    },
    competition: stage1.competition,
    kickoffCat: stage1.kickoffCat,
    language: stage1.language,
    isCompleteCheck: isComplete,
    completenessPct: stage1.checkStatus.completenessPct,
    verdictBadge: isComplete
      ? stage2.verdictBadge
      : stage1DataStatus === 'NO_DATA'
        ? '⛔ PASS (NO_DATA)'
        : stage1DataStatus === 'UNVERIFIED'
          ? '⛔ PASS (UNVERIFIED)'
          : '⛔ PREDICTION BLOCKED',
    selectedOutcome: singleOutcome,
    singleOutcome,
    easiestOutcome: singleOutcome,
    catalogTotalMarkets: stage2.catalogTotalMarkets ?? ALL_MARKETS.length,
    evaluatedCatalogCount: stage2.evaluatedCatalogCount ?? ALL_MARKETS.length,
    availabilityCounts: stage2.availabilityCounts || null,
    categoryCoverage: stage2.categoryCoverage || [],
    statAvailabilityAudit: stage2.statAvailabilityAudit || stage1.statAvailabilityAudit || null,
    deepResearchLog,
    stage1,
    stage2,
    checkStatus: stage1.checkStatus,
    diagnosticLines: stage1.diagnosticLines,
    diagnosticReport: formattedSummary,
    formattedSummary,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * Checks Gemini AI Reasoning key & model connectivity for `GET /api/health/checks`.
 */
async function checkAiReasoningHealth({ probe = true, timeoutMs = 15000 } = {}) {
  const startedAt = Date.now();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return {
      ok: false,
      status: 'missing',
      symbol: '❌',
      provider: PRIMARY_AI_MODEL,
      configured: false,
      latencyMs: Date.now() - startedAt,
      reason: 'Missing GEMINI_API_KEY',
    };
  }

  if (!probe) {
    return {
      ok: true,
      status: 'configured',
      symbol: '✅',
      provider: PRIMARY_AI_MODEL,
      configured: true,
      latencyMs: Date.now() - startedAt,
      reason: `GEMINI_API_KEY configured (model: ${PRIMARY_AI_MODEL})`,
    };
  }

  const client = getStage1AiClient();
  const probeModel = async (modelName, perCallTimeoutMs) => {
    const timeoutToken = Symbol('ai_health_timeout');
    const config = {
      systemInstruction: 'Reply with OK only.',
    };
    if (modelName === 'gemini-helium' || modelName === 'gemini-4-hydrogen') {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }
    const res = await Promise.race([
      client.models.generateContent({
        model: modelName,
        contents: 'Reply with OK.',
        config,
      }),
      new Promise((resolve) => setTimeout(() => resolve(timeoutToken), perCallTimeoutMs)),
    ]);
    if (res === timeoutToken) {
      const err = new Error(`Gemini API (${modelName}) timed out after ${perCallTimeoutMs}ms`);
      err.isTimeout = true;
      throw err;
    }
    return res;
  };

  const modelsToProbe = [...new Set([PRIMARY_AI_MODEL, FALLBACK_AI_MODEL])];
  let activeModel = PRIMARY_AI_MODEL;
  let lastErr = null;
  for (const candidate of modelsToProbe) {
    activeModel = candidate;
    try {
      const remaining = Math.max(2500, timeoutMs - (Date.now() - startedAt));
      await probeModel(candidate, Math.min(remaining, 4000));
      const totalMs = Date.now() - startedAt;
      return {
        ok: true,
        status: 'ok',
        symbol: '✅',
        provider: candidate,
        configured: true,
        latencyMs: totalMs,
        reason: `${candidate} live (${totalMs}ms)`,
      };
    } catch (err) {
      lastErr = err;
      const status = err && typeof err === 'object' ? err.status : null;
      const shouldFallback =
        Boolean(err?.isTimeout) ||
        status === 404 ||
        status === 429 ||
        status === 500 ||
        status === 503 ||
        status === 504 ||
        /timeout|unavailable|high demand|overloaded|rate limit|not found/i.test(
          String(err?.message || ''),
        );
      if (!shouldFallback) break;
    }
  }

  const isTimeout = Boolean(lastErr?.isTimeout) || /timeout|timed out/i.test(String(lastErr?.message || ''));
  return {
    ok: false,
    status: isTimeout ? 'timeout' : 'failed',
    symbol: '❌',
    provider: activeModel,
    configured: true,
    latencyMs: Date.now() - startedAt,
    reason: lastErr instanceof Error ? lastErr.message.slice(0, 140) : 'Gemini health probe failed',
  };
}

/**
 * 1-click diagnostic endpoint payload for `GET /api/health/checks` testing all 4 connections:
 *   1. Historical Data (SQLite `match_history`)
 *   2. Web News (Tavily / Serper / Google News RSS / DuckDuckGo)
 *   3. Football API (API-Football / football-data.org + CAT date boundary)
 *   4. AI Reasoning (Gemini `gemini-4-hydrogen`)
 */
export async function runFourCheckHealthDiagnostics({ probe = true } = {}) {
  const startedAt = Date.now();
  const [historical, webNews, footballApi, aiReasoning] = await Promise.all([
    Promise.resolve(checkHistoricalDatabaseHealth()),
    checkWebNewsProvidersHealth({ probe }),
    checkFootballApiHealth({ probe }),
    checkAiReasoningHealth({ probe }),
  ]);

  const allHealthy = Boolean(
    historical.ok && webNews.ok && footballApi.ok && aiReasoning.ok,
  );

  const diagnosticLines = [
    `1. Historical Data: ${historical.ok ? '✅ OK' : '❌ FAILED'} (${historical.reason})`,
    `2. Web News: ${webNews.ok ? '✅ OK' : '❌ FAILED'} (${webNews.reason})`,
    `3. Football API: ${footballApi.ok ? '✅ OK' : '❌ FAILED'} (${footballApi.reason})`,
    `4. AI Reasoning: ${aiReasoning.ok ? '✅ OK' : '❌ FAILED'} (${aiReasoning.reason})`,
  ];

  return {
    ok: true,
    allHealthy,
    predictionReady: allHealthy,
    brand: APEX90_BRAND.name,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    checkedAtUtc: new Date().toISOString(),
    checkedAtCat: formatZambiaDateTimeCAT(new Date()),
    latencyMs: Date.now() - startedAt,
    checks: {
      historical,
      webNews,
      footballApi,
      aiReasoning,
    },
    diagnosticLines,
    diagnosticReport: diagnosticLines.join('\n'),
  };
}

function sleepWithAbort(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    };
    const timer = setTimeout(done, ms);
    const onAbort = () => {
      clearTimeout(timer);
      done();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function buildIsolatedBlockedAnalysis({
  rawHomeTeam,
  rawAwayTeam,
  homeTeam,
  awayTeam,
  competition,
  matchDateCat,
  lockedMarket,
  errorReason,
}) {
  const checkedAtCat = formatZambiaTimeCAT(new Date());
  const reason = errorReason || 'Verification gate interrupted for this fixture.';
  const makeFailCheck = () => ({
    status: 'failed',
    symbol: '❌',
    ok: false,
    detail: reason,
    reason,
  });
  return {
    ok: true,
    rawHomeTeam: rawHomeTeam || homeTeam,
    rawAwayTeam: rawAwayTeam || awayTeam,
    homeTeam,
    awayTeam,
    competition: competition || 'Unspecified Competition',
    kickoffCat: matchDateCat || 'TBC CAT',
    isCompleteCheck: false,
    completenessPct: 0,
    predictable: false,
    marketMode: lockedMarket ? 'LOCKED_TARGET' : 'AUTO',
    lockedMarket: lockedMarket || null,
    verdictBadge: '⛔ NOT PREDICTABLE',
    checkStatus: {
      isCompleteCheck: false,
      missingSources: ['historical', 'webNews', 'footballApi', 'aiReasoning'],
      completedCount: 0,
      totalChecks: 4,
      checkedAtCat,
      sources: {
        historical: makeFailCheck(),
        webNews: makeFailCheck(),
        footballApi: makeFailCheck(),
        aiReasoning: makeFailCheck(),
      },
    },
    diagnosticLines: [
      `1. Historical Data: ❌ FAILED (${reason})`,
      `2. Web News: ❌ FAILED (${reason})`,
      `3. Football API: ❌ FAILED (${reason})`,
      `4. AI Reasoning: ❌ FAILED (${reason})`,
    ],
    diagnosticReport: `⛔ **NOT PREDICTABLE** — ${reason}`,
    singleOutcome: null,
    formattedSummary: `⛔ **NOT PREDICTABLE** (${homeTeam} vs ${awayTeam}) — ${reason}`,
    catalogTotalMarkets: ALL_MARKETS.length,
    evaluatedCatalogCount: 0,
    availabilityCounts: null,
    deepResearchLog: {
      nameResolution: {
        rawHome: rawHomeTeam || homeTeam,
        canonicalHome: homeTeam,
        rawAway: rawAwayTeam || awayTeam,
        canonicalAway: awayTeam,
        homeMatchedByAlias: Boolean(rawHomeTeam && rawHomeTeam !== homeTeam),
        awayMatchedByAlias: Boolean(rawAwayTeam && rawAwayTeam !== awayTeam),
        competition: competition || 'Unspecified Competition',
        targetDateCat: matchDateCat || null,
      },
      sqliteCounts: { homeGames: 0, awayGames: 0, h2hGames: 0 },
      webNews: { ok: false, provider: 'none', cacheHit: false, articlesCount: 0, topTitles: [], reason },
      footballApi: { status: 'ERROR', ok: false, provider: 'none', cacheHit: false, reason },
      aiReasoning: { ok: false, status: 'failed', provider: 'none', reason },
      blockReason: reason,
    },
    stage1: {
      homeTeam,
      awayTeam,
      competition: competition || 'Unspecified Competition',
      kickoffCat: matchDateCat || 'TBC CAT',
      quantitative: { calibratedCertainty: 0, lambdaHome: 1.4, lambdaAway: 1.15 },
      sources: [],
    },
    stage2: {
      predictable: false,
      skipReason: reason,
    },
  };
}

/**
 * Feeds extracted screenshot fixtures sequentially (1 match at a time, never Promise.all)
 * into the 4-Check Verification Gate in AUTO full-catalog mode (unless explicitly locked).
 *
 * Respects provider caches/cooldowns, inserts a 500-1000ms pacing delay between matches,
 * isolates per-fixture errors so the rest of the queue always continues, and streams
 * per-match progress via `onProgress`.
 *
 * @param {Array<{ index?: number; homeTeam?: string; awayTeam?: string; competition?: string; matchDateCat?: string }>} [extractedFixtures]
 * @param {{
 *   maxFixtures?: number;
 *   pacingDelayMs?: number;
 *   lockedMarket?: string | null;
 *   targetMarket?: string | null;
 *   bypassCache?: boolean;
 *   signal?: AbortSignal;
 *   onProgress?: (event: Record<string, unknown>) => void | Promise<void>;
 * }} [options]
 */
export async function evaluateExtractedFixturesWithGate(extractedFixtures = [], options = {}) {
  const list = Array.isArray(extractedFixtures) ? extractedFixtures : [];
  const maxFixtures = Math.max(1, Math.min(25, Number(options?.maxFixtures) || 20));
  const rawPacing = Number(options?.pacingDelayMs);
  const pacingDelayMs = Number.isFinite(rawPacing)
    ? Math.max(0, Math.min(3000, Math.round(rawPacing)))
    : 750;
  const targetSlice = list.slice(0, maxFixtures);
  const rawTargetMarket = normalizeTargetMarketInput(
    options?.lockedMarket ?? options?.targetMarket ?? null,
  );
  const lockedMarketSpec = rawTargetMarket ? getMarketByIdOrName(rawTargetMarket) : null;
  const lockedMarket = lockedMarketSpec ? lockedMarketSpec.name : null;
  const signal = options?.signal;

  const evaluations = [];
  let verifiedCount = 0;
  let blockedCount = 0;
  let cancelled = false;

  if (targetSlice.length > 0) {
    logger.queue(
      'START',
      `${targetSlice.length} fixture${targetSlice.length === 1 ? '' : 's'} queued (sequential · ${pacingDelayMs}ms pacing · ${lockedMarket || 'AUTO 220-market'})`,
    );
  }

  for (let i = 0; i < targetSlice.length; i += 1) {
    if (signal?.aborted) {
      cancelled = true;
      logger.queue('CANCELLED', `Stopped before match ${i + 1} of ${targetSlice.length}`);
      break;
    }

    const fx = targetSlice[i];
    const queuePos = i + 1;
    const fixtureIndex = Number.isFinite(Number(fx?.index)) ? Number(fx.index) : queuePos;
    const rawComp = String(fx?.competition || '').trim();
    const cleanComp =
      rawComp && rawComp.toLowerCase() !== 'unspecified competition' ? rawComp : '';
    const rawHome = String(fx?.rawHomeTeam || fx?.homeTeam || '').trim();
    const rawAway = String(fx?.rawAwayTeam || fx?.awayTeam || '').trim();
    const resolvedHome = resolveCanonicalTeamName(fx?.homeTeam || rawHome, cleanComp || null);
    const resolvedAway = resolveCanonicalTeamName(fx?.awayTeam || rawAway, cleanComp || null);
    const cleanHome = resolvedHome.canonical || String(fx?.homeTeam || '').trim();
    const cleanAway = resolvedAway.canonical || String(fx?.awayTeam || '').trim();
    const matchDateCat = String(fx?.matchDateCat || '').trim() || `${formatZambiaDate()} (CAT)`;

    logger.queue(
      'CHECKING',
      `Match ${queuePos} of ${targetSlice.length}: ${cleanHome} vs ${cleanAway}`,
      { raw: `${rawHome} vs ${rawAway}`, comp: cleanComp || 'Auto', cat: matchDateCat },
    );

    await options?.onProgress?.({
      type: 'fixture_checking',
      index: fixtureIndex,
      queuePos,
      total: targetSlice.length,
      extractedFixture: fx,
    });

    let analysis;
    try {
      analysis = await runTwoStageAnalysis(
        {
          rawHomeTeam: rawHome,
          rawAwayTeam: rawAway,
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          matchDateCat,
          query: `${cleanHome} vs ${cleanAway}${cleanComp ? ` (${cleanComp})` : ''}`,
        },
        {
          bypassCache: Boolean(options?.bypassCache),
          targetMarket: lockedMarket,
          lockedMarket,
        },
      );
      if (!analysis || analysis.ok === false) {
        analysis = buildIsolatedBlockedAnalysis({
          rawHomeTeam: rawHome,
          rawAwayTeam: rawAway,
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          matchDateCat,
          lockedMarket,
          errorReason: analysis?.error || 'Fixture analysis returned incomplete state.',
        });
      }
    } catch (fixtureErr) {
      const errMsg =
        fixtureErr instanceof Error ? fixtureErr.message : 'Unexpected fixture gate error';
      logger.warn(`Queue fixture ${queuePos} isolated error (${cleanHome} vs ${cleanAway})`, errMsg);
      analysis = buildIsolatedBlockedAnalysis({
        rawHomeTeam: rawHome,
        rawAwayTeam: rawAway,
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        competition: cleanComp,
        matchDateCat,
        lockedMarket,
        errorReason: errMsg,
      });
    }

    const outcome = analysis.singleOutcome;
    const isPredicted = Boolean(analysis.isCompleteCheck && analysis.predictable && outcome);
    if (!analysis.isCompleteCheck) {
      blockedCount += 1;
      logger.predict(
        `${analysis.homeTeam || cleanHome} vs ${analysis.awayTeam || cleanAway}`,
        'BLOCKED (4-Check Barrier)',
        '0%',
        'NO PICK',
      );
    } else if (!isPredicted) {
      blockedCount += 1;
      logger.predict(
        `${analysis.homeTeam || cleanHome} vs ${analysis.awayTeam || cleanAway}`,
        analysis.stage2?.skipReason || 'NOT PREDICTABLE (<76% gate)',
        `${analysis.stage1?.quantitative?.calibratedCertainty ?? 0}%`,
        'NO PICK',
      );
    } else {
      verifiedCount += 1;
      logger.predict(
        `${analysis.homeTeam || cleanHome} vs ${analysis.awayTeam || cleanAway}`,
        `${outcome.market} — ${outcome.selection}`,
        `${outcome.confidence}%`,
        'PREDICTABLE',
      );
    }

    evaluations.push({
      extractedFixture: fx,
      analysis,
    });

    await options?.onProgress?.({
      type: 'fixture_result',
      index: fixtureIndex,
      queuePos,
      total: targetSlice.length,
      extractedFixture: fx,
      analysis,
      verifiedCount,
      blockedCount,
    });

    if (signal?.aborted) {
      cancelled = true;
      logger.queue('CANCELLED', `Stopped after match ${queuePos} of ${targetSlice.length}`);
      break;
    }

    if (i < targetSlice.length - 1 && pacingDelayMs > 0) {
      logger.queue('PACING', `Waiting ${pacingDelayMs}ms before match ${queuePos + 1}`);
      await sleepWithAbort(pacingDelayMs, signal);
      if (signal?.aborted) {
        cancelled = true;
        logger.queue('CANCELLED', `Stopped during pacing before match ${queuePos + 1}`);
        break;
      }
    }
  }

  logger.queue(
    cancelled ? 'ABORTED' : 'COMPLETE',
    `${evaluations.length} match${evaluations.length === 1 ? '' : 'es'} scanned · ${verifiedCount} verified prediction${verifiedCount === 1 ? '' : 's'} · ${blockedCount} blocked / NOT PREDICTABLE`,
  );

  return {
    ok: true,
    totalExtracted: list.length,
    evaluatedCount: evaluations.length,
    truncatedCount: Math.max(0, list.length - evaluations.length),
    verifiedCount,
    blockedCount,
    cancelled,
    pacingDelayMs,
    marketMode: lockedMarket ? 'LOCKED_TARGET' : 'AUTO',
    lockedMarket,
    evaluations,
  };
}
