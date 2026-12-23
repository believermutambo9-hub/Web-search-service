/**
 * Apex 90 Unified Dual-Layer Intelligence Brain (`services/apexBrain.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Separates deterministic quantitative football modeling (Layer 1 & 2: Dynamic Elo +
 * Time-Decayed Dixon–Coles 0–7 x 0–7 Bivariate Poisson + Parallel "Two Scouts, One Verdict")
 * from natural, persistent multi-turn conversational intelligence localized for
 * Zambia (`Africa/Lusaka` / CAT, UTC+2) in English, Nyanja, and Bemba.
 */

import { getCalibrationHealthSummary } from './calibrationService.js';
import { getDixonColesHealthSummary } from './dixonColesEngine.js';
import { getEloDiagnostics, syncEloRatings } from './eloRatingService.js';
import { parseTeamsFromQuery } from './fastPredictionEngine.js';
import { runFootballChat } from './footballAnalystService.js';
import {
  CHAT_INTENTS,
  classifyChatIntent,
  resolveSessionId,
  runCasualChatBrain,
  runLiveStatusResponder,
  runMatchResultResponder,
} from './intentRouter.js';
import { APEX90_BRAND, logger } from './logger.js';
import {
  ALL_MARKETS,
  evaluateCatalogMarket,
  findMarketsInQuery,
  getMarketByIdOrName,
  normalizeTargetMarketInput,
  resolveExplicitLockedMarket,
} from './marketCatalog.js';
import { formatIncompleteCheckMessage, scoreMarketCandidate } from './marketMatcher.js';
import {
  appendChatSessionTurns,
  getMemoryStats,
  getResultsSummaryByDate,
  getTeamCrest,
  getTeamHistoricalMatches,
  logPredictionToMemory,
  resolveCanonicalTeamDisplayName,
} from './memoryService.js';
import {
  appendConversationTurn,
  extractAndStoreUserPreferences,
  searchAgentMemoriesForContext,
} from './memoryStore.js';
import {
  buildResearchCacheKey,
  classifySourceAuthority,
  evaluateResearchEvidenceGate,
  recallHistoricalContext,
  resolvePresetSearchOptions,
  upsertResearchMemoryRecord,
} from './researchMemoryService.ts';
import {
  formatSlipAsMarkdown,
  generateHighConfidenceSlip,
  normalizeSlipMarketMode,
} from './slipBuilderService.js';
import { runTwoStageAnalysis } from './twoStageBrain.js';
import {
  DEFAULT_LOCALE,
  TIMEZONE,
  ZAMBIA_CURRENCY,
  addZambiaDays,
  detectZambianLanguage,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  getLusakaNowContext,
} from './zambiaTime.js';

function makeTeamShort(name = '') {
  const clean = String(name || '').trim();
  if (!clean) return 'TBC';
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return words
    .slice(0, 3)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
}

function buildFormArray(matches = []) {
  return [...matches]
    .slice(0, 5)
    .reverse()
    .map((m) => {
      const gf = Number(m.goalsFor ?? 0);
      const ga = Number(m.goalsAgainst ?? 0);
      if (gf > ga) return 'W';
      if (gf < ga) return 'L';
      return 'D';
    });
}

function buildFormSummaryString(matches = []) {
  const form = buildFormArray(matches);
  return form.length > 0 ? form.join('-') : 'Unverified';
}

function parseSlipParamsFromMessage(message = '', options = {}) {
  const lower = String(message || '').toLowerCase();
  let size = 5;
  if (Number.isFinite(Number(options?.size)) && Number(options.size) >= 1) {
    size = Math.round(Number(options.size));
  } else {
    const numMatch = lower.match(/\b(\d+)\s*[-\s]?(?:game|games|match|matches|leg|legs|fold|picks?)\b/);
    if (numMatch) {
      size = Math.max(1, Math.min(20, Number(numMatch[1])));
    } else if (/\b(ten|10)\b/.test(lower)) {
      size = 10;
    } else if (/\b(fifteen|15)\b/.test(lower)) {
      size = 15;
    } else if (/\b(twenty|20)\b/.test(lower)) {
      size = 20;
    } else if (/\b(eight|8)\b/.test(lower)) {
      size = 8;
    }
  }

  let marketMode = options?.marketMode ? normalizeSlipMarketMode(options.marketMode) : 'safest_overall';
  const normalizedTarget = normalizeTargetMarketInput(options?.targetMarket);
  const matchedCatalog = normalizedTarget
    ? getMarketByIdOrName(normalizedTarget)
    : findMarketsInQuery(message, 1)[0] || null;
  const targetMarket = matchedCatalog ? matchedCatalog.name : '';

  if (!options?.marketMode && !targetMarket) {
    if (/\b(goals?\s+only|over\s*1\.5|over\s*2\.5|btts)\b/i.test(lower)) marketMode = 'goals_only';
    else if (/\b(double\s*chance|1x|x2)\b/i.test(lower)) marketMode = 'double_chance_1x2';
    else if (/\b(corners?|cards?)\b/i.test(lower)) marketMode = 'corners_cards';
    else if (/\b(halves?|1st\s*half|first\s*half)\b/i.test(lower)) marketMode = 'halves';
  }

  let date = typeof options?.date === 'string' && options.date.trim() ? options.date.trim() : '';
  if (!date && /\b(tomorrow|mailo)\b/i.test(lower)) {
    date = addZambiaDays(formatZambiaDate(), 1);
  }

  const leagues = Array.isArray(options?.leagues)
    ? options.leagues.map(String).filter(Boolean)
    : [];

  return { size, marketMode, targetMarket, date, leagues };
}

function enrichSources(rawSources = []) {
  return (Array.isArray(rawSources) ? rawSources : [])
    .filter((s) => s && typeof s.url === 'string' && s.url.startsWith('http'))
    .map((s) => {
      const auth = classifySourceAuthority(s.url, s.verified, s.provider);
      return {
        ...s,
        title: String(s.title || auth.domain || 'Web Source'),
        url: s.url,
        snippet: String(s.snippet || ''),
        favicon:
          s.favicon ||
          `https://www.google.com/s2/favicons?domain=${encodeURIComponent(auth.domain)}&sz=64`,
        authorityLabel: auth.authorityLabel,
        domain: auth.domain,
      };
    });
}

