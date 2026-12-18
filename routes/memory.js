/**
 * Apex 90 Long-Term Memory REST Endpoints (`routes/memory.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Mounted on `/api/memory` BEFORE `memoryImportRouter` so agent-memory
 * CRUD, backup export/import, pinning, and `DELETE /api/memory/unpinned`
 * never collide with match-CSV bulk import (`POST /api/memory/import`).
 */

import express from 'express';
import {
  AGENT_MEMORY_TYPES,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_IMPORT_BYTES,
  createManualAgentMemory,
  deleteAgentMemoryById,
  deleteUnpinnedAgentMemories,
  exportAllAgentMemories,
  importAgentMemoriesBatch,
  listAgentMemories,
  setAgentMemoryPinned,
} from '../services/memoryStore.js';
import { logger } from '../services/logger.js';

const router = express.Router();

/**
 * GET /api/memory
 * Lists persistent agent memories (`is_pinned DESC, updated_at_cat DESC`).
 * Supports `?type=`, `?q=`, `?pinned=true|false`.
 */
router.get('/', (req, res) => {
  try {
    const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const pinned = typeof req.query.pinned === 'string' ? req.query.pinned.trim() : '';
    const limit = Number.isFinite(Number(req.query.limit)) ? Number(req.query.limit) : 200;

    const result = listAgentMemories({ type, q, pinned, limit });
    return res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to list saved memories.';
    logger.error('GET /api/memory failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to load long-term memories.' });
  }
});

/**
 * POST /api/memory
 * Quick-adds a manual user note (`source_ref: 'manual_ui'`, `confidence: 1.0`).
 */
router.post('/', (req, res) => {
  try {
    const body = req.body ?? {};
    const rawType = typeof body.memory_type === 'string' ? body.memory_type.trim().toLowerCase() : 'preference';
    const memoryType = AGENT_MEMORY_TYPES.includes(rawType) ? rawType : 'preference';
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    const subjectKey = typeof body.subject_key === 'string' ? body.subject_key.trim() : '';
    const isPinned = Boolean(body.is_pinned);

    if (!content) {
      return res.status(400).json({ ok: false, error: 'Memory "content" cannot be empty.' });
    }
    if (content.length > MAX_MEMORY_CONTENT_CHARS) {
      return res.status(400).json({
        ok: false,
        error: `Memory content must be ${MAX_MEMORY_CONTENT_CHARS} characters or fewer.`,
      });
    }

    const created = createManualAgentMemory({
      memory_type: memoryType,
      subject_key: subjectKey,
      content,
      is_pinned: isPinned,
    });

    if (!created.ok) {
      return res.status(400).json({ ok: false, error: created.error || 'Failed to save memory.' });
    }

    return res.status(201).json({
      ok: true,
      created: created.created,
      memory: created.memory,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to save manual memory.';
    logger.error('POST /api/memory failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to save memory note.' });
  }
});

/**
 * GET /api/memory/export
 * Downloads all saved agent memories as a clean JSON backup file.
 */
router.get('/export', (_req, res) => {
  try {
    const payload = exportAllAgentMemories();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="apex90-memories-backup.json"');
    return res.status(200).send(JSON.stringify(payload, null, 2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to export memories.';
    logger.error('GET /api/memory/export failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to export saved memories.' });
  }
});

/**
 * POST /api/memory/import
 * Imports agent memories when payload contains `{ memories: [...] }` (2 MB max),
 * or passes through via `next()` to `routes/memoryImportRoute.js` for CSV/match-records.
 */
router.post('/import', (req, res, next) => {
  try {
    if (!req.body || typeof req.body !== 'object' || !Array.isArray(req.body.memories)) {
      return next();
    }

    const byteSize = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    if (byteSize > MAX_MEMORY_IMPORT_BYTES) {
      return res.status(413).json({
        ok: false,
        error: 'Memory backup JSON exceeds the 2 MB maximum upload limit.',
      });
    }

    const summary = importAgentMemoriesBatch(req.body.memories);
    if (!summary.ok) {
      return res.status(summary.statusCode || 400).json({
        ok: false,
        error: summary.error || 'Failed to import memories backup.',
      });
    }

    return res.json(summary);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to import memory JSON.';
    logger.error('POST /api/memory/import (agent memories) failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to import saved memories backup.' });
  }
});

/**
 * DELETE /api/memory/unpinned
 * Clears ONLY non-pinned rows (`COALESCE(is_pinned, 0) = 0`), preserving pinned facts.
 * MUST stay registered BEFORE `DELETE /:id` so Express never casts "unpinned" as `:id`.
 */
router.delete('/unpinned', (_req, res) => {
  try {
    const result = deleteUnpinnedAgentMemories();
    if (!result.ok) {
      return res.status(result.statusCode || 500).json({
        ok: false,
        error: result.error || 'Failed to delete unpinned memories.',
      });
    }
    return res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to delete unpinned memories.';
    logger.error('DELETE /api/memory/unpinned failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to clear unpinned memories.' });
  }
});

/**
 * PATCH /api/memory/:id
 * Pins or unpins a specific memory row (`{ is_pinned: boolean }`).
 */
router.patch('/:id', (req, res, next) => {
  try {
    const rawId = String(req.params.id || '').trim();
    if (!/^\d+$/.test(rawId)) {
      return next();
    }
    const { is_pinned } = req.body ?? {};
    if (typeof is_pinned !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'Boolean "is_pinned" field is required.' });
    }

    const result = setAgentMemoryPinned(rawId, is_pinned);
    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        ok: false,
        error: result.error || 'Unable to update pin state.',
      });
    }
    return res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to update memory pin state.';
    logger.error('PATCH /api/memory/:id failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to update memory pin state.' });
  }
});

/**
 * DELETE /api/memory/:id
 * Deletes a single saved memory by numeric ID.
 */
router.delete('/:id', (req, res, next) => {
  try {
    const rawId = String(req.params.id || '').trim();
    if (!/^\d+$/.test(rawId)) {
      return next();
    }
    const result = deleteAgentMemoryById(rawId);
    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        ok: false,
        error: result.error || 'Failed to delete memory.',
      });
    }
    return res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Failed to delete memory.';
    logger.error('DELETE /api/memory/:id failed', msg);
    return res.status(500).json({ ok: false, error: 'Failed to delete memory.' });
  }
});

export default router;
