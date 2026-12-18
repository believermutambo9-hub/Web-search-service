import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  analyzeTeamStrengthsAndWeaknesses,
  clearFootballCaches,
  getFixturesAndLiveScores,
  getFootballFeedStatus,
  getLeagueStandings,
  getMatchPredictionContext,
} from './services/footballDataService.js';
import {
  FOOTBALL_ANALYST_SYSTEM_PROMPT,
  FOOTBALL_TOOL_DECLARATIONS,
} from './services/footballAnalystService.js';
import {
  clearSearchCache,
  getSearchServiceStatus,
  searchLiveNews,
} from './services/webSearchService.js';
import {
  deleteCortexisMemory,
  getCortexisStatus,
  listCortexisApprovals,
  listCortexisForecasts,
  listCortexisMemories,
  resolveCortexisApproval,
  resolveCortexisForecast,
  runCortexisAssistantTurn,
  runCortexisQuantitativeForecast,
  runCortexisTask,
  storeCortexisMemory,
} from './services/cortexisBridge.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  deleteSavedPredictionForUid,
  getOrCreateUser,
  listSavedPredictionsForUid,
  savePredictionForUser,
} from './src/db/users.ts';
import {
  getIngestionStats,
  listUpcomingMatches,
  runIncrementalIngestionSync,
} from './services/ingestionPipeline.ts';
import {
  getLedgerDashboardSummary,
  gradeFinishedPredictions,
  runCalibratedPrediction,
} from './services/calibratedBrainEngine.ts';
import { desc } from 'drizzle-orm';
import {
  db,
  extractPgErrorMessage,
  isTransientPgConnectionError,
  pool,
} from './src/db/index.ts';
import { matches } from './src/db/schema.ts';
import {
  closeMemoryDb,
  ensureMemoryReady,
  getLatestSlipsStatus,
  getMemoryStats,
  getResultsSummaryByDate,
  ingestHistoricalMatches,
} from './services/memoryService.js';
import {
  buildPredictionPayloadFromTwoStage,
  getBrainDiagnostics,
} from './services/apexBrain.js';
import {
  evaluateExtractedFixturesWithGate,
  runFourCheckHealthDiagnostics,
  runTwoStageAnalysis,
} from './services/twoStageBrain.js';
import {
  extractFixturesFromScreenshot,
  parseAndValidateMultipleScreenshots,
} from './services/screenshotExtractor.js';
import { syncEloRatingsAsync } from './services/eloRatingService.js';
import {
  getLiveMatchDetail,
  getLiveMatches,
  getLiveTrackerStatus,
  runLiveTrackerTick,
  runSettlementSweeperTick,
  startLiveTracker,
  stopLiveTracker,
  subscribeLiveUpdates,
} from './services/liveTrackerService.js';
import { resolveFinalOutcome } from './services/finalOutcomeEngine.js';
import memoryAgentRouter from './routes/memory.js';
import memoryImportRouter from './routes/memoryImportRoute.js';
import { createChatRouter } from './routes/chat.js';
import archiveRouter from './routes/archive.js';
import {
  buildVerifiedExportReports,
  saveScreenshotRunAndVerifiedPicks,
} from './services/predictionArchive.js';
import {
  startSettlementScheduler,
  stopSettlementScheduler,
} from './services/settlementScheduler.js';
import { APEX90_BRAND, logger } from './services/logger.js';
import { buildAccumulatorSlip } from './services/accumulatorService.js';
import { getCalibrationReport } from './services/calibrationService.js';
import { generateFastPredictionAsync } from './services/fastPredictionEngine.js';
import { getMarketCatalog, normalizeTargetMarketInput } from './services/marketCatalog.js';
import { generateHighConfidenceSlip } from './services/slipBuilderService.js';
import {
  getWorldwideBackfillStatus,
  runWorldwideBackfill,
  startWorldwideBackfillJob,
} from './services/worldwideBackfillService.js';
import {
  gradeResearchMemoryOutcome,
  listResearchMemorySummary,
  searchWebWithMemory,
} from './services/researchMemoryService.ts';
import {
  buildSmartMatchCorpus,
  runSemanticSmartMatch,
} from './services/semanticMatchService.ts';
import {
  DEFAULT_LOCALE,
  TIMEZONE,
  ZAMBIA_CURRENCY,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  getLusakaNowContext,
} from './services/zambiaTime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

function formatGeminiError(err: unknown) {
  const errorObj =
    err && typeof err === 'object' ? (err as { status?: unknown; code?: unknown; message?: unknown }) : null;
  const rawStatus =
    typeof errorObj?.status === 'number'
      ? errorObj.status
      : typeof errorObj?.code === 'number'
        ? errorObj.code
        : 500;
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof errorObj?.message === 'string'
        ? errorObj.message
        : 'Request failed.';
  const lowerMsg = rawMsg.toLowerCase();

  const inferredStatus =
    rawStatus === 503 ||
    lowerMsg.includes('unavailable') ||
    lowerMsg.includes('high demand') ||
    lowerMsg.includes('overloaded')
      ? 503
      : rawStatus === 429 || lowerMsg.includes('rate limit') || lowerMsg.includes('quota')
        ? 429
        : rawStatus;

  const userFacingError =
    inferredStatus === 400 || inferredStatus === 403 || rawMsg.includes('GEMINI_API_KEY')
      ? 'AI model configuration error. Verify GEMINI_API_KEY in Settings > Secrets.'
      : inferredStatus === 429
        ? 'AI model rate limit reached briefly (429). Please retry in a few seconds.'
        : inferredStatus === 503
          ? 'Upstream AI chat model is temporarily experiencing high demand (503). Match predictions still run via the 4-pillar engine—please retry.'
          : 'Unable to complete intelligence request. Please try again.';

  return {
    httpStatus: inferredStatus >= 400 && inferredStatus < 600 ? inferredStatus : 500,
    rawMsg,
    userFacingError,
  };
}

async function seedMemoryFromPostgres() {
  try {
    const current = getMemoryStats();
    if (Number(current.totalStoredMatches) > 0 || !process.env.SQL_HOST?.trim()) return;

    const maxAttempts = 3;
    let rows: Array<{
      matchId: string;
      competition: string;
      kickoffUtc: Date;
      homeName: string;
      awayName: string;
      homeGoals: number | null;
      awayGoals: number | null;
      htHomeGoals: number | null;
      htAwayGoals: number | null;
      statsJson: string;
    }> = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        rows = await db
          .select({
            matchId: matches.matchId,
            competition: matches.competition,
            kickoffUtc: matches.kickoffUtc,
            homeName: matches.homeName,
            awayName: matches.awayName,
            homeGoals: matches.homeGoals,
            awayGoals: matches.awayGoals,
            htHomeGoals: matches.htHomeGoals,
            htAwayGoals: matches.htAwayGoals,
            statsJson: matches.statsJson,
          })
          .from(matches)
          .orderBy(desc(matches.kickoffUtc))
          .limit(600);
        break;
      } catch (queryErr: unknown) {
        if (attempt < maxAttempts && isTransientPgConnectionError(queryErr)) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
          continue;
        }
        throw queryErr;
      }
    }

    if (!rows.length) return;

    const records = rows.map((row) => {
      let stats: Record<string, unknown> = {};
      try {
        stats = row.statsJson ? (JSON.parse(row.statsJson) as Record<string, unknown>) : {};
      } catch {
        stats = {};
      }
      const cornersHome = typeof stats.cornersHome === 'number' ? stats.cornersHome : null;
      const cornersAway = typeof stats.cornersAway === 'number' ? stats.cornersAway : null;
      const cardsHome = typeof stats.cardsHome === 'number' ? stats.cardsHome : null;
      const cardsAway = typeof stats.cardsAway === 'number' ? stats.cardsAway : null;

      return {
        match_id: row.matchId,
        date: row.kickoffUtc instanceof Date ? row.kickoffUtc.toISOString() : String(row.kickoffUtc),
        competition: row.competition,
        homeTeam: row.homeName,
        awayTeam: row.awayName,
        homeGoals: row.homeGoals,
        awayGoals: row.awayGoals,
        ht_score:
          typeof row.htHomeGoals === 'number' && typeof row.htAwayGoals === 'number'
            ? `${row.htHomeGoals}-${row.htAwayGoals}`
            : null,
        xg_home: typeof stats.xgHome === 'number' ? stats.xgHome : null,
        xg_away: typeof stats.xgAway === 'number' ? stats.xgAway : null,
        corners_total:
          cornersHome !== null && cornersAway !== null ? cornersHome + cornersAway : null,
        cards_total: cardsHome !== null && cardsAway !== null ? cardsHome + cardsAway : null,
        raw_summary:
          typeof row.homeGoals === 'number' && typeof row.awayGoals === 'number'
            ? `${row.homeName} ${row.homeGoals}-${row.awayGoals} ${row.awayName} (${row.competition})`
            : `${row.homeName} vs ${row.awayName} (${row.competition})`,
      };
    });

    const summary = ingestHistoricalMatches(records);
    logger.memory(
      'PG_SEED',
      summary.upserted,
      `Seeded historical matches from PostgreSQL (${summary.settledPredictions} settled)`,
    );
  } catch (err: unknown) {
    logger.warn('Non-fatal PostgreSQL historical seed skipped', extractPgErrorMessage(err));
  } finally {
    const afterStats = getMemoryStats();
    if (Number(afterStats.totalStoredMatches) < 450000) {
      logger.memory(
        'BACKFILL_AUTO',
        afterStats.totalStoredMatches,
        'Stored matches below 450,000 worldwide threshold; resuming automatic global all-leagues backfill',
      );
      startWorldwideBackfillJob({ scope: 'all' });
    }
  }
}

