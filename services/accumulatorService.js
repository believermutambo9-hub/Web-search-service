/**
 * Apex 90 Accumulator Builder Service (`services/accumulatorService.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Strictly gates EVERY accumulator leg through the full 4-Check Two-Stage Pipeline
 * (`runTwoStageAnalysis`: Historical >= 8, Web News, Football API, AI Reasoning,
 * and Stage 2 certainty >= 76%) with zero silent timeout bypasses.
 */

import { APEX90_BRAND, logger } from './logger.js';
import { runPacedBatch } from './providerPacer.js';
import { runTwoStageAnalysis } from './twoStageBrain.js';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';

/**
 * Builds an Apex 90 multi-leg accumulator slip from 2-6 fixtures.
 * Every leg must clear all 4 Stage 1 checks and the >= 76% Stage 2 threshold.
 * @param {{
 *   matches?: Array<{ home_team?: string; homeTeam?: string; away_team?: string; awayTeam?: string; league?: string; competition?: string }>,
 *   riskProfile?: string,
 *   title?: string,
 *   bypassCache?: boolean
 * }} [params]
 */
export async function buildAccumulatorSlip({
  matches = [],
  riskProfile = 'balanced',
  title,
  bypassCache = false,
} = {}) {
  const cleanMatches = Array.isArray(matches) ? matches : [];
  const profile = ['safe', 'balanced', 'high_value'].includes(String(riskProfile).trim())
    ? String(riskProfile).trim()
    : 'balanced';

  const slipTitle =
    typeof title === 'string' && title.trim()
      ? title.trim()
      : `${APEX90_BRAND.name} — Matchday Accumulator (${profile.toUpperCase()})`;

  if (cleanMatches.length === 0) {
    return {
      ok: false,
      brand: APEX90_BRAND.name,
      tagline: APEX90_BRAND.tagline,
      title: slipTitle,
      riskProfile: profile,
      provider: 'apex90_accumulator',
      cached: false,
      legs: [],
      blockedLegs: [],
      sources: [],
      llmContext: 'No matches were provided to build an Apex 90 accumulator slip.',
      limitations: ['Provide 2-6 fixtures with home_team and away_team.'],
    };
  }

  const settledBatch = await runPacedBatch(
    cleanMatches,
    async (m) => {
      const homeTeam = String(m?.home_team || m?.homeTeam || '').trim();
      const awayTeam = String(m?.away_team || m?.awayTeam || '').trim();
      const competition = String(m?.league || m?.competition || '').trim();
      if (!homeTeam || !awayTeam) return null;

      const analysis = await runTwoStageAnalysis(
        {
          homeTeam,
          awayTeam,
          competition,
        },
        {
          bypassCache: Boolean(bypassCache),
        },
      );

      return { homeTeam, awayTeam, competition, analysis };
    },
    { staggerMs: 220, label: 'accumulator' },
  );

  const validItems = settledBatch
    .filter((r) => r.status === 'fulfilled' && r.value)
    .map((r) => r.value);
  const anyCacheHit = validItems.some(
    (item) =>
      Boolean(item.analysis?.checkStatus?.sources?.webNews?.cacheHit) ||
      Boolean(item.analysis?.checkStatus?.sources?.footballApi?.cacheHit),
  );
  const combinedSources = [];
  const seenUrls = new Set();
  const legBlocks = [];
  const legs = [];
  const blockedLegs = [];
  const limitations = [];
  let idx = 1;

  for (const { homeTeam, awayTeam, competition, analysis } of validItems) {
    const resolvedHome = analysis?.homeTeam || homeTeam;
    const resolvedAway = analysis?.awayTeam || awayTeam;
    const resolvedComp = analysis?.competition || competition || 'Global Football';
    const isComplete = Boolean(analysis?.isCompleteCheck);
    const singleOutcome = isComplete ? analysis?.singleOutcome || null : null;
    const isPredictable = Boolean(isComplete && analysis?.predictable && singleOutcome);

    if (!isPredictable) {
      const reason = !isComplete
        ? (analysis?.diagnosticLines?.join(' | ') || analysis?.diagnosticReport || '4-Check verification incomplete')
        : (analysis?.stage2?.skipReason || 'Calibrated certainty below 76% Apex 90 threshold');

      blockedLegs.push({
        match: `${resolvedHome} vs ${resolvedAway}`,
        homeTeam: resolvedHome,
        awayTeam: resolvedAway,
        competition: resolvedComp,
        isCompleteCheck: isComplete,
        checkStatus: analysis?.checkStatus || null,
        verdictBadge: analysis?.verdictBadge || '⛔ PREDICTION BLOCKED',
        reason,
      });
      limitations.push(`${resolvedHome} vs ${resolvedAway}: ${reason}`);
      logger.predict(
        `${resolvedHome} vs ${resolvedAway}`,
        !isComplete ? 'BLOCKED (Incomplete 4-Check Barrier)' : 'NOT PREDICTABLE (<76% gate)',
        `${analysis?.stage1?.quantitative?.calibratedCertainty ?? 0}%`,
        !isComplete ? 'ACCUMULATOR_BLOCKED' : 'ACCUMULATOR_SKIP',
      );
      continue;
    }

    const stage1Sources = Array.isArray(analysis?.stage1?.sources) ? analysis.stage1.sources : [];
    const kickoffUtc = analysis?.stage1?.kickoffUtc || null;
    const keyDrivers = Array.isArray(analysis?.stage1?.matchScript?.keyDrivers)
      ? analysis.stage1.matchScript.keyDrivers
      : [];

    logger.predict(
      `${resolvedHome} vs ${resolvedAway}`,
      `${singleOutcome.market}: ${singleOutcome.selection}`,
      `${singleOutcome.confidence}%`,
      `ACCUMULATOR:${profile.toUpperCase()}`,
    );

    const legLines = [
      `Leg: ${resolvedHome} vs ${resolvedAway} (${resolvedComp})`,
      `Single Outcome (${profile}): [${singleOutcome.market}] ${singleOutcome.selection} (${singleOutcome.confidence}% · Fair ${singleOutcome.fairOdds})`,
      kickoffUtc ? `Kickoff (CAT / Africa/Lusaka): ${formatZambiaDateTimeCAT(kickoffUtc)} (${kickoffUtc})` : null,
      keyDrivers.length ? `Evidence: ${keyDrivers.slice(0, 2).join('; ')}` : null,
    ].filter(Boolean);

    for (const src of stage1Sources.slice(0, 3)) {
      if (!src?.url || seenUrls.has(src.url)) continue;
      seenUrls.add(src.url);
      combinedSources.push(src);
      legLines.push(`[${idx}] ${src.title}\nURL: ${src.url}\nContent: ${src.snippet || ''}`);
      idx += 1;
    }

    legs.push({
      match: `${resolvedHome} vs ${resolvedAway}`,
      homeTeam: resolvedHome,
      awayTeam: resolvedAway,
      competition: resolvedComp,
      kickoffUtc,
      isCompleteCheck: true,
      checkStatus: analysis.checkStatus,
      recommendedPick: {
        market: singleOutcome.market,
        selection: singleOutcome.selection,
        confidence: `${singleOutcome.confidence}%`,
        fairOdds: singleOutcome.fairOdds,
        reasoning: singleOutcome.reasoning,
      },
      singleOutcome,
      marketsScanned: APEX90_BRAND.markets,
    });

    legBlocks.push(legLines.join('\n'));
  }

  return {
    ok: legs.length > 0,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    title: slipTitle,
    riskProfile: profile,
    provider: 'apex90_two_stage_accumulator',
    cached: anyCacheHit,
    footballEnriched: true,
    deepSearchUsed: true,
    deepSearchReason: `${APEX90_BRAND.name} 4-check gated ${profile} accumulator (${legs.length} qualified, ${blockedLegs.length} blocked/skipped)`,
    legs,
    blockedLegs,
    sources: combinedSources,
    llmContext:
      legBlocks.length > 0
        ? [`${slipTitle} — ${APEX90_BRAND.tagline}`, ...legBlocks].join('\n\n---\n\n')
        : `⛔ Accumulator blocked — no legs passed all 4 verification checks and the 76% gate.\n${limitations.join('\n')}`,
    limitations,
  };
}
