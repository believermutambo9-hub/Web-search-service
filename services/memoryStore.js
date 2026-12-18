/**
 * Apex 90 Persistent Long-Term Memory Store (`services/memoryStore.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Manages `agent_memories` (durable user preferences, league quirks, team notes,
 * post-settlement lessons, and session facts) plus `conversation_turns` inside
 * `FOOTBALL_DB_PATH` (`node:sqlite`), with CAT timestamps, pinning protection,
 * safe LIKE + token keyword ranking (zero FTS5 dependency), and JSON backup/restore.
 */

import { getDb, ensureMemoryReady } from './memoryService.js';
import { logger } from './logger.js';
import { TIMEZONE } from './zambiaTime.js';

export const AGENT_MEMORY_TYPES = Object.freeze([
  'preference',
  'league_quirk',
  'team_note',
  'lesson_learned',
  'session_fact',
]);

export const MAX_MEMORY_CONTENT_CHARS = 500;
export const MAX_MEMORY_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MB

let schemaEnsured = false;

export function formatMemoryTimestampCat(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const safeDate = Number.isNaN(d.getTime()) ? new Date() : d;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(safeDate);
  const pick = (t) => parts.find((p) => p.type === t)?.value || '00';
  const hour = pick('hour') === '24' ? '00' : pick('hour');
  return `${pick('year')}-${pick('month')}-${pick('day')} ${hour}:${pick('minute')}:${pick('second')} CAT`;
}

export function normalizeMemoryType(rawType = '') {
  const cleaned = String(rawType || '').trim().toLowerCase();
  if (AGENT_MEMORY_TYPES.includes(cleaned)) return cleaned;
  return 'preference';
}

export function deriveSubjectKey(content = '', explicitKey = '') {
  const rawKey = String(explicitKey || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\-_:. ]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (rawKey) return rawKey;

  const words = String(content || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 4);
  if (words.length > 0) {
    return words.join('-').slice(0, 64);
  }
  return 'manual-note';
}