function buildPredictionCardFromVerdict(
  verdict,
  matchCtx = null,
  sources = [],
  requestedMarketEvaluation = null,
  twoStageMeta = {},
) {
  const hTeam = verdict.homeTeam;
  const aTeam = verdict.awayTeam;
  const homeHist = getTeamHistoricalMatches(hTeam, 10);
  const awayHist = getTeamHistoricalMatches(aTeam, 10);
  const probs = verdict.probabilities || {};
  const checkStatus = twoStageMeta?.checkStatus || null;
  const isCompleteCheck =
    typeof twoStageMeta?.isCompleteCheck === 'boolean' ? twoStageMeta.isCompleteCheck : false;
  const singleOutcome = twoStageMeta?.singleOutcome || null;
  const effectivePredictable = Boolean(isCompleteCheck && verdict.predictable && singleOutcome);

  const homeStrong = [];
  const homeWeak = [];
  const awayStrong = [];
  const awayWeak = [];

  if (verdict.elo?.homeElo >= 1650) homeStrong.push(`High Elo rating (${verdict.elo.homeElo})`);
  if (verdict.elo?.homeDelta5 >= 25) homeStrong.push(`Surging Elo (+${verdict.elo.homeDelta5} last 5)`);
  if (verdict.elo?.homeDelta5 <= -25) homeWeak.push(`Sliding Elo (${verdict.elo.homeDelta5} last 5)`);
  if (verdict.elo?.awayElo >= 1650) awayStrong.push(`High Elo rating (${verdict.elo.awayElo})`);
  if (verdict.elo?.awayDelta5 >= 25) awayStrong.push(`Surging Elo (+${verdict.elo.awayDelta5} last 5)`);
  if (verdict.elo?.awayDelta5 <= -25) awayWeak.push(`Sliding Elo (${verdict.elo.awayDelta5} last 5)`);

  if (verdict.expectedGoals?.home >= 1.65) homeStrong.push(`Strong home xG (${verdict.expectedGoals.home})`);
  if (verdict.expectedGoals?.away >= 1.45) awayStrong.push(`Dangerous away xG (${verdict.expectedGoals.away})`);
  if (verdict.highVariance) homeWeak.push('High recent result variance detected');

  const topPick = effectivePredictable
    ? {
        market: singleOutcome.market,
        selection: singleOutcome.selection,
        hitRate: singleOutcome.confidence,
      }
    : null;

  const decision = !effectivePredictable
    ? 'NO PICK'
    : verdict.certaintyScore >= 84 && (topPick?.hitRate || 0) >= 80
      ? 'STRONG PICK'
      : 'LEAN';
  const decisionBadgeLabel = !isCompleteCheck
    ? 'PREDICTION BLOCKED (FAILED CHECKS)'
    : effectivePredictable
      ? 'PREDICTABLE'
      : 'NOT PREDICTABLE';

  const riskLevel =
    !effectivePredictable || (verdict.appliedPenalties?.length || 0) >= 2
      ? 'High'
      : verdict.certaintyScore >= 84
        ? 'Low'
        : 'Medium';

  const kickoffRaw = matchCtx?.kickoffUtc || verdict.liveMatch?.kickoffUtc || '';
  const kickoff = kickoffRaw ? formatZambiaDateTimeCAT(kickoffRaw) : 'Upcoming (CAT)';

  const stage2Evaluated = Array.isArray(twoStageMeta?.stage2?.evaluatedMarkets)
    ? twoStageMeta.stage2.evaluatedMarkets
    : [];

  const scannedMarketRows = isCompleteCheck
    ? (stage2Evaluated.length > 0
        ? stage2Evaluated.map((m) => {
            const isTop = Boolean(
              effectivePredictable &&
                singleOutcome &&
                m.marketId === singleOutcome.marketId &&
                m.selection === singleOutcome.selection,
            );
            return {
              category: m.marketName,
              marketCategory: m.categoryName,
              statDomain: m.statDomain,
              requiredStat: m.requiredStat,
              availabilityStatus: m.availabilityStatus || 'eligible',
              foundCount: m.foundCount,
              requiredCount: m.requiredCount,
              selection: m.selection,
              confidence: `${m.probability}%`,
              verdict: isTop
                ? `★ Top Pick · Fair ${m.fairOdds || '—'}`
                : m.probability >= 78
                  ? `Strong · Fair ${m.fairOdds || '—'}`
                  : m.probability >= 65
                    ? `Playable · Fair ${m.fairOdds || '—'}`
                    : `Fair ${m.fairOdds || '—'}`,
            };
          })
        : effectivePredictable && singleOutcome
          ? [
              {
                category: singleOutcome.market,
                marketCategory: singleOutcome.categoryName,
                statDomain: singleOutcome.statDomain,
                requiredStat: singleOutcome.requiredStat,
                availabilityStatus: singleOutcome.availabilityStatus || 'eligible',
                selection: singleOutcome.selection,
                confidence: `${singleOutcome.confidence}%`,
                verdict: `★ Top Pick · Fair ${singleOutcome.fairOdds || '—'}`,
              },
            ]
          : [])
    : [];

  const bttsYesPct = Math.round(probs.bttsYes ?? 50);
  const bttsNoPct = 100 - bttsYesPct;
  const over25Pct = Math.round(probs.over25 ?? 50);
  const under25Pct = 100 - over25Pct;

  const st1 = twoStageMeta?.stage1 || null;
  const st1Tend = st1?.matchScript?.expectedTendencies || {};
  const st1Hist = st1?.historical || {};
  const st1CardPool = Array.isArray(st1Hist.cardPool) ? st1Hist.cardPool : [];
  const st1CornerPool = Array.isArray(st1Hist.cornerPool) ? st1Hist.cornerPool : [];
  const avgCardsPerMatch =
    st1CardPool.length >= 4
      ? (st1CardPool.reduce((s, v) => s + Number(v || 0), 0) / st1CardPool.length).toFixed(1)
      : null;
  const h2hList = Array.isArray(matchCtx?.h2h?.recentMeetings) ? matchCtx.h2h.recentMeetings : [];
  const latestH2h = h2hList[0];
  const h2hMetricValue =
    h2hList.length > 0 && latestH2h?.score
      ? `${h2hList.length} meetings · Last ${latestH2h.score}`
      : st1Hist.h2hSummary && !/no direct h2h|0 meetings/i.test(st1Hist.h2hSummary)
        ? 'Verified H2H logs'
        : 'Limited direct H2H';

  const supportingMetrics = [
    {
      label: 'Expected Goals (xG)',
      value: `${(verdict.expectedGoals?.home ?? 1.4).toFixed(2)} - ${(verdict.expectedGoals?.away ?? 1.15).toFixed(2)} (Total ${((verdict.expectedGoals?.home ?? 1.4) + (verdict.expectedGoals?.away ?? 1.15)).toFixed(2)})`,
    },
    {
      label: 'Elo Rating Split',
      value: `${verdict.elo?.homeElo ?? 1500} vs ${verdict.elo?.awayElo ?? 1500} (${(verdict.elo?.effectiveGap ?? 0) >= 0 ? '+' : ''}${Math.round(verdict.elo?.effectiveGap ?? 0)})`,
    },
    {
      label: 'Corner Pace',
      value:
        typeof st1Tend.expectedHomeCorners === 'number' && typeof st1Tend.expectedAwayCorners === 'number'
          ? `Home ${st1Tend.expectedHomeCorners.toFixed(1)} · Away ${st1Tend.expectedAwayCorners.toFixed(1)} (${st1CornerPool.length} logs)`
          : st1CornerPool.length > 0
            ? `${st1CornerPool.length} corner logs tracked`
            : 'Insufficient corner feed',
    },
    {
      label: 'Cards & Bookings',
      value:
        avgCardsPerMatch !== null
          ? `Avg ${avgCardsPerMatch} cards/match (${st1CardPool.length} logs)`
          : st1CardPool.length > 0
            ? `${st1CardPool.length} card logs tracked`
            : 'Insufficient cards feed',
    },
    {
      label: 'Head-to-Head (H2H)',
      value: h2hMetricValue,
    },
    ...(singleOutcome?.archiveCalibration && singleOutcome.archiveCalibration.sampleCount >= 3
      ? [
          {
            label: 'Archive Hit Rate',
            value: `${singleOutcome.archiveCalibration.winRatePct}% (${singleOutcome.archiveCalibration.won}/${singleOutcome.archiveCalibration.sampleCount} WON)`,
          },
        ]
      : []),
  ];

  const card = {
    predictable: effectivePredictable,
    isCompleteCheck,
    checkStatus,
    singleOutcome,
    selectedOutcome: singleOutcome,
    verdictHeadline: verdict.verdictHeadline,
    certaintyScore: verdict.certaintyScore,
    calibratedCertainty: verdict.calibratedCertainty,
    topPick,
    decision,
    decisionBadgeLabel,
    skipReason: verdict.skipReason || undefined,
    competition: verdict.competition || 'Global Football',
    kickoff,
    riskLevel,
    homeTeam: {
      name: hTeam,
      short: makeTeamShort(hTeam),
      teamId: verdict.homeTeamId ?? getTeamCrest({ teamName: hTeam }).team_id ?? null,
      crestUrl: verdict.homeCrestUrl ?? getTeamCrest({ teamName: hTeam }).crest_url ?? null,
      form: buildFormArray(homeHist),
      elo: verdict.elo?.homeElo,
      eloDelta5: verdict.elo?.homeDelta5,
    },
    awayTeam: {
      name: aTeam,
      short: makeTeamShort(aTeam),
      teamId: verdict.awayTeamId ?? getTeamCrest({ teamName: aTeam }).team_id ?? null,
      crestUrl: verdict.awayCrestUrl ?? getTeamCrest({ teamName: aTeam }).crest_url ?? null,
      form: buildFormArray(awayHist),
      elo: verdict.elo?.awayElo,
      eloDelta5: verdict.elo?.awayDelta5,
    },
    dataSource: verdict.data_source || (checkStatus?.sources?.footballApi?.provider ?? 'sqlite'),
    fetchedAt: verdict.fetched_at || checkStatus?.checkedAtUtc || null,
    dataStatus: verdict.dataStatus || (isCompleteCheck ? 'OK' : 'UNVERIFIED'),
    verdictAction: effectivePredictable ? 'PICK' : 'PASS',
    elo: verdict.elo,
    scoutMetrics: verdict.scoutMetrics,
    probabilities: {
      home: probs.home ?? 34,
      draw: probs.draw ?? 33,
      away: probs.away ?? 33,
    },
    calibratedMarkets: {
      bttsYes: probs.bttsYes ?? 50,
      bttsNo: 100 - (probs.bttsYes ?? 50),
      over25: probs.over25 ?? 50,
      under25: 100 - (probs.over25 ?? 50),
      expectedGoalsHome: verdict.expectedGoals?.home ?? 1.4,
      expectedGoalsAway: verdict.expectedGoals?.away ?? 1.15,
      statsCompleteness:
        checkStatus && Number(checkStatus.totalChecks) > 0
          ? isCompleteCheck
            ? 100
            : Math.min(
                99,
                Number.isFinite(Number(checkStatus.completenessPct))
                  ? Number(checkStatus.completenessPct)
                  : Math.round(((Number(checkStatus.completedCount) || 0) / Number(checkStatus.totalChecks)) * 100),
              )
          : isCompleteCheck
            ? 100
            : Math.min(
                99,
                Math.round(((verdict.sampleDepth?.homeWeightedMatches || 0) + (verdict.sampleDepth?.awayWeightedMatches || 0)) * 4),
              ),
    },
    picks: {
      primary:
        effectivePredictable && singleOutcome
          ? {
              label: singleOutcome.market,
              value: singleOutcome.selection,
              confidence: `${singleOutcome.confidence}%`,
            }
          : !isCompleteCheck
            ? {
                label: '4-Check Barrier',
                value: 'BLOCKED (Failed Checks)',
                confidence: '0%',
              }
            : {
                label: 'Verdict',
                value: 'NO PICK (Skip Match)',
                confidence: `${verdict.certaintyScore ?? 0}%`,
              },
      ...(isCompleteCheck
        ? {
            btts: {
              label: 'GG / NG',
              value: bttsYesPct >= bttsNoPct ? 'GG (Yes)' : 'NG (No)',
              confidence: `${Math.max(bttsYesPct, bttsNoPct)}%`,
            },
            goals: {
              label: 'Over / Under 2.5',
              value: over25Pct >= under25Pct ? 'Over 2.5 Goals' : 'Under 2.5 Goals',
              confidence: `${Math.max(over25Pct, under25Pct)}%`,
            },
          }
        : {}),
    },
    ...(effectivePredictable && singleOutcome
      ? {
          easiestOutcome: {
            marketCategory: singleOutcome.market,
            selection: singleOutcome.selection,
            confidence: `${singleOutcome.confidence}%`,
            fairOdds: String(singleOutcome.fairOdds || ''),
            difficultyTier: singleOutcome.confidence >= 80 ? 'Highest Floor' : 'Strong Quantitative Edge',
            reason: singleOutcome.reasoning,
          },
          bestEvidencePick: {
            marketCategory: singleOutcome.market,
            selection: singleOutcome.selection,
            confidence: `${singleOutcome.confidence}%`,
            evidenceRationale: singleOutcome.reasoning || verdict.verdictHeadline,
          },
        }
      : {}),
    mismatchSummary: {
      homeStrong,
      homeWeak,
      awayStrong,
      awayWeak,
    },
    ...(requestedMarketEvaluation ? { requestedMarketEvaluation } : {}),
    ...(Array.isArray(twoStageMeta?.requestedMarketEvaluations) && twoStageMeta.requestedMarketEvaluations.length > 0
      ? { requestedMarketEvaluations: twoStageMeta.requestedMarketEvaluations }
      : {}),
    catalogTotalMarkets: twoStageMeta?.stage2?.catalogTotalMarkets ?? ALL_MARKETS.length,
    evaluatedCatalogCount: twoStageMeta?.stage2?.evaluatedCatalogCount ?? ALL_MARKETS.length,
    predictableCatalogMarkets:
      twoStageMeta?.stage2?.eligibleCount ??
      twoStageMeta?.stage2?.predictableCatalogMarkets ??
      scannedMarketRows.length,
    availabilityCounts: twoStageMeta?.stage2?.availabilityCounts || null,
    categoryCoverage: twoStageMeta?.stage2?.categoryCoverage || [],
    statAvailabilityAudit: twoStageMeta?.stage2?.statAvailabilityAudit || null,
    unavailableDomainsSummary: twoStageMeta?.stage2?.unavailableDomainsSummary || [],
    catalogBreakdown: Array.isArray(twoStageMeta?.stage2?.catalogBreakdown)
      ? twoStageMeta.stage2.catalogBreakdown
      : [],
    supportingMetrics,
    allAnalyzedMarkets: scannedMarketRows,
    analysis: !isCompleteCheck
      ? `Incomplete Stage 1 checks (missing: ${(checkStatus?.missingSources || []).join(', ') || 'pending sources'}). Verdict held.`
      : effectivePredictable && singleOutcome
        ? `${singleOutcome.market}: ${singleOutcome.selection} (${singleOutcome.confidence}%). ${singleOutcome.reasoning}`
        : `${verdict.verdictHeadline} ${verdict.skipReason || ''}`.trim(),
    sources: sources.map((s) => ({
      title: s.title,
      url: s.url,
      domain: s.domain,
      favicon: s.favicon,
      provider: s.provider,
    })),
  };

  const predictionJson = {
    match: `${hTeam} vs ${aTeam}`,
    competition: card.competition,
    kickoff: card.kickoff,
    isCompleteCheck,
    completenessPct: card.calibratedMarkets.statsCompleteness,
    checkStatus,
    predictable: effectivePredictable,
    verdictHeadline: verdict.verdictHeadline,
    certaintyScore: verdict.certaintyScore,
    selectedOutcome: singleOutcome,
    singleOutcome,
    topPick,
    elo: verdict.elo,
    probabilities: card.probabilities,
    catalogTotalMarkets: card.catalogTotalMarkets,
    evaluatedCatalogCount: card.evaluatedCatalogCount,
    predictableCatalogMarkets: card.predictableCatalogMarkets,
    availabilityCounts: card.availabilityCounts,
    categoryCoverage: card.categoryCoverage,
    statAvailabilityAudit: card.statAvailabilityAudit,
    unavailableDomainsSummary: card.unavailableDomainsSummary,
    allAnalyzedMarkets: scannedMarketRows,
    sources: card.sources,
  };

  return { predictionCard: card, predictionJson };
}

