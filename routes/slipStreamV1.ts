import type { DatabaseSync } from "node:sqlite";
import { Router, type Request, type Response } from "express";
import {
  APEX90_DEFAULT_RULES,
  type Apex90RulesConfig,
} from "../services/apex90Rules.config.ts";
import { assembleSlip, type CandidateFixture } from "../services/assembleSlip.ts";
import {
  applyEvidenceWeightedScoring,
  ensureDeepSearchCacheTable,
  getDeepSearchReportCached,
  readCachedDeepSearchReport,
} from "../services/deepSearchCache.ts";
import {
  createDefaultSearchAdapters,
  type SearchProviderAdapter,
} from "../services/deepSearchFixture.ts";
import { ensureMemoryReady, getDb } from "../services/memoryService.js";

export interface StreamFixtureProvider {
  getCandidateFixtures(options: {
    maxWindowHours: number;
    leagueIds?: string[];
  }): Promise<CandidateFixture[]>;
}

export interface SlipStreamRouterOptions {
  getSqliteDb?: () => DatabaseSync | null;
  adapters?: SearchProviderAdapter[];
  timeoutMs?: number;
  maxFixturesToSearch?: number;
  allowedOrigins?: string[];
}

const DEFAULT_MAX_STREAM_FIXTURES = 12;

const DEFAULT_ALLOWED_ORIGINS = [
  "https://apex90.app",
  "http://localhost:5173",
  "http://localhost:3000",
];

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed.includes("MY_APP_URL")) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildAllowedOrigins(extraOrigins?: string[]): Set<string> {
  const allowlist = new Set<string>();
  const candidates = [
    ...DEFAULT_ALLOWED_ORIGINS,
    process.env.APP_URL,
    ...(extraOrigins ?? []),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeOrigin(candidate);
    if (normalized) allowlist.add(normalized);
  }
  return allowlist;
}

