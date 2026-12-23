import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { APEX90_DEFAULT_RULES } from "./apex90Rules.config.ts";
import { assembleSlip, type CandidateFixture } from "./assembleSlip.ts";
import {
  applyEvidenceWeightedScoring,
  enrichCandidatesWithDeepSearch,
  ensureDeepSearchCacheTable,
  getDeepSearchReportCached,
  readCachedDeepSearchReport,
  writeCachedDeepSearchReport,
} from "./deepSearchCache.ts";
import {
  runDeepFixtureSearch,
  type DeepSearchReport,
  type SearchProviderAdapter,
} from "./deepSearchFixture.ts";

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeFixture(overrides: Partial<CandidateFixture> = {}): CandidateFixture {
  return {
    canonicalMatchId: "match-1",
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    competition: "Premier League",
    kickoffUtc: "2026-12-23T18:00:00.000Z", // 6 hours out
    status: "NS",
    marketKey: "1X2",
    selectionKey: "HOME",
    referenceOdds: 1.8,
    certaintyPct: 76,
    weightedScore: 8.1,
    lastUpdatedUtc: NOW_ISO,
    ...overrides,
  };
}

describe("runDeepFixtureSearch", () => {
  it("runs queries across adapters, deduplicates URLs, ignores failing providers, and scores signals", async () => {
    const adapterA: SearchProviderAdapter = {
      name: "brave",
      async search(query) {
        if (query.includes("team news")) {
          return [
            {
              provider: "brave",
              title: "Arsenal vs Chelsea team news: Saka doubtful with injury",
              url: "https://example.com/team-news",
              snippet: "Predicted XI shows rotation after key winger ruled out.",
            },
            {
              provider: "brave",
              title: "Duplicate URL",
              url: "https://example.com/TEAM-NEWS",
              snippet: "Should be deduplicated case-insensitively.",
            },
          ];
        }
        return [
          {
            provider: "brave",
            title: "Head to head stats and last 5 form",
            url: "https://example.com/h2h",
            snippet: "Arsenal unbeaten streak in heavy rain conditions.",
          },
        ];
      },
    };

    const failingAdapter: SearchProviderAdapter = {
      name: "ddg",
      async search() {
        throw new Error("Simulated timeout");
      },
    };

    const report = await runDeepFixtureSearch(
      {
        canonicalMatchId: "ars-che-2026",
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        competition: "Premier League",
        kickoffUtc: "2026-12-23T18:00:00.000Z",
      },
      [adapterA, failingAdapter],
      3000
    );

    expect(report.queriesRun).toHaveLength(3);
    expect(report.sourcesChecked).toBe(6);
    expect(report.snippets).toHaveLength(2);
    expect(report.signals.injuryOrSuspensionMentions).toBe(1);
    expect(report.signals.lineupNewsMentions).toBe(1);
    expect(report.signals.formOrH2hMentions).toBe(1);
    expect(report.signals.weatherOrVenueMentions).toBe(1);
    expect(report.evidenceScore).toBeGreaterThan(0);
    expect(report.evidenceScore).toBeLessThanOrEqual(100);
  });
});

