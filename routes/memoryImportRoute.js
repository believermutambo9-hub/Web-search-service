/**
 * Express Router for Bulk Historical Match Imports (`POST /api/memory/import`)
 *
 * Uses the shared SQLite connection and unified importer from
 * `services/memoryService.js`. Supports JSON arrays/envelopes (`<= 10mb`)
 * as well as `text/csv` / `application/csv` payloads.
 */

import express from 'express';
import { logger } from '../services/logger.js';
import { ensureMemoryReady, importMatchRecords } from '../services/memoryService.js';

export function createMemoryImportRouter() {
  const router = express.Router();

  router.post('/import', (req, res) => {
    try {
      ensureMemoryReady();

      const defaultCompetition =
        typeof req.query?.competition === 'string' && req.query.competition.trim()
          ? req.query.competition.trim()
          : typeof req.body?.competition === 'string' && req.body.competition.trim()
            ? req.body.competition.trim()
            : undefined;

      const defaultSourceUrl =
        typeof req.query?.sourceUrl === 'string' && req.query.sourceUrl.trim()
          ? req.query.sourceUrl.trim()
          : typeof req.body?.sourceUrl === 'string' && req.body.sourceUrl.trim()
            ? req.body.sourceUrl.trim()
            : undefined;

      const body = req.body;

      if (body === undefined || body === null) {
        return res.status(400).json({
          ok: false,
          error:
            'Request body is required. Send a JSON array, { records: [...] }, { csv: "..." }, or raw text/csv.',
        });
      }

      if (typeof body === 'string') {
        if (!body.trim()) {
          return res.status(400).json({
            ok: false,
            error: 'CSV payload is empty.',
          });
        }
      } else if (!Array.isArray(body)) {
        if (typeof body !== 'object') {
          return res.status(400).json({
            ok: false,
            error: 'Unsupported request body format. Expected JSON or CSV.',
          });
        }
        const hasPayload =
          typeof body.csv === 'string' ||
          Array.isArray(body.records) ||
          Array.isArray(body.matches);
        if (!hasPayload) {
          return res.status(400).json({
            ok: false,
            error:
              'Invalid JSON payload. Expected an array of match objects or { records | matches | csv }.',
          });
        }
      }

      const result = importMatchRecords(body, {
        competition: defaultCompetition,
        sourceUrl: defaultSourceUrl,
      });

      logger.memory(
        'API_IMPORT',
        result.imported,
        `skipped=${result.skipped}, settled=${result.settledPredictions}`,
      );

      return res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to import match records.';
      const isClientFormatError =
        /malformed csv|expected an array|csv input|invalid|unsupported/i.test(message);

      if (isClientFormatError) {
        return res.status(400).json({
          ok: false,
          error: message,
        });
      }

      logger.error('POST /api/memory/import database error', message);
      return res.status(500).json({
        ok: false,
        error: 'Database error while importing match records.',
      });
    }
  });

  return router;
}

export const memoryImportRouter = createMemoryImportRouter();
export default memoryImportRouter;