export function ensureLongTermMemorySchema() {
  ensureMemoryReady();
  const db = getDb();
  if (!db) return null;

  if (!schemaEnsured) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        memory_type TEXT NOT NULL,
        subject_key TEXT NOT NULL,
        content TEXT NOT NULL,
        confidence REAL DEFAULT 0.85,
        source_ref TEXT DEFAULT 'chat',
        is_pinned INTEGER DEFAULT 0,
        created_at_cat TEXT NOT NULL,
        updated_at_cat TEXT NOT NULL,
        expires_at_cat TEXT
      );

      CREATE TABLE IF NOT EXISTS conversation_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        referenced_fixtures_json TEXT,
        created_at_cat TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_memories_type_subj
        ON agent_memories(memory_type, subject_key);
      CREATE INDEX IF NOT EXISTS idx_agent_memories_pinned_updated
        ON agent_memories(is_pinned DESC, updated_at_cat DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_turns_session
        ON conversation_turns(session_id, id DESC);
    `);

    // Safe migration check for pre-existing DBs missing `is_pinned`
    const cols = db.prepare(`PRAGMA table_info(agent_memories)`).all();
    const hasPinned = cols.some((c) => c.name === 'is_pinned');
    if (!hasPinned) {
      db.exec(`ALTER TABLE agent_memories ADD COLUMN is_pinned INTEGER DEFAULT 0`);
    }

    schemaEnsured = true;
    logger.mem('SCHEMA_READY', 'agent_memories & conversation_turns verified');
  }

  return db;
}

function hydrateAgentMemoryRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    memory_type: String(row.memory_type || 'preference'),
    subject_key: String(row.subject_key || 'manual-note'),
    content: String(row.content || ''),
    confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0.85,
    source_ref: String(row.source_ref || 'chat'),
    is_pinned: Boolean(Number(row.is_pinned) === 1),
    created_at_cat: String(row.created_at_cat || ''),
    updated_at_cat: String(row.updated_at_cat || ''),
    expires_at_cat: row.expires_at_cat ? String(row.expires_at_cat) : null,
  };
}

/**
 * Purges expired unpinned memories (`expires_at_cat < nowCat` AND `COALESCE(is_pinned, 0) = 0`).
 * Never touches pinned rows.
 */
export function pruneExpiredUnpinnedMemories(nowCat = formatMemoryTimestampCat()) {
  const db = ensureLongTermMemorySchema();
  if (!db) return 0;
  try {
    const info = db
      .prepare(
        `DELETE FROM agent_memories
         WHERE COALESCE(is_pinned, 0) = 0
           AND expires_at_cat IS NOT NULL
           AND TRIM(expires_at_cat) != ''
           AND expires_at_cat < ?`,
      )
      .run(nowCat);
    return Number(info?.changes || 0);
  } catch {
    return 0;
  }
}

/**
 * Lists saved memories ordered `is_pinned DESC, updated_at_cat DESC, id DESC`.
 */
export function listAgentMemories({
  type = '',
  q = '',
  pinned = '',
  limit = 200,
} = {}) {
  const db = ensureLongTermMemorySchema();
  if (!db) {
    return {
      ok: false,
      totalCount: 0,
      pinnedCount: 0,
      memories: [],
    };
  }

  pruneExpiredUnpinnedMemories();

  const clauses = [];
  const params = [];

  const cleanType = String(type || '').trim().toLowerCase();
  if (cleanType && cleanType !== 'all' && AGENT_MEMORY_TYPES.includes(cleanType)) {
    clauses.push(`memory_type = ?`);
    params.push(cleanType);
  }

  if (pinned === 'true' || pinned === true || pinned === '1') {
    clauses.push(`COALESCE(is_pinned, 0) = 1`);
  } else if (pinned === 'false' || pinned === false || pinned === '0') {
    clauses.push(`COALESCE(is_pinned, 0) = 0`);
  }

  const cleanQ = String(q || '').trim();
  if (cleanQ) {
    const pattern = `%${cleanQ.replace(/[%_]/g, (m) => `\\${m}`)}%`;
    clauses.push(`(content LIKE ? ESCAPE '\\' OR subject_key LIKE ? ESCAPE '\\' OR memory_type LIKE ? ESCAPE '\\')`);
    params.push(pattern, pattern, pattern);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));

  const rows = db
    .prepare(
      `SELECT id, memory_type, subject_key, content, confidence, source_ref,
              COALESCE(is_pinned, 0) AS is_pinned, created_at_cat, updated_at_cat, expires_at_cat
       FROM agent_memories
       ${whereSql}
       ORDER BY COALESCE(is_pinned, 0) DESC, updated_at_cat DESC, id DESC
       LIMIT ?`,
    )
    .all(...params, safeLimit);

  const counts = db
    .prepare(
      `SELECT COUNT(*) AS totalCount,
              SUM(CASE WHEN COALESCE(is_pinned, 0) = 1 THEN 1 ELSE 0 END) AS pinnedCount
       FROM agent_memories`,
    )
    .get();

  return {
    ok: true,
    totalCount: Number(counts?.totalCount || 0),
    pinnedCount: Number(counts?.pinnedCount || 0),
    memories: rows.map(hydrateAgentMemoryRow).filter(Boolean),
  };
}

/**
 * Inserts or updates a memory row, avoiding exact duplicates.
 * Never alters `is_pinned = 1` back to 0 unless explicitly forced.
 */
export function upsertAgentMemory({
  memory_type = 'preference',
  subject_key = '',
  content = '',
  confidence = 0.9,
  source_ref = 'chat',
  is_pinned = false,
  expires_at_cat = null,
} = {}) {
  const db = ensureLongTermMemorySchema();
  if (!db) {
    return { ok: false, error: 'SQLite database unavailable.' };
  }

  const cleanContent = String(content || '').trim().replace(/\s+/g, ' ');
  if (!cleanContent) {
    return { ok: false, error: 'Memory content is required.' };
  }
  if (cleanContent.length > MAX_MEMORY_CONTENT_CHARS) {
    return {
      ok: false,
      error: `Memory content exceeds maximum length of ${MAX_MEMORY_CONTENT_CHARS} characters.`,
    };
  }

  const normType = normalizeMemoryType(memory_type);
  const normKey = deriveSubjectKey(cleanContent, subject_key);
  const numConf = Number.isFinite(Number(confidence))
    ? Math.max(0.1, Math.min(1, Number(confidence)))
    : 0.9;
  const normSource = String(source_ref || 'chat').trim().slice(0, 64) || 'chat';
  const pinnedInt = is_pinned ? 1 : 0;
  const nowCat = formatMemoryTimestampCat();
  const normExpires = pinnedInt === 1 ? null : expires_at_cat ? String(expires_at_cat).trim() : null;

  const exactExisting = db
    .prepare(
      `SELECT id, COALESCE(is_pinned, 0) AS is_pinned
       FROM agent_memories
       WHERE memory_type = ? AND LOWER(subject_key) = LOWER(?) AND LOWER(content) = LOWER(?)
       LIMIT 1`,
    )
    .get(normType, normKey, cleanContent);

  if (exactExisting) {
    const nextPinned = exactExisting.is_pinned === 1 || pinnedInt === 1 ? 1 : 0;
    db.prepare(
      `UPDATE agent_memories
       SET confidence = MAX(confidence, ?),
           source_ref = ?,
           is_pinned = ?,
           updated_at_cat = ?,
           expires_at_cat = CASE WHEN ? = 1 THEN NULL ELSE ? END
       WHERE id = ?`,
    ).run(numConf, normSource, nextPinned, nowCat, nextPinned, normExpires, exactExisting.id);

    const updated = db
      .prepare(`SELECT * FROM agent_memories WHERE id = ?`)
      .get(exactExisting.id);

    logger.mem('UPSERT_EXISTING', `${normType}:${normKey}`, { id: exactExisting.id });
    return {
      ok: true,
      created: false,
      memory: hydrateAgentMemoryRow(updated),
    };
  }

  const insertInfo = db
    .prepare(
      `INSERT INTO agent_memories (
         memory_type, subject_key, content, confidence, source_ref,
         is_pinned, created_at_cat, updated_at_cat, expires_at_cat
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(normType, normKey, cleanContent, numConf, normSource, pinnedInt, nowCat, nowCat, normExpires);

  const createdRow = db
    .prepare(`SELECT * FROM agent_memories WHERE id = ?`)
    .get(insertInfo.lastInsertRowid);

  logger.mem('CREATE', `${normType}:${normKey}`, { id: Number(insertInfo.lastInsertRowid) });
  return {
    ok: true,
    created: true,
    memory: hydrateAgentMemoryRow(createdRow),
  };
}

export function createManualAgentMemory(payload = {}) {
  return upsertAgentMemory({
    memory_type: payload.memory_type || 'preference',
    subject_key: payload.subject_key || '',
    content: payload.content || '',
    confidence: 1.0,
    source_ref: 'manual_ui',
    is_pinned: Boolean(payload.is_pinned),
    expires_at_cat: null,
  });
}

export function setAgentMemoryPinned(id, isPinned) {
  const db = ensureLongTermMemorySchema();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };

  const numId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(numId) || numId <= 0) {
    return { ok: false, statusCode: 400, error: 'Valid numeric memory id is required.' };
  }

  const existing = db.prepare(`SELECT id FROM agent_memories WHERE id = ?`).get(numId);
  if (!existing) {
    return { ok: false, statusCode: 404, error: `Memory #${numId} not found.` };
  }

  const pinnedInt = isPinned ? 1 : 0;
  const nowCat = formatMemoryTimestampCat();

  db.prepare(
    `UPDATE agent_memories
     SET is_pinned = ?,
         updated_at_cat = ?,
         expires_at_cat = CASE WHEN ? = 1 THEN NULL ELSE expires_at_cat END
     WHERE id = ?`,
  ).run(pinnedInt, nowCat, pinnedInt, numId);

  const updated = db.prepare(`SELECT * FROM agent_memories WHERE id = ?`).get(numId);
  logger.mem(pinnedInt ? 'PIN' : 'UNPIN', `#${numId}`);
  return {
    ok: true,
    memory: hydrateAgentMemoryRow(updated),
  };
}

