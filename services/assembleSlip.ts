import {
  APEX90_DEFAULT_RULES,
  SlipGenerationResultSchema,
  type Apex90RulesConfig,
  type CanonicalMarketKey,
  type SlipGenerationResult,
  type UniversalSlipLeg,
} from "./apex90Rules.config.ts";

// ---------------------------------------------------------------------------
// Input shape coming out of feed / prediction pipeline
// ---------------------------------------------------------------------------
export interface CandidateFixture {
  canonicalMatchId?: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string; // ISO 8601 UTC
  status: string; // e.g. "NS", "SCHEDULED", "LIVE", "HT", "FT", "CANCELLED"
  marketKey: CanonicalMarketKey | string;
  selectionKey: string;
  line?: number;
  referenceOdds?: number | null;
  certaintyPct?: number | null;
  weightedScore?: number | null;
  lastUpdatedUtc?: string | null;
  dataGaps?: string[];
}

export interface AssembleSlipOptions {
  requestedLegs: number;
  rules?: Apex90RulesConfig;
  nowUtc?: Date;
}

const UPCOMING_STATUSES = new Set(["NS", "SCHEDULED", "UPCOMING", "PRE_MATCH"]);
const LIVE_OR_FINISHED_STATUSES = new Set([
  "LIVE",
  "1H",
  "2H",
  "HT",
  "ET",
  "PEN",
  "EXTRA_TIME",
  "PENALTIES",
  "FT",
  "AET",
  "FINISHED",
  "POSTPONED",
  "CANCELLED",
  "ABANDONED",
]);

function isValidIsoDate(value: string | null | undefined): value is string {
  if (!value) return false;
  const ts = Date.parse(value);
  return Number.isFinite(ts);
}

function passesGate(
  certaintyPct: number,
  weightedScore: number,
  minCertaintyPct: number,
  minWeightedScore: number
): boolean {
  return certaintyPct >= minCertaintyPct && weightedScore >= minWeightedScore;
}

/**
 * Evaluates candidate fixtures against Apex 90 rules:
 * - Reconciles diagnostics counts for every window step
 * - Widens the lookahead window automatically if strict legs fall short
 * - Returns FULL | PARTIAL | EMPTY instead of throwing on thin slates
 */
