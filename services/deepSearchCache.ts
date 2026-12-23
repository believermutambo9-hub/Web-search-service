import type { DatabaseSync } from "node:sqlite";
import type { CandidateFixture } from "./assembleSlip.ts";
import type { DeepSearchReport, SearchProviderAdapter } from "./deepSearchFixture.ts";
import { runDeepFixtureSearch } from "./deepSearchFixture.ts";

export interface DeepSearchCacheOptions {
  /** Cache TTL when kickoff is more than 2 hours away (minutes). */
  defaultTtlMinutes?: number;
  /** Shorter TTL as kickoff approaches (minutes). */
  nearKickoffTtlMinutes?: number;
  /** Window before kickoff treated as "near kickoff" (hours). */
  nearKickoffHours?: number;
  /** Hard timeout per fixture search in ms. */
  timeoutMs?: number;
}

export interface ScoredFixtureResult {
  fixture: CandidateFixture;
  report: DeepSearchReport;
  fromCache: boolean;
  evidenceWeight: number; // 0.0 to 1.0
}

const DEFAULT_CACHE_OPTS: Required<DeepSearchCacheOptions> = {
  defaultTtlMinutes: 90,
  nearKickoffTtlMinutes: 15,
  nearKickoffHours: 2,
  timeoutMs: 6000,
};

/**
 * Initializes the SQLite table for cached deep-search reports.
 * Uses Node's built-in `node:sqlite` DatabaseSync contract (compatible with SQLite schemas).
 */
export function ensureDeepSearchCacheTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deep_search_cache (
      canonical_match_id TEXT PRIMARY KEY,
      kickoff_utc TEXT NOT NULL,
      searched_at_utc TEXT NOT NULL,
      expires_at_utc TEXT NOT NULL,
      evidence_score REAL NOT NULL,
      report_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deep_search_expires
      ON deep_search_cache (expires_at_utc);
  `);
}

function computeTtlMinutes(
  kickoffUtc: string,
  nowMs: number,
  opts: Required<DeepSearchCacheOptions>
): number {
  const kickoffMs = Date.parse(kickoffUtc);
  if (!Number.isFinite(kickoffMs)) return opts.defaultTtlMinutes;
  const hoursToKickoff = (kickoffMs - nowMs) / 3_600_000;
  return hoursToKickoff <= opts.nearKickoffHours
    ? opts.nearKickoffTtlMinutes
    : opts.defaultTtlMinutes;
}

export function readCachedDeepSearchReport(
  db: DatabaseSync,
  canonicalMatchId: string,
  nowMs = Date.now()
): DeepSearchReport | null {
  const stmt = db.prepare(
    `SELECT report_json, expires_at_utc
     FROM deep_search_cache
     WHERE canonical_match_id = ?`
  );
  const row = stmt.get(canonicalMatchId) as
    | { report_json: string; expires_at_utc: string }
    | undefined;

  if (!row) return null;
  if (Date.parse(row.expires_at_utc) <= nowMs) return null;

  try {
    return JSON.parse(row.report_json) as DeepSearchReport;
  } catch {
    return null;
  }
}

export function writeCachedDeepSearchReport(
  db: DatabaseSync,
  report: DeepSearchReport,
  kickoffUtc: string,
  nowMs = Date.now(),
  opts: DeepSearchCacheOptions = {}
): void {
  const merged = { ...DEFAULT_CACHE_OPTS, ...opts };
  const ttlMinutes = computeTtlMinutes(kickoffUtc, nowMs, merged);
  const expiresAtUtc = new Date(nowMs + ttlMinutes * 60_000).toISOString();

  const stmt = db.prepare(`
    INSERT INTO deep_search_cache (
      canonical_match_id,
      kickoff_utc,
      searched_at_utc,
      expires_at_utc,
      evidence_score,
      report_json
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(canonical_match_id) DO UPDATE SET
      kickoff_utc = excluded.kickoff_utc,
      searched_at_utc = excluded.searched_at_utc,
      expires_at_utc = excluded.expires_at_utc,
      evidence_score = excluded.evidence_score,
      report_json = excluded.report_json
  `);

  stmt.run(
    report.canonicalMatchId,
    kickoffUtc,
    report.searchedAtUtc,
    expiresAtUtc,
    report.evidenceScore,
    JSON.stringify(report)
  );
}

/**
 * Fetches or reuses a cached DeepSearchReport for a fixture.
 */
export async function getDeepSearchReportCached(
  db: DatabaseSync,
  fixture: CandidateFixture,
  adapters: SearchProviderAdapter[],
  options: DeepSearchCacheOptions = {},
  nowMs = Date.now()
): Promise<{ report: DeepSearchReport; fromCache: boolean }> {
  const merged = { ...DEFAULT_CACHE_OPTS, ...options };
  const matchId =
    fixture.canonicalMatchId ??
    `${fixture.homeTeam}-${fixture.awayTeam}-${fixture.kickoffUtc}`;

  const cached = readCachedDeepSearchReport(db, matchId, nowMs);
  if (cached) {
    return { report: cached, fromCache: true };
  }

  const report = await runDeepFixtureSearch(
    {
      canonicalMatchId: matchId,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      competition: fixture.competition,
      kickoffUtc: fixture.kickoffUtc,
    },
    adapters,
    merged.timeoutMs
  );

  writeCachedDeepSearchReport(db, report, fixture.kickoffUtc, nowMs, merged);
  return { report, fromCache: false };
}

/**
 * Blends structured fixture metrics with DeepSearchReport evidence so
 * well-researched fixtures gain weight while thin small-league fixtures
 * stay in the pipeline as honest BASELINE candidates instead of aborting.
 */
export function applyEvidenceWeightedScoring(
  fixture: CandidateFixture,
  report: DeepSearchReport
): ScoredFixtureResult {
  const hasOdds =
    typeof fixture.referenceOdds === "number" &&
    Number.isFinite(fixture.referenceOdds) &&
    fixture.referenceOdds > 1;

  const hasBaseMetrics =
    typeof fixture.certaintyPct === "number" &&
    Number.isFinite(fixture.certaintyPct) &&
    typeof fixture.weightedScore === "number" &&
    Number.isFinite(fixture.weightedScore);

  // Normalize evidence (0..100) + signal depth into a 0..1 weight
  const signalBonus = Math.min(
    0.2,
    report.signals.injuryOrSuspensionMentions * 0.05 +
      report.signals.lineupNewsMentions * 0.05 +
      report.signals.formOrH2hMentions * 0.04
  );
  const evidenceWeight = Math.min(1, report.evidenceScore / 100 + signalBonus);

  const impliedCertainty = hasOdds
    ? Math.min(92, Math.max(15, (1 / (fixture.referenceOdds as number)) * 100))
    : 50;

  const baseCertainty = hasBaseMetrics
    ? (fixture.certaintyPct as number)
    : impliedCertainty;

  const baseWeighted = hasBaseMetrics ? (fixture.weightedScore as number) : 4.2;

  // Shift certainty slightly toward evidence-backed confidence (bounded to prevent overclaiming)
  const evidenceDelta = (evidenceWeight - 0.5) * 14;
  const certaintyPct = Number(
    Math.min(98, Math.max(5, baseCertainty + evidenceDelta)).toFixed(1)
  );

  // Blend model score with research depth
  const weightedScore = Number(
    Math.min(
      10,
      Math.max(0, baseWeighted * 0.75 + evidenceWeight * 10 * 0.25)
    ).toFixed(2)
  );

  const gaps = new Set(fixture.dataGaps ?? []);
  if (!hasBaseMetrics) gaps.add("missing_model_metrics");
  if (!hasOdds) gaps.add("missing_reference_odds");
  if (report.snippets.length === 0) gaps.add("no_web_snippets");

  // Preserve a fresher fixture timestamp so valid cached reports don't trigger false staleness quarantine
  const fixtureMs = fixture.lastUpdatedUtc ? Date.parse(fixture.lastUpdatedUtc) : NaN;
  const reportMs = Date.parse(report.searchedAtUtc);
  const lastUpdatedUtc =
    Number.isFinite(fixtureMs) && (!Number.isFinite(reportMs) || fixtureMs > reportMs)
      ? fixture.lastUpdatedUtc!
      : report.searchedAtUtc;

  const scoredFixture: CandidateFixture = {
    ...fixture,
    certaintyPct,
    weightedScore,
    lastUpdatedUtc,
    dataGaps: Array.from(gaps),
  };

  return {
    fixture: scoredFixture,
    report,
    fromCache: false,
    evidenceWeight: Number(evidenceWeight.toFixed(3)),
  };
}

/**
 * Batch helper: researches candidates with bounded concurrency, caches results,
 * and returns CandidateFixture[] ready for assembleSlip().
 */
export async function enrichCandidatesWithDeepSearch(
  db: DatabaseSync,
  candidates: CandidateFixture[],
  adapters: SearchProviderAdapter[],
  options: DeepSearchCacheOptions & { concurrency?: number; nowMs?: number } = {}
): Promise<ScoredFixtureResult[]> {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const nowMs = options.nowMs ?? Date.now();
  const results: ScoredFixtureResult[] = new Array(candidates.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const fixture = candidates[idx];
      const { report, fromCache } = await getDeepSearchReportCached(
        db,
        fixture,
        adapters,
        options,
        nowMs
      );
      const scored = applyEvidenceWeightedScoring(fixture, report);
      results[idx] = { ...scored, fromCache };
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker())
  );

  return results;
}