describe("deepSearchCache & evidence scoring", () => {
  it("caches reports with shorter TTL near kickoff and expires stale entries", async () => {
    const db = new DatabaseSync(":memory:");
    ensureDeepSearchCacheTable(db);

    const report: DeepSearchReport = {
      canonicalMatchId: "m-far",
      queriesRun: ["q1"],
      sourcesChecked: 1,
      snippets: [],
      signals: {
        injuryOrSuspensionMentions: 0,
        lineupNewsMentions: 0,
        formOrH2hMentions: 0,
        weatherOrVenueMentions: 0,
      },
      evidenceScore: 42,
      searchedAtUtc: NOW_ISO,
    };

    // Far fixture (>2h away) -> 90m default TTL
    writeCachedDeepSearchReport(db, report, "2026-12-23T18:00:00.000Z", NOW_MS);
    expect(readCachedDeepSearchReport(db, "m-far", NOW_MS + 60 * 60_000)?.evidenceScore).toBe(42);
    expect(readCachedDeepSearchReport(db, "m-far", NOW_MS + 91 * 60_000)).toBeNull();

    // Near-kickoff fixture (<=2h away) -> 15m TTL
    const nearReport = { ...report, canonicalMatchId: "m-near" };
    writeCachedDeepSearchReport(db, nearReport, "2026-12-23T13:00:00.000Z", NOW_MS);
    expect(readCachedDeepSearchReport(db, "m-near", NOW_MS + 10 * 60_000)?.evidenceScore).toBe(42);
    expect(readCachedDeepSearchReport(db, "m-near", NOW_MS + 16 * 60_000)).toBeNull();

    db.close();
  });

  it("reuses cache on second call in getDeepSearchReportCached", async () => {
    const db = new DatabaseSync(":memory:");
    ensureDeepSearchCacheTable(db);

    const searchSpy = vi.fn(async () => [
      {
        provider: "google_news" as const,
        title: "Match preview with starting XI injury update",
        url: "https://news.example.com/1",
        snippet: "Key midfielder ruled out; last 5 unbeaten.",
      },
    ]);
    const adapter: SearchProviderAdapter = { name: "google_news", search: searchSpy };
    const fixture = makeFixture({ canonicalMatchId: "cache-hit-1" });

    const first = await getDeepSearchReportCached(db, fixture, [adapter], {}, NOW_MS);
    const second = await getDeepSearchReportCached(db, fixture, [adapter], {}, NOW_MS + 60_000);

    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(searchSpy).toHaveBeenCalledTimes(3); // 3 queries run once only
    db.close();
  });

  it("keeps thin small-league fixtures eligible with honest dataGaps and feeds assembleSlip", async () => {
    const db = new DatabaseSync(":memory:");
    ensureDeepSearchCacheTable(db);

    const richAdapter: SearchProviderAdapter = {
      name: "tavily",
      async search() {
        return [
          {
            provider: "tavily",
            title: "Team news injury lineup h2h preview",
            url: `https://example.com/${Math.random()}`,
            snippet: "Starting XI confirmed, striker injured, unbeaten streak last 5.",
          },
        ];
      },
    };

    const candidates: CandidateFixture[] = [
      makeFixture({
        canonicalMatchId: "strict-rich",
        homeTeam: "Liverpool",
        awayTeam: "Spurs",
        certaintyPct: 80,
        weightedScore: 8.6,
      }),
      makeFixture({
        canonicalMatchId: "thin-small-league",
        homeTeam: "Zesco United",
        awayTeam: "Nkana FC",
        competition: "Zambia Super League",
        referenceOdds: null,
        certaintyPct: null,
        weightedScore: null,
      }),
    ];

    const enriched = await enrichCandidatesWithDeepSearch(
      db,
      candidates,
      [richAdapter],
      { concurrency: 2, timeoutMs: 3000, nowMs: NOW_MS }
    );

    expect(enriched).toHaveLength(2);
    expect(enriched[1].fixture.dataGaps).toContain("missing_model_metrics");
    expect(enriched[1].fixture.dataGaps).toContain("missing_reference_odds");
    expect(enriched[1].fixture.certaintyPct).toBeGreaterThanOrEqual(5);
    expect(enriched[1].fixture.certaintyPct).toBeLessThanOrEqual(98);

    const scoredDirect = applyEvidenceWeightedScoring(candidates[1], {
      canonicalMatchId: "thin-small-league",
      queriesRun: [],
      sourcesChecked: 0,
      snippets: [],
      signals: {
        injuryOrSuspensionMentions: 0,
        lineupNewsMentions: 0,
        formOrH2hMentions: 0,
        weatherOrVenueMentions: 0,
      },
      evidenceScore: 0,
      searchedAtUtc: NOW_ISO,
    });
    expect(scoredDirect.fixture.dataGaps).toContain("no_web_snippets");

    const slip = assembleSlip(
      enriched.map((e) => e.fixture),
      { requestedLegs: 2, rules: APEX90_DEFAULT_RULES, nowUtc: new Date(NOW_ISO) }
    );
    expect(slip.coverageStatus).toBe("FULL");
    expect(slip.diagnostics.discoveredTotal).toBe(
      slip.diagnostics.upcomingEligible +
        slip.diagnostics.excludedLiveOrFt +
        slip.diagnostics.quarantined
    );

    db.close();
  });
});
