import crypto from 'node:crypto';
import express, { type Request, type Response } from 'express';
import {
  getProviderQuotaMatrix,
  parseCsvMatches,
  parseStatsBombOrOptaRecords,
  type ProviderName,
} from '../services/archive/adapters.ts';
import {
  getGlobalArchiveOverview,
  ingestNormalizedBundle,
  listAliasOverrides,
  listCheckpoints,
  listQuarantinePayloads,
  queryArchiveMatches,
  queryHeadToHead,
  replayQuarantinePayload,
  runBackfillStep,
  subscribeArchiveLiveEvents,
  upsertAliasOverride,
} from '../services/archive/ingestionEngine.ts';
import { extractPgErrorMessage } from '../src/db/index.ts';

const router = express.Router();

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const ALLOWED_PROVIDERS = new Set<ProviderName>([
  'api_football',
  'football_data_org',
  'sportmonks',
  'statsbomb',
  'opta',
  'csv_archive',
  'json_archive',
  'parquet_archive',
  'manual',
]);

function sendSafeServerError(res: Response, err: unknown, label: string) {
  console.error(`[global-archive] ${label}:`, extractPgErrorMessage(err));
  return res.status(500).json({
    ok: false,
    error: `Unable to complete ${label}. Please check archive availability and retry.`,
  });
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// GET /api/global-archive/overview
router.get('/overview', async (_req: Request, res: Response) => {
  try {
    const overview = await getGlobalArchiveOverview();
    return res.json({ ok: true, ...overview });
  } catch (err) {
    return sendSafeServerError(res, err, 'archive overview');
  }
});

// GET /api/global-archive/adapters
router.get('/adapters', (_req: Request, res: Response) => {
  return res.json({
    ok: true,
    providers: getProviderQuotaMatrix(),
  });
});

// GET /api/global-archive/matches
router.get('/matches', async (req: Request, res: Response) => {
  try {
    const limit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const offset = Number.parseInt(String(req.query.offset ?? '0'), 10);
    const result = await queryArchiveMatches({
      team: typeof req.query.team === 'string' ? req.query.team : undefined,
      competitionId: typeof req.query.competitionId === 'string' ? req.query.competitionId : undefined,
      season: typeof req.query.season === 'string' ? req.query.season : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: Number.isFinite(limit) ? limit : 50,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendSafeServerError(res, err, 'match query');
  }
});

// GET /api/global-archive/h2h?teamA=...&teamB=...
router.get('/h2h', async (req: Request, res: Response) => {
  try {
    const teamA = typeof req.query.teamA === 'string' ? req.query.teamA.trim() : '';
    const teamB = typeof req.query.teamB === 'string' ? req.query.teamB.trim() : '';
    if (!teamA || !teamB) {
      return res.status(400).json({ ok: false, error: 'Both teamA and teamB query parameters are required.' });
    }
    const limit = Number.parseInt(String(req.query.limit ?? '20'), 10);
    const result = await queryHeadToHead({
      teamA,
      teamB,
      limit: Number.isFinite(limit) ? limit : 20,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return sendSafeServerError(res, err, 'head-to-head query');
  }
});

// GET /api/global-archive/checkpoints
router.get('/checkpoints', async (req: Request, res: Response) => {
  try {
    const limit = Number.parseInt(String(req.query.limit ?? '100'), 10);
    const items = await listCheckpoints(Number.isFinite(limit) ? limit : 100);
    return res.json({ ok: true, items });
  } catch (err) {
    return sendSafeServerError(res, err, 'checkpoints query');
  }
});

// GET /api/global-archive/quarantine
router.get('/quarantine', async (req: Request, res: Response) => {
  try {
    const limit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const items = await listQuarantinePayloads(Number.isFinite(limit) ? limit : 50, status);
    return res.json({ ok: true, items });
  } catch (err) {
    return sendSafeServerError(res, err, 'quarantine query');
  }
});

// POST /api/global-archive/quarantine/:id/replay
router.post('/quarantine/:id/replay', async (req: Request, res: Response) => {
  try {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).json({ ok: false, error: 'Invalid quarantine ID.' });
    }
    const result = await replayQuarantinePayload(id);
    if (!result.ok) {
      return res.status(422).json({ ok: false, error: result.reason });
    }
    return res.json({ ok: true, result: result.result });
  } catch (err) {
    return sendSafeServerError(res, err, 'quarantine replay');
  }
});

// GET /api/global-archive/aliases
router.get('/aliases', async (req: Request, res: Response) => {
  try {
    const limit = Number.parseInt(String(req.query.limit ?? '100'), 10);
    const items = await listAliasOverrides(Number.isFinite(limit) ? limit : 100);
    return res.json({ ok: true, items });
  } catch (err) {
    return sendSafeServerError(res, err, 'aliases list');
  }
});

// POST /api/global-archive/aliases
router.post('/aliases', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const entityType = String(body.entityType || 'team');
    if (!['team', 'competition', 'player', 'venue'].includes(entityType)) {
      return res.status(400).json({ ok: false, error: 'Invalid entityType. Use team, competition, player, or venue.' });
    }
    const aliasRaw = typeof body.aliasRaw === 'string' ? body.aliasRaw.trim() : '';
    const canonicalId = typeof body.canonicalId === 'string' ? body.canonicalId.trim() : '';
    if (!aliasRaw || !canonicalId || aliasRaw.length > 160 || canonicalId.length > 160) {
      return res.status(400).json({ ok: false, error: 'Valid aliasRaw and canonicalId strings (<=160 chars) are required.' });
    }
    const saved = await upsertAliasOverride({
      entityType: entityType as 'team' | 'competition' | 'player' | 'venue',
      aliasRaw,
      canonicalId,
      countryHint: typeof body.countryHint === 'string' ? body.countryHint.slice(0, 64) : '',
      notes: typeof body.notes === 'string' ? body.notes.slice(0, 240) : '',
      createdBy: 'dashboard_operator',
    });
    return res.status(201).json({ ok: true, alias: saved });
  } catch (err) {
    return sendSafeServerError(res, err, 'alias upsert');
  }
});

// POST /api/global-archive/import
router.post('/import', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const format = String(body.format || 'csv').toLowerCase();
    const rawContent = body.data;
    const defaultCompetition =
      typeof body.competition === 'string' ? body.competition.slice(0, 120) : undefined;
    const defaultSeason =
      typeof body.season === 'string' ? body.season.slice(0, 32) : undefined;
    const checkpointKey =
      typeof body.checkpointKey === 'string' ? body.checkpointKey.slice(0, 160) : undefined;

    if (format === 'parquet') {
      return res.status(422).json({
        ok: false,
        error:
          'Binary Parquet decoding is not bundled in this runtime. Convert Parquet to CSV or NDJSON before upload, or run a dedicated DuckDB ETL worker.',
      });
    }

    if (rawContent === undefined || rawContent === null || rawContent === '') {
      return res.status(400).json({ ok: false, error: 'Payload "data" is required.' });
    }

    const byteSize = Buffer.byteLength(
      typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent),
      'utf8'
    );
    if (byteSize > MAX_IMPORT_BYTES) {
      return res.status(413).json({
        ok: false,
        error: `Import payload exceeds ${MAX_IMPORT_BYTES / (1024 * 1024)} MB per-request cap. Split into smaller chunks.`,
      });
    }

    if (format === 'csv') {
      if (typeof rawContent !== 'string') {
        return res.status(400).json({ ok: false, error: 'CSV format requires "data" to be a UTF-8 string.' });
      }
      const parsed = parseCsvMatches(rawContent, {
        maxRows: 5000,
        defaultCompetition,
        defaultSeason,
      });
      const result = await ingestNormalizedBundle({
        provider: 'csv_archive',
        matches: parsed.matches,
        malformed: parsed.malformed,
        checkpointKey: checkpointKey || 'csv_archive:manual:import',
        competitionId: defaultCompetition || '',
        seasonLabel: defaultSeason || '',
        workerMode: 'import',
        archiveRaw: true,
      });
      return res.json({ ok: true, format: 'csv', ...result });
    }

    if (format === 'json' || format === 'ndjson' || format === 'statsbomb' || format === 'opta') {
      let items: unknown[] = [];
      if (Array.isArray(rawContent)) {
        items = rawContent;
      } else if (typeof rawContent === 'string') {
        if (format === 'ndjson') {
          const lines = rawContent.split(/\r?\n/).filter((l) => l.trim().length > 0);
          const malformedJson: Array<{ externalKey: string; errorCode: string; errorReason: string; payload: Record<string, unknown> }> = [];
          lines.forEach((line, idx) => {
            try {
              items.push(JSON.parse(line));
            } catch {
              malformedJson.push({
                externalKey: `ndjson_${idx}`,
                errorCode: 'INVALID_JSON_LINE',
                errorReason: 'NDJSON line could not be parsed as valid JSON',
                payload: { line: line.slice(0, 400) },
              });
            }
          });
          const parsed = parseStatsBombOrOptaRecords(items, 'statsbomb');
          const result = await ingestNormalizedBundle({
            provider: 'json_archive',
            matches: parsed.matches,
            malformed: [...malformedJson, ...parsed.malformed],
            checkpointKey: checkpointKey || 'json_archive:ndjson:import',
            workerMode: 'import',
          });
          return res.json({ ok: true, format: 'ndjson', ...result });
        }
        try {
          const parsedRaw = JSON.parse(rawContent);
          items = Array.isArray(parsedRaw) ? parsedRaw : [parsedRaw];
        } catch {
          return res.status(400).json({ ok: false, error: 'Invalid JSON string in "data".' });
        }
      } else if (typeof rawContent === 'object') {
        items = [rawContent];
      }

      if (items.length > 5000) {
        return res.status(400).json({ ok: false, error: 'Maximum 5,000 records per import request.' });
      }

      const provider: ProviderName =
        format === 'opta' ? 'opta' : format === 'statsbomb' ? 'statsbomb' : 'json_archive';
      const parsed = parseStatsBombOrOptaRecords(
        items,
        provider === 'opta' ? 'opta' : 'statsbomb'
      );
      // Tag normalized matches with exact source provider for accurate attribution
      const tagged = parsed.matches.map((m) => ({ ...m, provider }));
      const result = await ingestNormalizedBundle({
        provider,
        matches: tagged,
        malformed: parsed.malformed,
        checkpointKey: checkpointKey || `${provider}:manual:import`,
        workerMode: 'import',
      });
      return res.json({ ok: true, format, ...result });
    }

    return res.status(400).json({
      ok: false,
      error: `Unsupported format "${format}". Use csv, json, ndjson, statsbomb, or opta.`,
    });
  } catch (err) {
    return sendSafeServerError(res, err, 'archive import');
  }
});