export function deleteAgentMemoryById(id) {
  const db = ensureLongTermMemorySchema();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };

  const numId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(numId) || numId <= 0) {
    return { ok: false, statusCode: 400, error: 'Valid numeric memory id is required.' };
  }

  const info = db.prepare(`DELETE FROM agent_memories WHERE id = ?`).run(numId);
  if (!info || info.changes === 0) {
    return { ok: false, statusCode: 404, error: `Memory #${numId} not found.` };
  }

  logger.mem('DELETE', `#${numId}`);
  return { ok: true, deleted: true, id: numId };
}

/**
 * Deletes ONLY unpinned memories (`COALESCE(is_pinned, 0) = 0`) atomically inside a transaction.
 */
export function deleteUnpinnedAgentMemories() {
  const db = ensureLongTermMemorySchema();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };

  const clearedAtCat = formatMemoryTimestampCat();
  db.exec('BEGIN IMMEDIATE');
  try {
    const delInfo = db
      .prepare(`DELETE FROM agent_memories WHERE COALESCE(is_pinned, 0) = 0`)
      .run();
    const pinnedRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM agent_memories WHERE COALESCE(is_pinned, 0) = 1`)
      .get();
    db.exec('COMMIT');

    const deleted = Number(delInfo?.changes || 0);
    const remainingPinned = Number(pinnedRow?.cnt || 0);
    logger.mem('DELETE_UNPINNED', `deleted=${deleted}, remainingPinned=${remainingPinned}`);
    return {
      ok: true,
      deleted,
      remainingPinned,
      clearedAtCat,
    };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

export function exportAllAgentMemories() {
  const res = listAgentMemories({ limit: 500 });
  return {
    app: 'APEX90',
    schemaVersion: 1,
    timezone: TIMEZONE,
    exportedAtCat: formatMemoryTimestampCat(),
    count: res.memories.length,
    pinnedCount: res.pinnedCount,
    memories: res.memories,
  };
}

/**
 * Batch-imports JSON backup memories with validation, deduplication on
 * `(memory_type, subject_key, content)`, and pin-status promotion inside a single transaction.
 */
export function importAgentMemoriesBatch(rawMemories = []) {
  const db = ensureLongTermMemorySchema();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };
  if (!Array.isArray(rawMemories)) {
    return { ok: false, statusCode: 400, error: 'Expected "memories" array in JSON backup.' };
  }

  const total = rawMemories.length;
  let imported = 0;
  let skipped = 0;
  let invalid = 0;
  const nowCat = formatMemoryTimestampCat();

  const findDupStmt = db.prepare(
    `SELECT id, COALESCE(is_pinned, 0) AS is_pinned
     FROM agent_memories
     WHERE memory_type = ? AND LOWER(subject_key) = LOWER(?) AND LOWER(content) = LOWER(?)
     LIMIT 1`,
  );
  const upgradePinStmt = db.prepare(
    `UPDATE agent_memories
     SET is_pinned = 1,
         updated_at_cat = ?,
         expires_at_cat = NULL
     WHERE id = ?`,
  );
  const insertStmt = db.prepare(
    `INSERT INTO agent_memories (
       memory_type, subject_key, content, confidence, source_ref,
       is_pinned, created_at_cat, updated_at_cat, expires_at_cat
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of rawMemories) {
      if (!item || typeof item !== 'object') {
        invalid += 1;
        continue;
      }

      const content = String(item.content || '').trim().replace(/\s+/g, ' ');
      if (!content || content.length > MAX_MEMORY_CONTENT_CHARS) {
        invalid += 1;
        continue;
      }

      const memoryType = normalizeMemoryType(item.memory_type || 'preference');
      const subjectKey = deriveSubjectKey(content, item.subject_key || '');
      const confidence = Number.isFinite(Number(item.confidence))
        ? Math.max(0.1, Math.min(1, Number(item.confidence)))
        : 0.9;
      const sourceRef = String(item.source_ref || 'json_import').trim().slice(0, 64) || 'json_import';
      const isPinned = Boolean(item.is_pinned) ? 1 : 0;
      const createdAtCat =
        typeof item.created_at_cat === 'string' && item.created_at_cat.trim()
          ? item.created_at_cat.trim().slice(0, 40)
          : nowCat;
      const updatedAtCat =
        typeof item.updated_at_cat === 'string' && item.updated_at_cat.trim()
          ? item.updated_at_cat.trim().slice(0, 40)
          : nowCat;
      const expiresAtCat =
        isPinned === 1
          ? null
          : typeof item.expires_at_cat === 'string' && item.expires_at_cat.trim()
            ? item.expires_at_cat.trim().slice(0, 40)
            : null;

      const existing = findDupStmt.get(memoryType, subjectKey, content);
      if (existing) {
        if (isPinned === 1 && existing.is_pinned !== 1) {
          upgradePinStmt.run(nowCat, existing.id);
        }
        skipped += 1;
        continue;
      }

      insertStmt.run(
        memoryType,
        subjectKey,
        content,
        confidence,
        sourceRef,
        isPinned,
        createdAtCat,
        updatedAtCat,
        expiresAtCat,
      );
      imported += 1;
    }

    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }

  logger.mem('IMPORT', `imported=${imported}, skipped=${skipped}, invalid=${invalid}, total=${total}`);
  return {
    ok: true,
    imported,
    skipped,
    invalid,
    total,
  };
}