async function startServer() {
  const app = express();
  const bootedAt = Date.now();
  app.disable('x-powered-by');
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Powered-By', APEX90_BRAND.name);
    res.setHeader('X-Apex90-Engine', APEX90_BRAND.slug);
    res.setHeader('X-Apex90-Tagline', APEX90_BRAND.tagline);
    next();
  });

  const memoryState = ensureMemoryReady();
  logger.memory('READY', memoryState.mode.toUpperCase(), memoryState.dbPath);

  // Generous payload parsers for imports, smart match, and general requests
  app.use(
    '/api/memory/import',
    express.json({ limit: '50mb' }),
    express.text({ type: ['text/csv', 'application/csv', 'text/plain'], limit: '50mb' }),
  );
  app.use('/api/smart-match', express.json({ limit: '50mb' }));
  app.use(express.json({ limit: '50mb' }));

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const parseErr = err as { type?: string; status?: number };
    if (parseErr && (parseErr.type === 'entity.parse.failed' || parseErr.status === 400)) {
      return res.status(400).json({
        ok: false,
        error: 'Malformed JSON or CSV payload.',
      });
    }
    return next(err);
  });

  app.use('/api/memory', memoryAgentRouter);
  app.use('/api/memory', memoryImportRouter);
  logger.info('Registered persistent agent memory & import routes: /api/memory/*');

  app.use('/api/archive', archiveRouter);
  logger.info('Registered verified archive & settlement routes: /api/archive/*');

  /**
   * POST /api/export-verified
   * Filters a screenshot prediction queue strictly to 4/4-verified picks
   * and formats clean CAT text & Markdown summary reports.
   */
  app.post('/api/export-verified', (req: Request, res: Response) => {
    try {
      const { results, fileName, screenshotType, totalDetected, checkedAtCat } = req.body ?? {};
      if (!Array.isArray(results)) {
        return res.status(400).json({
          ok: false,
          error: 'Expected a "results" array of queue items to export.',
        });
      }

      const exported = buildVerifiedExportReports(results, {
        fileName: typeof fileName === 'string' ? fileName : undefined,
        screenshotType: typeof screenshotType === 'string' ? screenshotType : undefined,
        totalDetected: Number.isFinite(Number(totalDetected)) ? Number(totalDetected) : undefined,
        checkedAtCat: typeof checkedAtCat === 'string' ? checkedAtCat : undefined,
      });

      logger.archive('EXPORT_API', `verified=${exported.verifiedCount}/${results.length}`);
      return res.json({
        ok: true,
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        ...exported,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to build verified export.';
      logger.error('POST /api/export-verified failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to export verified predictions.' });
    }
  });

  /**
   * GET /health & GET /api/status
   * Apex 90 service health, memory counts, live tracker status, and provider readiness.
   */
  const buildStatusPayload = () => ({
    ok: true,
    service: APEX90_BRAND.name,
    code: APEX90_BRAND.code,
    engine: APEX90_BRAND.slug,
    tagline: APEX90_BRAND.tagline,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    lusakaNow: getLusakaNowContext(),
    uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
    timestamp: new Date().toISOString(),
    markets: APEX90_BRAND.markets,
    memory: getMemoryStats(),
    liveTracker: getLiveTrackerStatus(),
    providers: getFootballFeedStatus(),
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json(buildStatusPayload());
  });

  app.get('/api/status', (_req: Request, res: Response) => {
    res.json(buildStatusPayload());
  });

  /**
   * GET /api/health/checks
   * 1-click live health check for all 4 strict prediction dependencies:
   *   1. Historical Data (SQLite `match_history`)
   *   2. Web News (`TAVILY_API_KEY` / `SERPER_API_KEY` / live RSS)
   *   3. Football API (`API_FOOTBALL_KEY` / `FOOTBALL_DATA_API_KEY`)
   *   4. AI Reasoning (`GEMINI_API_KEY` / `gemini-4-hydrogen`)
   */
  app.get('/api/health/checks', async (req: Request, res: Response) => {
    try {
      const probe = req.query.probe !== 'false';
      const diagnostics = await runFourCheckHealthDiagnostics({ probe });
      return res.json(diagnostics);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/health/checks failed', msg);
      return res.status(500).json({
        ok: false,
        allHealthy: false,
        predictionReady: false,
        error: 'Failed to execute 4-check health diagnostics.',
      });
    }
  });

  const SCREENSHOT_QUEUE_MAX_FIXTURES = 20;
  const DEFAULT_SCREENSHOT_PACING_MS = 750;

  function resolveScreenshotPacingDelay(rawValue: unknown): number {
    if (rawValue === undefined || rawValue === null || rawValue === '') {
      return DEFAULT_SCREENSHOT_PACING_MS;
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed)) return DEFAULT_SCREENSHOT_PACING_MS;
    return Math.max(500, Math.min(1000, Math.round(parsed)));
  }

  function extractRawScreenshotImage(params: {
    imageBase64?: unknown;
    dataUrl?: unknown;
    image?: unknown;
  }): string {
    if (typeof params.imageBase64 === 'string' && params.imageBase64.trim()) {
      return params.imageBase64;
    }
    if (typeof params.dataUrl === 'string' && params.dataUrl.trim()) {
      return params.dataUrl;
    }
    if (typeof params.image === 'string' && params.image.trim()) {
      return params.image;
    }
    return '';
  }

  function formatScreenshotGateResult(
    extractedFixture: Record<string, unknown>,
    analysis: Record<string, unknown>,
  ) {
    const payload = buildPredictionPayloadFromTwoStage(analysis);
    return {
      extractedFixture,
      predictable: Boolean(analysis.predictable),
      isCompleteCheck: Boolean(analysis.isCompleteCheck),
      completenessPct: (analysis.completenessPct as number | undefined) ?? 0,
      marketMode: (analysis.marketMode as string | undefined) || 'AUTO',
      lockedMarket: (analysis.lockedMarket as string | null | undefined) || null,
      verdictBadge: String(analysis.verdictBadge || '⛔ NOT PREDICTABLE'),
      rawHomeTeam: String(analysis.rawHomeTeam || extractedFixture.rawHomeTeam || extractedFixture.homeTeam || ''),
      rawAwayTeam: String(analysis.rawAwayTeam || extractedFixture.rawAwayTeam || extractedFixture.awayTeam || ''),
      homeTeam: String(analysis.homeTeam || extractedFixture.homeTeam || ''),
      awayTeam: String(analysis.awayTeam || extractedFixture.awayTeam || ''),
      competition: String(
        analysis.competition || extractedFixture.competition || 'Unspecified Competition',
      ),
      kickoffCat: String(analysis.kickoffCat || extractedFixture.matchDateCat || 'TBC CAT'),
      checkStatus: analysis.checkStatus,
      diagnosticLines: Array.isArray(analysis.diagnosticLines) ? analysis.diagnosticLines : [],
      diagnosticReport: String(analysis.diagnosticReport || ''),
      deepResearchLog: analysis.deepResearchLog || null,
      singleOutcome: analysis.singleOutcome || null,
      formattedSummary: String(analysis.formattedSummary || analysis.diagnosticReport || ''),
      catalogTotalMarkets: (analysis.catalogTotalMarkets as number | undefined) ?? 0,
      evaluatedCatalogCount: (analysis.evaluatedCatalogCount as number | undefined) ?? 0,
      availabilityCounts: analysis.availabilityCounts || null,
      predictionCard: payload.predictionCard,
      predictionJson: payload.predictionJson,
      sources: payload.sources,
    };
  }

  function buildScreenshotQueueSummary(params: {
    totalDetected: number;
    results: Array<{ predictable: boolean; singleOutcome: unknown }>;
    cancelled: boolean;
  }) {
    const totalScanned = params.results.length;
    const verifiedCount = params.results.filter(
      (r) => Boolean(r.predictable && r.singleOutcome),
    ).length;
    const blockedCount = Math.max(0, totalScanned - verifiedCount);
    const checkedAtCat = formatZambiaDateTimeCAT(new Date());
    const matchNoun = totalScanned === 1 ? 'match' : 'matches';
    const predNoun = verifiedCount === 1 ? 'verified prediction' : 'verified predictions';
    const cancelSuffix = params.cancelled ? ' · Cancelled' : '';
    const summaryText = `${totalScanned} ${matchNoun} scanned · ${verifiedCount} ${predNoun} · ${blockedCount} blocked / NOT PREDICTABLE${cancelSuffix}`;
    return {
      totalDetected: params.totalDetected,
      totalScanned,
      verifiedCount,
      blockedCount,
      cancelled: params.cancelled,
      checkedAtCat,
      summaryText,
    };
  }

  function buildCombinedScreenshotReply(
    results: Array<{ homeTeam: string; awayTeam: string; formattedSummary: string }>,
    summary: { summaryText: string },
  ): string {
    if (results.length === 0) {
      return `**Queue Summary:** ${summary.summaryText}`;
    }
    const body = results
      .map((r, idx) =>
        results.length > 1
          ? `### Fixture ${idx + 1}: ${r.homeTeam} vs ${r.awayTeam}\n${r.formattedSummary}`
          : r.formattedSummary,
      )
      .join('\n\n---\n\n');
    return results.length > 1 ? `**${summary.summaryText}**\n\n${body}` : body;
  }

  /**
   * Shared pipeline (non-streaming JSON): Multimodal Screenshot Extraction -> Sequential 4-Check Gate
   */
  async function runScreenshotPredictPipeline(params: {
    images?: unknown;
    imageBase64?: unknown;
    dataUrl?: unknown;
    image?: unknown;
    mimeType?: unknown;
    fileName?: unknown;
    targetMarket?: unknown;
    bypassCache?: unknown;
    pacingDelayMs?: unknown;
  }) {
    const rawImage = extractRawScreenshotImage(params);
    const normalizedTargetMarket = normalizeTargetMarketInput(params.targetMarket);
    const pacingDelayMs = resolveScreenshotPacingDelay(params.pacingDelayMs);

    const extraction = await extractFixturesFromScreenshot({
      images: Array.isArray(params.images) ? params.images : undefined,
      imageBase64: rawImage,
      mimeType: typeof params.mimeType === 'string' ? params.mimeType : '',
      fileName: typeof params.fileName === 'string' ? params.fileName : undefined,
    });

    if (!extraction.ok) {
      return {
        httpStatus: extraction.status || 400,
        body: {
          ok: false,
          readable: false,
          predictable: false,
          screenshotType: 'unreadable',
          totalDetected: 0,
          brand: APEX90_BRAND.name,
          timezone: TIMEZONE,
          locale: DEFAULT_LOCALE,
          currency: ZAMBIA_CURRENCY,
          error: extraction.error || 'Screenshot extraction failed.',
          unreadableReason: extraction.unreadableReason || extraction.error || null,
          extraction: {
            screenshotType: 'unreadable',
            totalDetected: 0,
            confidence: 0,
            unreadableReason: extraction.unreadableReason || extraction.error || null,
            ocrWarnings: [],
            imageCount: Array.isArray(params.images) ? params.images.length : 1,
            model: extraction.model || null,
            latencyMs: extraction.latencyMs || 0,
            fixtures: [],
          },
          results: [],
          summary: buildScreenshotQueueSummary({ totalDetected: 0, results: [], cancelled: false }),
        },
      };
    }

    if (!extraction.fixtures || extraction.fixtures.length === 0) {
      const reason =
        extraction.unreadableReason ||
        'No legible football fixture was found in this screenshot. Crop closer to the fixture or paste a clearer match view.';
      return {
        httpStatus: 200,
        body: {
          ok: true,
          readable: false,
          predictable: false,
          screenshotType: 'unreadable',
          totalDetected: 0,
          brand: APEX90_BRAND.name,
          timezone: TIMEZONE,
          locale: DEFAULT_LOCALE,
          currency: ZAMBIA_CURRENCY,
          unreadableReason: reason,
          reply: `⛔ **UNREADABLE SCREENSHOT** — ${reason}`,
          extraction: {
            screenshotType: 'unreadable',
            totalDetected: 0,
            confidence: extraction.confidence,
            unreadableReason: reason,
            ocrWarnings: extraction.ocrWarnings || [],
            imageCount: extraction.imageCount ?? 1,
            model: extraction.model,
            mimeType: extraction.mimeType,
            byteSize: extraction.byteSize,
            fileName: extraction.fileName,
            latencyMs: extraction.latencyMs,
            fixtures: [],
          },
          results: [],
          summary: buildScreenshotQueueSummary({ totalDetected: 0, results: [], cancelled: false }),
          predictionCard: null,
          sources: [],
        },
      };
    }

    const gated = await evaluateExtractedFixturesWithGate(extraction.fixtures, {
      targetMarket: normalizedTargetMarket,
      bypassCache: Boolean(params.bypassCache),
      maxFixtures: SCREENSHOT_QUEUE_MAX_FIXTURES,
      pacingDelayMs,
    });

    const results = gated.evaluations.map(({ extractedFixture, analysis }) =>
      formatScreenshotGateResult(
        extractedFixture as Record<string, unknown>,
        analysis as Record<string, unknown>,
      ),
    );

    const summary = buildScreenshotQueueSummary({
      totalDetected: extraction.totalDetected ?? extraction.fixtures.length,
      results,
      cancelled: Boolean(gated.cancelled),
    });
    const primary = results[0] || null;
    const combinedReply = buildCombinedScreenshotReply(results, summary);
    const screenshotType =
      extraction.screenshotType || (results.length > 1 ? 'fixture_list' : 'single_match');

    let archiveRun: {
      ok: boolean;
      runId: number | null;
      runUuid: string | null;
      savedCount: number;
      skippedDuplicates: number;
    } | null = null;
    try {
      ensureMemoryReady();
      archiveRun = saveScreenshotRunAndVerifiedPicks({
        runUuid: crypto.randomUUID(),
        screenshotType,
        totalDetected: extraction.totalDetected ?? extraction.fixtures.length,
        results,
      });
    } catch (archiveErr: unknown) {
      logger.warn(
        'Non-fatal archive save skipped after non-stream screenshot run',
        archiveErr instanceof Error ? archiveErr.message : String(archiveErr),
      );
    }

    return {
      httpStatus: 200,
      body: {
        ok: true,
        readable: true,
        predictable: results.some((r) => r.predictable),
        screenshotType,
        totalDetected: extraction.totalDetected ?? extraction.fixtures.length,
        cancelled: Boolean(gated.cancelled),
        brand: APEX90_BRAND.name,
        tagline: APEX90_BRAND.tagline,
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        marketMode: gated.marketMode,
        lockedMarket: gated.lockedMarket,
        unreadableReason: null,
        summary,
        archiveRun,
        archiveSavedCount: archiveRun?.savedCount ?? 0,
        extraction: {
          screenshotType,
          totalDetected: extraction.totalDetected ?? extraction.fixtures.length,
          confidence: extraction.confidence,
          unreadableReason: null,
          ocrWarnings: extraction.ocrWarnings || [],
          imageCount: extraction.imageCount ?? 1,
          model: extraction.model,
          mimeType: extraction.mimeType,
          byteSize: extraction.byteSize,
          fileName: extraction.fileName,
          latencyMs: extraction.latencyMs,
          fixtures: extraction.fixtures,
          truncatedCount: gated.truncatedCount,
        },
        results,
        reply: combinedReply,
        text: combinedReply,
        checkStatus: primary?.checkStatus || null,
        singleOutcome: primary?.singleOutcome || null,
        predictionCard: primary?.predictionCard || null,
        predictionJson: primary?.predictionJson || null,
        sources: primary?.sources || [],
      },
    };
  }

  /**
   * POST /api/predict-screenshot
   * Extracts single or multi-fixture screenshots via Gemini Vision and processes each fixture
   * strictly one-by-one through the 4-Check Verification Gate (with optional SSE streaming + cancel).
   */
  app.post('/api/predict-screenshot', async (req: Request, res: Response) => {
    const wantsStream =
      Boolean(req.body?.stream) ||
      String(req.headers.accept || '')
        .toLowerCase()
        .includes('text/event-stream');

    if (!wantsStream) {
      try {
        const {
          images,
          imageBase64,
          dataUrl,
          image,
          mimeType,
          fileName,
          targetMarket,
          bypassCache,
          pacingDelayMs,
        } = req.body ?? {};
        const out = await runScreenshotPredictPipeline({
          images,
          imageBase64,
          dataUrl,
          image,
          mimeType,
          fileName,
          targetMarket,
          bypassCache,
          pacingDelayMs,
        });
        return res.status(out.httpStatus).json(out.body);
      } catch (err: unknown) {
        const { httpStatus, rawMsg, userFacingError } = formatGeminiError(err);
        logger.error('POST /api/predict-screenshot failed', rawMsg);
        return res.status(httpStatus).json({ ok: false, error: userFacingError });
      }
    }

    // SSE Streaming Mode
    const {
      images,
      imageBase64,
      dataUrl,
      image,
      mimeType,
      fileName,
      targetMarket,
      bypassCache,
      pacingDelayMs,
    } = req.body ?? {};
    const rawImage = extractRawScreenshotImage({ imageBase64, dataUrl, image });
    const validation = parseAndValidateMultipleScreenshots({
      images: Array.isArray(images) ? images : undefined,
      imageBase64: rawImage,
      mimeType: typeof mimeType === 'string' ? mimeType : '',
      fileName: typeof fileName === 'string' ? fileName : undefined,
    });

    if (!validation.ok) {
      return res.status(validation.status || 400).json({
        ok: false,
        readable: false,
        predictable: false,
        error: validation.error || 'Invalid screenshot payload.',
      });
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const serverAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        serverAbort.abort();
      }
    });

    const sendSse = (eventName: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      const normalizedTargetMarket = normalizeTargetMarketInput(targetMarket);
      const resolvedPacingMs = resolveScreenshotPacingDelay(pacingDelayMs);

      sendSse('vision_start', {
        ok: true,
        fileName: validation.combinedFileName,
        mimeType: validation.primaryMimeType,
        byteSize: validation.totalBytes,
        imageCount: validation.items.length,
        startedAtCat: formatZambiaDateTimeCAT(new Date()),
      });

      const extraction = await extractFixturesFromScreenshot({
        images: Array.isArray(images) ? images : undefined,
        imageBase64: rawImage,
        mimeType: typeof mimeType === 'string' ? mimeType : '',
        fileName: typeof fileName === 'string' ? fileName : undefined,
      });

      if (serverAbort.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }

      if (!extraction.ok) {
        sendSse('error_event', {
          ok: false,
          status: extraction.status || 500,
          error: extraction.error || 'Screenshot extraction failed.',
          unreadableReason: extraction.unreadableReason || extraction.error || null,
        });
        if (!res.writableEnded) res.end();
        return;
      }

      if (!extraction.fixtures || extraction.fixtures.length === 0) {
        const reason =
          extraction.unreadableReason ||
          'No legible football fixture was found in this screenshot. Crop closer to the fixture or paste a clearer match view.';
        sendSse('unreadable', {
          ok: true,
          readable: false,
          predictable: false,
          screenshotType: 'unreadable',
          totalDetected: 0,
          brand: APEX90_BRAND.name,
          tagline: APEX90_BRAND.tagline,
          timezone: TIMEZONE,
          locale: DEFAULT_LOCALE,
          currency: ZAMBIA_CURRENCY,
          unreadableReason: reason,
          reply: `⛔ **UNREADABLE SCREENSHOT** — ${reason}`,
          extraction: {
            screenshotType: 'unreadable',
            totalDetected: 0,
            confidence: extraction.confidence,
            unreadableReason: reason,
            ocrWarnings: extraction.ocrWarnings || [],
            imageCount: extraction.imageCount ?? 1,
            model: extraction.model,
            mimeType: extraction.mimeType,
            byteSize: extraction.byteSize,
            fileName: extraction.fileName,
            latencyMs: extraction.latencyMs,
            fixtures: [],
          },
          results: [],
          summary: buildScreenshotQueueSummary({ totalDetected: 0, results: [], cancelled: false }),
          predictionCard: null,
          sources: [],
        });
        if (!res.writableEnded) res.end();
        return;
      }

      const totalDetected = extraction.totalDetected ?? extraction.fixtures.length;
      const totalQueued = Math.min(extraction.fixtures.length, SCREENSHOT_QUEUE_MAX_FIXTURES);
      const truncatedCount = Math.max(0, extraction.fixtures.length - SCREENSHOT_QUEUE_MAX_FIXTURES);
      const screenshotType =
        extraction.screenshotType || (extraction.fixtures.length > 1 ? 'fixture_list' : 'single_match');

      sendSse('queue_init', {
        ok: true,
        readable: true,
        screenshotType,
        totalDetected,
        totalQueued,
        truncatedCount,
        pacingDelayMs: resolvedPacingMs,
        marketMode: normalizedTargetMarket ? 'LOCKED_TARGET' : 'AUTO',
        lockedMarket: normalizedTargetMarket,
        brand: APEX90_BRAND.name,
        tagline: APEX90_BRAND.tagline,
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        extraction: {
          screenshotType,
          totalDetected,
          confidence: extraction.confidence,
          unreadableReason: null,
          ocrWarnings: extraction.ocrWarnings || [],
          imageCount: extraction.imageCount ?? 1,
          model: extraction.model,
          mimeType: extraction.mimeType,
          byteSize: extraction.byteSize,
          fileName: extraction.fileName,
          latencyMs: extraction.latencyMs,
          fixtures: extraction.fixtures,
          truncatedCount,
        },
      });

      const gated = await evaluateExtractedFixturesWithGate(extraction.fixtures, {
        targetMarket: normalizedTargetMarket,
        bypassCache: Boolean(bypassCache),
        maxFixtures: SCREENSHOT_QUEUE_MAX_FIXTURES,
        pacingDelayMs: resolvedPacingMs,
        signal: serverAbort.signal,
        onProgress: async (evt) => {
          if (serverAbort.signal.aborted || res.writableEnded) return;
          if (evt.type === 'fixture_checking') {
            sendSse('fixture_checking', {
              index: evt.index,
              queuePos: evt.queuePos,
              total: evt.total,
              extractedFixture: evt.extractedFixture,
            });
          } else if (evt.type === 'fixture_result') {
            const formatted = formatScreenshotGateResult(
              (evt.extractedFixture || {}) as Record<string, unknown>,
              (evt.analysis || {}) as Record<string, unknown>,
            );
            sendSse('fixture_result', {
              index: evt.index,
              queuePos: evt.queuePos,
              total: evt.total,
              result: formatted,
              verifiedCount: evt.verifiedCount,
              blockedCount: evt.blockedCount,
            });
          }
        },
      });

      const finalResults = gated.evaluations.map(({ extractedFixture, analysis }) =>
        formatScreenshotGateResult(
          extractedFixture as Record<string, unknown>,
          analysis as Record<string, unknown>,
        ),
      );
      const summary = buildScreenshotQueueSummary({
        totalDetected,
        results: finalResults,
        cancelled: Boolean(gated.cancelled),
      });
      const primary = finalResults[0] || null;
      const combinedReply = buildCombinedScreenshotReply(finalResults, summary);

      let archiveRun: {
        ok: boolean;
        runId: number | null;
        runUuid: string | null;
        savedCount: number;
        skippedDuplicates: number;
      } | null = null;
      if (finalResults.length > 0 || extraction.fixtures.length > 0) {
        try {
          ensureMemoryReady();
          archiveRun = saveScreenshotRunAndVerifiedPicks({
            runUuid: crypto.randomUUID(),
            screenshotType,
            totalDetected,
            results: finalResults,
          });
        } catch (archiveErr: unknown) {
          logger.warn(
            'Non-fatal archive save skipped after stream screenshot run',
            archiveErr instanceof Error ? archiveErr.message : String(archiveErr),
          );
        }
      }

      if (!serverAbort.signal.aborted && !res.writableEnded) {
        sendSse('queue_complete', {
          ok: true,
          readable: true,
          predictable: finalResults.some((r) => r.predictable),
          screenshotType,
          totalDetected,
          cancelled: Boolean(gated.cancelled),
          brand: APEX90_BRAND.name,
          tagline: APEX90_BRAND.tagline,
          timezone: TIMEZONE,
          locale: DEFAULT_LOCALE,
          currency: ZAMBIA_CURRENCY,
          marketMode: gated.marketMode,
          lockedMarket: gated.lockedMarket,
          unreadableReason: null,
          summary,
          archiveRun,
          archiveSavedCount: archiveRun?.savedCount ?? 0,
          extraction: {
            screenshotType,
            totalDetected,
            confidence: extraction.confidence,
            unreadableReason: null,
            ocrWarnings: extraction.ocrWarnings || [],
            imageCount: extraction.imageCount ?? 1,
            model: extraction.model,
            mimeType: extraction.mimeType,
            byteSize: extraction.byteSize,
            fileName: extraction.fileName,
            latencyMs: extraction.latencyMs,
            fixtures: extraction.fixtures,
            truncatedCount: gated.truncatedCount,
          },
          results: finalResults,
          reply: combinedReply,
          text: combinedReply,
          checkStatus: primary?.checkStatus || null,
          singleOutcome: primary?.singleOutcome || null,
          predictionCard: primary?.predictionCard || null,
          predictionJson: primary?.predictionJson || null,
          sources: primary?.sources || [],
        });
      }
      if (!res.writableEnded) res.end();
    } catch (err: unknown) {
      const { rawMsg, userFacingError } = formatGeminiError(err);
      logger.error('POST /api/predict-screenshot stream failed', rawMsg);
      if (!serverAbort.signal.aborted && !res.writableEnded) {
        sendSse('error_event', {
          ok: false,
          error: userFacingError,
        });
      }
      if (!res.writableEnded) res.end();
    }
  });

  /**
   * POST /api/chat
   * Unified Dual-Layer Apex 90 Intelligence Brain (`routes/chat.js` -> `services/apexBrain.js`).
   */
  app.use('/api', createChatRouter({ runScreenshotPredictPipeline, formatGeminiError }));

  /**
   * POST /api/predict
   * Apex 90 unified prediction endpoint strictly gated behind the 4-Check Two-Stage Barrier.
   */
  app.post('/api/predict', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, kickoffUtc, refreshLive } = req.body ?? {};
      if (
        typeof homeTeam !== 'string' ||
        !homeTeam.trim() ||
        typeof awayTeam !== 'string' ||
        !awayTeam.trim()
      ) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const cleanHome = homeTeam.trim();
      const cleanAway = awayTeam.trim();
      const cleanComp = typeof competition === 'string' ? competition.trim() : undefined;
      const cleanKickoff = typeof kickoffUtc === 'string' ? kickoffUtc.trim() : undefined;
      const shouldRefresh = typeof refreshLive === 'boolean' ? refreshLive : false;

      const twoStage = await runTwoStageAnalysis(
        {
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp || '',
          kickoffUtc: cleanKickoff || '',
        },
        {
          bypassCache: shouldRefresh,
        },
      );

      if (!twoStage.isCompleteCheck) {
        return res.json({
          ok: true,
          brand: APEX90_BRAND.name,
          tagline: APEX90_BRAND.tagline,
          isCompleteCheck: false,
          completenessPct: twoStage.completenessPct ?? 0,
          checkStatus: twoStage.checkStatus,
          diagnosticReport: twoStage.diagnosticReport,
          predictable: false,
          verdictHeadline: `⛔ PREDICTION BLOCKED — ${twoStage.homeTeam || cleanHome} vs ${twoStage.awayTeam || cleanAway}`,
          certaintyScore: 0,
          skipReason: twoStage.diagnosticReport,
          singleOutcome: null,
          topPick: null,
          elo: twoStage.stage1?.quantitative
            ? {
                homeElo: twoStage.stage1.quantitative.homeElo,
                awayElo: twoStage.stage1.quantitative.awayElo,
              }
            : null,
          exactScoreTop3: [],
          scoutMetrics: null,
          prediction: null,
          fastPrediction: null,
        });
      }

      if (!twoStage.predictable || !twoStage.singleOutcome) {
        return res.json({
          ok: true,
          brand: APEX90_BRAND.name,
          tagline: APEX90_BRAND.tagline,
          isCompleteCheck: true,
          completenessPct: twoStage.completenessPct ?? 100,
          checkStatus: twoStage.checkStatus,
          diagnosticReport: twoStage.diagnosticReport,
          predictable: false,
          verdictHeadline: `⛔ NOT PREDICTABLE — ${twoStage.homeTeam} vs ${twoStage.awayTeam}`,
          certaintyScore: twoStage.stage1?.quantitative?.calibratedCertainty ?? 0,
          skipReason: twoStage.stage2?.skipReason || 'Calibrated certainty below 76% Apex 90 threshold.',
          singleOutcome: null,
          topPick: null,
          elo: twoStage.stage1?.quantitative
            ? {
                homeElo: twoStage.stage1.quantitative.homeElo,
                awayElo: twoStage.stage1.quantitative.awayElo,
              }
            : null,
          exactScoreTop3: twoStage.stage1?.quantitative?.exactScoreTop3 || [],
          catalogTotalMarkets: twoStage.catalogTotalMarkets ?? 0,
          evaluatedCatalogCount: twoStage.evaluatedCatalogCount ?? 0,
          availabilityCounts: twoStage.availabilityCounts || null,
          categoryCoverage: twoStage.categoryCoverage || [],
          statAvailabilityAudit: twoStage.statAvailabilityAudit || null,
          unavailableDomainsSummary: twoStage.stage2?.unavailableDomainsSummary || [],
          scoutMetrics: null,
          prediction: null,
          fastPrediction: null,
        });
      }

      const precomputedMatchContext = (twoStage.stage1?.matchContext || null) as Parameters<
        typeof runCalibratedPrediction
      >[0]['precomputedMatchContext'];

      const calibrated = await runCalibratedPrediction({
        homeTeam: twoStage.homeTeam || cleanHome,
        awayTeam: twoStage.awayTeam || cleanAway,
        competition: twoStage.competition || cleanComp,
        kickoffUtc: twoStage.stage1?.kickoffUtc || cleanKickoff,
        refreshLive: false,
        precomputedMatchContext,
      });

      const fast = await generateFastPredictionAsync({
        homeTeam: twoStage.homeTeam || cleanHome,
        awayTeam: twoStage.awayTeam || cleanAway,
        competition: twoStage.competition || cleanComp,
        kickoffUtc: twoStage.stage1?.kickoffUtc || calibrated.kickoffUtc || cleanKickoff || '',
        baselineXgHome: twoStage.stage1?.quantitative?.lambdaHome ?? calibrated.expectedGoals?.home,
        baselineXgAway: twoStage.stage1?.quantitative?.lambdaAway ?? calibrated.expectedGoals?.away,
        matchContext: {
          structuredProvider: twoStage.stage1?.footballApi?.provider || 'two-stage-verified',
          homeForm: twoStage.stage1?.footballApi?.homeForm || {
            overallLast5: { matchesCounted: calibrated.homeTeam?.form?.length || 0 },
          },
          awayForm: twoStage.stage1?.footballApi?.awayForm || {
            overallLast5: { matchesCounted: calibrated.awayTeam?.form?.length || 0 },
          },
          standings: twoStage.stage1?.footballApi?.standings || null,
          sources: twoStage.stage1?.sources || [],
        },
      });

      const single = twoStage.singleOutcome;
      return res.json({
        ok: true,
        brand: APEX90_BRAND.name,
        tagline: APEX90_BRAND.tagline,
        isCompleteCheck: true,
        completenessPct: 100,
        checkStatus: twoStage.checkStatus,
        diagnosticReport: twoStage.diagnosticReport,
        predictable: true,
        verdictHeadline: `✅ PREDICTABLE (Certainty: ${single.calibratedCertainty ?? twoStage.stage1?.quantitative?.calibratedCertainty ?? fast.certaintyScore}%) — ${twoStage.homeTeam} vs ${twoStage.awayTeam}`,
        certaintyScore: single.calibratedCertainty ?? twoStage.stage1?.quantitative?.calibratedCertainty ?? fast.certaintyScore,
        skipReason: null,
        singleOutcome: single,
        topPick: {
          market: single.market,
          selection: single.selection,
          hitRate: single.confidence,
        },
        elo: fast.elo,
        exactScoreTop3: twoStage.stage1?.quantitative?.exactScoreTop3 || fast.exactScoreTop3,
        catalogTotalMarkets: twoStage.catalogTotalMarkets ?? 0,
        evaluatedCatalogCount: twoStage.evaluatedCatalogCount ?? 0,
        availabilityCounts: twoStage.availabilityCounts || null,
        categoryCoverage: twoStage.categoryCoverage || [],
        statAvailabilityAudit: twoStage.statAvailabilityAudit || null,
        unavailableDomainsSummary: twoStage.stage2?.unavailableDomainsSummary || [],
        scoutMetrics: fast.scoutMetrics,
        prediction: {
          ...calibrated,
          selectedMarket: single.market,
          selectedSelection: single.selection,
          confidence: single.confidence,
        },
        fastPrediction: fast,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/predict failed', msg);
      return res.status(500).json({ error: 'Failed to generate Apex 90 prediction.' });
    }
  });

  /**
   * POST /api/accumulator
   * Apex 90 multi-leg accumulator builder across 2-6 fixtures.
   */
  app.post('/api/accumulator', async (req: Request, res: Response) => {
    try {
      const { matches: rawMatches, riskProfile, title, bypassCache } = req.body ?? {};
      const slip = await buildAccumulatorSlip({
        matches: Array.isArray(rawMatches) ? rawMatches : [],
        riskProfile: typeof riskProfile === 'string' ? riskProfile : 'balanced',
        title: typeof title === 'string' ? title : undefined,
        bypassCache: Boolean(bypassCache),
      });
      return res.status(slip.ok ? 200 : 400).json(slip);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/accumulator failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to build Apex 90 accumulator slip.' });
    }
  });

  /**
   * GET /api/markets
   * Complete 220-market catalog across all 7 categories with category & keyword/player/stat filtering.
   */
  app.get('/api/markets', (req: Request, res: Response) => {
    try {
      const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
      return res.json(getMarketCatalog({ category, q, search }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/markets failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load Apex 90 market catalog.' });
    }
  });

  /**
   * POST /api/slips/generate
   * Builds a strict 5-game or 10-game high-confidence bet slip powered by empirical markets & SQLite history.
   */
  app.post('/api/slips/generate', async (req: Request, res: Response) => {
    try {
      const { size, date, leagues, marketMode, targetMarket, marketId, marketName, minHitRate, bypassCache } = req.body ?? {};
      const parsedSize = Math.round(Number(size));
      const slipSize = Number.isFinite(parsedSize) && parsedSize >= 1 ? parsedSize : 5;
      const normalizedLeagues: string[] = Array.isArray(leagues)
        ? leagues.map((l) => String(l || '').trim()).filter(Boolean)
        : typeof leagues === 'string' && leagues.trim()
          ? leagues.split(',').map((l) => l.trim()).filter(Boolean)
          : [];
      const rawTargetMarket =
        typeof targetMarket === 'string' && targetMarket.trim()
          ? targetMarket.trim()
          : typeof marketId === 'string' && marketId.trim()
            ? marketId.trim()
            : typeof marketName === 'string' && marketName.trim()
              ? marketName.trim()
              : '';
      const resolvedTargetMarket = normalizeTargetMarketInput(rawTargetMarket) || '';
      const slip = await generateHighConfidenceSlip({
        size: slipSize,
        date: typeof date === 'string' ? date.trim() : '',
        leagues: normalizedLeagues,
        marketMode: typeof marketMode === 'string' ? marketMode.trim() : 'safest_overall',
        targetMarket: resolvedTargetMarket,
        minHitRate: Number.isFinite(Number(minHitRate)) ? Number(minHitRate) : 0,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(slip);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/slips/generate failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to generate Apex 90 high-confidence slip.' });
    }
  });

  /**
   * GET /api/slips/daily
   * Convenience cached daily slip endpoint (supports arbitrary ?size=&date=YYYY-MM-DD&marketMode=...&targetMarket=...&minHitRate=).
   */
  app.get('/api/slips/daily', async (req: Request, res: Response) => {
    try {
      const sizeParam = Math.round(Number(req.query.size));
      const slipSize = Number.isFinite(sizeParam) && sizeParam >= 1 ? sizeParam : 5;
      const rawDateParam = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const dateParam = rawDateParam || formatZambiaDate();
      const leaguesParam = typeof req.query.leagues === 'string' ? req.query.leagues.trim() : '';
      const normalizedLeagues: string[] = leaguesParam
        ? leaguesParam.split(',').map((l) => l.trim()).filter(Boolean)
        : [];
      const marketModeParam =
        typeof req.query.marketMode === 'string' ? req.query.marketMode.trim() : 'safest_overall';
      const targetMarketParam =
        typeof req.query.targetMarket === 'string'
          ? req.query.targetMarket.trim()
          : typeof req.query.market === 'string'
            ? req.query.market.trim()
            : '';
      const minHitRateParam = Number(req.query.minHitRate);
      const bypassCache = req.query.refresh === 'true' || req.query.bypassCache === 'true';

      const slip = await generateHighConfidenceSlip({
        size: slipSize,
        date: dateParam,
        leagues: normalizedLeagues,
        marketMode: marketModeParam,
        targetMarket: targetMarketParam,
        minHitRate: Number.isFinite(minHitRateParam) ? minHitRateParam : 0,
        bypassCache,
      });
      return res.json(slip);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/slips/daily failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load daily Apex 90 bet slip.' });
    }
  });

  /**
   * POST /api/engine/predict
   * Runs the 4-Check Two-Stage Barrier FIRST, and only runs & logs the deterministic calibrated
   * prediction engine when all 4 checks pass and calibrated certainty clears 76%.
   */
  app.post('/api/engine/predict', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, kickoffUtc, refreshLive } = req.body ?? {};
      if (
        typeof homeTeam !== 'string' ||
        !homeTeam.trim() ||
        typeof awayTeam !== 'string' ||
        !awayTeam.trim()
      ) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const cleanHome = homeTeam.trim();
      const cleanAway = awayTeam.trim();
      const cleanComp = typeof competition === 'string' ? competition.trim() : '';
      const cleanKickoff = typeof kickoffUtc === 'string' ? kickoffUtc.trim() : '';
      const shouldRefresh = typeof refreshLive === 'boolean' ? refreshLive : true;

      const twoStage = await runTwoStageAnalysis(
        {
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          kickoffUtc: cleanKickoff,
        },
        {
          bypassCache: shouldRefresh,
        },
      );

      if (!twoStage.isCompleteCheck || !twoStage.predictable || !twoStage.singleOutcome) {
        const isBlocked = !twoStage.isCompleteCheck;
        const badge = isBlocked ? 'PREDICTION BLOCKED (4-CHECK BARRIER)' : 'NOT PREDICTABLE';
        const reason = isBlocked
          ? twoStage.diagnosticReport
          : twoStage.stage2?.skipReason || 'Calibrated certainty below 76% Apex 90 threshold.';
        const hName = twoStage.homeTeam || cleanHome;
        const aName = twoStage.awayTeam || cleanAway;
        const probs = (twoStage.stage1?.quantitative?.probabilities || {
          home: 34,
          draw: 33,
          away: 33,
        }) as Record<string, number | undefined>;
        const completeness = twoStage.completenessPct ?? 0;

        logger.predict(
          `${hName} vs ${aName}`,
          isBlocked ? 'BLOCKED (4-Check Barrier)' : 'NOT PREDICTABLE (<76% gate)',
          `${twoStage.stage1?.quantitative?.calibratedCertainty ?? 0}%`,
          'NO PICK',
        );

        return res.json({
          ok: true,
          brand: APEX90_BRAND.name,
          isCompleteCheck: Boolean(twoStage.isCompleteCheck),
          predictable: false,
          checkStatus: twoStage.checkStatus,
          diagnosticReport: twoStage.diagnosticReport,
          prediction: {
            ledgerId: null,
            competition: twoStage.competition || cleanComp || 'Global Football',
            kickoffUtc: twoStage.stage1?.kickoffUtc || cleanKickoff || null,
            decision: 'NO PICK',
            decisionBadgeLabel: badge,
            skipReason: reason,
            selectedMarket: 'NO PICK',
            selectedSelection: badge,
            confidence: twoStage.stage1?.quantitative?.calibratedCertainty ?? 0,
            statsCompleteness: completeness,
            predictionCard: {
              competition: twoStage.competition || cleanComp || 'Global Football',
              kickoff: twoStage.kickoffCat || 'TBC CAT',
              riskLevel: 'High',
              decision: 'NO PICK',
              decisionBadgeLabel: badge,
              skipReason: reason,
              isCompleteCheck: Boolean(twoStage.isCompleteCheck),
              checkStatus: twoStage.checkStatus,
              calibratedMarkets: {
                bttsYes: probs.bttsYes ?? 50,
                bttsNo: 100 - (probs.bttsYes ?? 50),
                over25: probs.over25 ?? 50,
                under25: 100 - (probs.over25 ?? 50),
                expectedGoalsHome: twoStage.stage1?.quantitative?.lambdaHome ?? 1.4,
                expectedGoalsAway: twoStage.stage1?.quantitative?.lambdaAway ?? 1.15,
                statsCompleteness: completeness,
              },
              homeTeam: {
                name: hName,
                short: hName.slice(0, 3).toUpperCase(),
                form: [],
              },
              awayTeam: {
                name: aName,
                short: aName.slice(0, 3).toUpperCase(),
                form: [],
              },
              probabilities: {
                home: probs.home ?? 34,
                draw: probs.draw ?? 33,
                away: probs.away ?? 33,
              },
              picks: {
                primary: {
                  label: isBlocked ? '4-Check Barrier' : 'Verdict',
                  value: isBlocked ? 'BLOCKED (Failed Checks)' : 'NO PICK (Skip Match)',
                  confidence: '0%',
                },
              },
              allAnalyzedMarkets: [],
              analysis: reason,
              sources: twoStage.stage1?.sources || [],
            },
          },
        });
      }

      const precomputedMatchContext = (twoStage.stage1?.matchContext || null) as Parameters<
        typeof runCalibratedPrediction
      >[0]['precomputedMatchContext'];

      const calibrated = await runCalibratedPrediction({
        homeTeam: twoStage.homeTeam || cleanHome,
        awayTeam: twoStage.awayTeam || cleanAway,
        competition: twoStage.competition || cleanComp || undefined,
        kickoffUtc: twoStage.stage1?.kickoffUtc || cleanKickoff || undefined,
        refreshLive: false,
        precomputedMatchContext,
      });

      const single = twoStage.singleOutcome;
      const prediction = {
        ...calibrated,
        isCompleteCheck: true,
        checkStatus: twoStage.checkStatus,
        singleOutcome: single,
        selectedMarket: single.market,
        selectedSelection: single.selection,
        confidence: single.confidence,
        statsCompleteness: 100,
      };

      logger.predict(
        `${twoStage.homeTeam} vs ${twoStage.awayTeam}`,
        `${prediction.selectedMarket}: ${prediction.selectedSelection}`,
        `${prediction.confidence}%`,
        prediction.decision,
      );
      return res.json({ ok: true, brand: APEX90_BRAND.name, isCompleteCheck: true, predictable: true, checkStatus: twoStage.checkStatus, prediction });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/engine/predict failed', msg);
      return res.status(500).json({ error: 'Failed to run calibrated prediction engine.' });
    }
  });

  /**
   * GET /api/engine/ledger
   * Grades any newly finished matches, returns accuracy breakdown by league and decision tier,
   * avoided losses via Evidence Gate, and historical predictions log.
   */
  app.get('/api/engine/ledger', async (_req: Request, res: Response) => {
    try {
      const grading = await gradeFinishedPredictions();
      const [dashboard, ingestionStats] = await Promise.all([
        getLedgerDashboardSummary(),
        getIngestionStats(),
      ]);
      return res.json({
        ok: true,
        grading,
        ingestionStats,
        ...dashboard,
      });
    } catch (err: unknown) {
      logger.error('GET /api/engine/ledger failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to load calibrated prediction ledger.' });
    }
  });

  /**
   * POST /api/engine/sync
   * Runs incremental historical/upcoming web & API ingestion with sync_state checkpoints
   * and triggers post-match grading.
   */
  app.post('/api/engine/sync', async (req: Request, res: Response) => {
    try {
      const { competitions, includeCompletedBackfill } = req.body ?? {};
      const sync = await runIncrementalIngestionSync({
        competitions: Array.isArray(competitions) ? competitions.map(String) : undefined,
        includeCompletedBackfill: Boolean(includeCompletedBackfill),
      });
      const grading = await gradeFinishedPredictions();
      const ingestionStats = await getIngestionStats();
      return res.json({
        ok: sync.ok,
        sync,
        grading,
        ingestionStats,
      });
    } catch (err: unknown) {
      logger.error('POST /api/engine/sync failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to run incremental match data ingestion.' });
    }
  });

  /**
   * POST /api/engine/grade
   * Runs post-match grading against completed matches in PostgreSQL.
   */
  app.post('/api/engine/grade', async (_req: Request, res: Response) => {
    try {
      const grading = await gradeFinishedPredictions();
      const dashboard = await getLedgerDashboardSummary();
      return res.json({ ok: true, grading, ...dashboard });
    } catch (err: unknown) {
      logger.error('POST /api/engine/grade failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to grade completed predictions.' });
    }
  });

  /**
   * POST /api/football/fixtures
   * Directly fetches structured fixtures & live scores (2-minute TTL cache)
   * with automatic web search fallback.
   */
  app.post('/api/football/fixtures', async (req: Request, res: Response) => {
    try {
      const { date, league, team, bypassCache } = req.body ?? {};
      const result = await getFixturesAndLiveScores({
        date: typeof date === 'string' ? date : undefined,
        league: typeof league === 'string' ? league : undefined,
        team: typeof team === 'string' ? team : undefined,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/football/fixtures failed', msg);
      return res.status(500).json({ error: 'Failed to retrieve fixtures.' });
    }
  });

  /**
   * GET /api/football/upcoming
   * Returns upcoming & live scheduled matches from PostgreSQL + public ESPN scoreboards.
   */
  app.get('/api/football/upcoming', async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === 'true';
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) ? limitRaw : 12;
      const fixtures = await listUpcomingMatches({ limit, refresh });
      return res.json({ ok: true, fixtures });
    } catch (err: unknown) {
      logger.error('GET /api/football/upcoming failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to retrieve upcoming matches.' });
    }
  });

  /**
   * GET /api/live/stream
   * Server-Sent Events stream pushing live match snapshots whenever the tracker ticks.
   */
  app.get('/api/live/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const initialMatches = getLiveMatches({ includeRecentFinished: true });
    res.write(
      `data: ${JSON.stringify({
        type: 'live_update',
        brand: APEX90_BRAND.name,
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        updatedAt: new Date().toISOString(),
        liveCount: initialMatches.filter((m) => m.isLive).length,
        matches: initialMatches,
        tracker: getLiveTrackerStatus(),
      })}\n\n`,
    );

    const unsubscribe = subscribeLiveUpdates((payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
  });

  /**
   * GET /api/live
   * Returns all currently live matches (plus finished matches from the last 2 hours)
   * with optional ?league= or ?team= filtering and optional ?refresh=true immediate poll.
   */
  app.get('/api/live', async (req: Request, res: Response) => {
    try {
      const league = typeof req.query.league === 'string' ? req.query.league : '';
      const team = typeof req.query.team === 'string' ? req.query.team : '';
      const includeFinished = req.query.includeFinished !== 'false';
      const forceRefresh = req.query.refresh === 'true';

      if (forceRefresh) {
        await runLiveTrackerTick({ force: true });
      }

      const matchesList = getLiveMatches({
        league,
        team,
        includeRecentFinished: includeFinished,
      });

      return res.json({
        ok: true,
        brand: APEX90_BRAND.name,
        engine: APEX90_BRAND.slug,
        timezone: TIMEZONE,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        liveCount: matchesList.filter((m) => m.isLive).length,
        totalCount: matchesList.length,
        tracker: getLiveTrackerStatus(),
        matches: matchesList,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/live failed', msg);
      return res.status(500).json({ error: 'Failed to load live match data.' });
    }
  });

  /**
   * GET /api/live/:matchId
   * Returns full live statistics, momentum indicators, and goal/card timeline for a single match.
   */
  app.get('/api/live/:matchId', (req: Request, res: Response) => {
    try {
      const matchId = String(req.params.matchId || '').trim();
      const match = getLiveMatchDetail(matchId);
      if (!match) {
        return res.status(404).json({ ok: false, error: 'Live match not found.' });
      }
      return res.json({
        ok: true,
        brand: APEX90_BRAND.name,
        tracker: getLiveTrackerStatus(),
        match,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/live/:matchId failed', msg);
      return res.status(500).json({ error: 'Failed to retrieve live match detail.' });
    }
  });

  /**
   * GET /api/results
   * Returns confirmed FT/AET/PEN outcomes, PENDING_OUTCOME fixtures, and settled bet slip accuracy
   * for a given Africa/Lusaka date (`?date=YYYY-MM-DD`, defaults to today in CAT).
   * Supports optional `?homeTeam=...&awayTeam=...`, single-club `?team=...`, or `?sweep=true` to trigger immediate resolution.
   */
  app.get('/api/results', async (req: Request, res: Response) => {
    try {
      const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : formatZambiaDate();
      const homeTeam = typeof req.query.homeTeam === 'string' ? req.query.homeTeam.trim() : '';
      const awayTeam = typeof req.query.awayTeam === 'string' ? req.query.awayTeam.trim() : '';
      const team = typeof req.query.team === 'string' ? req.query.team.trim() : '';
      const competition =
        typeof req.query.competition === 'string' ? req.query.competition.trim() : '';
      const shouldSweep = req.query.sweep === 'true' || req.query.refresh === 'true';

      let directResolution = null;
      if ((homeTeam && awayTeam) || team) {
        directResolution = await resolveFinalOutcome({
          homeTeam: homeTeam || undefined,
          awayTeam: awayTeam || undefined,
          team: team || undefined,
          date: targetDate,
          competition: competition || 'Global Football',
          bypassCache: shouldSweep,
        });
      }

      let sweepSummary = null;
      if (shouldSweep) {
        sweepSummary = await runSettlementSweeperTick({ force: true });
      }

      const summary = getResultsSummaryByDate(targetDate);
      const latestSlips = getLatestSlipsStatus({ limit: 8 });
      return res.json({
        ok: true,
        brand: APEX90_BRAND.name,
        engine: APEX90_BRAND.slug,
        locale: DEFAULT_LOCALE,
        currency: ZAMBIA_CURRENCY,
        ...summary,
        latestSlips,
        ...(directResolution ? { directResolution } : {}),
        ...(sweepSummary ? { sweepSummary } : {}),
        tracker: getLiveTrackerStatus(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/results failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load settled match results.' });
    }
  });

  /**
   * GET /api/accuracy
   * Self-learning calibration report: overall win rate, strike rate & ROI by market,
   * best-performing leagues, and active calibration adjustments from `prediction_ledger`.
   */
  app.get('/api/accuracy', (req: Request, res: Response) => {
    try {
      const bypassCache = req.query.refresh === 'true' || req.query.bypassCache === 'true';
      const report = getCalibrationReport({ bypassCache });
      return res.json(report);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/accuracy failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to compute calibration accuracy report.' });
    }
  });

  /**
   * GET /api/smart-match/corpus
   * Lists live matches, upcoming fixtures, calibrated picks, and memory candidates indexed for Smart Match.
   */
  app.get('/api/smart-match/corpus', async (req: Request, res: Response) => {
    try {
      const rawScope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
      const scope = rawScope === 'fixtures' || rawScope === 'memory' ? rawScope : 'all';
      const candidates = await buildSmartMatchCorpus(scope);
      return res.json({
        ok: true,
        scope,
        count: candidates.length,
        candidates,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/smart-match/corpus failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to build Smart Match index.' });
    }
  });

  /**
   * POST /api/smart-match/search
   * Multimodal semantic search powered by gemini-embedding-2 (text, image, or audio cosine similarity).
   */
  app.post('/api/smart-match/search', async (req: Request, res: Response) => {
    try {
      const { queryText, query, mediaBase64, mediaMimeType, topK, limit, scope } = req.body ?? {};
      const resolvedQuery =
        typeof queryText === 'string'
          ? queryText
          : typeof query === 'string'
            ? query
            : undefined;
      const resolvedTopK =
        typeof topK === 'number' && Number.isFinite(topK)
          ? topK
          : typeof limit === 'number' && Number.isFinite(limit)
            ? limit
            : undefined;
      const result = await runSemanticSmartMatch({
        queryText: resolvedQuery,
        mediaBase64: typeof mediaBase64 === 'string' ? mediaBase64 : undefined,
        mediaMimeType: typeof mediaMimeType === 'string' ? mediaMimeType : undefined,
        topK: resolvedTopK,
        scope: scope === 'fixtures' || scope === 'memory' ? scope : 'all',
      });
      return res.json(result);
    } catch (err: unknown) {
      const explicitStatus =
        err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : undefined;
      if (explicitStatus === 400) {
        return res.status(400).json({
          ok: false,
          error: err instanceof Error ? err.message : 'Invalid Smart Match search input.',
        });
      }
      const formatted = formatGeminiError(err);
      logger.error('POST /api/smart-match/search failed', formatted.rawMsg);
      return res.status(formatted.httpStatus).json({
        ok: false,
        error:
          formatted.httpStatus === 503
            ? 'Embedding service temporarily overloaded (503). Please retry in a few seconds.'
            : formatted.userFacingError,
      });
    }
  });

  /**
   * POST /api/football/match-context
   * Gathers parallel pre-match context: last-5 form, H2H, standings, and injury/lineup news.
   */
  app.post('/api/football/match-context', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, date, bypassCache } = req.body ?? {};
      if (typeof homeTeam !== 'string' || !homeTeam.trim() || typeof awayTeam !== 'string' || !awayTeam.trim()) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const result = await getMatchPredictionContext({
        homeTeam,
        awayTeam,
        competition: typeof competition === 'string' ? competition : '',
        date: typeof date === 'string' ? date : '',
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/football/match-context failed', msg);
      return res.status(500).json({ error: 'Failed to gather pre-match context.' });
    }
  });

  /**
   * POST /api/football/mismatch
   * Runs the 6-dimension Strong vs. Weak mismatch engine for Home vs. Away teams.
   */
  app.post('/api/football/mismatch', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, useLlmExtraction, bypassCache } = req.body ?? {};
      if (typeof homeTeam !== 'string' || !homeTeam.trim() || typeof awayTeam !== 'string' || !awayTeam.trim()) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const result = await analyzeTeamStrengthsAndWeaknesses({
        homeTeam,
        awayTeam,
        competition: typeof competition === 'string' ? competition : '',
        useLlmExtraction: typeof useLlmExtraction === 'boolean' ? useLlmExtraction : true,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/football/mismatch failed', msg);
      return res.status(500).json({ error: 'Failed to run team mismatch analysis.' });
    }
  });

  /**
   * POST /api/football/standings
   * Fetches top-10 league standings for a competition or analyzed match (6-hour TTL cache).
   */
  app.post('/api/football/standings', async (req: Request, res: Response) => {
    try {
      const { league, homeTeam, awayTeam, bypassCache } = req.body ?? {};
      const hasLeague = typeof league === 'string' && league.trim().length > 0;
      const hasTeam =
        (typeof homeTeam === 'string' && homeTeam.trim().length > 0) ||
        (typeof awayTeam === 'string' && awayTeam.trim().length > 0);

      if (!hasLeague && !hasTeam) {
        return res.status(400).json({ error: 'A "league" or team name is required.' });
      }

      const result = await getLeagueStandings({
        league: typeof league === 'string' ? league : '',
        homeTeam: typeof homeTeam === 'string' ? homeTeam : '',
        awayTeam: typeof awayTeam === 'string' ? awayTeam : '',
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/football/standings failed', msg);
      return res.status(500).json({ error: 'Failed to retrieve league standings.' });
    }
  });

  /**
   * POST /api/search/direct
   * Deduplicated memory-backed web search supporting presets (All Web, Academic, Live News, Code, Stats),
   * recency filters, domain include/exclude, Evidence Gate, and historical recall.
   */
  app.post('/api/search/direct', async (req: Request, res: Response) => {
    try {
      const {
        query,
        mode,
        searchPreset,
        topic,
        timeRange,
        includeDomains,
        excludeDomains,
        provider,
        deepAnalysis,
        focus,
        maxResults,
        bypassCache,
      } = req.body ?? {};

      if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ error: 'A non-empty "query" string is required.' });
      }

      const result = await searchWebWithMemory({
        query,
        mode: typeof mode === 'string' ? mode : 'auto',
        searchPreset: typeof searchPreset === 'string' ? searchPreset : 'all',
        topic: typeof topic === 'string' ? topic : 'general',
        timeRange: typeof timeRange === 'string' ? timeRange : null,
        includeDomains,
        excludeDomains,
        provider: typeof provider === 'string' ? provider : undefined,
        deepAnalysis: typeof deepAnalysis === 'boolean' ? deepAnalysis : undefined,
        focus: typeof focus === 'string' ? focus : undefined,
        maxResults: Number.isFinite(Number(maxResults)) ? Number(maxResults) : 5,
        bypassCache: Boolean(bypassCache),
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/search/direct failed', msg);
      return res.status(500).json({ error: 'Search test failed.' });
    }
  });

  /**
   * GET /api/memory/stats
   * Returns persistent local SQLite historical memory counts and prediction accuracy stats.
   */
  app.get('/api/memory/stats', (_req: Request, res: Response) => {
    try {
      return res.json({ ok: true, brand: APEX90_BRAND.name, ...getMemoryStats() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/memory/stats failed', msg);
      return res.status(500).json({ error: 'Failed to load memory statistics.' });
    }
  });

  /**
   * POST /api/memory/backfill
   * Triggers or awaits the worldwide historical football archive ingestion job.
   */
  app.post('/api/memory/backfill', async (req: Request, res: Response) => {
    try {
      const scope =
        req.body?.scope === 'all' || req.query?.scope === 'all' ? 'all' : 'global_core';
      const forceRefresh = Boolean(
        req.body?.forceRefresh ?? req.body?.force ?? req.query?.force === 'true',
      );
      const wait = Boolean(req.body?.wait ?? req.query?.wait === 'true');

      if (wait) {
        const summary = await runWorldwideBackfill({ scope, forceRefresh });
        return res.json({ ok: true, completed: true, ...summary });
      }

      const jobResult = startWorldwideBackfillJob({ scope, forceRefresh });
      return res.status(jobResult.alreadyRunning ? 200 : 202).json({
        ok: true,
        started: jobResult.started,
        alreadyRunning: jobResult.alreadyRunning,
        scope,
        ...jobResult.status,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/memory/backfill failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to trigger worldwide backfill.' });
    }
  });

  /**
   * GET /api/memory/backfill/status
   * Returns active backfill job state, global league stats, and recent checkpoints.
   */
  app.get('/api/memory/backfill/status', (_req: Request, res: Response) => {
    try {
      return res.json({ ok: true, brand: APEX90_BRAND.name, ...getWorldwideBackfillStatus() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/memory/backfill/status failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load backfill status.' });
    }
  });

  /**
   * GET /api/research/memory
   * Returns deduplicated search memory, Evidence Gate distribution, and graded outcome accuracy.
   */
  app.get('/api/research/memory', async (_req: Request, res: Response) => {
    try {
      const summary = await listResearchMemorySummary(50);
      return res.json({ ok: true, ...summary });
    } catch (err: unknown) {
      logger.error('GET /api/research/memory failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to load research memory.' });
    }
  });

  /**
   * POST /api/research/outcome
   * Post-outcome grading loop: records actual verification outcome for a cached query/claim.
   */
  app.post('/api/research/outcome', async (req: Request, res: Response) => {
    try {
      const { cacheKey, actualOutcome, wasAccurate } = req.body ?? {};
      if (typeof cacheKey !== 'string' || !cacheKey.trim() || typeof wasAccurate !== 'boolean') {
        return res.status(400).json({
          error: '"cacheKey" (string) and "wasAccurate" (boolean) are required.',
        });
      }
      const updated = await gradeResearchMemoryOutcome({
        cacheKey: cacheKey.trim(),
        actualOutcome: typeof actualOutcome === 'string' ? actualOutcome : wasAccurate ? 'Verified accurate' : 'Inaccurate',
        wasAccurate,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Research memory record not found.' });
      }
      const summary = await listResearchMemorySummary(50);
      return res.json({ ok: true, updated, ...summary });
    } catch (err: unknown) {
      logger.error('POST /api/research/outcome failed', extractPgErrorMessage(err));
      return res.status(500).json({ error: 'Failed to record research outcome.' });
    }
  });

  /**
   * POST /api/news/live
   * Dedicated Live News Search across Tavily News, Serper News,
   * SearXNG News, and free Google News RSS (3-minute TTL cache).
   */
  app.post('/api/news/live', async (req: Request, res: Response) => {
    try {
      const {
        query,
        category,
        timeRange,
        maxResults,
        provider,
        deepAnalysis,
        bypassCache,
      } = req.body ?? {};

      const result = await searchLiveNews({
        query: typeof query === 'string' ? query : '',
        category: typeof category === 'string' ? category : 'top',
        timeRange: typeof timeRange === 'string' ? timeRange : 'day',
        maxResults: Number.isFinite(Number(maxResults)) ? Number(maxResults) : 8,
        provider: typeof provider === 'string' ? provider : undefined,
        deepAnalysis: typeof deepAnalysis === 'boolean' ? deepAnalysis : false,
        bypassCache: Boolean(bypassCache),
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/news/live failed', msg);
      return res.status(500).json({ error: 'Live news search failed.' });
    }
  });

  /**
   * GET /api/news/live
   * Query-string live news endpoint (?q=...&category=top&timeRange=day&maxResults=8).
   */
  app.get('/api/news/live', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const category = typeof req.query.category === 'string' ? req.query.category : 'top';
      const timeRange = typeof req.query.timeRange === 'string' ? req.query.timeRange : 'day';
      const provider = typeof req.query.provider === 'string' ? req.query.provider : undefined;
      const maxResults = Number.isFinite(Number(req.query.maxResults))
        ? Number(req.query.maxResults)
        : 8;
      const deepAnalysis = req.query.deepAnalysis === 'true';
      const bypassCache = req.query.bypassCache === 'true';

      const result = await searchLiveNews({
        query: q,
        category,
        timeRange,
        maxResults,
        provider,
        deepAnalysis,
        bypassCache,
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/news/live failed', msg);
      return res.status(500).json({ error: 'Live news search failed.' });
    }
  });

  /**
   * GET /api/search/status
   * Returns search engine fallback availability, football feed status, cache stats, and tool contracts.
   */
  app.get('/api/search/status', (_req: Request, res: Response) => {
    res.json({
      brand: APEX90_BRAND.name,
      engine: APEX90_BRAND.slug,
      tagline: APEX90_BRAND.tagline,
      ...getSearchServiceStatus(),
      footballFeeds: getFootballFeedStatus(),
      toolDeclarations: FOOTBALL_TOOL_DECLARATIONS,
      systemPrompt: FOOTBALL_ANALYST_SYSTEM_PROMPT,
    });
  });

  /**
   * POST /api/search/cache/clear
   * Clears all tiered in-memory caches (2m live, 30m news, 6h standings/H2H).
   */
  app.post('/api/search/cache/clear', (_req: Request, res: Response) => {
    clearSearchCache();
    clearFootballCaches();
    res.json({
      cleared: true,
      ...getSearchServiceStatus(),
      footballFeeds: getFootballFeedStatus(),
    });
  });

  /**
   * Cortexis GENESIS Brain Module Routes (`/api/brain/*`)
   */
  app.get('/api/brain/status', async (_req: Request, res: Response) => {
    try {
      const status = await getCortexisStatus();
      return res.json(status);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/brain/status failed', msg);
      return res.status(500).json({ error: 'Failed to retrieve Cortexis Brain status.' });
    }
  });

  /**
   * GET /api/brain/diagnostics
   * Live Apex 90 Dual-Layer Brain diagnostics: Elo team count, Dixon-Coles calibration
   * health, settled ledger accuracy, chat session counts, and Africa/Lusaka CAT clock.
   */
  app.get('/api/brain/diagnostics', (_req: Request, res: Response) => {
    try {
      return res.json(getBrainDiagnostics());
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/brain/diagnostics failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to compute Apex 90 Brain diagnostics.' });
    }
  });

  /**
   * POST /api/brain/analyze-match
   * Runs the Two-Stage Deep Match & Market Intelligence Pipeline:
   *   Stage 1 (`stage1SynthesizeMatch`): Historical + Football API + Web News + AI Brain Synthesis
   *   Stage 2 (`stage2RankMarkets`): Full-catalog scoring with Strict Single-Outcome & Incomplete-Check Honesty
   */
  app.post('/api/brain/analyze-match', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, date, kickoffUtc, query, language, options } = req.body ?? {};
      const hasTeams =
        typeof homeTeam === 'string' &&
        homeTeam.trim().length > 0 &&
        typeof awayTeam === 'string' &&
        awayTeam.trim().length > 0;
      const hasQuery = typeof query === 'string' && query.trim().length > 0;

      if (!hasTeams && !hasQuery) {
        return res.status(400).json({
          ok: false,
          error: 'Provide both non-empty "homeTeam" and "awayTeam", or a "query" string.',
        });
      }

      const fixtureInput = hasTeams
        ? {
            homeTeam: homeTeam.trim(),
            awayTeam: awayTeam.trim(),
            competition: typeof competition === 'string' ? competition.trim() : '',
            date: typeof date === 'string' ? date.trim() : '',
            kickoffUtc: typeof kickoffUtc === 'string' ? kickoffUtc.trim() : '',
            query: hasQuery ? query.trim() : undefined,
            language: typeof language === 'string' ? language.trim() : undefined,
          }
        : query.trim();

      const safeOptions = options && typeof options === 'object' && !Array.isArray(options)
        ? { ...options }
        : {};
      if (typeof language === 'string' && language.trim() && !('language' in safeOptions)) {
        (safeOptions as Record<string, unknown>).language = language.trim();
      }

      const result = await runTwoStageAnalysis(fixtureInput, safeOptions);
      if (!result.ok) {
        return res.status(400).json(result);
      }

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/analyze-match failed', msg);
      return res.status(500).json({
        ok: false,
        error: 'Failed to run Apex 90 Two-Stage Match Analysis.',
      });
    }
  });

  app.post('/api/brain/dispatch', async (req: Request, res: Response) => {
    try {
      const {
        intent,
        payload,
        mode,
        model,
        role,
        maxRefinementCycles,
        verifyIndependently,
        includeLiveSearch,
      } = req.body ?? {};

      if (typeof intent !== 'string' || !intent.trim()) {
        return res.status(400).json({ error: 'A non-empty "intent" string is required.' });
      }

      const result = await runCortexisTask({
        intent,
        payload:
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : undefined,
        mode:
          mode === 'fast' || mode === 'balanced' || mode === 'high' || mode === 'xhigh'
            ? mode
            : 'balanced',
        model:
          model === 'gemini-4-hydrogen' ||
          model === 'gemini-4-carbon' ||
          model === 'gemini-4-neon' ||
          model === 'gemini-3.1-flash-lite'
            ? model
            : 'gemini-4-hydrogen',
        role:
          role === 'viewer' || role === 'operator' || role === 'developer' || role === 'admin'
            ? role
            : 'operator',
        maxRefinementCycles: Number.isFinite(Number(maxRefinementCycles))
          ? Number(maxRefinementCycles)
          : 1,
        verifyIndependently: Boolean(verifyIndependently),
        includeLiveSearch: Boolean(includeLiveSearch),
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/dispatch failed', msg);
      return res.status(500).json({ error: 'Cortexis Brain dispatch failed.' });
    }
  });

  app.post('/api/brain/assistant', async (req: Request, res: Response) => {
    try {
      const { message, conversationId, userId, payload, includeLiveSearch } = req.body ?? {};
      if (typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'A non-empty "message" string is required.' });
      }

      const result = await runCortexisAssistantTurn({
        message,
        conversationId: typeof conversationId === 'string' ? conversationId : undefined,
        userId: typeof userId === 'string' ? userId : undefined,
        payload:
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : undefined,
        includeLiveSearch: Boolean(includeLiveSearch),
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/assistant failed', msg);
      return res.status(500).json({ error: 'Cortexis Assistant failed.' });
    }
  });

  app.get('/api/brain/memory', async (req: Request, res: Response) => {
    try {
      const userId = typeof req.query.userId === 'string' ? req.query.userId : undefined;
      const memories = await listCortexisMemories(userId);
      return res.json({ memories });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/brain/memory failed', msg);
      return res.status(500).json({ error: 'Failed to list Cortexis memories.' });
    }
  });

  app.post('/api/brain/memory', async (req: Request, res: Response) => {
    try {
      const { category, content, importance, tags, userId } = req.body ?? {};
      if (typeof content !== 'string' || !content.trim()) {
        return res.status(400).json({ error: 'Memory "content" is required.' });
      }
      const validCategories = new Set([
        'working',
        'short_term',
        'long_term',
        'episodic',
        'semantic',
        'procedural',
        'project',
        'task_history',
        'preference',
        'knowledge',
      ]);
      const safeCategory =
        typeof category === 'string' && validCategories.has(category) ? category : 'knowledge';

      const record = await storeCortexisMemory({
        category: safeCategory as
          | 'working'
          | 'short_term'
          | 'long_term'
          | 'episodic'
          | 'semantic'
          | 'procedural'
          | 'project'
          | 'task_history'
          | 'preference'
          | 'knowledge',
        content: content.trim(),
        importance: Number.isFinite(Number(importance)) ? Number(importance) : 0.75,
        tags: Array.isArray(tags) ? tags.map(String) : [],
        userId: typeof userId === 'string' ? userId : undefined,
      });
      return res.json({ record });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/memory failed', msg);
      return res.status(500).json({ error: 'Failed to store Cortexis memory.' });
    }
  });

  app.delete('/api/brain/memory/:id', async (req: Request, res: Response) => {
    try {
      const deleted = await deleteCortexisMemory(req.params.id);
      return res.json({ deleted });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('DELETE /api/brain/memory failed', msg);
      return res.status(500).json({ error: 'Failed to delete Cortexis memory.' });
    }
  });

  app.get('/api/brain/forecasts', (_req: Request, res: Response) => {
    try {
      return res.json(listCortexisForecasts());
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/brain/forecasts failed', msg);
      return res.status(500).json({ error: 'Failed to list Oracle forecasts.' });
    }
  });

  app.post('/api/brain/forecasts', (req: Request, res: Response) => {
    try {
      const { statement, numericSeries, baselineProbability } = req.body ?? {};
      if (typeof statement !== 'string' || !statement.trim()) {
        return res.status(400).json({ error: 'A non-empty "statement" string is required.' });
      }
      const series = Array.isArray(numericSeries)
        ? numericSeries.map(Number).filter((n) => Number.isFinite(n))
        : undefined;
      const result = runCortexisQuantitativeForecast({
        statement: statement.trim(),
        numericSeries: series && series.length >= 3 ? series : undefined,
        baselineProbability: Number.isFinite(Number(baselineProbability))
          ? Number(baselineProbability)
          : 0.6,
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/forecasts failed', msg);
      return res.status(500).json({ error: 'Failed to run Oracle forecast.' });
    }
  });

  app.post('/api/brain/forecasts/resolve', (req: Request, res: Response) => {
    try {
      const { forecastId, actualOccurred } = req.body ?? {};
      if (typeof forecastId !== 'string' || typeof actualOccurred !== 'boolean') {
        return res
          .status(400)
          .json({ error: '"forecastId" (string) and "actualOccurred" (boolean) are required.' });
      }
      const resolved = resolveCortexisForecast(forecastId, actualOccurred);
      if (!resolved) {
        return res.status(404).json({ error: 'Forecast record not found.' });
      }
      return res.json({ resolved, ...listCortexisForecasts() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/forecasts/resolve failed', msg);
      return res.status(500).json({ error: 'Failed to resolve Oracle forecast.' });
    }
  });

  app.get('/api/brain/approvals', (_req: Request, res: Response) => {
    return res.json({ approvals: listCortexisApprovals() });
  });

  app.post('/api/brain/approvals/:id/resolve', async (req: Request, res: Response) => {
    try {
      const { decision } = req.body ?? {};
      if (decision !== 'approve' && decision !== 'reject') {
        return res.status(400).json({ error: '"decision" must be "approve" or "reject".' });
      }
      const resolved = await resolveCortexisApproval(req.params.id, decision);
      return res.json({ resolved, approvals: listCortexisApprovals() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/brain/approvals failed', msg);
      return res.status(500).json({ error: 'Failed to resolve approval request.' });
    }
  });

  app.post('/api/auth/sync', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing user identifier.' });
      }
      const user = await getOrCreateUser(
        uid,
        req.user?.email || '',
        typeof req.user?.name === 'string' ? req.user.name : null,
      );
      return res.json({ user });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/auth/sync failed', msg);
      return res.status(500).json({ error: 'Unable to sync user profile.' });
    }
  });

  app.get('/api/predictions/saved', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing user identifier.' });
      }
      await getOrCreateUser(
        uid,
        req.user?.email || '',
        typeof req.user?.name === 'string' ? req.user.name : null,
      );
      const predictions = await listSavedPredictionsForUid(uid);
      return res.json({ predictions });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('GET /api/predictions/saved failed', msg);
      return res.status(500).json({ error: 'Failed to load saved predictions.' });
    }
  });

  app.post('/api/predictions/saved', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing user identifier.' });
      }
      const { card, notes } = req.body ?? {};
      if (!card || typeof card !== 'object' || !card.homeTeam?.name || !card.awayTeam?.name) {
        return res.status(400).json({ error: 'A valid prediction card payload is required.' });
      }
      const matchTitle = `${String(card.homeTeam.name).trim()} vs ${String(card.awayTeam.name).trim()}`;
      const bestPick = String(
        card.bestEvidencePick?.selection || card.picks?.primary?.value || 'Match Pick',
      ).trim();
      const confidence = String(
        card.bestEvidencePick?.confidence || card.picks?.primary?.confidence || '',
      ).trim();

      const saved = await savePredictionForUser({
        uid,
        email: req.user?.email || '',
        displayName: typeof req.user?.name === 'string' ? req.user.name : null,
        matchTitle,
        competition: String(card.competition || 'Football Match').trim(),
        kickoff: String(card.kickoff || 'TBD').trim(),
        riskLevel: String(card.riskLevel || 'Medium').trim(),
        bestPick,
        confidence,
        notes: typeof notes === 'string' ? notes.trim() : '',
        cardPayloadJson: JSON.stringify(card),
      });

      return res.status(201).json({ prediction: saved });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('POST /api/predictions/saved failed', msg);
      return res.status(500).json({ error: 'Failed to save prediction.' });
    }
  });

  app.delete('/api/predictions/saved/:id', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const uid = req.user?.uid;
      if (!uid) {
        return res.status(401).json({ error: 'Unauthorized: Missing user identifier.' });
      }
      const predictionId = Number(req.params.id);
      if (!Number.isInteger(predictionId) || predictionId <= 0) {
        return res.status(400).json({ error: 'Invalid saved prediction id.' });
      }
      const deleted = await deleteSavedPredictionForUid(uid, predictionId);
      if (!deleted) {
        return res.status(404).json({ error: 'Saved prediction not found.' });
      }
      return res.json({ deleted: true, id: predictionId });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      logger.error('DELETE /api/predictions/saved failed', msg);
      return res.status(500).json({ error: 'Failed to delete saved prediction.' });
    }
  });

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';

    if (hmrDisabled) {
      app.get('/@vite/client', (_req: Request, res: Response) => {
        res
          .status(200)
          .set('Content-Type', 'application/javascript; charset=utf-8')
          .set('Cache-Control', 'no-store')
          .send(`const sheetsMap = new Map();
const linkSheetsMap = new Map();
if (typeof document !== 'undefined') {
  document.querySelectorAll('style[data-vite-dev-id]').forEach((el) => {
    sheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
}
export function updateStyle(id, content) {
  if (linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  if (linkSheetsMap.has(id)) {
    document
      .querySelectorAll('link[rel="stylesheet"][data-vite-dev-id="' + CSS.escape(id) + '"]')
      .forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    acceptDeps() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (!url || (url[0] !== '.' && url[0] !== '/')) return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
export class ErrorOverlay extends HTMLElement {
  close() {}
}
`);
      });
    }

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ...(hmrDisabled
          ? { hmr: false, ws: false }
          : { ws: { server: httpServer } }),
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    logger.success(
      `${APEX90_BRAND.name} (${APEX90_BRAND.code}) listening on http://localhost:${PORT} — "${APEX90_BRAND.tagline}"`,
    );
    startLiveTracker();
    startSettlementScheduler({ initialDelayMs: 45_000 });
    setTimeout(() => {
      void syncEloRatingsAsync().catch((err: unknown) => {
        logger.warn(
          'Non-fatal startup Elo warm sync skipped',
          err instanceof Error ? err.message : String(err),
        );
      });
      void seedMemoryFromPostgres();
    }, 500);
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopLiveTracker();
    stopSettlementScheduler();
    const forceTimer = setTimeout(() => {
      closeMemoryDb();
      process.exit(0);
    }, 1500);
    forceTimer.unref();
    try {
      httpServer.close(() => {
        clearTimeout(forceTimer);
        closeMemoryDb();
        void pool.end().catch(() => {}).finally(() => {
          process.exit(0);
        });
      });
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    } catch {
      clearTimeout(forceTimer);
      closeMemoryDb();
      process.exit(0);
    }
  };
  process.once('SIGINT', handleShutdown);
  process.once('SIGTERM', handleShutdown);
}

process.on('unhandledRejection', (reason) => {
  logger.warn('Unhandled promise rejection caught', reason instanceof Error ? reason.message : String(reason));
});

startServer();
