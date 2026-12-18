/**
 * Apex 90 Stage 2 Full-Catalog Market Matcher & "Easiest Outcome" Ranker (`services/marketMatcher.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Evaluates all 220 markets in `services/marketCatalog.js` against a Stage 1
 * `matchScript`, scoring:
 *   1. Information Backing (`infoSupportScore`): cross-source agreement (Historical, API, News, AI)
 *      + explicit evidence-to-market alignment (`low_scoring_grind` -> Under caps,
 *      `homeCorners4PlusLikely` -> Home Corner Range / 1H Home Corners, etc.)
 *   2. Outcome Cushion ("Easiness", `cushionScore`): safety margin & multi-outcome cover
 *      vs. razor-thin exact scoreline / parity lines.
 *   3. Strict Incomplete-Check Honesty: Never emits a finalized `easiestOutcome` verdict
 *      as settled truth when `checkStatus.isCompleteCheck === false`.
 */

import { getArchiveMarketCalibrationAdjustment } from './archiveCalibration.js';
import { logger } from './logger.js';
import {
  ALL_MARKETS,
  MARKET_CATEGORIES,
  auditFixtureStatAvailability,
  evaluateCatalogMarket,
  getMarketByIdOrName,
  normalizeTargetMarketInput,
} from './marketCatalog.js';
import { TIMEZONE, formatZambiaTimeCAT } from './zambiaTime.js';

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function formatCheckChecklistLines(checkStatus = {}) {
  const sources = checkStatus?.sources || {};
  const hist = sources.historical || {};
  const news = sources.webNews || {};
  const api = sources.footballApi || {};
  const ai = sources.aiReasoning || sources.aiBrain || {};

  const formatLine = (num, label, item, defaultOkText) => {
    if (item?.status === 'blocked') {
      const reason = item?.reason || 'waiting for failed checks above';
      return `${num}. ${label}: ⏸️ BLOCKED (${reason})`;
    }
    if (item?.ok) {
      const okInfo = item?.summary || item?.detail || defaultOkText;
      const isCached = Boolean(item?.cacheHit || item?.cached);
      return `${num}. ${label}: ✅ OK (${isCached ? `cached · ${okInfo}` : okInfo})`;
    }
    const failReason = item?.reason || item?.detail || 'Check failed or incomplete';
    return `${num}. ${label}: ❌ FAILED (${failReason})`;
  };

  return [
    formatLine(1, 'Historical Data', hist, 'matches loaded'),
    formatLine(2, 'Web News', news, 'articles loaded'),
    formatLine(3, 'Football API', api, 'fixture & stats loaded'),
    formatLine(4, 'AI Reasoning', ai, 'synthesis complete'),
  ];
}

export function formatIncompleteCheckMessage({
  homeTeam = 'Home',
  awayTeam = 'Away',
  checkStatus = {},
  language = 'en-ZM',
}) {
  const checkedAtCat = checkStatus?.checkedAtCat || formatZambiaTimeCAT(new Date());
  const totalChecks = Number(checkStatus?.totalChecks) > 0 ? Number(checkStatus.totalChecks) : 4;
  const completedCount = Number.isFinite(Number(checkStatus?.completedCount))
    ? Number(checkStatus.completedCount)
    : 0;
  const rawPct = Number.isFinite(Number(checkStatus?.completenessPct))
    ? Number(checkStatus.completenessPct)
    : Math.round((completedCount / totalChecks) * 100);
  const completenessPct = checkStatus?.isCompleteCheck ? 100 : Math.min(99, rawPct);
  const checklist = formatCheckChecklistLines(checkStatus).join('\n');

  if (language === 'ny') {
    return [
      `⛔ **PREDICTION BLOCKED — MACHIKE ONSE 4 SANAKWANIRITSIDWE** (${checkedAtCat} · ${TIMEZONE} · Completeness: ${completenessPct}/100)`,
      `Mpikisano wa **${homeTeam} vs ${awayTeam}** (${completedCount}/${totalChecks} checks passed): Apex 90 siingatulutse chigamulo chilichonse mpaka macheke onse 4 apambane:`,
      '',
      checklist,
    ].join('\n');
  }

  if (language === 'bem') {
    return [
      `⛔ **PREDICTION BLOCKED — AMA CHECK YONSE 4 TAYAPWISHISHE** (${checkedAtCat} · ${TIMEZONE} · Completeness: ${completenessPct}/100)`,
      `Umupila wa **${homeTeam} vs ${awayTeam}** (${completedCount}/${totalChecks} checks passed): Apex 90 taingapeleko icisankho mpaka ama check yonse 4 yapwishe bwino:`,
      '',
      checklist,
    ].join('\n');
  }

  return [
    `⛔ **PREDICTION BLOCKED — 4-Check Verification Incomplete** (${checkedAtCat} · ${TIMEZONE} · Completeness: ${completenessPct}/100)`,
    `No prediction can be returned for **${homeTeam} vs ${awayTeam}** (${completedCount}/${totalChecks} checks passed) until all 4 required checks complete and pass validation:`,
    '',
    checklist,
  ].join('\n');
}