// POST /api/global-archive/backfill/step
router.post('/backfill/step', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const provider = String(body.provider || 'football_data_org') as ProviderName;
    if (!ALLOWED_PROVIDERS.has(provider)) {
      return res.status(400).json({ ok: false, error: 'Unknown provider.' });
    }
    const competitionCode = String(body.competitionCode || 'PL').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,20}$/.test(competitionCode)) {
      return res.status(400).json({ ok: false, error: 'Invalid competitionCode format.' });
    }
    const season = typeof body.season === 'string' && body.season.trim() ? body.season.trim().slice(0, 16) : undefined;
    const limitRaw = Number.parseInt(String(body.limit ?? '100'), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(10, limitRaw)) : 100;
    const workerMode = body.workerMode === 'live' ? 'live' : 'backfill';

    const result = await runBackfillStep({
      provider,
      competitionCode,
      season,
      limit,
      workerMode,
    });
    return res.status(result.ok ? 200 : 202).json(result);
  } catch (err) {
    return sendSafeServerError(res, err, 'backfill step');
  }
});

// POST /api/global-archive/live/webhook
router.post('/live/webhook', async (req: Request, res: Response) => {
  try {
    const expectedSecret = process.env.ARCHIVE_WEBHOOK_SECRET?.trim() || '';
    if (expectedSecret) {
      const provided = String(req.headers['x-archive-webhook-secret'] || '');
      if (!provided || !timingSafeMatch(provided, expectedSecret)) {
        return res.status(401).json({ ok: false, error: 'Invalid webhook secret.' });
      }
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const providerRaw = String(body.provider || 'json_archive') as ProviderName;
    const provider: ProviderName = ALLOWED_PROVIDERS.has(providerRaw) ? providerRaw : 'json_archive';
    const rawItems = Array.isArray(body.matches)
      ? body.matches
      : body.match
      ? [body.match]
      : [body];

    const parsed = parseStatsBombOrOptaRecords(rawItems, provider === 'opta' ? 'opta' : 'statsbomb');
    const tagged = parsed.matches.map((m) => ({ ...m, provider }));
    const result = await ingestNormalizedBundle({
      provider,
      matches: tagged,
      malformed: parsed.malformed,
      checkpointKey: `${provider}:webhook:live`,
      workerMode: 'live',
      nextStatus: 'completed',
    });

    return res.json({ ok: true, mode: 'webhook', ...result });
  } catch (err) {
    return sendSafeServerError(res, err, 'live webhook ingest');
  }
});

// GET /api/global-archive/live/stream (SSE live upsert notifications)
router.get('/live/stream', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const writeEvent = (payload: unknown) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  writeEvent({
    type: 'heartbeat',
    timestamp: new Date().toISOString(),
    summary: 'Connected to Apex 90 Global Archive live sync stream',
  });

  const unsubscribe = subscribeArchiveLiveEvents((evt) => {
    writeEvent(evt);
  });

  const heartbeatTimer = setInterval(() => {
    writeEvent({
      type: 'heartbeat',
      timestamp: new Date().toISOString(),
      summary: 'ping',
    });
  }, 25_000);

  res.on('close', () => {
    if (!res.writableEnded) {
      closed = true;
    }
    clearInterval(heartbeatTimer);
    unsubscribe();
  });
});

export default router;
