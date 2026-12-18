/**
 * Express Router for Apex 90 Verified Prediction Archive, Settlement & Scheduler
 * (`routes/archive.js`)
 * "Every Minute. Every Market. Pure Evidence."
 */

import express from 'express';
import { logger } from '../services/logger.js';
import { ensureMemoryReady } from '../services/memoryService.js';
import { listPredictionRuns, listVerifiedArchive } from '../services/predictionArchive.js';
import {
  getFootballProviderCooldownState,
  getVerifiedArchiveAccuracy,
  manualSettleArchiveRow,
} from '../services/settlementService.js';
import {
  getSettlementSchedulerStatus,
  runSchedulerCycle,
} from '../services/settlementScheduler.js';
import {
  getLeagueHistoryCoverage,
  importHistoricalRecordsFromText,
} from '../services/historicalIngestor.js';
import {
  createZmwSlip,
  deleteZmwSlip,
  listZmwSlipsAndSummary,
  manualSettleZmwSlip,
} from '../services/zmwSlipStore.js';
import { TIMEZONE } from '../services/zambiaTime.js';

const MAX_HISTORY_UPLOAD_BYTES = 15 * 1024 * 1024;

function parseMultipartFormData(rawBuffer, contentTypeHeader = '') {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    return { error: 'Empty multipart payload.' };
  }
  const boundaryMatch = String(contentTypeHeader || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    return { error: 'Missing multipart boundary header.' };
  }

  const sep = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from('\r\n\r\n');
  const fields = {};
  let file = null;

  let pos = rawBuffer.indexOf(sep);
  while (pos !== -1) {
    const startAfterSep = pos + sep.length;
    if (rawBuffer.subarray(startAfterSep, startAfterSep + 2).equals(Buffer.from('--'))) {
      break;
    }

    let partStart = startAfterSep;
    if (rawBuffer[partStart] === 0x0d && rawBuffer[partStart + 1] === 0x0a) {
      partStart += 2;
    }
    const nextPos = rawBuffer.indexOf(sep, partStart);
    if (nextPos === -1) break;

    let partEnd = nextPos;
    if (rawBuffer[partEnd - 2] === 0x0d && rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }

    const partBuf = rawBuffer.subarray(partStart, partEnd);
    const hdrEndIdx = partBuf.indexOf(headerSep);
    if (hdrEndIdx !== -1) {
      const headersText = partBuf.subarray(0, hdrEndIdx).toString('utf8');
      const bodyBuf = partBuf.subarray(hdrEndIdx + 4);
      const nameMatch = headersText.match(/name="([^"]+)"/i);
      const fileMatch = headersText.match(/filename="([^"]*)"/i);
      const fieldName = nameMatch?.[1] || '';

      if (fileMatch && fileMatch[1]) {
        file = {
          fieldName,
          filename: fileMatch[1],
          buffer: bodyBuf,
          sizeBytes: bodyBuf.length,
        };
      } else if (fieldName) {
        fields[fieldName] = bodyBuf.toString('utf8').trim();
      }
    }

    pos = nextPos;
  }

  return { file, fields };
}