/**
 * Retrieves top relevant saved memories for a user query + active fixtures
 * using safe SQL LIKE + token keyword scoring (zero FTS5 dependency).
 * Always surfaces pinned preferences/lessons first.
 */
export function searchAgentMemoriesForContext({
  query = '',
  fixtures = [],
  limit = 8,
} = {}) {
  const db = ensureLongTermMemorySchema();
  if (!db) return [];

  pruneExpiredUnpinnedMemories();

  const fixtureText = Array.isArray(fixtures)
    ? fixtures
        .map((f) => `${f?.homeTeam || ''} ${f?.awayTeam || ''} ${f?.competition || ''}`)
        .join(' ')
    : '';
  const combinedQuery = `${String(query || '')} ${fixtureText}`.toLowerCase();
  const rawTokens = combinedQuery
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'that', 'this', 'what', 'why', 'how', 'you', 'your', 'can', 'from', 'match', 'game'].includes(w));
  const tokens = Array.from(new Set(rawTokens)).slice(0, 12);

  // Always pull pinned memories + latest candidates matching any token via safe LIKE
  const rows = db
    .prepare(
      `SELECT id, memory_type, subject_key, content, confidence, source_ref,
              COALESCE(is_pinned, 0) AS is_pinned, created_at_cat, updated_at_cat, expires_at_cat
       FROM agent_memories
       ORDER BY COALESCE(is_pinned, 0) DESC, updated_at_cat DESC, id DESC
       LIMIT 200`,
    )
    .all();

  if (rows.length === 0) return [];

  const scored = rows.map((row) => {
    const hydrated = hydrateAgentMemoryRow(row);
    const hay = `${hydrated.subject_key} ${hydrated.content} ${hydrated.memory_type}`.toLowerCase();
    let score = hydrated.is_pinned ? 4 : 0;
    if (hydrated.memory_type === 'preference') score += 2.5;
    else if (hydrated.memory_type === 'lesson_learned') score += 1.5;

    let tokenHits = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) {
        tokenHits += 1;
        score += hydrated.subject_key.toLowerCase().includes(tok) ? 3.5 : 2.2;
      }
    }
    score += Number(hydrated.confidence || 0.8) * 0.5;
    return { memory: hydrated, score, tokenHits };
  });

  const maxLimit = Math.max(1, Math.min(15, Number(limit) || 8));
  return scored
    .filter((entry) => entry.memory.is_pinned || entry.memory.memory_type === 'preference' || entry.tokenHits > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxLimit)
    .map((entry) => entry.memory);
}