function formatExplicitMarketSingleOutcomeReply({
  stage1,
  singleOutcome,
  language = 'en-ZM',
}) {
  const { homeTeam, awayTeam, competition, kickoffCat, matchScript } = stage1;
  if (language === 'ny') {
    return [
      `✅ **PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${competition} · ${kickoffCat})`,
      `**Chigamulo Chimodzi Chokha (Single Outcome):** **${singleOutcome.market} — ${singleOutcome.selection}** (**${singleOutcome.confidence}%** · Fair **${singleOutcome.fairOdds}**)`,
      `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary}`,
      `> *Umboni:* ${singleOutcome.reasoning}`,
    ].join('\n');
  }
  if (language === 'bem') {
    return [
      `✅ **PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${competition} · ${kickoffCat})`,
      `**Icisankho Cimo Fye (Single Outcome):** **${singleOutcome.market} — ${singleOutcome.selection}** (**${singleOutcome.confidence}%** · Fair **${singleOutcome.fairOdds}**)`,
      `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary}`,
      `> *Ifishinka:* ${singleOutcome.reasoning}`,
    ].join('\n');
  }
  return [
    `✅ **PREDICTABLE** — ${homeTeam} vs ${awayTeam} (${competition} · ${kickoffCat})`,
    `**Single Outcome:** **${singleOutcome.market} — ${singleOutcome.selection}** (**${singleOutcome.confidence}%** · Fair **${singleOutcome.fairOdds}**)`,
    `**Match Script (\`${matchScript.tempoProfile}\`):** ${matchScript.summary}`,
    `> *Evidence:* ${singleOutcome.reasoning}`,
  ].join('\n');
}