/**
 * Evaluates alignment and cushion for a single evaluated catalog market option
 * against the Stage 1 `matchScript`.
 */
export function scoreMarketCandidate(spec, option, stage1) {
  const script = stage1?.matchScript || {};
  const tendencies = script.expectedTendencies || {};
  const tempo = script.tempoProfile || 'tight_tactical_draw';
  const checkSources = stage1?.checkStatus?.sources || {};
  const quant = stage1?.quantitative || {};

  const sel = String(option?.selection || '');
  const selLower = sel.toLowerCase();
  const mktLower = String(spec?.name || '').toLowerCase();
  const probPct = Number(option?.probability || 0);

  // 1. Base Information Backing (0-100) from verified checks
  let infoBase = 34;
  if (checkSources.historical?.ok) infoBase += 20;
  else if ((stage1?.historical?.weightedMatchesMin || 0) >= 4) infoBase += 10;
  if (checkSources.footballApi?.ok) infoBase += 16;
  if (checkSources.webNews?.ok) infoBase += 14;
  if (checkSources.aiReasoning?.ok || checkSources.aiBrain?.ok) infoBase += 8;

  const sampleDepthMin = Number(stage1?.historical?.weightedMatchesMin || 0);
  const depthBonus = clamp((sampleDepthMin / 14) * 8, 0, 8);
  const penaltyDrag = clamp((Number(quant.totalContextPenalty || 0)) * 0.45, 0, 14);

  // 2. Evidence-to-Market Alignment (-22 to +24) + concrete supporting facts
  let alignmentDelta = 0;
  const alignmentReasons = [];

  const totalXg = Number(tendencies.projectedTotalGoals || 2.5);
  const isLowScoringScript =
    tempo === 'low_scoring_grind' ||
    tempo === 'tight_tactical_draw' ||
    tendencies.lowTotalGoals === true ||
    totalXg <= 2.35;
  const isHighScoringScript =
    tempo === 'high_scoring_open' ||
    tendencies.highTotalGoals === true ||
    totalXg >= 2.95;

  const isUnderPick = /\bunder\s+(?:1\.5|2\.5|3\.5|4\.5|5\.5|11\.5)\b/i.test(selLower) || /\bbtts:\s*no\b|\bng\b|\b0-1 goals\b|\bclean sheet:\s*yes\b/i.test(selLower);
  const isSafeGoalCap = /\bunder\s+(?:3\.5|4\.5)\b|\b1x\s*&\s*under\s+3\.5\b|\bx2\s*&\s*under\s+3\.5\b|\bboth halves under 1\.5\b|\b1h under 1\.5\b/i.test(selLower);
  const isOverPick = /\bover\s+(?:0\.5|1\.5|2\.5|3\.5)\b|\bgg\b|\bbtts.*yes\b|\bgoal in both halves\b/i.test(selLower);

  if (isLowScoringScript) {
    if (isSafeGoalCap) {
      alignmentDelta += 22;
      alignmentReasons.push(`Low-scoring script (${tempo}, proj ${totalXg.toFixed(2)} goals) strongly backs safe cap "${sel}"`);
    } else if (isUnderPick && !/corner|booking|card/i.test(mktLower)) {
      alignmentDelta += 17;
      alignmentReasons.push(`Tight match tempo (${totalXg.toFixed(2)} proj goals) supports Under/clean-sheet angle`);
    } else if (/\bover\s+(?:2\.5|3\.5|4\.5)\b|\bgg\s*&\s*over/i.test(selLower)) {
      alignmentDelta -= 16;
      alignmentReasons.push(`Conflicts with low-scoring Stage 1 profile (${totalXg.toFixed(2)} proj goals)`);
    }
  }

  if (isHighScoringScript) {
    if (isOverPick && !/corner|booking|card/i.test(mktLower)) {
      alignmentDelta += 19;
      alignmentReasons.push(`Open tempo (${tempo}, proj ${totalXg.toFixed(2)} goals) backs positive goal line`);
    } else if (/\bunder\s+(?:1\.5|2\.5)\b|\bng\b|\b0-0\b/i.test(selLower)) {
      alignmentDelta -= 16;
      alignmentReasons.push(`Conflicts with high-scoring Stage 1 pace (${totalXg.toFixed(2)} proj goals)`);
    }
  }

  // Dominance / side alignment
  const homeDominant = tempo === 'home_dominance' || Number(quant.eloGap || 0) >= 95;
  const awayDangerous = tempo === 'away_counter' || Number(quant.eloGap || 0) <= -85;
  const homeNameLower = String(stage1?.homeTeam || '').toLowerCase();
  const awayNameLower = String(stage1?.awayTeam || '').toLowerCase();

  if (homeDominant) {
    if (
      /\b1x\b|\baway no bet\b/i.test(selLower) ||
      (homeNameLower && selLower.includes(homeNameLower) && /win|over 0\.5|1x|dnb/i.test(selLower))
    ) {
      alignmentDelta += 18;
      alignmentReasons.push(`Aligns with Stage 1 home dominance (Elo gap ${quant.eloGap >= 0 ? '+' : ''}${quant.eloGap || 0}, xG ${quant.lambdaHome})`);
    }
  }
  if (awayDangerous) {
    if (
      /\bx2\b|\bhome no bet\b/i.test(selLower) ||
      (awayNameLower && selLower.includes(awayNameLower) && /win|over 0\.5|x2|dnb/i.test(selLower))
    ) {
      alignmentDelta += 18;
      alignmentReasons.push(`Aligns with Stage 1 away-counter threat (xG ${quant.lambdaAway})`);
    }
  }

  // Corner evidence alignment (e.g. 4+ / 5+ home corners)
  if (spec?.categoryId === 'corners_set_pieces') {
    const cornerCount = Number(stage1?.historical?.cornerPool?.length || 0);
    const expHomeCorners = Number(tendencies.expectedHomeCorners || 0);
    const expAwayCorners = Number(tendencies.expectedAwayCorners || 0);
    const matchesHomeCornerThreshold =
      tendencies.homeCorners4PlusLikely &&
      (/\b4\+\s*corners\b|\bover\s*3\.5\s*corners\b|\b3-6\s*corners\b|\b1h\b.*\bover\s*1\.5\s*corners\b/i.test(selLower) ||
        /\bover\s*7\.5\s*corners\b|\b9-11\s*corners\b/i.test(selLower));
    const matchesAwayCornerThreshold =
      tendencies.awayCorners4PlusLikely &&
      awayNameLower &&
      selLower.includes(awayNameLower) &&
      /\b4\+\s*corners\b|\bover\s*3\.5\s*corners\b/i.test(selLower);

    if (matchesHomeCornerThreshold) {
      alignmentDelta += 22;
      alignmentReasons.push(
        `${stage1?.homeTeam} projects ${expHomeCorners.toFixed(1)} corners (${cornerCount} verified corner logs, wide-pressure profile)`,
      );
    } else if (matchesAwayCornerThreshold) {
      alignmentDelta += 18;
      alignmentReasons.push(
        `${stage1?.awayTeam} projects ${expAwayCorners.toFixed(1)} corners across ${cornerCount} logs`,
      );
    }
  }

  // Clean-sheet & 1st-half pace alignment
  if (tendencies.cleanSheetLikely && /clean sheet|win to nil|\bng\b/i.test(selLower) && !/\bno\b/i.test(selLower)) {
    alignmentDelta += 12;
    alignmentReasons.push(`Clean-sheet defense tendency (${Math.round((tendencies.maxCleanSheetProb || 0) * 100)}%) supports shutout protection`);
  }
  if (tendencies.firstHalfPace === 'slow_cagey' && /\b1h\b.*\b(?:under|0-1 goals|ng)\b/i.test(selLower)) {
    alignmentDelta += 12;
    alignmentReasons.push('Slow/cagey 1st-half pace aligns with early goal suppression');
  }

  const isTrivialGimmickNegative =
    spec?.id === 'correct_score_0_0' && /any other score/i.test(selLower) ||
    /excluded_number_of_goals/.test(String(spec?.id || '')) ||
    /\b1h goals\s*!=/i.test(selLower) ||
    (spec?.id === 'both_teams_to_score_in_both_halves_yes_no' && selLower === 'no') ||
    (spec?.id === 'no_draw_both_teams_to_score_yes_no' && selLower === 'no') ||
    (spec?.id === 'both_halves_over_1_5' && selLower === 'no') ||
    ((spec?.id === 'home_team_to_win_to_nil' || spec?.id === 'away_team_to_win_to_nil') && selLower === 'no') ||
    ((spec?.id === 'home_team_to_score_both_halves' || spec?.id === 'away_team_to_score_both_halves') && selLower === 'no') ||
    (/win to nil:\s*no|clean sheet:\s*no/i.test(selLower)) ||
    (spec?.id === '2nd_half_away_team_over_under' || /2h\s+.*\s+under\s+1\.5/i.test(selLower));

  const isCorePlayableMarket = new Set([
    '1x2',
    'over_under',
    'gg_ng',
    'double_chance_and_over_under_1_5',
    'double_chance_and_over_under_2_5',
    'double_chance_and_over_under_3_5',
    'double_chance_and_gg',
    '1x2_and_over_under_1_5',
    '1x2_and_over_under_2_5',
    '1x2_and_gg_ng',
    'over_under_and_gg_ng',
    'home_team_over_under',
    'away_team_over_under',
    'home_no_bet',
    'away_no_bet',
    '1st_half_double_chance',
    '1st_half_over_under',
    '2nd_half_double_chance',
    'multigoals',
    'goal_in_both_halves',
    'home_team_clean_sheet',
    'away_team_clean_sheet',
    'home_corner_range',
    'away_corner_range',
    'corners_over_under',
    'bookings_over_under',
    'match_cards',
  ]).has(String(spec?.id || ''));

  const infoSupportScore = Number(clamp(infoBase + depthBonus + alignmentDelta - penaltyDrag, 5, 99).toFixed(1));

  // 3. Outcome Cushion & Playability Score (0-100)
  // Rewards genuine playable football markets (Fair Odds ~1.16-1.90) with strong safety cushion,
  // while demoting 1.02-1.11 negative/excluded gimmicks and razor-thin exact scorelines.
  let cushionAdjust = 0;
  let cushionType = 'Balanced Single Outcome';
  if (isTrivialGimmickNegative) {
    cushionAdjust -= 26;
    cushionType = 'Low-Value Negative / Excluded Line';
  } else if (/\bunder\s*3\.5\b|\bover\s*1\.5\b|\b1x\b|\bx2\b|\baway no bet\b|\bhome no bet\b|\b1-3 goals\b|\b2-4 goals\b/i.test(selLower)) {
    cushionAdjust += 14;
    cushionType = 'Wide Multi-Outcome Safety Buffer';
  } else if (/\bover\s*0\.5\b|\bunder\s*2\.5\b|\b4\+\s*corners\b|\bover\s*7\.5\s*corners\b|\bunder\s*11\.5\s*corners\b|\bunder\s*5\.5\s*bookings\b|\b1h\b.*\bover\s*1\.5\s*corners\b/i.test(selLower)) {
    cushionAdjust += 10;
    cushionType = 'Solid Threshold Buffer';
  } else if (/correct score|half time\/full time|^\d\/\d\s*\(|exact\s+\d+\s+goals|odd|even|winning margin|both halves over 1\.5/i.test(selLower)) {
    cushionAdjust -= 22;
    cushionType = 'Fragile / High-Variance Exact Market';
  } else if (probPct < 60) {
    cushionAdjust -= 10;
    cushionType = 'Thin Margin Line';
  }

  if (isCorePlayableMarket && probPct >= 70 && probPct <= 88) {
    cushionAdjust += 8;
  } else if (!isTrivialGimmickNegative && probPct > 91) {
    cushionAdjust -= 8; // Avoid ultra-short 1.04-1.09 odds crowding out 1.18-1.45 value markets
  }

  const cushionScore = Number(clamp(probPct * 0.86 + cushionAdjust, 5, 99).toFixed(1));

  // 4. Archive Calibration Weighting from real settled WON/LOST history
  const archiveCal = getArchiveMarketCalibrationAdjustment({
    market: spec?.name || '',
    category: spec?.categoryName || '',
    selection: sel,
  });
  if (archiveCal.reason) {
    alignmentReasons.push(archiveCal.reason);
  }

  // 5. Composite Easiest Outcome Rank Score (caps raw probability pull above 87% so core value lines compete cleanly)
  const effectiveProbContribution = Math.min(probPct, 87) + Math.max(0, probPct - 87) * 0.25;
  const playabilityBonus = isCorePlayableMarket ? 3.5 : isTrivialGimmickNegative ? -12 : 0;
  const easiestOutcomeScore = Number(
    clamp(
      effectiveProbContribution * 0.44 +
        infoSupportScore * 0.30 +
        cushionScore * 0.26 +
        playabilityBonus +
        archiveCal.scoreAdjustment,
      1,
      99,
    ).toFixed(1),
  );

  if (alignmentReasons.length === 0) {
    alignmentReasons.push(
      option?.rationale || `Derived from Stage 1 matrix (xG ${quant.lambdaHome ?? 1.4}-${quant.lambdaAway ?? 1.15}).`,
    );
  }

  return {
    marketId: spec.id,
    marketName: spec.name,
    categoryId: spec.categoryId,
    categoryName: spec.categoryName,
    statDomain: spec.statDomain || 'goals',
    requiredStat: spec.requiredStat || 'goals_and_xg_history',
    availabilityStatus: 'eligible',
    selection: sel,
    probability: probPct,
    fairOdds: Number(option?.fairOdds || (100 / Math.max(2, probPct)).toFixed(2)),
    infoSupportScore,
    cushionScore,
    cushionType,
    easiestOutcomeScore,
    alignmentDelta,
    archiveCalibration: archiveCal,
    alignmentReasons,
    rationale: option?.rationale || '',
  };
}

/**
 * Stage 2: Scores all markets in `marketCatalog` against Stage 1 `matchScript`,
 * surfaces the highest-evidence easiest outcomes, and enforces the strict
 * Incomplete-Check Honesty Rule plus the >= 76 predictability gate.
 *
 * @param {Record<string, any>} stage1Result
 * @param {Array<Record<string, any>> | { markets?: Array<Record<string, any>> }} [marketCatalog]
 * @param {{ minCertainty?: number, topLimit?: number }} [options]
 */
export function stage2RankMarkets(stage1Result, marketCatalog = ALL_MARKETS, options = {}) {
  const startedAt = Date.now();
  const minCertainty = Number.isFinite(Number(options?.minCertainty)) ? Number(options.minCertainty) : 76;
  const rawLocked = normalizeTargetMarketInput(
    options?.lockedMarket ?? options?.targetMarket ?? null,
  );
  const lockedSpec = rawLocked ? getMarketByIdOrName(rawLocked) : null;
  const lockedMarket = lockedSpec ? lockedSpec.name : null;
  const marketMode = lockedMarket ? 'LOCKED_TARGET' : 'AUTO';

  const catalogList = Array.isArray(marketCatalog)
    ? marketCatalog
    : Array.isArray(marketCatalog?.markets)
      ? marketCatalog.markets
      : ALL_MARKETS;

  const hName = stage1Result?.homeTeam || 'Home';
  const aName = stage1Result?.awayTeam || 'Away';
  const quant = stage1Result?.quantitative || {};
  const checkStatus = stage1Result?.checkStatus || {
    isCompleteCheck: false,
    missingSources: ['stage1_context'],
    sources: {},
  };
  const isCompleteCheck = Boolean(checkStatus.isCompleteCheck);
  const language = stage1Result?.language || 'en-ZM';

  const hStats = stage1Result?.historical?.homeStats || null;
  const aStats = stage1Result?.historical?.awayStats || null;
  const cornerPool = stage1Result?.historical?.cornerPool || [];
  const cardPool = stage1Result?.historical?.cardPool || [];
  const sotPool =
    stage1Result?.historical?.sotPool ||
    [...(hStats?.sotSamples || []), ...(aStats?.sotSamples || [])];
  const shotsTotalPool =
    stage1Result?.historical?.shotsTotalPool ||
    [...(hStats?.shotsTotalSamples || []), ...(aStats?.shotsTotalSamples || [])];
  const foulsPool =
    stage1Result?.historical?.foulsPool ||
    [...(hStats?.foulSamples || []), ...(aStats?.foulSamples || [])];
  const offsidesPool =
    stage1Result?.historical?.offsidesPool ||
    [...(hStats?.offsideSamples || []), ...(aStats?.offsideSamples || [])];
  const lambdaHome = Number(quant.lambdaHome ?? 1.4);
  const lambdaAway = Number(quant.lambdaAway ?? 1.15);

  const statAvailabilityAudit =
    stage1Result?.statAvailabilityAudit ||
    auditFixtureStatAvailability({
      homeTeam: hName,
      awayTeam: aName,
      hStats,
      aStats,
      cornerPool,
      cardPool,
      sotPool,
      shotsTotalPool,
      foulsPool,
      offsidesPool,
      matchContext: stage1Result?.matchContext || null,
    });

  const categoryStatsMap = new Map(
    MARKET_CATEGORIES.map((cat) => [
      cat.id,
      {
        categoryId: cat.id,
        categoryName: cat.name,
        categoryShortName: cat.shortName,
        totalMarkets: 0,
        eligibleCount: 0,
        lowSampleCount: 0,
        missingStatDataCount: 0,
        blockedDomains: new Set(),
        topEligibleMarket: null,
      },
    ]),
  );

  const scoredCandidates = [];
  const unavailableMarkets = [];
  const catalogBreakdown = [];
  let eligibleCount = 0;
  let lowSampleCount = 0;
  let missingStatDataCount = 0;

  for (const spec of catalogList) {
    if (!categoryStatsMap.has(spec.categoryId)) {
      categoryStatsMap.set(spec.categoryId, {
        categoryId: spec.categoryId,
        categoryName: spec.categoryName || spec.categoryId,
        categoryShortName: spec.categoryShortName || spec.categoryId,
        totalMarkets: 0,
        eligibleCount: 0,
        lowSampleCount: 0,
        missingStatDataCount: 0,
        blockedDomains: new Set(),
        topEligibleMarket: null,
      });
    }
    const catBucket = categoryStatsMap.get(spec.categoryId);
    catBucket.totalMarkets += 1;

    const evalRes = evaluateCatalogMarket({
      market: spec,
      homeTeam: hName,
      awayTeam: aName,
      lambdaHome,
      lambdaAway,
      hStats,
      aStats,
      cornerPool,
      cardPool,
      sotPool,
      matchContext: stage1Result?.matchContext || null,
      statAudit: statAvailabilityAudit,
    });

    const foundCount = Number(evalRes.foundCount ?? 0);
    const requiredCount = Number(evalRes.requiredCount ?? spec.minSampleRequired ?? 1);
    const meetsStatSamples = foundCount >= requiredCount;

    if (!evalRes.predictable || !meetsStatSamples || !Array.isArray(evalRes.options) || evalRes.options.length === 0) {
      const avStatus =
        evalRes.availabilityStatus === 'low_sample_count'
          ? 'low_sample_count'
          : !meetsStatSamples && foundCount > 0
            ? 'low_sample_count'
            : 'missing_stat_data';
      if (avStatus === 'low_sample_count') {
        lowSampleCount += 1;
        catBucket.lowSampleCount += 1;
      } else {
        missingStatDataCount += 1;
        catBucket.missingStatDataCount += 1;
      }
      catBucket.blockedDomains.add(evalRes.statDomain || spec.statDomain || 'unknown');

      const blockedEntry = {
        marketId: spec.id,
        marketName: spec.name,
        categoryId: spec.categoryId,
        categoryName: spec.categoryName,
        statDomain: evalRes.statDomain || spec.statDomain,
        requiredStat: evalRes.requiredStat || spec.requiredStat,
        availabilityStatus: avStatus,
        foundCount,
        requiredCount,
        predictable: false,
        badge: '⛔ NOT PREDICTABLE',
        selection: null,
        probability: null,
        easiestOutcomeScore: null,
      };
      unavailableMarkets.push({
        ...blockedEntry,
        reason: evalRes.reason || `⛔ NOT PREDICTABLE — Missing verified telemetry for ${spec.name}.`,
      });
      catalogBreakdown.push(blockedEntry);
      continue;
    }

    eligibleCount += 1;
    catBucket.eligibleCount += 1;

    // Score each option of this eligible market and pick the best aligned option for the market
    const scoredOptions = evalRes.options
      .map((opt) => scoreMarketCandidate(spec, opt, stage1Result))
      .sort((a, b) => b.easiestOutcomeScore - a.easiestOutcomeScore);

    const bestForMarket = scoredOptions[0];
    if (bestForMarket) {
      bestForMarket.foundCount = Number(evalRes.foundCount ?? 8);
      bestForMarket.requiredCount = Number(evalRes.requiredCount ?? 8);
      scoredCandidates.push(bestForMarket);

      if (
        !catBucket.topEligibleMarket ||
        bestForMarket.easiestOutcomeScore > catBucket.topEligibleMarket.easiestOutcomeScore
      ) {
        catBucket.topEligibleMarket = {
          marketId: bestForMarket.marketId,
          marketName: bestForMarket.marketName,
          selection: bestForMarket.selection,
          probability: bestForMarket.probability,
          easiestOutcomeScore: bestForMarket.easiestOutcomeScore,
        };
      }
    }

    catalogBreakdown.push({
      marketId: spec.id,
      marketName: spec.name,
      categoryId: spec.categoryId,
      categoryName: spec.categoryName,
      statDomain: evalRes.statDomain || spec.statDomain,
      requiredStat: evalRes.requiredStat || spec.requiredStat,
      availabilityStatus: 'eligible',
      foundCount: Number(evalRes.foundCount ?? 8),
      requiredCount: Number(evalRes.requiredCount ?? 8),
      predictable: true,
      badge: 'PREDICTABLE',
      selection: bestForMarket?.selection || null,
      probability: bestForMarket?.probability ?? null,
      easiestOutcomeScore: bestForMarket?.easiestOutcomeScore ?? null,
    });
  }

  // Rank candidates across all evaluated eligible catalog markets
  scoredCandidates.sort((a, b) => {
    if (b.easiestOutcomeScore !== a.easiestOutcomeScore) {
      return b.easiestOutcomeScore - a.easiestOutcomeScore;
    }
    return b.probability - a.probability;
  });

  const categoryCoverage = [...categoryStatsMap.values()].map((cat) => ({
    categoryId: cat.categoryId,
    categoryName: cat.categoryName,
    categoryShortName: cat.categoryShortName,
    totalMarkets: cat.totalMarkets,
    eligibleCount: cat.eligibleCount,
    lowSampleCount: cat.lowSampleCount,
    missingStatDataCount: cat.missingStatDataCount,
    blockedDomains: [...cat.blockedDomains],
    topEligibleMarket: cat.topEligibleMarket,
  }));

  const unavailableDomainsSummary = statAvailabilityAudit.summaryList
    .filter((d) => d.status !== 'eligible' && d.marketsAffected > 0)
    .map((d) => ({
      statDomain: d.statDomain,
      label: d.label,
      requiredStat: d.requiredStat,
      status: d.status,
      foundCount: d.foundCount,
      requiredCount: d.requiredCount,
      marketsAffected: d.marketsAffected,
      note: d.note,
    }));

  const availabilityCounts = {
    total: catalogList.length,
    eligible: eligibleCount,
    low_sample_count: lowSampleCount,
    missing_stat_data: missingStatDataCount,
  };

  if (isCompleteCheck) {
    logger.info(
      `Stage 2 full-catalog scan for ${hName} vs ${aName}: ${catalogList.length} markets across ${categoryCoverage.length} categories`,
      `eligible=${eligibleCount}, low_sample_count=${lowSampleCount}, missing_stat_data=${missingStatDataCount}`,
    );
  }

  // Only eligible candidates meeting >= 68% prob and >= 65 infoSupport can qualify as predictable picks
  const stage1Certainty = Number(quant.calibratedCertainty ?? quant.certaintyScore ?? 0);
  const hasMinSample = Boolean(quant.hasMinimumSample);
  const overallQuantPass = hasMinSample && stage1Certainty >= minCertainty;

  const qualifiedCandidates = scoredCandidates.filter(
    (c) =>
      overallQuantPass &&
      c.probability >= 68 &&
      c.infoSupportScore >= 65 &&
      c.easiestOutcomeScore >= minCertainty,
  );

  const bestRawCandidate = scoredCandidates[0] || null;
  const bestQualified = qualifiedCandidates[0] || null;

  const toSingleOutcome = (cand) => {
    if (!cand) return null;
    return {
      market: cand.marketName,
      marketId: cand.marketId,
      categoryId: cand.categoryId,
      categoryName: cand.categoryName,
      statDomain: cand.statDomain,
      requiredStat: cand.requiredStat,
      availabilityStatus: cand.availabilityStatus || 'eligible',
      foundCount: cand.foundCount,
      requiredCount: cand.requiredCount,
      selection: cand.selection,
      confidence: cand.probability,
      calibratedCertainty: stage1Certainty,
      fairOdds: cand.fairOdds,
      infoSupportScore: cand.infoSupportScore,
      cushionScore: cand.cushionScore,
      cushionType: cand.cushionType,
      easiestOutcomeScore: cand.easiestOutcomeScore,
      archiveCalibration: cand.archiveCalibration || null,
      reasoning: Array.isArray(cand.alignmentReasons) ? cand.alignmentReasons.join(' | ') : cand.rationale || '',
    };
  };

  // Build diverse multi-category scanned market list (covering eligible categories + flagship markets)
  const buildDiverseEvaluatedMarkets = () => {
    const perCategoryCount = new Map();
    const selected = [];
    const seenIds = new Set();

    if (bestQualified) {
      selected.push(bestQualified);
      seenIds.add(bestQualified.marketId);
      perCategoryCount.set(bestQualified.categoryId, 1);
    }

    // Ensure key flagship markets appear if evaluated & predictable
    const priorityIds = [
      '1x2',
      'over_under',
      'gg_ng',
      'double_chance_and_over_under_1_5',
      'double_chance_and_over_under_3_5',
      'home_team_over_under',
      'away_team_over_under',
      '1st_half_double_chance',
      '1st_half_over_under',
      'multigoals',
      'home_corner_range',
      'corners_over_under',
      'bookings_over_under',
      'bookings_handicap',
      'shots_on_target_over_under',
    ];
    for (const pid of priorityIds) {
      if (seenIds.has(pid)) continue;
      const hit = scoredCandidates.find((c) => c.marketId === pid);
      if (hit) {
        selected.push(hit);
        seenIds.add(pid);
        perCategoryCount.set(hit.categoryId, (perCategoryCount.get(hit.categoryId) || 0) + 1);
      }
    }

    for (const cand of scoredCandidates) {
      if (selected.length >= 30) break;
      if (seenIds.has(cand.marketId)) continue;
      const catCount = perCategoryCount.get(cand.categoryId) || 0;
      if (catCount >= 8) continue;
      selected.push(cand);
      seenIds.add(cand.marketId);
      perCategoryCount.set(cand.categoryId, catCount + 1);
    }

    return selected;
  };

  const evaluatedMarkets = isCompleteCheck ? buildDiverseEvaluatedMarkets() : [];

  // STRICT INCOMPLETE-CHECK HONESTY GATE:
  // Never finalize a singleOutcome/easiestOutcome as settled truth if isCompleteCheck === false!
  if (!isCompleteCheck) {
    const incompleteNotice = formatIncompleteCheckMessage({
      homeTeam: hName,
      awayTeam: aName,
      checkStatus,
      stage2: null,
      language,
    });

    logger.predict(
      `${hName} vs ${aName}`,
      'HELD (Stage 1 Checks Incomplete)',
      `${stage1Certainty}%`,
      'INCOMPLETE_CHECK',
    );

    return {
      ok: true,
      isFinalized: false,
      marketMode,
      lockedMarket,
      verdictStatus: 'INCOMPLETE_CHECK',
      verdictBadge: '⏳ INCOMPLETE CHECK — DO NOT TREAT AS FINAL',
      incompleteNotice,
      selectedOutcome: null,
      singleOutcome: null,
      easiestOutcome: null,
      evaluatedMarkets: [],
      evaluatedCatalogCount: catalogList.length,
      catalogTotalMarkets: catalogList.length,
      predictableCatalogMarkets: eligibleCount,
      eligibleCount,
      lowSampleCount,
      missingStatDataCount,
      notPredictableCount: unavailableMarkets.length,
      availabilityCounts,
      categoryCoverage,
      statAvailabilityAudit,
      unavailableDomainsSummary,
      catalogBreakdown,
      latencyMs: Date.now() - startedAt,
    };
  }

  // All 4 checks succeeded: now apply strict >= 76 certainty & sample gate
  if (!overallQuantPass || !bestQualified) {
    const skipReason = !hasMinSample
      ? `Insufficient historical match depth (${stage1Result?.historical?.homeMatches || 0} home / ${stage1Result?.historical?.awayMatches || 0} away).`
      : bestRawCandidate && bestRawCandidate.probability < 68
        ? `Top aligned market (${bestRawCandidate.marketName}: ${bestRawCandidate.probability}%) does not clear Apex 90 safety floor.`
        : `Calibrated certainty ${stage1Certainty}% is below the ${minCertainty}% Apex 90 threshold.`;

    logger.predict(`${hName} vs ${aName}`, 'Stage 2 Gate', `${stage1Certainty}%`, 'NOT PREDICTABLE');

    return {
      ok: true,
      isFinalized: true,
      marketMode,
      lockedMarket,
      verdictStatus: 'NOT_PREDICTABLE',
      verdictBadge: '⛔ NOT PREDICTABLE',
      skipReason,
      incompleteNotice: null,
      selectedOutcome: null,
      singleOutcome: null,
      easiestOutcome: null,
      evaluatedMarkets,
      evaluatedCatalogCount: catalogList.length,
      catalogTotalMarkets: catalogList.length,
      predictableCatalogMarkets: eligibleCount,
      eligibleCount,
      lowSampleCount,
      missingStatDataCount,
      notPredictableCount: unavailableMarkets.length,
      availabilityCounts,
      categoryCoverage,
      statAvailabilityAudit,
      unavailableDomainsSummary,
      catalogBreakdown,
      latencyMs: Date.now() - startedAt,
    };
  }

  const singleOutcome = toSingleOutcome(bestQualified);

  logger.predict(
    `${hName} vs ${aName}`,
    `${singleOutcome.market}: ${singleOutcome.selection}`,
    `${singleOutcome.confidence}% (score=${singleOutcome.easiestOutcomeScore})`,
    'PREDICTABLE',
  );

  return {
    ok: true,
    isFinalized: true,
    marketMode,
    lockedMarket,
    verdictStatus: 'FINALIZED_PREDICTABLE',
    verdictBadge: '✅ PREDICTABLE',
    skipReason: null,
    incompleteNotice: null,
    selectedOutcome: singleOutcome,
    singleOutcome,
    easiestOutcome: singleOutcome,
    evaluatedMarkets,
    evaluatedCatalogCount: catalogList.length,
    catalogTotalMarkets: catalogList.length,
    predictableCatalogMarkets: eligibleCount,
    eligibleCount,
    lowSampleCount,
    missingStatDataCount,
    notPredictableCount: unavailableMarkets.length,
    availabilityCounts,
    categoryCoverage,
    statAvailabilityAudit,
    unavailableDomainsSummary,
    catalogBreakdown,
    latencyMs: Date.now() - startedAt,
  };
}
