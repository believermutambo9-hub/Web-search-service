import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import {
  APEX90_DEFAULT_RULES,
  Apex90RulesConfigSchema,
  type Apex90RulesConfig,
  type CanonicalMarketKey,
} from "../services/apex90Rules.config.ts";
import { assembleSlip, type CandidateFixture } from "../services/assembleSlip.ts";
import { generateHighConfidenceSlip } from "../services/slipBuilderService.js";
import {
  inferCanonicalMarketKeyClient,
  inferCanonicalSelectionKeyClient,
} from "../src/lib/slipConvert.ts";

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function generateBookingCode(length = 7): string {
  const bytes = crypto.randomBytes(length);
  let code = "";
  for (let i = 0; i < length; i++) {
    code += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return code;
}

export interface FixtureProvider {
  getCandidateFixtures(options: {
    maxWindowHours: number;
    leagueIds?: string[];
  }): Promise<CandidateFixture[]>;
  getLastDiagnostics?(): Record<string, unknown> | null;
}

interface RuleOverrides {
  allowFallbackTier?: boolean;
  allowPartialSlips?: boolean;
  predictAllLeagues?: boolean;
  defaultWindowHours?: number;
  expansionStepsHours?: number[];
  minCertaintyPct?: number;
  minWeightedScore?: number;
}

function buildEffectiveRules(overrides?: RuleOverrides): Apex90RulesConfig {
  if (!overrides) return APEX90_DEFAULT_RULES;

  const merged = {
    ...APEX90_DEFAULT_RULES,
    gates: {
      ...APEX90_DEFAULT_RULES.gates,
      allowFallbackTier:
        typeof overrides.allowFallbackTier === "boolean"
          ? overrides.allowFallbackTier
          : APEX90_DEFAULT_RULES.gates.allowFallbackTier,
      allowPartialSlips:
        typeof overrides.allowPartialSlips === "boolean"
          ? overrides.allowPartialSlips
          : APEX90_DEFAULT_RULES.gates.allowPartialSlips,
      strict: {
        ...APEX90_DEFAULT_RULES.gates.strict,
        minCertaintyPct:
          typeof overrides.minCertaintyPct === "number"
            ? overrides.minCertaintyPct
            : APEX90_DEFAULT_RULES.gates.strict.minCertaintyPct,
        minWeightedScore:
          typeof overrides.minWeightedScore === "number"
            ? overrides.minWeightedScore
            : APEX90_DEFAULT_RULES.gates.strict.minWeightedScore,
      },
    },
    windowing: {
      ...APEX90_DEFAULT_RULES.windowing,
      predictAllLeagues:
        typeof overrides.predictAllLeagues === "boolean"
          ? overrides.predictAllLeagues
          : APEX90_DEFAULT_RULES.windowing.predictAllLeagues,
      defaultWindowHours:
        typeof overrides.defaultWindowHours === "number"
          ? overrides.defaultWindowHours
          : APEX90_DEFAULT_RULES.windowing.defaultWindowHours,
      expansionStepsHours:
        Array.isArray(overrides.expansionStepsHours) &&
        overrides.expansionStepsHours.length > 0
          ? overrides.expansionStepsHours
          : APEX90_DEFAULT_RULES.windowing.expansionStepsHours,
    },
  };

  return Apex90RulesConfigSchema.parse(merged);
}

function inferMarketLine(marketKey: CanonicalMarketKey): number | undefined {
  if (marketKey === "OU_0.5") return 0.5;
  if (marketKey === "OU_1.5") return 1.5;
  if (marketKey === "OU_2.5") return 2.5;
  if (marketKey === "OU_3.5") return 3.5;
  return undefined;
}

/**
 * Real FixtureProvider backed by Apex 90's verified upcoming scanner (`generateHighConfidenceSlip`).
 * Never fabricates fixtures, odds, or certainty scores.
 */
export function createApex90LiveFixtureProvider(): FixtureProvider {
  let lastDiagnostics: Record<string, unknown> | null = null;
  return {
    getLastDiagnostics() {
      return lastDiagnostics;
    },
    async getCandidateFixtures({ maxWindowHours, leagueIds }) {
      const clampedWindow = Math.min(168, Math.max(24, Math.round(maxWindowHours || 72)));
      const normalizedLeagues = Array.isArray(leagueIds)
        ? leagueIds.map((l) => String(l || "").trim()).filter(Boolean)
        : [];

      const slip = await generateHighConfidenceSlip({
        size: 40,
        leagues: normalizedLeagues,
        includeAllTrackedLeagues: normalizedLeagues.length === 0,
        windowHours: clampedWindow,
        autoWidenWindow: false,
        gateMode: "RELAXED",
        allowRelaxedFallback: true,
        bypassCache: false,
      });

      lastDiagnostics =
        slip?.diagnostics && typeof slip.diagnostics === "object"
          ? (slip.diagnostics as Record<string, unknown>)
          : null;

      const nowIso = new Date().toISOString();
      const candidates: CandidateFixture[] = [];

      const qualifiedLegs = Array.isArray(slip?.legs) ? slip.legs : [];
      for (const leg of qualifiedLegs) {
        const marketKey = inferCanonicalMarketKeyClient(
          String(leg.market || "")
        ) as CanonicalMarketKey;
        const selectionKey = inferCanonicalSelectionKeyClient(
          String(leg.selection || ""),
          String(leg.homeTeam || ""),
          String(leg.awayTeam || "")
        );
        const homeW = Number(leg.sampleDepth?.homeWeightedMatches ?? 0);
        const awayW = Number(leg.sampleDepth?.awayWeightedMatches ?? 0);
        const minWeighted = Math.min(homeW, awayW);
        const weightedScore = Math.min(10, Math.max(0, Number(minWeighted.toFixed(2))));

        candidates.push({
          canonicalMatchId: String(leg.matchId || "").trim() || undefined,
          homeTeam: String(leg.homeTeam || "").trim(),
          awayTeam: String(leg.awayTeam || "").trim(),
          competition: String(leg.competition || "Football").trim(),
          kickoffUtc: String(leg.kickoffUtc || ""),
          status: "NS",
          marketKey,
          selectionKey,
          line: inferMarketLine(marketKey),
          referenceOdds:
            typeof leg.fairOdds === "number" && Number.isFinite(leg.fairOdds)
              ? Number(leg.fairOdds.toFixed(4))
              : null,
          certaintyPct:
            typeof leg.certaintyScore === "number" && Number.isFinite(leg.certaintyScore)
              ? Number(leg.certaintyScore)
              : null,
          weightedScore,
          lastUpdatedUtc: nowIso,
          dataGaps: leg.below_threshold ? ["below_strict_threshold"] : [],
        });
      }

      const abstained = Array.isArray(slip?.abstained_legs) ? slip.abstained_legs : [];
      for (const ab of abstained) {
        candidates.push({
          homeTeam: String(ab.homeTeam || "").trim() || "Unknown Home",
          awayTeam: String(ab.awayTeam || "").trim() || "Unknown Away",
          competition: String(ab.competition || "Football").trim(),
          kickoffUtc: String(ab.kickoffUtc || ""),
          status: "NS",
          marketKey: "1X2",
          selectionKey: "HOME",
          referenceOdds: null,
          certaintyPct: null,
          weightedScore: null,
          lastUpdatedUtc: nowIso,
          dataGaps: Array.isArray(ab.data_gaps) ? ab.data_gaps : ["missing_verified_inputs"],
        });
      }

      return candidates;
    },
  };
}

export function createSlipGenerateRouter(
  db: Pool,
  fixtures: FixtureProvider
): Router {
  const router = Router();

  // POST /api/v1/slips/generate
  router.post("/generate", async (req: Request, res: Response) => {
    const {
      requestedLegs = 5,
      stakeAmount = null,
      leagueIds,
      ruleOverrides,
      persistCode = true,
    } = (req.body ?? {}) as {
      requestedLegs?: number;
      stakeAmount?: number | null;
      leagueIds?: string[];
      ruleOverrides?: RuleOverrides;
      persistCode?: boolean;
    };

    const parsedLegs = Number(requestedLegs);
    if (!Number.isInteger(parsedLegs) || parsedLegs < 1 || parsedLegs > 40) {
      return res
        .status(400)
        .json({ error: "requestedLegs must be between 1 and 40" });
    }

    let rules: Apex90RulesConfig;
    try {
      rules = buildEffectiveRules(ruleOverrides);
    } catch {
      return res.status(400).json({ error: "Invalid ruleOverrides payload" });
    }

    const maxWindowHours = Math.max(
      rules.windowing.defaultWindowHours,
      ...rules.windowing.expansionStepsHours
    );

    let candidates: CandidateFixture[];
    try {
      candidates = await fixtures.getCandidateFixtures({
        maxWindowHours,
        leagueIds: Array.isArray(leagueIds) ? leagueIds : undefined,
      });
    } catch (err) {
      console.error("Failed to load candidate fixtures:", err);
      return res.status(502).json({ error: "Upstream fixture feed error" });
    }

    const slip = assembleSlip(candidates, {
      requestedLegs: parsedLegs,
      rules,
      nowUtc: new Date(),
    });

    const baselineOdds =
      slip.legs.length > 0
        ? Number(
            slip.legs.reduce((acc, leg) => acc * leg.referenceOdds, 1).toFixed(4)
          )
        : 1;

    const slipType = slip.legs.length <= 1 ? "SINGLE" : "MULTIPLE";
    const safeStake =
      typeof stakeAmount === "number" &&
      Number.isFinite(stakeAmount) &&
      stakeAmount >= 0
        ? stakeAmount
        : null;

    const upstreamDiagnostics = fixtures.getLastDiagnostics?.() ?? null;

    if (!persistCode || slip.legs.length === 0) {
      return res.status(200).json({
        bookingCode: null,
        shareText: null,
        slipType,
        baselineOdds,
        stakeAmount: safeStake,
        upstreamDiagnostics,
        ...slip,
      });
    }

    const expiresAtUtc = new Date(
      Date.now() + rules.universalSlip.codeTtlHours * 3600 * 1000
    ).toISOString();

    for (let attempt = 0; attempt < 6; attempt++) {
      const code = generateBookingCode(7);
      try {
        const insertRes = await db.query(
          `INSERT INTO universal_booking_codes (
             code,
             legs_json,
             slip_type,
             baseline_odds,
             stake_amount,
             expires_at_utc
           )
           VALUES ($1, $2::jsonb, $3, $4, $5, $6::timestamptz)
           RETURNING code, created_at_utc, expires_at_utc`,
          [
            code,
            JSON.stringify(slip.legs),
            slipType,
            baselineOdds,
            safeStake,
            expiresAtUtc,
          ]
        );

        const row = insertRes.rows[0];
        return res.status(201).json({
          bookingCode: row.code,
          shareText: `APEX90 CODE: ${row.code}`,
          slipType,
          baselineOdds,
          stakeAmount: safeStake,
          createdAtUtc: row.created_at_utc,
          expiresAtUtc: row.expires_at_utc,
          upstreamDiagnostics,
          ...slip,
        });
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === "23505") continue;
        console.error("Failed to save universal booking code:", err);
        return res
          .status(500)
          .json({ error: "Database error saving booking code" });
      }
    }

    return res
      .status(503)
      .json({ error: "Could not allocate unique booking code" });
  });

  return router;
}
