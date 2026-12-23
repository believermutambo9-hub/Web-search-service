import { describe, expect, it } from "vitest";
import { APEX90_DEFAULT_RULES } from "./apex90Rules.config.ts";
import { assembleSlip, type CandidateFixture } from "./assembleSlip.ts";

const NOW = new Date("2026-12-21T12:00:00.000Z");

function makeFixture(overrides: Partial<CandidateFixture>): CandidateFixture {
  return {
    canonicalMatchId: "m-default",
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    competition: "Premier League",
    kickoffUtc: "2026-12-21T18:00:00.000Z",
    status: "NS",
    marketKey: "1X2",
    selectionKey: "HOME",
    referenceOdds: 1.85,
    certaintyPct: 82,
    weightedScore: 8.8,
    lastUpdatedUtc: "2026-12-21T11:50:00.000Z",
    ...overrides,
  };
}

function assertDiagnosticsReconciled(
  d: ReturnType<typeof assembleSlip>["diagnostics"]
) {
  expect(d.discoveredTotal).toBe(
    d.upcomingEligible + d.excludedLiveOrFt + d.quarantined
  );
}

describe("assembleSlip", () => {
  it("returns FULL when enough STRICT legs exist in the initial window", () => {
    const candidates: CandidateFixture[] = [
      makeFixture({ canonicalMatchId: "m1", homeTeam: "Team A", certaintyPct: 90, weightedScore: 9.2 }),
      makeFixture({ canonicalMatchId: "m2", homeTeam: "Team B", certaintyPct: 85, weightedScore: 8.9 }),
      makeFixture({ canonicalMatchId: "m3", homeTeam: "Team C", certaintyPct: 81, weightedScore: 8.4 }),
      makeFixture({ canonicalMatchId: "m4", homeTeam: "Team D", certaintyPct: 79, weightedScore: 8.1 }),
      makeFixture({ canonicalMatchId: "m5", homeTeam: "Team E", certaintyPct: 77, weightedScore: 8.0 }),
      makeFixture({ canonicalMatchId: "m6", homeTeam: "Team F", status: "FT", certaintyPct: 95, weightedScore: 9.9 }),
      makeFixture({ canonicalMatchId: "m7", homeTeam: "Team G", referenceOdds: null }),
    ];

    const strictGroundRules = {
      ...APEX90_DEFAULT_RULES,
      windowing: {
        ...APEX90_DEFAULT_RULES.windowing,
        predictAllLeagues: false,
      },
    };

    const res = assembleSlip(candidates, { requestedLegs: 5, rules: strictGroundRules, nowUtc: NOW });

    expect(res.coverageStatus).toBe("FULL");
    expect(res.generatedLegs).toBe(5);
    expect(res.requestedLegs).toBe(5);
    expect(res.shortfallReason).toBeNull();
    expect(res.windowHoursUsed).toBe(24);
    expect(res.requestedWindowHours).toBe(24);
    expect(res.windowAutoWidened).toBe(false);
    expect(res.windowStepsTried).toEqual([24]);
    expect(res.windowNotice).toBeNull();
    expect(res.legs.every((l) => l.tier === "STRICT")).toBe(true);
    expect(res.diagnostics).toEqual({
      discoveredTotal: 7,
      upcomingEligible: 5,
      excludedLiveOrFt: 1,
      excludedByGate: 0,
      quarantined: 1,
    });
    assertDiagnosticsReconciled(res.diagnostics);
  });

  it("widens window and returns PARTIAL with optional FALLBACK legs when strict pool is thin", () => {
    const candidates: CandidateFixture[] = [
      makeFixture({ canonicalMatchId: "m1", homeTeam: "Live FC", status: "LIVE" }),
      makeFixture({ canonicalMatchId: "m2", homeTeam: "Bad Odds FC", referenceOdds: 0.5 }),
      makeFixture({ canonicalMatchId: "m3", homeTeam: "Fallback FC", certaintyPct: 68, weightedScore: 6.5 }),
      makeFixture({
        canonicalMatchId: "m4",
        homeTeam: "Strict 48h FC",
        kickoffUtc: "2026-12-22T20:00:00.000Z",
        certaintyPct: 80,
        weightedScore: 8.5,
      }),
    ];

    const rules = {
      ...APEX90_DEFAULT_RULES,
      gates: {
        ...APEX90_DEFAULT_RULES.gates,
        allowFallbackTier: true,
        allowPartialSlips: true,
      },
      windowing: {
        ...APEX90_DEFAULT_RULES.windowing,
        predictAllLeagues: false,
      },
    };

    const res = assembleSlip(candidates, { requestedLegs: 5, rules, nowUtc: NOW });

    expect(res.coverageStatus).toBe("PARTIAL");
    expect(res.generatedLegs).toBe(2);
    expect(res.windowHoursUsed).toBe(168);
    expect(res.requestedWindowHours).toBe(24);
    expect(res.windowAutoWidened).toBe(true);
    expect(res.windowStepsTried).toEqual([24, 48, 72, 168]);
    expect(res.windowNotice).toContain("24h to 168h");
    expect(res.shortfallReason).toContain("Generated 2 of 5 legs");
    expect(res.legs[0].tier).toBe("STRICT");
    expect(res.legs[1].tier).toBe("FALLBACK");
    expect(res.diagnostics.excludedLiveOrFt).toBe(1);
    expect(res.diagnostics.quarantined).toBe(1);
    assertDiagnosticsReconciled(res.diagnostics);
  });

  it("returns EMPTY when no fixtures pass grounding or gates (predictAllLeagues off)", () => {
    const candidates: CandidateFixture[] = [
      makeFixture({ canonicalMatchId: "m1", status: "FT" }),
      makeFixture({ canonicalMatchId: "m2", status: "LIVE" }),
      makeFixture({ canonicalMatchId: "m3", certaintyPct: 50, weightedScore: 4.0 }),
      makeFixture({ canonicalMatchId: "m4", referenceOdds: null }),
    ];

    const rules = {
      ...APEX90_DEFAULT_RULES,
      windowing: {
        ...APEX90_DEFAULT_RULES.windowing,
        predictAllLeagues: false,
      },
    };

    const res = assembleSlip(candidates, { requestedLegs: 5, rules, nowUtc: NOW });

    expect(res.coverageStatus).toBe("EMPTY");
    expect(res.generatedLegs).toBe(0);
    expect(res.legs).toHaveLength(0);
    expect(res.diagnostics).toEqual({
      discoveredTotal: 4,
      upcomingEligible: 1,
      excludedLiveOrFt: 2,
      excludedByGate: 1,
      quarantined: 1,
    });
    assertDiagnosticsReconciled(res.diagnostics);
  });

  it("computes transparent BASELINE legs with lowData=true when predictAllLeagues is enabled", () => {
    const candidates: CandidateFixture[] = [
      makeFixture({ canonicalMatchId: "s1", homeTeam: "Strict FC", certaintyPct: 80, weightedScore: 8.5 }),
      makeFixture({ canonicalMatchId: "f1", homeTeam: "Fallback FC", certaintyPct: 68, weightedScore: 6.5 }),
      makeFixture({
        canonicalMatchId: "b1",
        homeTeam: "Odds Baseline FC",
        referenceOdds: 1.6,
        certaintyPct: null,
        weightedScore: null,
      }),
      makeFixture({
        canonicalMatchId: "b2",
        homeTeam: "Neutral Prior FC",
        referenceOdds: null,
        certaintyPct: null,
        weightedScore: null,
      }),
      makeFixture({
        canonicalMatchId: "stale-1",
        homeTeam: "Stale FC",
        lastUpdatedUtc: "2026-12-21T09:00:00.000Z", // 180m old > 60m max
      }),
    ];

    const rules = {
      ...APEX90_DEFAULT_RULES,
      gates: {
        ...APEX90_DEFAULT_RULES.gates,
        allowFallbackTier: true,
      },
    };

    const res = assembleSlip(candidates, { requestedLegs: 5, rules, nowUtc: NOW });

    expect(res.coverageStatus).toBe("PARTIAL");
    expect(res.generatedLegs).toBe(4);
    expect(res.legs.map((l) => l.canonicalMatchId)).toEqual(["s1", "f1", "b1", "b2"]);
    expect(res.legs[0].tier).toBe("STRICT");
    expect(res.legs[0].lowData).toBe(false);
    expect(res.legs[1].tier).toBe("FALLBACK");
    expect(res.legs[1].lowData).toBe(false);
    expect(res.legs[2].tier).toBe("BASELINE");
    expect(res.legs[2].lowData).toBe(true);
    expect(res.legs[2].certaintyPct).toBe(62.5);
    expect(res.legs[2].weightedScore).toBe(4.0);
    expect(res.legs[2].referenceOdds).toBe(1.6);
    expect(res.legs[3].tier).toBe("BASELINE");
    expect(res.legs[3].lowData).toBe(true);
    expect(res.legs[3].certaintyPct).toBe(50);
    expect(res.legs[3].weightedScore).toBe(4.0);
    expect(res.legs[3].referenceOdds).toBe(1.01);
    expect(res.diagnostics.quarantined).toBe(1);
    assertDiagnosticsReconciled(res.diagnostics);
  });

  it("quarantines stale fixtures older than maxStaleMinutes", () => {
    const candidates: CandidateFixture[] = [
      makeFixture({
        canonicalMatchId: "stale-1",
        lastUpdatedUtc: "2026-12-21T09:00:00.000Z", // 180m old > 60m max
      }),
    ];

    const res = assembleSlip(candidates, { requestedLegs: 1, nowUtc: NOW });
    expect(res.coverageStatus).toBe("EMPTY");
    expect(res.abstainedCount).toBe(1);
    expect(res.diagnostics.quarantined).toBe(1);
    assertDiagnosticsReconciled(res.diagnostics);
  });
});