export function assembleSlip(
  candidates: CandidateFixture[],
  options: AssembleSlipOptions
): SlipGenerationResult {
  const rules = options.rules ?? APEX90_DEFAULT_RULES;
  const nowMs = (options.nowUtc ?? new Date()).getTime();
  const requestedLegs = Math.min(
    Math.max(1, Math.floor(options.requestedLegs)),
    rules.universalSlip.maxLegsPerSlip
  );

  // Build ordered window steps starting at defaultWindowHours
  const windowSteps = [
    ...new Set([
      rules.windowing.defaultWindowHours,
      ...rules.windowing.expansionStepsHours,
    ]),
  ].sort((a, b) => a - b);

  const initialWindowHours = windowSteps[0];
  const stepsTried: number[] = [];
  let bestResult: SlipGenerationResult | null = null;

  for (const windowHours of windowSteps) {
    stepsTried.push(windowHours);
    const windowEndMs = nowMs + windowHours * 3600 * 1000;

    let upcomingEligible = 0;
    let excludedLiveOrFt = 0;
    let quarantined = 0;
    let excludedByGate = 0;
    let abstainedCount = 0;

    const strictLegs: UniversalSlipLeg[] = [];
    const fallbackLegs: UniversalSlipLeg[] = [];
    const baselineLegs: UniversalSlipLeg[] = [];

    for (const fixture of candidates) {
      const statusUpper = String(fixture.status || "").trim().toUpperCase();

      // 1. Live / finished / cancelled filter
      if (LIVE_OR_FINISHED_STATUSES.has(statusUpper)) {
        excludedLiveOrFt += 1;
        continue;
      }

      // 2. Grounding & UTC timestamp checks
      if (!isValidIsoDate(fixture.kickoffUtc)) {
        quarantined += 1;
        abstainedCount += 1;
        continue;
      }

      const kickoffMs = Date.parse(fixture.kickoffUtc);

      if (kickoffMs < nowMs) {
        excludedLiveOrFt += 1;
        continue;
      }
      if (kickoffMs > windowEndMs) {
        continue;
      }

      if (
        rules.grounding.requireVerifiedStatus &&
        !UPCOMING_STATUSES.has(statusUpper)
      ) {
        quarantined += 1;
        abstainedCount += 1;
        continue;
      }

      const hasOdds =
        typeof fixture.referenceOdds === "number" &&
        Number.isFinite(fixture.referenceOdds) &&
        fixture.referenceOdds > 1;

      const hasMetrics =
        typeof fixture.certaintyPct === "number" &&
        Number.isFinite(fixture.certaintyPct) &&
        typeof fixture.weightedScore === "number" &&
        Number.isFinite(fixture.weightedScore);

      if (fixture.lastUpdatedUtc && isValidIsoDate(fixture.lastUpdatedUtc)) {
        const ageMinutes = (nowMs - Date.parse(fixture.lastUpdatedUtc)) / 60000;
        if (ageMinutes > rules.grounding.maxStaleMinutes) {
          quarantined += 1;
          abstainedCount += 1;
          continue;
        }
      }

      if (!rules.windowing.predictAllLeagues) {
        if (rules.grounding.requireValidOdds && !hasOdds) {
          quarantined += 1;
          abstainedCount += 1;
          continue;
        }
        if (!hasMetrics) {
          quarantined += 1;
          abstainedCount += 1;
          continue;
        }
      }

      // Passed all applicable grounding checks — eligible upcoming fixture
      upcomingEligible += 1;

      // If metrics are missing on a small league, compute a transparent baseline
      // using implied probability from odds (when available) or a neutral 50% prior.
      const effectiveCertainty = hasMetrics
        ? (fixture.certaintyPct as number)
        : hasOdds
          ? Math.min(95, Math.max(5, Number(((1 / (fixture.referenceOdds as number)) * 100).toFixed(1))))
          : 50;

      const effectiveWeighted = hasMetrics ? (fixture.weightedScore as number) : 4.0;
      const effectiveOdds = hasOdds ? (fixture.referenceOdds as number) : 1.01;

      const gapSet = new Set<string>(fixture.dataGaps ?? []);
      if (!hasOdds) gapSet.add("missing_odds");
      if (!hasMetrics) {
        gapSet.add("missing_metrics");
        gapSet.add(hasOdds ? "implied_odds_baseline" : "neutral_prior_50");
      }

      const baseLeg = {
        canonicalMatchId: fixture.canonicalMatchId,
        homeTeam: fixture.homeTeam,
        awayTeam: fixture.awayTeam,
        competition: fixture.competition,
        kickoffUtc: new Date(kickoffMs).toISOString(),
        marketKey: fixture.marketKey as UniversalSlipLeg["marketKey"],
        selectionKey: fixture.selectionKey,
        line: fixture.line,
        referenceOdds: effectiveOdds,
        certaintyPct: effectiveCertainty,
        weightedScore: effectiveWeighted,
        dataGaps: [...gapSet],
      };

      // 3. Tiered Gate Evaluation (STRICT -> FALLBACK -> BASELINE)
      const isLowData = !hasOdds || !hasMetrics;

      if (
        !isLowData &&
        passesGate(
          effectiveCertainty,
          effectiveWeighted,
          rules.gates.strict.minCertaintyPct,
          rules.gates.strict.minWeightedScore
        )
      ) {
        strictLegs.push({ ...baseLeg, tier: "STRICT", lowData: false });
      } else if (
        !isLowData &&
        rules.gates.allowFallbackTier &&
        passesGate(
          effectiveCertainty,
          effectiveWeighted,
          rules.gates.fallback.minCertaintyPct,
          rules.gates.fallback.minWeightedScore
        )
      ) {
        fallbackLegs.push({ ...baseLeg, tier: "FALLBACK", lowData: false });
      } else if (rules.windowing.predictAllLeagues && isLowData) {
        baselineLegs.push({ ...baseLeg, tier: "BASELINE", lowData: true });
      } else {
        excludedByGate += 1;
      }
    }

    // Sort highest certainty, then highest weighted score
    const byConfidence = (a: UniversalSlipLeg, b: UniversalSlipLeg) =>
      b.certaintyPct - a.certaintyPct || b.weightedScore - a.weightedScore;

    strictLegs.sort(byConfidence);
    fallbackLegs.sort(byConfidence);
    baselineLegs.sort(byConfidence);

    const selectedLegs = [
      ...strictLegs,
      ...(rules.gates.allowFallbackTier ? fallbackLegs : []),
      ...(rules.windowing.predictAllLeagues ? baselineLegs : []),
    ].slice(0, requestedLegs);

    const discoveredTotal = upcomingEligible + excludedLiveOrFt + quarantined;

    const coverageStatus: SlipGenerationResult["coverageStatus"] =
      selectedLegs.length === requestedLegs
        ? "FULL"
        : selectedLegs.length > 0 && rules.gates.allowPartialSlips
          ? "PARTIAL"
          : "EMPTY";

    const shortfallReason =
      coverageStatus === "FULL"
        ? null
        : `Generated ${selectedLegs.length} of ${requestedLegs} legs in ${windowHours}h window (${upcomingEligible} eligible upcoming, ${excludedByGate} excluded by gate, ${excludedLiveOrFt} live/finished, ${quarantined} quarantined).`;

    const windowAutoWidened = windowHours > initialWindowHours;
    const stepsLabel = `${stepsTried.join("h → ")}h`;
    const windowNotice = windowAutoWidened
      ? coverageStatus === "FULL"
        ? `Lookahead window automatically widened from ${initialWindowHours}h to ${windowHours}h (tried ${stepsLabel}) to fill all ${requestedLegs} qualifying legs.`
        : coverageStatus === "PARTIAL"
          ? `Lookahead window automatically widened from ${initialWindowHours}h to ${windowHours}h (tried ${stepsLabel}) because fewer than ${requestedLegs} qualifying fixtures were found in ${initialWindowHours}h — returning ${selectedLegs.length}/${requestedLegs} legs.`
          : `Lookahead window automatically widened from ${initialWindowHours}h to ${windowHours}h (tried ${stepsLabel}), but no fixtures passed grounding and gate rules.`
      : null;

    const candidateResult = SlipGenerationResultSchema.parse({
      coverageStatus,
      requestedLegs,
      generatedLegs: selectedLegs.length,
      shortfallReason,
      windowHoursUsed: windowHours,
      requestedWindowHours: initialWindowHours,
      windowAutoWidened,
      windowStepsTried: [...stepsTried],
      windowNotice,
      legs: selectedLegs,
      abstainedCount,
      diagnostics: {
        discoveredTotal,
        upcomingEligible,
        excludedLiveOrFt,
        excludedByGate,
        quarantined,
      },
    });

    bestResult = candidateResult;

    if (candidateResult.coverageStatus === "FULL") {
      return candidateResult;
    }
  }

  return bestResult!;
}