async function handleMatchPrediction({ message, sessionId, intentResult, options = {} }) {
  const startedAt = Date.now();
  const chatLang = intentResult.language || detectZambianLanguage(message).language;
  const parsedTeams = parseTeamsFromQuery(message);

  const rawHome = String(
    options?.homeTeam ||
      intentResult.ambiguousFixture?.homeTeam ||
      parsedTeams.homeTeam ||
      '',
  ).trim();
  const rawAway = String(
    options?.awayTeam ||
      intentResult.ambiguousFixture?.awayTeam ||
      parsedTeams.awayTeam ||
      '',
  ).trim();
  const homeTeam = resolveCanonicalTeamDisplayName(rawHome);
  const awayTeam = resolveCanonicalTeamDisplayName(rawAway);
  const competitionHint = String(
    options?.competition ||
      intentResult.ambiguousFixture?.competition ||
      '',
  ).trim();

  // Strictly block predictions unless both homeTeam and awayTeam are clearly identified so all 4 checks can run
  if (!homeTeam || !awayTeam) {
    const missingTeamReason = !homeTeam && !awayTeam
      ? 'Missing both Home Team and Away Team (provide e.g. "Arsenal vs Chelsea")'
      : `Missing second team for "${homeTeam || awayTeam}" (provide "Home Team vs Away Team")`;
    const blockedSources = {
      historical: { status: 'failed', symbol: '❌', ok: false, reason: missingTeamReason, detail: missingTeamReason },
      webNews: { status: 'failed', symbol: '❌', ok: false, reason: missingTeamReason, detail: missingTeamReason },
      footballApi: { status: 'failed', symbol: '❌', ok: false, reason: missingTeamReason, detail: missingTeamReason },
      aiReasoning: { status: 'blocked', symbol: '⏸️', ok: false, reason: 'waiting for failed checks above', detail: '⏸️ BLOCKED (waiting for failed checks above)' },
    };
    blockedSources.aiBrain = blockedSources.aiReasoning;
    const blockedCheckStatus = {
      isCompleteCheck: false,
      missingSources: ['historical', 'webNews', 'footballApi', 'aiReasoning'],
      completedCount: 0,
      totalChecks: 4,
      completenessPct: 0,
      checkedAtUtc: new Date().toISOString(),
      checkedAtCat: formatZambiaDateTimeCAT(new Date()),
      timezone: TIMEZONE,
      locale: DEFAULT_LOCALE,
      sources: blockedSources,
    };
    const diagnosticReport = formatIncompleteCheckMessage({
      homeTeam: homeTeam || 'Home Team',
      awayTeam: awayTeam || 'Away Team',
      checkStatus: blockedCheckStatus,
      language: chatLang,
    });
    appendChatSessionTurns(sessionId, [
      { role: 'user', text: message, intent: CHAT_INTENTS.MATCH_PREDICTION },
      { role: 'model', text: diagnosticReport, intent: CHAT_INTENTS.MATCH_PREDICTION },
    ]);
    return {
      ok: true,
      brand: APEX90_BRAND.name,
      tagline: APEX90_BRAND.tagline,
      intent: CHAT_INTENTS.MATCH_PREDICTION,
      language: chatLang,
      timezone: TIMEZONE,
      locale: DEFAULT_LOCALE,
      currency: ZAMBIA_CURRENCY,
      sessionId,
      reply: diagnosticReport,
      text: diagnosticReport,
      predictable: false,
      isCompleteCheck: false,
      completenessPct: 0,
      checkStatus: blockedCheckStatus,
      diagnosticReport,
      verdictBadge: '⛔ PREDICTION BLOCKED',
      selectedOutcome: null,
      singleOutcome: null,
      topPick: null,
      predictionCard: null,
      predictionJson: null,
      sources: [],
    };
  }

  // Resolve strict explicit market locking: AUTO (`lockedMarket = null`) unless explicitly requested
  const marketLock = resolveExplicitLockedMarket(
    options?.targetMarket ?? options?.lockedMarket ?? null,
    message,
    { allowMessageMatch: true, limit: 4 },
  );
  const queryMatchedSpecs = marketLock.queryMatchedSpecs;
  const activeMarketMode = marketLock.marketMode;
  const activeLockedMarket = marketLock.lockedMarket;

  // Run Two-Stage Deep Match & Market Intelligence Pipeline (Stage 1 Synthesis + Stage 2 Market Matcher)
  const pipeline = await runTwoStageAnalysis(
    {
      homeTeam,
      awayTeam,
      competition: competitionHint,
      query: message,
      language: chatLang,
    },
    {
      ...options,
      targetMarket: activeLockedMarket,
      lockedMarket: activeLockedMarket,
      bypassCache: Boolean(options?.bypassCache),
    },
  );

  const stage1 = pipeline.stage1;
  const stage2 = pipeline.stage2;
  const checkStatus = pipeline.checkStatus;
  const isCompleteCheck = Boolean(checkStatus?.isCompleteCheck);
  const matchCtx = stage1?.matchContext || null;
  const baseVerdict = stage1?.quantitative?.verdictObject || {
    homeTeam: stage1?.homeTeam || homeTeam,
    awayTeam: stage1?.awayTeam || awayTeam,
    competition: stage1?.competition || competitionHint || 'Global Football',
    predictable: false,
    certaintyScore: 0,
    calibratedCertainty: 0,
    expectedGoals: { home: 1.4, away: 1.15 },
    probabilities: { home: 34, draw: 33, away: 33 },
    elo: null,
    sampleDepth: { homeWeightedMatches: 0, awayWeightedMatches: 0 },
    skipReason: stage2?.skipReason || 'Stage 1 synthesis incomplete.',
    verdictHeadline: '⛔ NOT PREDICTABLE',
    sources: stage1?.sources || [],
  };

  let requestedMarketEvaluation = null;
  const requestedMarketEvaluations = [];
  let singleOutcome = isCompleteCheck ? (stage2?.selectedOutcome || stage2?.singleOutcome || null) : null;
  let predictable = Boolean(
    isCompleteCheck && stage2?.verdictStatus === 'FINALIZED_PREDICTABLE' && singleOutcome,
  );
  let effectiveSkipReason = stage2?.skipReason || baseVerdict.skipReason || null;
  let finalReplyText = pipeline.formattedSummary || pipeline.diagnosticReport || '';

  if (!isCompleteCheck) {
    // STRICT 4-CHECK BARRIER: Never leak or evaluate market picks when any check failed
    predictable = false;
    singleOutcome = null;
    finalReplyText =
      pipeline.diagnosticReport ||
      formatIncompleteCheckMessage({
        homeTeam: stage1?.homeTeam || homeTeam,
        awayTeam: stage1?.awayTeam || awayTeam,
        checkStatus,
        language: chatLang,
      });
    effectiveSkipReason =
      Array.isArray(stage1?.diagnosticLines) && stage1.diagnosticLines.length > 0
        ? stage1.diagnosticLines.join(' | ')
        : effectiveSkipReason;
  } else if (queryMatchedSpecs.length > 0 && stage1?.ok) {
    const scoredRequestedPicks = [];
    for (const targetSpec of queryMatchedSpecs) {
      const evalRes = evaluateCatalogMarket({
        market: targetSpec,
        homeTeam: stage1.homeTeam,
        awayTeam: stage1.awayTeam,
        lambdaHome: stage1.quantitative.lambdaHome,
        lambdaAway: stage1.quantitative.lambdaAway,
        hStats: stage1.historical.homeStats,
        aStats: stage1.historical.awayStats,
        cornerPool: stage1.historical.cornerPool,
        cardPool: stage1.historical.cardPool,
        sotPool: stage1.historical.sotPool,
        matchContext: matchCtx,
        statAudit: stage1.statAvailabilityAudit,
      });

      if (!evalRes.predictable || !stage1.quantitative.predictable || !evalRes.bestOption) {
        requestedMarketEvaluations.push({
          ...evalRes,
          predictable: false,
          badge: '⛔ NOT PREDICTABLE',
          reason: !evalRes.predictable
            ? evalRes.reason
            : stage1.quantitative.skipReason ||
              stage2?.skipReason ||
              'Insufficient weighted sample depth or calibrated certainty below 76%.',
          options: [],
        });
      } else {
        const scoredOpt = scoreMarketCandidate(targetSpec, evalRes.bestOption, stage1);
        const passesStage2MarketThresholds =
          Number(evalRes.bestOption.probability || 0) >= 68 &&
          Number(scoredOpt.infoSupportScore || 0) >= 65 &&
          Number(scoredOpt.easiestOutcomeScore || 0) >= 76;

        if (!passesStage2MarketThresholds) {
          requestedMarketEvaluations.push({
            ...evalRes,
            predictable: false,
            badge: '⛔ NOT PREDICTABLE',
            reason: `${evalRes.marketName} (${evalRes.bestOption.selection}) scored ${scoredOpt.easiestOutcomeScore}/100 with ${evalRes.bestOption.probability}% probability and ${scoredOpt.infoSupportScore}/100 info support — below Apex 90 safety floor (prob >= 68%, info >= 65, score >= 76).`,
            options: [],
          });
        } else {
          const outcomeObj = {
            market: evalRes.marketName,
            marketId: evalRes.marketId,
            categoryId: evalRes.categoryId,
            categoryName: evalRes.categoryName,
            statDomain: evalRes.statDomain,
            requiredStat: evalRes.requiredStat,
            availabilityStatus: evalRes.availabilityStatus || 'eligible',
            foundCount: evalRes.foundCount,
            requiredCount: evalRes.requiredCount,
            selection: evalRes.bestOption.selection,
            confidence: evalRes.bestOption.probability,
            calibratedCertainty: stage1.quantitative.calibratedCertainty,
            fairOdds: evalRes.bestOption.fairOdds,
            infoSupportScore: scoredOpt.infoSupportScore,
            cushionScore: scoredOpt.cushionScore,
            easiestOutcomeScore: scoredOpt.easiestOutcomeScore,
            reasoning: evalRes.bestOption.rationale,
          };
          scoredRequestedPicks.push(outcomeObj);
          requestedMarketEvaluations.push({
            ...evalRes,
            predictable: true,
            badge: 'PREDICTABLE',
            options: [evalRes.bestOption],
          });
        }
      }
    }

    requestedMarketEvaluation = requestedMarketEvaluations[0] || null;
    scoredRequestedPicks.sort((a, b) => b.easiestOutcomeScore - a.easiestOutcomeScore);
    const topRequestedOutcome = scoredRequestedPicks[0] || null;

    if (!topRequestedOutcome) {
      const primaryBlocked = requestedMarketEvaluation;
      predictable = false;
      singleOutcome = null;
      effectiveSkipReason = primaryBlocked?.reason || 'Requested market(s) did not pass Apex 90 gates.';
      const scanTotal = Number(stage2?.evaluatedCatalogCount || ALL_MARKETS.length);
      const scanEligible = Number(stage2?.eligibleCount ?? stage2?.predictableCatalogMarkets ?? 0);
      const scanLow = Number(stage2?.lowSampleCount ?? 0);
      const scanMissing = Number(stage2?.missingStatDataCount ?? 0);
      const activeCatsText = (stage2?.categoryCoverage || [])
        .filter((c) => c.eligibleCount > 0)
        .map((c) => `${c.categoryShortName} (${c.eligibleCount}/${c.totalMarkets})`)
        .join(', ');
      finalReplyText = [
        `⛔ **NOT PREDICTABLE** — **${primaryBlocked?.marketName || 'Requested Market'}** (${stage1.homeTeam} vs ${stage1.awayTeam} · ${stage1.kickoffCat})`,
        `**Catalog Membership:** Registered in the full Apex 90 catalog (${scanTotal} markets across 7 categories) under **${primaryBlocked?.categoryName || 'Catalog'}** (\`statDomain: ${primaryBlocked?.statDomain || 'unknown'}\` · \`requiredStat: ${primaryBlocked?.requiredStat || 'n/a'}\`).`,
        `**Stat Availability Audit:** \`${primaryBlocked?.availabilityStatus || 'missing_stat_data'}\` — found **${primaryBlocked?.foundCount ?? 0}** verified records (required **>= ${primaryBlocked?.requiredCount ?? 1}**).`,
        effectiveSkipReason,
        `**Full Match Scan (${scanTotal} markets):** **${scanEligible}** eligible on verified stats (${activeCatsText || 'Goals & Result'}), **${scanLow}** low-sample, **${scanMissing}** missing stat feeds.`,
      ].join('\n');
    } else {
      singleOutcome = topRequestedOutcome;
      predictable = true;
      effectiveSkipReason = null;
      requestedMarketEvaluation =
        requestedMarketEvaluations.find((e) => e.marketId === topRequestedOutcome.marketId) ||
        requestedMarketEvaluation;
      finalReplyText = formatExplicitMarketSingleOutcomeReply({
        stage1,
        singleOutcome,
        language: chatLang,
      });
    }
  }

  const verdict = {
    ...baseVerdict,
    predictable,
    topPick:
      predictable && singleOutcome
        ? {
            market: singleOutcome.market,
            selection: singleOutcome.selection,
            hitRate: singleOutcome.confidence,
          }
        : null,
    skipReason: effectiveSkipReason,
    verdictHeadline: !isCompleteCheck
      ? `⛔ PREDICTION BLOCKED — 4-Check Verification Failed (${stage1?.homeTeam || homeTeam} vs ${stage1?.awayTeam || awayTeam})`
      : predictable && singleOutcome
        ? `✅ PREDICTABLE (Certainty: ${stage1?.quantitative?.calibratedCertainty ?? baseVerdict.certaintyScore}%) — ${stage1?.homeTeam || homeTeam} vs ${stage1?.awayTeam || awayTeam}`
        : `⛔ NOT PREDICTABLE — ${stage1?.homeTeam || homeTeam} vs ${stage1?.awayTeam || awayTeam}`,
    sources: stage1?.sources || baseVerdict.sources || [],
  };

  const enrichedSources = enrichSources(verdict.sources);
  const { predictionCard, predictionJson } = buildPredictionCardFromVerdict(
    verdict,
    matchCtx,
    enrichedSources,
    requestedMarketEvaluation,
    { checkStatus, singleOutcome, stage1, stage2, isCompleteCheck, requestedMarketEvaluations },
  );

  // Archive to prediction_ledger strictly when ALL checks succeeded AND predictable === true
  if (isCompleteCheck && predictable && singleOutcome) {
    try {
      logPredictionToMemory({
        matchId: undefined,
        homeTeam: verdict.homeTeam,
        awayTeam: verdict.awayTeam,
        matchDate: matchCtx?.kickoffUtc || undefined,
        league: verdict.competition,
        predictedMarket: singleOutcome.market,
        predictedSelection: singleOutcome.selection,
        confidence: singleOutcome.confidence,
      });
    } catch (err) {
      logger.warn('apexBrain prediction ledger log warning', err instanceof Error ? err.message : String(err));
    }
  }

  const recall = await recallHistoricalContext(message).catch(() => ({
    contextBlock: '',
    recalledRecords: [],
    historicalAccuracyPct: null,
  }));

  const resolvedFilters = resolvePresetSearchOptions({
    searchPreset: typeof options?.searchPreset === 'string' ? options.searchPreset : 'all',
  });
  const cacheKey = buildResearchCacheKey({
    query: message,
    searchPreset: resolvedFilters.preset,
    timeRange: resolvedFilters.timeRange,
    includeDomains: resolvedFilters.includeDomains,
    excludeDomains: resolvedFilters.excludeDomains,
  });

  const evidenceGate = evaluateResearchEvidenceGate({
    query: message,
    sources: enrichedSources,
    answerText: finalReplyText,
    searchPreset: resolvedFilters.preset,
    timeRange: resolvedFilters.timeRange,
    recalledMemoriesCount: recall.recalledRecords.length,
    historicalAccuracyPct: recall.historicalAccuracyPct,
    footballDecision: predictionCard.decision,
    footballSkipReason: verdict.skipReason || undefined,
  });
  evidenceGate.cacheKey = cacheKey;

  await upsertResearchMemoryRecord({
    cacheKey,
    queryText: message.trim().slice(0, 400),
    searchPreset: resolvedFilters.preset,
    timeRange: resolvedFilters.timeRange,
    includeDomains: resolvedFilters.includeDomains,
    excludeDomains: resolvedFilters.excludeDomains,
    provider: 'apex90-two-stage-brain',
    sources: enrichedSources,
    evidenceGate,
    answerSummary: finalReplyText,
  }).catch(() => {});

  const fixtureContext = [
    {
      homeTeam: stage1?.homeTeam || homeTeam,
      awayTeam: stage1?.awayTeam || awayTeam,
      competition: stage1?.competition || competitionHint || '',
    },
    ...(Array.isArray(options?.activeFixtures) ? options.activeFixtures : []),
  ];
  let newlyStoredMemories = [];
  let recalledAgentMemories = [];
  try {
    newlyStoredMemories = extractAndStoreUserPreferences({
      message,
      sessionId,
      activeFixtures: fixtureContext,
    });
    recalledAgentMemories = searchAgentMemoriesForContext({
      query: `${stage1?.homeTeam || homeTeam} ${stage1?.awayTeam || awayTeam} ${stage1?.competition || competitionHint} ${message}`,
      fixtures: fixtureContext,
      limit: 5,
    });
  } catch {
    // Non-fatal long-term memory recall
  }
  const memoriesUsed = recalledAgentMemories.map((m) => ({
    id: m.id,
    memory_type: m.memory_type,
    subject_key: m.subject_key,
    content: m.content,
    is_pinned: m.is_pinned,
  }));

  appendChatSessionTurns(sessionId, [
    { role: 'user', text: message, intent: CHAT_INTENTS.MATCH_PREDICTION },
    { role: 'model', text: finalReplyText, intent: CHAT_INTENTS.MATCH_PREDICTION },
  ]);
  try {
    appendConversationTurn({
      sessionId,
      role: 'user',
      content: message,
      referencedFixtures: fixtureContext,
    });
    appendConversationTurn({
      sessionId,
      role: 'assistant',
      content: finalReplyText,
      referencedFixtures: fixtureContext,
    });
  } catch {
    // Non-fatal conversation_turns write
  }

  const latencyMs = Date.now() - startedAt;

  const anyCacheHit = Boolean(
    checkStatus?.sources?.webNews?.cacheHit || checkStatus?.sources?.footballApi?.cacheHit,
  );
  const cacheHits = {
    historical: Boolean(checkStatus?.sources?.historical?.cacheHit),
    webNews: Boolean(checkStatus?.sources?.webNews?.cacheHit),
    footballApi: Boolean(checkStatus?.sources?.footballApi?.cacheHit),
    aiReasoning: Boolean(checkStatus?.sources?.aiReasoning?.cacheHit),
  };

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    intent: CHAT_INTENTS.MATCH_PREDICTION,
    language: chatLang,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    sessionId,
    reply: finalReplyText,
    text: finalReplyText,
    predictable,
    isCompleteCheck,
    completenessPct: predictionCard.calibratedMarkets?.statsCompleteness ?? checkStatus?.completenessPct ?? 0,
    checkStatus,
    diagnosticLines: stage1?.diagnosticLines || pipeline?.diagnosticLines || [],
    diagnosticReport: pipeline?.diagnosticReport || finalReplyText,
    verdictBadge: !isCompleteCheck
      ? '⛔ PREDICTION BLOCKED'
      : predictable
        ? '✅ PREDICTABLE'
        : '⛔ NOT PREDICTABLE',
    marketMode: activeMarketMode,
    lockedMarket: activeLockedMarket,
    verdictHeadline: verdict.verdictHeadline,
    certaintyScore: verdict.certaintyScore,
    calibratedCertainty: stage1?.quantitative?.calibratedCertainty ?? verdict.certaintyScore,
    skipReason: verdict.skipReason,
    selectedOutcome: singleOutcome,
    singleOutcome,
    topPick: verdict.topPick,
    catalogTotalMarkets: predictionCard.catalogTotalMarkets,
    evaluatedCatalogCount: predictionCard.evaluatedCatalogCount,
    predictableCatalogMarkets: predictionCard.predictableCatalogMarkets,
    availabilityCounts: predictionCard.availabilityCounts,
    categoryCoverage: predictionCard.categoryCoverage,
    statAvailabilityAudit: predictionCard.statAvailabilityAudit,
    unavailableDomainsSummary: predictionCard.unavailableDomainsSummary,
    stage1,
    stage2,
    fastPrediction: verdict,
    requestedMarketEvaluation,
    requestedMarketEvaluations,
    data: predictionCard,
    predictionCard,
    predictionJson,
    matchContext: matchCtx,
    liveMatch: verdict.liveMatch,
    betSlip: null,
    sources: enrichedSources,
    evidenceGate,
    historicalRecall: recall,
    memoriesUsed,
    memoriesUsedCount: memoriesUsed.length,
    newlyStoredMemories,
    cacheKey,
    toolTrace: [
      {
        tool: 'two_stage_match_market_pipeline',
        args: { homeTeam: verdict.homeTeam, awayTeam: verdict.awayTeam, competition: verdict.competition },
        ok: true,
        provider: 'apex90-two-stage-brain',
        cached: anyCacheHit,
        cacheHits,
        latencyMs,
        sourceCount: enrichedSources.length,
        footballEnriched: true,
        deepSearchUsed: Boolean(checkStatus?.sources?.webNews?.ok),
        attempts: [],
        llmContext: verdict.verdictHeadline,
      },
    ],
    meta: {
      didSearch: Boolean(checkStatus?.sources?.webNews?.ok),
      mode: 'football',
      intent: CHAT_INTENTS.MATCH_PREDICTION,
      language: chatLang,
      timezone: TIMEZONE,
      provider: 'apex90-two-stage-brain',
      cached: anyCacheHit,
      cacheHits,
      searchLatencyMs: latencyMs,
      llmContext: verdict.verdictHeadline,
      searchError: null,
    },
  };
}

