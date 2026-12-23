import express, { type Request, type Response } from 'express';
import {
  APEX90_FRESH_RULESET_V1,
  ensureRulesetPersistedInMemory,
} from '../services/apex90Ruleset.ts';
import { extractPgErrorMessage, pool } from '../src/db/index.ts';

const router = express.Router();
const ALLOWED_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
const ALLOWED_MEMORY_TYPES = new Set(['fact', 'preference', 'episodic', 'rule']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseVector1536(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length !== 1536) return null;
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== 'number' || !Number.isFinite(raw[i])) return null;
  }
  return `[${raw.join(',')}]`;
}

// POST /api/conversations — create a conversation thread
router.post('/', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = String(body.userId || '').trim().slice(0, 128);
    if (!userId) {
      return res.status(400).json({ ok: false, error: 'userId is required.' });
    }
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 240) : null;
    const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 4000) : null;

    const inserted = await pool.query(
      `INSERT INTO conversations (user_id, title, summary)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, title, summary, created_at_utc, updated_at_utc`,
      [userId, title, summary]
    );
    return res.status(201).json({ ok: true, conversation: inserted.rows[0] });
  } catch (err) {
    console.error('[conversations] create:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to create conversation.' });
  }
});

// GET /api/conversations?userId=...&limit=30
router.get('/', async (req: Request, res: Response) => {
  try {
    const userId = String(req.query.userId || '').trim().slice(0, 128);
    if (!userId) {
      return res.status(400).json({ ok: false, error: 'userId query parameter is required.' });
    }
    const limitRaw = Number.parseInt(String(req.query.limit ?? '30'), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 30;

    const rows = await pool.query(
      `SELECT id, user_id, title, summary, created_at_utc, updated_at_utc
         FROM conversations
        WHERE user_id = $1
        ORDER BY updated_at_utc DESC
        LIMIT $2`,
      [userId, limit]
    );
    return res.json({ ok: true, items: rows.rows });
  } catch (err) {
    console.error('[conversations] list:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to list conversations.' });
  }
});

// POST /api/conversations/memories — store a distilled long-term memory (optional 1536-dim vector)
router.post('/memories', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = String(body.userId || '').trim().slice(0, 128);
    const content = String(body.content || '').trim();
    const memoryType = String(body.memoryType || 'episodic').trim().toLowerCase();
    const sourceConvoId =
      typeof body.sourceConvoId === 'string' && UUID_REGEX.test(body.sourceConvoId.trim())
        ? body.sourceConvoId.trim()
        : null;

    if (!userId || !content) {
      return res.status(400).json({ ok: false, error: 'userId and content are required.' });
    }
    if (!ALLOWED_MEMORY_TYPES.has(memoryType)) {
      return res.status(400).json({ ok: false, error: 'memoryType must be fact, preference, episodic, or rule.' });
    }
    const vecLiteral = body.embedding !== undefined ? parseVector1536(body.embedding) : null;
    if (body.embedding !== undefined && vecLiteral === null) {
      return res.status(400).json({ ok: false, error: 'embedding must be an array of 1536 finite numbers.' });
    }

    const inserted = await pool.query(
      `INSERT INTO agent_memories (user_id, source_convo_id, memory_type, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)
       RETURNING id, user_id, source_convo_id, memory_type, content, created_at_utc`,
      [userId, sourceConvoId, memoryType, content.slice(0, 8000), vecLiteral]
    );
    return res.status(201).json({ ok: true, memory: inserted.rows[0] });
  } catch (err) {
    console.error('[conversations/memories] create:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to save memory.' });
  }
});

