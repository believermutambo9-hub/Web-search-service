import { z } from "zod";

// ---------------------------------------------------------------------------
// 1. Canonical Market & Slip Leg Schema (Vendor-Agnostic)
// ---------------------------------------------------------------------------
export const CanonicalMarketKeySchema = z.enum([
  "1X2",
  "DOUBLE_CHANCE",
  "BTTS",
  "OU_0.5",
  "OU_1.5",
  "OU_2.5",
  "OU_3.5",
  "DNB",
  "HT_FT",
]);

export type CanonicalMarketKey = z.infer<typeof CanonicalMarketKeySchema>;

export const UniversalSlipLegSchema = z.object({
  canonicalMatchId: z.string().min(1).optional(),
  homeTeam: z.string().min(1),
  awayTeam: z.string().min(1),
  competition: z.string().min(1),
  kickoffUtc: z.string().datetime({ offset: true }), // ISO 8601 UTC
  marketKey: CanonicalMarketKeySchema,
  selectionKey: z.string().min(1), // e.g. HOME, DRAW, AWAY, OVER, UNDER, YES, NO
  line: z.number().finite().optional(),
  referenceOdds: z.number().finite().gt(1),
  certaintyPct: z.number().min(0).max(100),
  weightedScore: z.number().min(0).max(10),
  tier: z.enum(["STRICT", "FALLBACK", "BASELINE"]),
  lowData: z.boolean().default(false),
  dataGaps: z.array(z.string()).default([]),
});

export type UniversalSlipLeg = z.infer<typeof UniversalSlipLegSchema>;

// ---------------------------------------------------------------------------
// 2. Reconciled Diagnostics Schema
// ---------------------------------------------------------------------------
export const PipelineDiagnosticsSchema = z
  .object({
    discoveredTotal: z.number().int().nonnegative(),
    upcomingEligible: z.number().int().nonnegative(),
    excludedLiveOrFt: z.number().int().nonnegative(),
    excludedByGate: z.number().int().nonnegative(),
    quarantined: z.number().int().nonnegative(),
  })
  .refine(
    (d) =>
      d.discoveredTotal ===
      d.upcomingEligible + d.excludedLiveOrFt + d.quarantined,
    {
      message:
        "Diagnostics mismatch: discoveredTotal must equal upcomingEligible + excludedLiveOrFt + quarantined",
    }
  );

export type PipelineDiagnostics = z.infer<typeof PipelineDiagnosticsSchema>;

// ---------------------------------------------------------------------------
// 3. Pipeline Output Contract Schema
// ---------------------------------------------------------------------------
export const SlipGenerationResultSchema = z.object({
  coverageStatus: z.enum(["FULL", "PARTIAL", "EMPTY"]),
  requestedLegs: z.number().int().positive(),
  generatedLegs: z.number().int().nonnegative(),
  shortfallReason: z.string().nullable(),
  windowHoursUsed: z.number().int().positive(),
  requestedWindowHours: z.number().int().positive().optional(),
  windowAutoWidened: z.boolean().default(false),
  windowStepsTried: z.array(z.number().int().positive()).default([]),
  windowNotice: z.string().nullable().default(null),
  legs: z.array(UniversalSlipLegSchema),
  abstainedCount: z.number().int().nonnegative().default(0),
  diagnostics: PipelineDiagnosticsSchema,
});

export type SlipGenerationResult = z.infer<typeof SlipGenerationResultSchema>;

// ---------------------------------------------------------------------------
// 4. Ruleset Configuration Schema & Default Baseline
// ---------------------------------------------------------------------------
export const GateThresholdSchema = z.object({
  minCertaintyPct: z.number().min(0).max(100),
  minWeightedScore: z.number().min(0).max(10),
});

export const Apex90RulesConfigSchema = z.object({
  version: z.string().min(1),
  grounding: z.object({
    requireUtcTimestamp: z.literal(true),
    requireValidOdds: z.boolean(),
    requireVerifiedStatus: z.boolean(),
    maxStaleMinutes: z.number().int().positive(),
    abstainOnMissingInputs: z.literal(true),
  }),
  gates: z.object({
    strict: GateThresholdSchema,
    fallback: GateThresholdSchema,
    allowPartialSlips: z.boolean(),
    allowFallbackTier: z.boolean(),
  }),
  windowing: z.object({
    defaultWindowHours: z.number().int().positive(),
    expansionStepsHours: z.array(z.number().int().positive()).nonempty(),
    includeAllTrackedLeaguesOnThinSlate: z.literal(true),
    predictAllLeagues: z.boolean().default(true),
  }),
  universalSlip: z.object({
    maxLegsPerSlip: z.number().int().positive().max(40),
    adapterResolutionOptional: z.literal(true),
    codeTtlHours: z.number().int().positive().max(168),
  }),
  persistence: z.object({
    separateRawMessagesFromMemory: z.literal(true),
    stripUiInstructionsFromPrompt: z.literal(true),
  }),
});

export type Apex90RulesConfig = z.infer<typeof Apex90RulesConfigSchema>;

// Fresh-start baseline configuration
export const APEX90_DEFAULT_RULES: Apex90RulesConfig =
  Apex90RulesConfigSchema.parse({
    version: "1.0.0",
    grounding: {
      requireUtcTimestamp: true,
      requireValidOdds: true,
      requireVerifiedStatus: true,
      maxStaleMinutes: 60,
      abstainOnMissingInputs: true,
    },
    gates: {
      strict: {
        minCertaintyPct: 76,
        minWeightedScore: 8,
      },
      fallback: {
        minCertaintyPct: 65,
        minWeightedScore: 6,
      },
      allowPartialSlips: true,
      allowFallbackTier: false,
    },
    windowing: {
      defaultWindowHours: 24,
      expansionStepsHours: [24, 48, 72, 168],
      includeAllTrackedLeaguesOnThinSlate: true,
      predictAllLeagues: true,
    },
    universalSlip: {
      maxLegsPerSlip: 20,
      adapterResolutionOptional: true,
      codeTtlHours: 48,
    },
    persistence: {
      separateRawMessagesFromMemory: true,
      stripUiInstructionsFromPrompt: true,
    },
  });