function isSameOriginRequest(req: Request, normalizedOrigin: string): boolean {
  const forwardedHost = String(req.headers["x-forwarded-host"] ?? "")
    .split(",")[0]
    .trim();
  const host = (forwardedHost || String(req.headers.host ?? "")).trim().toLowerCase();
  if (!host) return false;
  try {
    const originUrl = new URL(normalizedOrigin);
    if (originUrl.host.toLowerCase() !== host) return false;
    const rawProto = String(req.headers["x-forwarded-proto"] ?? req.protocol ?? "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    const expectedProto = rawProto ? `${rawProto}:` : "";
    if (expectedProto && originUrl.protocol.toLowerCase() !== expectedProto) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function appendVaryOrigin(res: Response): void {
  const current = res.getHeader("Vary");
  if (!current) {
    res.setHeader("Vary", "Origin");
    return;
  }
  const existing = String(current)
    .split(",")
    .map((part) => part.trim().toLowerCase());
  if (!existing.includes("origin")) {
    res.setHeader("Vary", `${String(current)}, Origin`);
  }
}

function createStreamCorsMiddleware(allowedOrigins: Set<string>) {
  return (req: Request, res: Response, next: () => void): void => {
    const rawOrigin =
      typeof req.headers.origin === "string" ? req.headers.origin : undefined;

    if (!rawOrigin) {
      res.setHeader("Access-Control-Expose-Headers", "X-Apex-Cache");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    appendVaryOrigin(res);
    const normalizedOrigin = normalizeOrigin(rawOrigin);

    if (normalizedOrigin && allowedOrigins.has(normalizedOrigin)) {
      res.setHeader("Access-Control-Allow-Origin", normalizedOrigin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Expose-Headers", "X-Apex-Cache");
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Max-Age", "600");
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    if (normalizedOrigin && isSameOriginRequest(req, normalizedOrigin)) {
      res.setHeader("Access-Control-Expose-Headers", "X-Apex-Cache");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
      return;
    }

    // Disallowed cross-origin request: never emit Access-Control-Allow-Origin
    if (req.method === "OPTIONS") {
      res.status(403).end();
      return;
    }
    res.status(403).json({
      ok: false,
      error: "Origin not allowed by CORS policy.",
    });
  };
}

function sendSseEvent(
  res: Response,
  event: "stage" | "sentence" | "result" | "error" | "done",
  payload: unknown
): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function getFixtureMatchId(fixture: CandidateFixture): string {
  return (
    fixture.canonicalMatchId ??
    `${fixture.homeTeam}-${fixture.awayTeam}-${fixture.kickoffUtc}`
  );
}

function sanitizeLeagueIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .map((item) => String(item || "").trim())
    .filter((item) => item.length > 0 && item.length <= 80)
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function createSlipStreamRouter(
  fixtures: StreamFixtureProvider,
  options: SlipStreamRouterOptions = {}
): Router {
  const router = Router();
  const allowedOrigins = buildAllowedOrigins(options.allowedOrigins);
  const streamCors = createStreamCorsMiddleware(allowedOrigins);
  const resolveSqliteDb =
    options.getSqliteDb ??
    (() => {
      try {
        ensureMemoryReady();
        return getDb() as unknown as DatabaseSync | null;
      } catch {
        return null;
      }
    });
  const defaultAdapters = options.adapters ?? createDefaultSearchAdapters();

  // OPTIONS preflight for /api/v1/slips/stream
  router.options("/stream", streamCors);

  // POST /api/v1/slips/stream
  router.post("/stream", streamCors, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      requestedLegs?: unknown;
      leagueIds?: unknown;
      allowFallbackTier?: unknown;
      predictAllLeagues?: unknown;
    };

    const parsedLegsNum = Number(body.requestedLegs ?? 5);
    const requestedLegs = Number.isFinite(parsedLegsNum)
      ? Math.min(40, Math.max(1, Math.floor(parsedLegsNum)))
      : 5;
    const allowFallbackTier = body.allowFallbackTier !== false;
    const predictAllLeagues = body.predictAllLeagues !== false;
    const leagueIds = sanitizeLeagueIds(body.leagueIds);

    const rules: Apex90RulesConfig = {
      ...APEX90_DEFAULT_RULES,
      gates: {
        ...APEX90_DEFAULT_RULES.gates,
        allowFallbackTier,
        allowPartialSlips: true,
      },
      windowing: {
        ...APEX90_DEFAULT_RULES.windowing,
        includeAllTrackedLeaguesOnThinSlate: true,
        predictAllLeagues,
      },
    };

    // Standard SSE headers (set X-Apex-Cache once candidates are checked)
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    // Track disconnect on res.close (not req.close, which fires after POST JSON body finishes in Node 22)
    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    });

    const keepalive = setInterval(() => {
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        res.write(": keepalive\n\n");
      }
    }, 10_000);
    keepalive.unref?.();

    try {
      const maxWindowHours = Math.max(
        rules.windowing.defaultWindowHours,
        ...rules.windowing.expansionStepsHours
      );

      // 1. Fetch candidate fixtures BEFORE flushing headers so X-Apex-Cache is accurate
      const candidates = await fixtures.getCandidateFixtures({
        maxWindowHours,
        leagueIds: predictAllLeagues ? undefined : leagueIds,
      });

      if (clientDisconnected) return;

      const cap = Math.max(
        1,
        Math.min(40, options.maxFixturesToSearch ?? DEFAULT_MAX_STREAM_FIXTURES)
      );
      const toEnrich = candidates.slice(0, cap);
      const remainder = candidates.slice(cap);

      const sqliteDb = resolveSqliteDb();
      let cacheReady = false;
      if (sqliteDb) {
        try {
          ensureDeepSearchCacheTable(sqliteDb);
          cacheReady = true;
        } catch {
          cacheReady = false;
        }
      }

      const nowMs = Date.now();
      let preCachedCount = 0;
      if (cacheReady && sqliteDb) {
        for (const fixture of toEnrich) {
          if (readCachedDeepSearchReport(sqliteDb, getFixtureMatchId(fixture), nowMs)) {
            preCachedCount += 1;
          }
        }
      }

      const allCached = toEnrich.length > 0 && preCachedCount === toEnrich.length;
      const cacheHeaderValue: "hit" | "partial" | "miss" = allCached
        ? "hit"
        : preCachedCount > 0
          ? "partial"
          : "miss";

      res.setHeader("X-Apex-Cache", cacheHeaderValue);
      res.flushHeaders?.();

      sendSseEvent(res, "stage", {
        label: allCached
          ? "Loaded from deep-search cache..."
          : "Discovering upcoming fixtures...",
        fromCache: allCached,
      });

      sendSseEvent(res, "sentence", {
        text:
          candidates.length > toEnrich.length
            ? `Found ${candidates.length} candidate matches (checking top ${toEnrich.length}: ${preCachedCount} cached, ${toEnrich.length - preCachedCount} live web).`
            : `Found ${candidates.length} candidate matches (${preCachedCount} cached, ${toEnrich.length - preCachedCount} live web).`,
        fromCache: allCached,
      });

      const scoredCandidates: CandidateFixture[] = [];
      let cacheHits = 0;
      let cacheMisses = 0;

      const defaultTtlMinutes = Math.min(
        90,
        Math.max(15, rules.grounding.maxStaleMinutes - 5)
      );
      const timeoutMs = Math.max(1000, Math.min(12_000, options.timeoutMs ?? 6000));

      // 2. Process candidates and emit per-fixture fromCache metadata
      if (cacheReady && sqliteDb && defaultAdapters.length > 0) {
        for (let i = 0; i < toEnrich.length; i += 1) {
          if (clientDisconnected) return;
          const fixture = toEnrich[i];

          try {
            const { report, fromCache } = await getDeepSearchReportCached(
              sqliteDb,
              fixture,
              defaultAdapters,
              { timeoutMs, defaultTtlMinutes },
              nowMs
            );

            if (fromCache) cacheHits += 1;
            else cacheMisses += 1;

            const scored = applyEvidenceWeightedScoring(fixture, report);
            scoredCandidates.push(scored.fixture);

            sendSseEvent(res, "sentence", {
              text: `Checked ${fixture.homeTeam} vs ${fixture.awayTeam} (${
                fromCache ? "cached" : "live web"
              }, ${report.snippets.length} sources, evidence ${report.evidenceScore}/100).`,
              fromCache,
            });
          } catch {
            cacheMisses += 1;
            scoredCandidates.push(fixture);
            sendSseEvent(res, "sentence", {
              text: `Skipped web enrichment for ${fixture.homeTeam} vs ${fixture.awayTeam} and retained verified fixture data.`,
              fromCache: false,
            });
          }
        }
      } else {
        scoredCandidates.push(...toEnrich);
        if (toEnrich.length > 0) {
          sendSseEvent(res, "sentence", {
            text: "Local research cache unavailable; assembling slip from verified fixture feeds.",
            fromCache: false,
          });
        }
      }

      if (remainder.length > 0) {
        scoredCandidates.push(...remainder);
      }

      if (clientDisconnected) return;

      const streamFromCache = cacheMisses === 0 && cacheHits > 0;

      sendSseEvent(res, "stage", {
        label: "Assembling & reconciling slip...",
        fromCache: streamFromCache,
      });

      const slip = assembleSlip(scoredCandidates, {
        requestedLegs,
        rules,
        nowUtc: new Date(),
      });

      sendSseEvent(res, "sentence", {
        text: `Built a ${slip.coverageStatus} ${slip.generatedLegs}/${slip.requestedLegs} slip inside the ${slip.windowHoursUsed}h window.`,
        fromCache: streamFromCache,
      });

      sendSseEvent(res, "result", {
        ...slip,
        fromCache: streamFromCache,
        cacheStats: {
          hits: cacheHits,
          misses: cacheMisses,
          header: cacheHeaderValue,
        },
      });

      sendSseEvent(res, "done", { ok: true, fromCache: streamFromCache });
    } catch (err: unknown) {
      if (!res.headersSent) {
        res.setHeader("X-Apex-Cache", "miss");
        res.flushHeaders?.();
      }
      const message =
        err instanceof Error ? err.message : "Deep-search stream failed";
      sendSseEvent(res, "error", { message: message.slice(0, 240) });
    } finally {
      clearInterval(keepalive);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return router;
}