async function handleBetSlip({ message, sessionId, intentResult, options = {} }) {
  const startedAt = Date.now();
  const chatLang = intentResult.language || detectZambianLanguage(message).language;
  const slipParams = parseSlipParamsFromMessage(message, options);

  const slip = await generateHighConfidenceSlip({
    size: slipParams.size,
    date: slipParams.date,
    leagues: slipParams.leagues,
    marketMode: slipParams.marketMode,
    targetMarket: slipParams.targetMarket,
    bypassCache: Boolean(options?.bypassCache),
  });

  const finalReplyText = formatSlipAsMarkdown(slip, chatLang);
  const enrichedSources = enrichSources(slip.sources);

  let slipMemoriesUsed = [];
  let slipNewlyStored = [];
  try {
    slipNewlyStored = extractAndStoreUserPreferences({ message, sessionId, activeFixtures: [] });
    slipMemoriesUsed = searchAgentMemoriesForContext({
      query: message,
      fixtures: [],
      limit: 4,
    }).map((m) => ({
      id: m.id,
      memory_type: m.memory_type,
      subject_key: m.subject_key,
      content: m.content,
      is_pinned: m.is_pinned,
    }));
  } catch {
    // Non-fatal
  }

  appendChatSessionTurns(sessionId, [
    { role: 'user', text: message, intent: CHAT_INTENTS.BET_SLIP },
    { role: 'model', text: finalReplyText, intent: CHAT_INTENTS.BET_SLIP },
  ]);
  try {
    appendConversationTurn({ sessionId, role: 'user', content: message, referencedFixtures: [] });
    appendConversationTurn({ sessionId, role: 'assistant', content: finalReplyText, referencedFixtures: [] });
  } catch {
    // Non-fatal
  }

  const latencyMs = Date.now() - startedAt;

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    intent: CHAT_INTENTS.BET_SLIP,
    language: chatLang,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    sessionId,
    reply: finalReplyText,
    text: finalReplyText,
    data: slip,
    betSlip: slip,
    predictionCard: null,
    predictionJson: null,
    matchContext: null,
    liveMatch: null,
    sources: enrichedSources,
    evidenceGate: null,
    historicalRecall: null,
    memoriesUsed: slipMemoriesUsed,
    memoriesUsedCount: slipMemoriesUsed.length,
    newlyStoredMemories: slipNewlyStored,
    toolTrace: [
      {
        tool: 'slip_builder_dixon_coles',
        args: slipParams,
        ok: true,
        provider: 'apex90-slip-builder',
        cached: Boolean(slip.cached),
        latencyMs,
        sourceCount: enrichedSources.length,
        footballEnriched: true,
        deepSearchUsed: false,
        attempts: [],
        llmContext: `${slip.slipId} (${slip.qualifiedCount}/${slip.requestedSize} legs)`,
      },
    ],
    meta: {
      didSearch: false,
      mode: 'football',
      intent: CHAT_INTENTS.BET_SLIP,
      language: chatLang,
      timezone: TIMEZONE,
      provider: 'apex90-slip-builder',
      cached: Boolean(slip.cached),
      searchLatencyMs: latencyMs,
      llmContext: slip.slipId,
      searchError: null,
    },
  };
}