/**
 * Persists a single user or assistant turn in SQLite `conversation_turns`.
 */
export function appendConversationTurn({
  sessionId = 'default',
  role = 'user',
  content = '',
  referencedFixtures = null,
} = {}) {
  const db = ensureLongTermMemorySchema();
  if (!db) return null;

  const cleanSid = String(sessionId || 'default').trim().slice(0, 120) || 'default';
  const cleanRole = role === 'assistant' || role === 'model' ? 'assistant' : 'user';
  const cleanContent = String(content || '').trim();
  if (!cleanContent) return null;

  const refJson =
    Array.isArray(referencedFixtures) && referencedFixtures.length > 0
      ? JSON.stringify(referencedFixtures.slice(0, 20))
      : null;
  const createdCat = formatMemoryTimestampCat();

  const info = db
    .prepare(
      `INSERT INTO conversation_turns (session_id, role, content, referenced_fixtures_json, created_at_cat)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(cleanSid, cleanRole, cleanContent.slice(0, 8000), refJson, createdCat);

  return Number(info?.lastInsertRowid || 0);
}

export function getRecentConversationTurns(sessionId = 'default', limit = 12) {
  const db = ensureLongTermMemorySchema();
  if (!db) return [];

  const cleanSid = String(sessionId || 'default').trim().slice(0, 120) || 'default';
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 12));

  const rows = db
    .prepare(
      `SELECT id, session_id, role, content, referenced_fixtures_json, created_at_cat
       FROM conversation_turns
       WHERE session_id = ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(cleanSid, safeLimit)
    .reverse();

  return rows.map((r) => {
    let referencedFixtures = null;
    if (r.referenced_fixtures_json) {
      try {
        referencedFixtures = JSON.parse(r.referenced_fixtures_json);
      } catch {
        referencedFixtures = null;
      }
    }
    return {
      id: Number(r.id),
      session_id: r.session_id,
      role: r.role,
      content: r.content,
      referencedFixtures,
      created_at_cat: r.created_at_cat,
    };
  });
}

/**
 * Extracts explicit durable user preferences/lessons from conversational turns
 * (e.g. "Remember I prefer...", "Avoid Asian Handicap corners", "My default stake is 50 ZMW").
 */
export function extractAndStoreUserPreferences({
  message = '',
  sessionId = '',
  activeFixtures = [],
} = {}) {
  const clean = String(message || '').trim();
  if (!clean || clean.length < 10) return [];

  const saved = [];
  const lower = clean.toLowerCase();
  const isExplicitRemember =
    /\b(remember|save\s+(?:this\s+)?note|note\s+that|keep\s+in\s+mind|my\s+preference|i\s+(?:always\s+)?prefer|never\s+(?:pick|suggest|recommend|bet)|always\s+(?:avoid|skip|check|focus\s+on)|stick\s+to|stop\s+picking)\b/i.test(
      clean,
    );

  if (!isExplicitRemember) {
    return saved;
  }

  // Classify extracted preference cleanly
  let memoryType = 'preference';
  let subjectKey = '';
  if (/\b(premier\s+league|championship|la\s+liga|serie\s+a|bundesliga|ligue\s+1|liga\s+mx|k\s*league|zambia\s+super)\b/i.test(clean)) {
    const m = clean.match(/\b(premier\s+league|championship|la\s+liga|serie\s+a|bundesliga|ligue\s+1|liga\s+mx|k\s*league|zambia\s+super(?:\s+league)?)\b/i);
    if (m) {
      subjectKey = deriveSubjectKey(m[1], m[1]);
      if (/\b(quirk|cards|corners|low\s+scoring|physical|tempo)\b/i.test(lower)) {
        memoryType = 'league_quirk';
      }
    }
  } else if (Array.isArray(activeFixtures) && activeFixtures.length === 1) {
    const fx = activeFixtures[0];
    if (fx?.homeTeam && lower.includes(String(fx.homeTeam).toLowerCase())) {
      memoryType = 'team_note';
      subjectKey = deriveSubjectKey(fx.homeTeam, fx.homeTeam);
    } else if (fx?.awayTeam && lower.includes(String(fx.awayTeam).toLowerCase())) {
      memoryType = 'team_note';
      subjectKey = deriveSubjectKey(fx.awayTeam, fx.awayTeam);
    }
  }

  const trimmedNote = clean
    .replace(/^(?:hey\s+|please\s+|apex\s*90[,:]?\s*)/i, '')
    .replace(/^remember(?:\s+that)?[,:]?\s*/i, '')
    .trim()
    .slice(0, MAX_MEMORY_CONTENT_CHARS);

  if (trimmedNote.length >= 8) {
    const res = upsertAgentMemory({
      memory_type: memoryType,
      subject_key: subjectKey || deriveSubjectKey(trimmedNote),
      content: trimmedNote,
      confidence: 0.92,
      source_ref: sessionId ? `chat:${String(sessionId).slice(0, 32)}` : 'chat',
      is_pinned: false,
    });
    if (res.ok && res.memory) {
      saved.push(res.memory);
    }
  }

  return saved;
}

/**
 * Automatically records durable post-settlement lessons in `agent_memories`
 * when matches settle as `WON`, `LOST`, or `UNSUPPORTED_AUTO`.
 */
export function recordSettlementLessonMemory({
  row,
  status,
  ftScore = '',
  note = '',
} = {}) {
  if (!row || !['WON', 'LOST', 'UNSUPPORTED_AUTO'].includes(String(status || '').toUpperCase())) {
    return null;
  }

  const st = String(status).toUpperCase();
  const comp = String(row.competition || 'Unknown League').trim();
  const market = String(row.selected_market || 'Market').trim();
  const selection = String(row.single_outcome || '').trim();
  const certainty = Number(row.certainty_score || 0);
  const home = String(row.home_team || '').trim();
  const away = String(row.away_team || '').trim();

  let content = '';
  let subjectKey = `${comp}-${market}`;

  if (st === 'WON') {
    content = `Settlement WON in ${comp}: ${market} (${selection}) cleared at ${certainty}% certainty (${home} vs ${away}${ftScore ? `, FT ${ftScore}` : ''}).`;
  } else if (st === 'LOST') {
    content = `Settlement LOST in ${comp}: ${market} (${selection}) failed at ${certainty}% certainty (${home} vs ${away}${ftScore ? `, FT ${ftScore}` : ''}). ${note ? String(note).slice(0, 120) : ''}`.trim();
  } else {
    content = `Auto-settlement UNSUPPORTED in ${comp}: ${market} lacked post-match granular feed stats (${home} vs ${away}).`;
    subjectKey = `${comp}-feed-gap`;
  }

  return upsertAgentMemory({
    memory_type: st === 'UNSUPPORTED_AUTO' ? 'league_quirk' : 'lesson_learned',
    subject_key: deriveSubjectKey(subjectKey, subjectKey),
    content: content.slice(0, MAX_MEMORY_CONTENT_CHARS),
    confidence: st === 'LOST' ? 0.9 : 0.85,
    source_ref: `settlement:${row.id || 'auto'}`,
    is_pinned: false,
  });
}

export default {
  AGENT_MEMORY_TYPES,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_IMPORT_BYTES,
  formatMemoryTimestampCat,
  normalizeMemoryType,
  deriveSubjectKey,
  ensureLongTermMemorySchema,
  pruneExpiredUnpinnedMemories,
  listAgentMemories,
  upsertAgentMemory,
  createManualAgentMemory,
  setAgentMemoryPinned,
  deleteAgentMemoryById,
  deleteUnpinnedAgentMemories,
  exportAllAgentMemories,
  importAgentMemoriesBatch,
  searchAgentMemoriesForContext,
  appendConversationTurn,
  getRecentConversationTurns,
  extractAndStoreUserPreferences,
  recordSettlementLessonMemory,
};