// POST /api/conversations/memories/search — semantic vector search or text filter
router.post('/memories/search', async (req: Request, res: Response) => {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const userId = String(body.userId || '').trim().slice(0, 128);
    if (!userId) {
      return res.status(400).json({ ok: false, error: 'userId is required.' });
    }
    const limitRaw = Number.parseInt(String(body.limit ?? '10'), 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, limitRaw)) : 10;
    const memoryType =
      typeof body.memoryType === 'string' && ALLOWED_MEMORY_TYPES.has(body.memoryType.trim().toLowerCase())
        ? body.memoryType.trim().toLowerCase()
        : null;
    const vecLiteral = body.embedding !== undefined ? parseVector1536(body.embedding) : null;

    if (vecLiteral) {
      const result = memoryType
        ? await pool.query(
            `SELECT id, user_id, source_convo_id, memory_type, content, created_at_utc,
                    1 - (embedding <=> $1::vector) AS similarity
               FROM agent_memories
              WHERE user_id = $2 AND memory_type = $3 AND embedding IS NOT NULL
              ORDER BY embedding <=> $1::vector ASC
              LIMIT $4`,
            [vecLiteral, userId, memoryType, limit]
          )
        : await pool.query(
            `SELECT id, user_id, source_convo_id, memory_type, content, created_at_utc,
                    1 - (embedding <=> $1::vector) AS similarity
               FROM agent_memories
              WHERE user_id = $2 AND embedding IS NOT NULL
              ORDER BY embedding <=> $1::vector ASC
              LIMIT $3`,
            [vecLiteral, userId, limit]
          );
      return res.json({ ok: true, mode: 'vector', items: result.rows });
    }

    const q = typeof body.query === 'string' ? body.query.trim() : '';
    const params: unknown[] = [userId];
    const clauses = ['user_id = $1'];
    if (memoryType) {
      params.push(memoryType);
      clauses.push(`memory_type = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      clauses.push(`content ILIKE $${params.length}`);
    }
    params.push(limit);

    const result = await pool.query(
      `SELECT id, user_id, source_convo_id, memory_type, content, created_at_utc
         FROM agent_memories
        WHERE ${clauses.join(' AND ')}
        ORDER BY created_at_utc DESC
        LIMIT $${params.length}`,
      params
    );
    return res.json({ ok: true, mode: 'text', items: result.rows });
  } catch (err) {
    console.error('[conversations/memories] search:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to search memories.' });
  }
});

// GET /api/conversations/rules/active — returns active ruleset & persisted agent_memories record
router.get('/rules/active', async (_req: Request, res: Response) => {
  try {
    const persisted = await ensureRulesetPersistedInMemory(pool);
    return res.json({
      ok: true,
      ruleset: APEX90_FRESH_RULESET_V1,
      memoryRecord: {
        id: persisted.id,
        userId: 'system',
        memoryType: 'rule',
        newlyPersisted: persisted.inserted,
      },
    });
  } catch (err) {
    console.error('[conversations/rules] active:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to load active ruleset.' });
  }
});

// GET /api/conversations/:id — load conversation + exact message history
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid conversation UUID.' });
    }
    const convo = await pool.query(
      `SELECT id, user_id, title, summary, created_at_utc, updated_at_utc
         FROM conversations WHERE id = $1 LIMIT 1`,
      [id]
    );
    if (convo.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'Conversation not found.' });
    }
    const msgs = await pool.query(
      `SELECT id, conversation_id, role, content, metadata_json, created_at_utc
         FROM messages
        WHERE conversation_id = $1
        ORDER BY created_at_utc ASC, id ASC`,
      [id]
    );
    return res.json({ ok: true, conversation: convo.rows[0], messages: msgs.rows });
  } catch (err) {
    console.error('[conversations] get:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to load conversation.' });
  }
});

// POST /api/conversations/:id/messages — append message & bump conversation updated_at_utc
router.post('/:id/messages', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid conversation UUID.' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const role = String(body.role || '').trim().toLowerCase();
    const content = String(body.content || '').trim();
    if (!ALLOWED_ROLES.has(role)) {
      return res.status(400).json({ ok: false, error: 'role must be user, assistant, system, or tool.' });
    }
    if (!content) {
      return res.status(400).json({ ok: false, error: 'content is required.' });
    }
    const metadataJson =
      body.metadataJson && typeof body.metadataJson === 'object' && !Array.isArray(body.metadataJson)
        ? body.metadataJson
        : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const exists = await client.query(`SELECT id FROM conversations WHERE id = $1 LIMIT 1`, [id]);
      if (exists.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Conversation not found.' });
      }
      const inserted = await client.query(
        `INSERT INTO messages (conversation_id, role, content, metadata_json)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING id, conversation_id, role, content, metadata_json, created_at_utc`,
        [id, role, content.slice(0, 32000), metadataJson ? JSON.stringify(metadataJson) : null]
      );
      await client.query(`UPDATE conversations SET updated_at_utc = NOW() WHERE id = $1`, [id]);
      await client.query('COMMIT');
      return res.status(201).json({ ok: true, message: inserted.rows[0] });
    } catch (innerErr) {
      await client.query('ROLLBACK');
      throw innerErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[conversations/messages] create:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to save message.' });
  }
});

// DELETE /api/conversations/:id (cascades messages, sets source_convo_id = NULL on memories)
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!UUID_REGEX.test(id)) {
      return res.status(400).json({ ok: false, error: 'Invalid conversation UUID.' });
    }
    const deleted = await pool.query(`DELETE FROM conversations WHERE id = $1 RETURNING id`, [id]);
    if (deleted.rowCount === 0) {
      return res.status(404).json({ ok: false, error: 'Conversation not found.' });
    }
    return res.json({ ok: true, deleted: id });
  } catch (err) {
    console.error('[conversations] delete:', extractPgErrorMessage(err));
    return res.status(500).json({ ok: false, error: 'Unable to delete conversation.' });
  }
});

export default router;