export function createArchiveRouter() {
  const router = express.Router();

  /**
   * GET /api/archive/history-coverage
   * Returns per-league match counts, latest CAT match dates, and non-null stat feed coverage.
   */
  router.get('/history-coverage', (req, res) => {
    try {
      ensureMemoryReady();
      const season = typeof req.query?.season === 'string' ? req.query.season.trim() : '';
      const coverage = getLeagueHistoryCoverage({ season });
      return res.json({
        ...coverage,
        timezone: TIMEZONE,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load league history coverage.';
      logger.error('GET /api/archive/history-coverage failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to aggregate league history coverage.' });
    }
  });

  /**
   * POST /api/archive/import-history
   * Accepts multipart/form-data OR JSON { filename, content, leagueKeyOverride, seasonOverride }.
   * Validates .csv/.json extension (400) and 15 MB max file size (413), with zero external API quota used.
   */
  router.post(
    '/import-history',
    (req, res, next) => {
      if (req.is('multipart/form-data')) {
        return express.raw({ type: 'multipart/form-data', limit: '16mb' })(req, res, (err) => {
          if (err && err.type === 'entity.too.large') {
            return res.status(413).json({
              ok: false,
              error: 'Uploaded file exceeds the 15 MB maximum limit.',
            });
          }
          if (err) {
            return res.status(400).json({
              ok: false,
              error: 'Invalid multipart upload payload.',
            });
          }
          return next();
        });
      }
      return next();
    },
    (req, res) => {
      try {
        ensureMemoryReady();
        let filename = '';
        let content = '';
        let leagueKeyOverride = '';
        let seasonOverride = '';

        if (req.is('multipart/form-data')) {
          const parsed = parseMultipartFormData(req.body, req.headers['content-type']);
          if (parsed.error) {
            return res.status(400).json({ ok: false, error: parsed.error });
          }
          if (!parsed.file) {
            return res.status(400).json({
              ok: false,
              error: 'No .csv or .json file field attached in multipart upload.',
            });
          }
          if (parsed.file.sizeBytes > MAX_HISTORY_UPLOAD_BYTES) {
            return res.status(413).json({
              ok: false,
              error: 'Uploaded file exceeds the 15 MB maximum limit.',
            });
          }
          filename = parsed.file.filename;
          content = parsed.file.buffer.toString('utf8');
          leagueKeyOverride = parsed.fields?.leagueKeyOverride || parsed.fields?.league || '';
          seasonOverride = parsed.fields?.seasonOverride || parsed.fields?.season || '';
        } else {
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          filename = String(body.filename || '').trim();
          content = typeof body.content === 'string' ? body.content : '';
          leagueKeyOverride = String(body.leagueKeyOverride || '').trim();
          seasonOverride = String(body.seasonOverride || '').trim();

          if (!filename) {
            return res.status(400).json({
              ok: false,
              error: 'Missing filename (.csv or .json) in import payload.',
            });
          }
          if (Buffer.byteLength(content, 'utf8') > MAX_HISTORY_UPLOAD_BYTES) {
            return res.status(413).json({
              ok: false,
              error: 'Uploaded file exceeds the 15 MB maximum limit.',
            });
          }
        }

        const result = importHistoricalRecordsFromText({
          filename,
          content,
          leagueKeyOverride,
          seasonOverride,
        });

        if (!result.ok) {
          return res.status(result.statusCode || 400).json({
            ok: false,
            error: result.error || 'Historical import rejected.',
          });
        }

        return res.json({
          ...result,
          timezone: TIMEZONE,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Historical import failed.';
        logger.error('POST /api/archive/import-history failed', msg);
        return res.status(500).json({ ok: false, error: 'Failed to import historical matches.' });
      }
    },
  );

  /**
   * GET /api/archive/verified
   * Optional filters: ?date=YYYY-MM-DD, ?run_id=<number>, ?status=PENDING|WON|LOST|VOID|UNSUPPORTED_AUTO, ?limit=50
   */
  router.get('/verified', (req, res) => {
    try {
      ensureMemoryReady();
      const date = typeof req.query?.date === 'string' ? req.query.date.trim() : '';
      const runId = typeof req.query?.run_id === 'string' ? req.query.run_id.trim() : '';
      const status = typeof req.query?.status === 'string' ? req.query.status.trim() : '';
      const limit = req.query?.limit ? Number(req.query.limit) : 50;

      const records = listVerifiedArchive({ date, runId, status, limit });
      logger.archive('LIST_VERIFIED', `count=${records.length}${date ? ` date=${date}` : ''}${status ? ` status=${status}` : ''}`);
      return res.json({
        ok: true,
        timezone: TIMEZONE,
        count: records.length,
        records,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list verified archive.';
      logger.error('GET /api/archive/verified failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load verified prediction archive.' });
    }
  });

  /**
   * GET /api/archive/runs
   */
  router.get('/runs', (req, res) => {
    try {
      ensureMemoryReady();
      const limit = req.query?.limit ? Number(req.query.limit) : 25;
      const runs = listPredictionRuns({ limit });
      return res.json({
        ok: true,
        timezone: TIMEZONE,
        count: runs.length,
        runs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load prediction runs.';
      logger.error('GET /api/archive/runs failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load screenshot prediction runs.' });
    }
  });

  /**
   * POST /api/archive/settle
   * Triggers a quota-safe manual settlement cycle protected by the in-process `isRunning` mutex.
   */
  router.post('/settle', async (req, res) => {
    try {
      ensureMemoryReady();
      const preStatus = getSettlementSchedulerStatus();
      if (preStatus.isRunning) {
        return res.status(409).json({
          ok: false,
          busy: true,
          error: 'Settlement cycle already in progress — please wait.',
          scheduler: preStatus,
        });
      }

      const rawAge = req.body?.minMatchAgeHours;
      const minMatchAgeHours =
        rawAge !== undefined && rawAge !== null && Number.isFinite(Number(rawAge))
          ? Math.max(0, Math.min(72, Number(rawAge)))
          : undefined;

      const summary = await runSchedulerCycle({
        trigger: 'manual',
        minMatchAgeHours,
      });

      if (summary && summary.busy) {
        return res.status(409).json({
          ok: false,
          busy: true,
          error: summary.error || 'Settlement cycle already in progress — please wait.',
          scheduler: getSettlementSchedulerStatus(),
        });
      }

      const accuracy = getVerifiedArchiveAccuracy();
      const scheduler = getSettlementSchedulerStatus();

      return res.json({
        ok: Boolean(summary?.ok ?? true),
        timezone: TIMEZONE,
        summary,
        accuracy,
        scheduler,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Manual settlement failed.';
      logger.error('POST /api/archive/settle failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to settle pending predictions.' });
    }
  });

  /**
   * POST /api/archive/settle/:id/manual
   * Manually marks a PENDING or UNSUPPORTED_AUTO prediction as WON, LOST, or VOID.
   */
  router.post('/settle/:id/manual', (req, res) => {
    try {
      ensureMemoryReady();
      const { status, actualFtScore, settlementNote } = req.body ?? {};
      const outcome = manualSettleArchiveRow(req.params.id, {
        status,
        actualFtScore,
        settlementNote,
      });

      if (!outcome.ok) {
        return res.status(outcome.statusCode || 400).json({
          ok: false,
          error: outcome.error || 'Invalid manual settlement payload.',
        });
      }

      const accuracy = getVerifiedArchiveAccuracy();
      return res.json({
        ok: true,
        timezone: TIMEZONE,
        record: outcome.record,
        accuracy,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Manual row settlement failed.';
      logger.error('POST /api/archive/settle/:id/manual failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to update settlement record.' });
    }
  });

  /**
   * GET /api/archive/accuracy
   * Computes real overall win-rate, market/category breakdown, and certainty-band accuracy.
   */
  router.get('/accuracy', (_req, res) => {
    try {
      ensureMemoryReady();
      const accuracy = getVerifiedArchiveAccuracy();
      const scheduler = getSettlementSchedulerStatus();
      return res.json({
        ...accuracy,
        scheduler,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to compute archive accuracy.';
      logger.error('GET /api/archive/accuracy failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to compute verified archive accuracy.' });
    }
  });

  /**
   * GET /api/archive/scheduler-status
   * Returns lightweight scheduler state without triggering any external Football API calls.
   */
  router.get('/scheduler-status', (_req, res) => {
    try {
      ensureMemoryReady();
      const status = getSettlementSchedulerStatus();
      const cooldown = getFootballProviderCooldownState();
      return res.json({
        ok: true,
        timezone: TIMEZONE,
        ...status,
        cooldownProviders: cooldown.cooldownProviders,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to read scheduler status.';
      logger.error('GET /api/archive/scheduler-status failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to inspect settlement scheduler status.' });
    }
  });

  /**
   * GET /api/archive/zmw-slips
   * Lists tracked ZMW bet slips along with bankroll & ROI summary.
   */
  router.get('/zmw-slips', (req, res) => {
    try {
      ensureMemoryReady();
      const status = typeof req.query?.status === 'string' ? req.query.status.trim() : '';
      const limit = req.query?.limit ? Number(req.query.limit) : 40;
      const result = listZmwSlipsAndSummary({ status, limit });
      return res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to list ZMW slips.';
      logger.error('GET /api/archive/zmw-slips failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to load tracked ZMW slips.' });
    }
  });

  /**
   * POST /api/archive/zmw-slips
   * Saves a staged ZMW bet slip with per-leg odds & stake.
   */
  router.post('/zmw-slips', (req, res) => {
    try {
      ensureMemoryReady();
      const { title, slipType, stakeZmw, legs, sourceType } = req.body ?? {};
      const created = createZmwSlip({ title, slipType, stakeZmw, legs, sourceType });
      if (!created.ok) {
        return res.status(created.statusCode || 400).json({
          ok: false,
          error: created.error || 'Failed to save ZMW slip.',
        });
      }
      const list = listZmwSlipsAndSummary();
      return res.json({
        ok: true,
        slip: created.slip,
        summary: list.summary,
        slips: list.slips,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save ZMW slip.';
      logger.error('POST /api/archive/zmw-slips failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to save tracked ZMW slip.' });
    }
  });

  /**
   * POST /api/archive/zmw-slips/:id/settle
   */
  router.post('/zmw-slips/:id/settle', (req, res) => {
    try {
      ensureMemoryReady();
      const { status } = req.body ?? {};
      const outcome = manualSettleZmwSlip(req.params.id, { status });
      if (!outcome.ok) {
        return res.status(outcome.statusCode || 400).json({
          ok: false,
          error: outcome.error || 'Invalid ZMW slip settlement request.',
        });
      }
      const list = listZmwSlipsAndSummary();
      return res.json({
        ok: true,
        slip: outcome.slip,
        summary: list.summary,
        slips: list.slips,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to settle ZMW slip.';
      logger.error('POST /api/archive/zmw-slips/:id/settle failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to settle ZMW slip.' });
    }
  });

  /**
   * DELETE /api/archive/zmw-slips/:id
   */
  router.delete('/zmw-slips/:id', (req, res) => {
    try {
      ensureMemoryReady();
      const outcome = deleteZmwSlip(req.params.id);
      if (!outcome.ok) {
        return res.status(outcome.statusCode || 400).json({
          ok: false,
          error: outcome.error || 'Failed to delete ZMW slip.',
        });
      }
      const list = listZmwSlipsAndSummary();
      return res.json({
        ok: true,
        summary: list.summary,
        slips: list.slips,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete ZMW slip.';
      logger.error('DELETE /api/archive/zmw-slips/:id failed', msg);
      return res.status(500).json({ ok: false, error: 'Failed to delete ZMW slip.' });
    }
  });

  return router;
}

export const archiveRouter = createArchiveRouter();
export default archiveRouter;