/**
 * Unified entry point for `/api/chat` powered by Apex 90's Dual-Layer Intelligence Brain.
 * @param {{
 *   message: string,
 *   sessionId?: string,
 *   history?: Array<Record<string, unknown>>,
 *   options?: Record<string, unknown>,
 * }} params
 */
export async function runApexBrainChat({
  message,
  sessionId,
  history = [],
  options = {},
}) {
  const sid = resolveSessionId(sessionId);
  const activeFixtures = Array.isArray(options?.activeFixtures) ? options.activeFixtures : [];
  const isExplicitNewsSearch = options?.mode === 'general' && options?.topic === 'news';

  const intentResult = isExplicitNewsSearch
    ? {
        intent: CHAT_INTENTS.CASUAL_CHAT,
        confidence: 1,
        reason: 'explicit_news_briefing',
        language: detectZambianLanguage(message).language,
        history: Array.isArray(history) ? history : [],
        ambiguousFixture: null,
        blendConversationalOpener: false,
      }
    : await classifyChatIntent({
        message,
        sessionId: sid,
        history,
        options,
      });

  const chatLang = intentResult.language || detectZambianLanguage(message).language;
  const resolvedIntent = isExplicitNewsSearch ? 'NEWS_WEB_SEARCH' : intentResult.intent;
  logger.info(`ApexBrain intent=${resolvedIntent} lang=${chatLang}`, { sessionId: sid });

  if (isExplicitNewsSearch) {
    const resolvedFilters = resolvePresetSearchOptions({
      searchPreset: typeof options?.searchPreset === 'string' ? options.searchPreset : 'all',
      topic: typeof options?.topic === 'string' ? options.topic : 'news',
      timeRange: typeof options?.timeRange === 'string' ? options.timeRange : null,
      includeDomains: options?.includeDomains,
      excludeDomains: options?.excludeDomains,
    });
    const newsRes = await runFootballChat(message, intentResult.history, {
      mode: 'general',
      searchPreset: resolvedFilters.preset,
      topic: resolvedFilters.topic,
      timeRange: resolvedFilters.timeRange || undefined,
      includeDomains: resolvedFilters.includeDomains.length > 0 ? resolvedFilters.includeDomains : undefined,
      excludeDomains: resolvedFilters.excludeDomains.length > 0 ? resolvedFilters.excludeDomains : undefined,
      language: chatLang,
      maxResults: Number.isFinite(Number(options?.maxResults)) ? Number(options.maxResults) : 6,
      bypassCache: Boolean(options?.bypassCache),
    });
    const replyText = String(newsRes?.text || '').trim();
    appendChatSessionTurns(sid, [
      { role: 'user', text: message, intent: 'NEWS_WEB_SEARCH' },
      { role: 'model', text: replyText, intent: 'NEWS_WEB_SEARCH' },
    ]);
    try {
      appendConversationTurn({ sessionId: sid, role: 'user', content: message, referencedFixtures: activeFixtures });
      appendConversationTurn({ sessionId: sid, role: 'assistant', content: replyText, referencedFixtures: activeFixtures });
    } catch {
      // Non-fatal
    }
    return {
      ...newsRes,
      ok: true,
      intent: 'NEWS_WEB_SEARCH',
      language: chatLang,
      timezone: TIMEZONE,
      locale: DEFAULT_LOCALE,
      currency: ZAMBIA_CURRENCY,
      sessionId: sid,
      reply: replyText,
      text: replyText,
      memoriesUsed: [],
      memoriesUsedCount: 0,
    };
  }

  switch (intentResult.intent) {
    case CHAT_INTENTS.CASUAL_CHAT:
      return runCasualChatBrain({
        message,
        sessionId: sid,
        history: intentResult.history,
        activeFixtures,
      });

    case CHAT_INTENTS.LIVE_STATUS: {
      const liveRes = await runLiveStatusResponder({
        message,
        sessionId: sid,
      });
      try {
        appendConversationTurn({ sessionId: sid, role: 'user', content: message, referencedFixtures: activeFixtures });
        if (liveRes?.reply) {
          appendConversationTurn({ sessionId: sid, role: 'assistant', content: String(liveRes.reply), referencedFixtures: activeFixtures });
        }
      } catch {
        // Non-fatal
      }
      return {
        ...liveRes,
        memoriesUsed: liveRes?.memoriesUsed || [],
        memoriesUsedCount: liveRes?.memoriesUsedCount ?? 0,
      };
    }

    case CHAT_INTENTS.FINAL_RESULT: {
      const resultRes = await runMatchResultResponder({
        message,
        sessionId: sid,
      });
      try {
        appendConversationTurn({ sessionId: sid, role: 'user', content: message, referencedFixtures: activeFixtures });
        if (resultRes?.reply) {
          appendConversationTurn({ sessionId: sid, role: 'assistant', content: String(resultRes.reply), referencedFixtures: activeFixtures });
        }
      } catch {
        // Non-fatal
      }
      return {
        ...resultRes,
        memoriesUsed: resultRes?.memoriesUsed || [],
        memoriesUsedCount: resultRes?.memoriesUsedCount ?? 0,
      };
    }

    case CHAT_INTENTS.BET_SLIP:
      return handleBetSlip({
        message,
        sessionId: sid,
        intentResult,
        options,
      });

    case CHAT_INTENTS.MATCH_PREDICTION:
    default:
      return handleMatchPrediction({
        message,
        sessionId: sid,
        intentResult,
        options,
      });
  }
}

/**
 * Diagnostics snapshot for `GET /api/brain/diagnostics`.
 */
export function getBrainDiagnostics() {
  const syncRes = syncEloRatings();
  const elo = getEloDiagnostics();
  const dixonColes = getDixonColesHealthSummary();
  const calibration = getCalibrationHealthSummary();
  const todayIso = formatZambiaDate();
  const ledgerSummary = getResultsSummaryByDate(todayIso);
  const memoryStats = getMemoryStats();

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    code: APEX90_BRAND.code,
    tagline: APEX90_BRAND.tagline,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    lusakaNow: getLusakaNowContext(),
    elo: {
      ...elo,
      lastSyncMode: syncRes.mode,
    },
    dixonColes,
    calibration,
    ledgerAccuracy: {
      overall: calibration.overall,
      todayDateCat: todayIso,
      todayStats: ledgerSummary.overallStats,
      settledTodayCount: ledgerSummary.finishedMatches.length,
      pendingTodayCount: ledgerSummary.pendingMatches.length,
    },
    memory: memoryStats,
  };
}

/**
 * Builds the canonical `PredictionCardData` + enriched sources from a `runTwoStageAnalysis` result.
 */
export function buildPredictionPayloadFromTwoStage(twoStage) {
  const stage1 = twoStage?.stage1 || null;
  const stage2 = twoStage?.stage2 || null;
  const checkStatus = twoStage?.checkStatus || stage1?.checkStatus || null;
  const isCompleteCheck = Boolean(checkStatus?.isCompleteCheck);
  const matchCtx = stage1?.matchContext || null;
  const singleOutcome = isCompleteCheck
    ? twoStage?.singleOutcome || stage2?.selectedOutcome || stage2?.singleOutcome || null
    : null;
  const predictable = Boolean(
    isCompleteCheck &&
      (twoStage?.predictable || stage2?.verdictStatus === 'FINALIZED_PREDICTABLE') &&
      singleOutcome,
  );
  const hName = twoStage?.homeTeam || stage1?.homeTeam || 'Home Team';
  const aName = twoStage?.awayTeam || stage1?.awayTeam || 'Away Team';
  const baseVerdict = stage1?.quantitative?.verdictObject || {
    homeTeam: hName,
    awayTeam: aName,
    competition: twoStage?.competition || stage1?.competition || 'Global Football',
    predictable: false,
    certaintyScore: 0,
    calibratedCertainty: 0,
    expectedGoals: {
      home: stage1?.quantitative?.lambdaHome ?? 1.4,
      away: stage1?.quantitative?.lambdaAway ?? 1.15,
    },
    probabilities: stage1?.quantitative?.probabilities || { home: 34, draw: 33, away: 33 },
    elo: stage1?.quantitative
      ? {
          homeElo: stage1.quantitative.homeElo,
          awayElo: stage1.quantitative.awayElo,
        }
      : null,
    sampleDepth: {
      homeWeightedMatches: stage1?.historical?.homeMatches ?? 0,
      awayWeightedMatches: stage1?.historical?.awayMatches ?? 0,
    },
    skipReason: stage2?.skipReason || twoStage?.diagnosticReport || 'Stage 1 synthesis incomplete.',
    verdictHeadline: '⛔ NOT PREDICTABLE',
    sources: stage1?.sources || [],
  };

  const skipReason = !isCompleteCheck
    ? Array.isArray(stage1?.diagnosticLines) && stage1.diagnosticLines.length > 0
      ? stage1.diagnosticLines.join(' | ')
      : twoStage?.diagnosticReport
    : stage2?.skipReason || baseVerdict.skipReason || null;

  const dataStatus = twoStage?.dataStatus || stage1?.dataStatus || (isCompleteCheck ? 'OK' : 'UNVERIFIED');
  const verdict = {
    ...baseVerdict,
    homeTeamId: twoStage?.homeTeamId ?? stage1?.homeTeamId ?? null,
    awayTeamId: twoStage?.awayTeamId ?? stage1?.awayTeamId ?? null,
    homeCrestUrl: twoStage?.homeCrestUrl ?? stage1?.homeCrestUrl ?? null,
    awayCrestUrl: twoStage?.awayCrestUrl ?? stage1?.awayCrestUrl ?? null,
    data_source: twoStage?.data_source ?? stage1?.data_source ?? 'none',
    fetched_at: twoStage?.fetched_at ?? stage1?.fetched_at ?? null,
    dataStatus,
    predictable: predictable && dataStatus === 'OK',
    topPick:
      predictable && dataStatus === 'OK' && singleOutcome
        ? {
            market: singleOutcome.market,
            selection: singleOutcome.selection,
            hitRate: singleOutcome.confidence,
          }
        : null,
    skipReason,
    verdictHeadline:
      dataStatus === 'NO_DATA' || dataStatus === 'UNVERIFIED'
        ? `⛔ PASS (${dataStatus}) — ${hName} vs ${aName}`
        : !isCompleteCheck
          ? `⛔ PREDICTION BLOCKED — 4-Check Verification Failed (${hName} vs ${aName})`
          : predictable && singleOutcome
            ? `✅ PREDICTABLE (Certainty: ${stage1?.quantitative?.calibratedCertainty ?? baseVerdict.certaintyScore}%) — ${hName} vs ${aName}`
            : `⛔ NOT PREDICTABLE — ${hName} vs ${aName}`,
    sources: stage1?.sources || baseVerdict.sources || [],
  };

  const enrichedSources = enrichSources(verdict.sources);
  const { predictionCard, predictionJson } = buildPredictionCardFromVerdict(
    verdict,
    matchCtx,
    enrichedSources,
    stage2?.requestedMarketEvaluation || null,
    {
      checkStatus,
      singleOutcome,
      stage2,
      isCompleteCheck,
      requestedMarketEvaluations: stage2?.requestedMarketEvaluations || [],
    },
  );

  return {
    predictionCard,
    predictionJson,
    sources: enrichedSources,
    verdict,
  };
}
