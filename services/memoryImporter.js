/**
 * Historical Match Importer (JSON & CSV -> shared SQLite match_history)
 *
 * Uses the shared database connection and auto-settlement hooks exported by
 * `services/memoryService.js` so CLI seeds, API imports, and internal syncs
 * follow one consistent normalization and deduplication pipeline.
 */

import { logger } from './logger.js';
import {
  buildCanonicalMatchId,
  getDb,
  settlePendingPredictionsForMatch,
  toIsoDate,
  upsertMatchRecord,
} from './memoryService.js';

const MAX_REPORTED_ERRORS = 25;

function parseOptionalInt(val) {
  if (val === null || val === undefined || val === '') return { provided: false, value: null };
  if (typeof val === 'number') {
    if (!Number.isInteger(val) || val < 0 || val > 50) return { provided: true, valid: false, value: null };
    return { provided: true, valid: true, value: val };
  }
  const str = String(val).trim();
  if (!str) return { provided: false, value: null };
  if (!/^\d+$/.test(str)) return { provided: true, valid: false, value: null };
  const parsed = Number.parseInt(str, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 50) {
    return { provided: true, valid: false, value: null };
  }
  return { provided: true, valid: true, value: parsed };
}

function parseOptionalFloat(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = typeof val === 'number' ? val : Number.parseFloat(String(val).trim());
  if (!Number.isFinite(num) || num < 0 || num > 30) return null;
  return Number(num.toFixed(3));
}

function parseFlexibleDate(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  }
  const str = String(raw).trim();
  if (!str || /^(na|n\/a|null|none|tbd|unknown|-)$/i.test(str)) return null;

  // YYYY-MM-DD or ISO timestamp
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    return str.slice(0, 10);
  }

  // DD/MM/YYYY or DD/MM/YY (common in football CSV feeds)
  const slashMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (slashMatch) {
    const p1 = Number.parseInt(slashMatch[1], 10);
    const p2 = Number.parseInt(slashMatch[2], 10);
    let yr = Number.parseInt(slashMatch[3], 10);
    if (yr < 100) yr += yr >= 70 ? 1900 : 2000;
    // Treat first number as day unless > 12 or second > 12
    const day = p2 > 12 ? p2 : p1;
    const month = p2 > 12 ? p1 : p2;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(yr).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const parsedMs = Date.parse(str);
  if (!Number.isNaN(parsedMs)) {
    return new Date(parsedMs).toISOString().slice(0, 10);
  }
  const fallback = toIsoDate(str);
  return /^\d{4}-\d{2}-\d{2}$/.test(fallback) ? fallback : null;
}

/**
 * RFC-4180 compliant CSV parser supporting BOM stripping, quoted cells, and CRLF/LF.
 */
export function parseCsvRecords(csvText) {
  if (typeof csvText !== 'string') {
    throw new Error('CSV input must be a string.');
  }
  const clean = csvText.replace(/^\uFEFF/, '').trim();
  if (!clean) return [];

  const rows = [];
  let currentRow = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentCell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentCell.trim());
      currentCell = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((c) => c !== '')) rows.push(currentRow);
      currentRow = [];
      currentCell = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentCell.trim());
      if (currentRow.some((c) => c !== '')) rows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: unterminated quoted field.');
  }

  currentRow.push(currentCell.trim());
  if (currentRow.some((c) => c !== '')) {
    rows.push(currentRow);
  }

  if (rows.length < 2) {
    return [];
  }

  const headers = rows[0].map((h) => h.trim());
  if (headers.length < 2) {
    throw new Error('Malformed CSV: header row must include multiple columns.');
  }

  const objects = [];
  for (let r = 1; r < rows.length; r += 1) {
    const vals = rows[r];
    if (vals.length === 1 && vals[0] === '') continue;
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = vals[c] ?? '';
    }
    objects.push(obj);
  }
  return objects;
}

function getField(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== '') {
      return obj[k];
    }
  }
  const lowerMap = new Map();
  for (const existingKey of Object.keys(obj)) {
    lowerMap.set(existingKey.toLowerCase(), obj[existingKey]);
  }
  for (const k of keys) {
    const found = lowerMap.get(k.toLowerCase());
    if (found !== undefined && found !== '') return found;
  }
  return undefined;
}

const DIVISION_NAME_MAP = {
  E0: 'Premier League',
  E1: 'EFL Championship',
  E2: 'EFL League One',
  E3: 'EFL League Two',
  EC: 'National League (England)',
  SC0: 'Scottish Premiership',
  SC1: 'Scottish Championship',
  SC2: 'Scottish League One',
  SC3: 'Scottish League Two',
  D1: 'Bundesliga',
  D2: '2. Bundesliga',
  I1: 'Serie A',
  I2: 'Serie B',
  SP1: 'La Liga',
  SP2: 'La Liga 2',
  F1: 'Ligue 1',
  F2: 'Ligue 2',
  N1: 'Eredivisie',
  B1: 'Belgian Pro League',
  P1: 'Primeira Liga',
  T1: 'Turkish Super Lig',
  G1: 'Greek Super League',
};

export function normalizeMatchRecord(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Record must be a non-null object.' };
  }

  const homeTeam = String(
    getField(raw, ['home_team', 'homeTeam', 'homeName', 'HomeTeam', 'Home', 'home']) || '',
  ).trim();
  const awayTeam = String(
    getField(raw, ['away_team', 'awayTeam', 'awayName', 'AwayTeam', 'Away', 'away']) || '',
  ).trim();

  if (!homeTeam || !awayTeam) {
    return { error: 'Missing required home_team or away_team.' };
  }
  if (homeTeam.toLowerCase() === awayTeam.toLowerCase()) {
    return { error: `Home and away teams cannot match (${homeTeam}).` };
  }

  const rawDate = getField(raw, ['date', 'match_date', 'kickoffUtc', 'utcDate', 'Date', 'matchDate']);
  const parsedDate = parseFlexibleDate(rawDate);
  if (!parsedDate) {
    return { error: `Missing or invalid match date for ${homeTeam} vs ${awayTeam}.` };
  }

  const homeScoreRes = parseOptionalInt(
    getField(raw, ['home_score', 'homeScore', 'homeGoals', 'home_goals', 'FTHG', 'HG']),
  );
  const awayScoreRes = parseOptionalInt(
    getField(raw, ['away_score', 'awayScore', 'awayGoals', 'away_goals', 'FTAG', 'AG']),
  );

  if ((homeScoreRes.provided && !homeScoreRes.valid) || (awayScoreRes.provided && !awayScoreRes.valid)) {
    return { error: `Invalid score values for ${homeTeam} vs ${awayTeam}.` };
  }
  if (homeScoreRes.provided !== awayScoreRes.provided) {
    return { error: `Incomplete scoreline for ${homeTeam} vs ${awayTeam}.` };
  }

  const rawComp = String(
    getField(raw, ['competition', 'league', 'League', 'division', 'Div']) ||
      defaults.competition ||
      'Global Football',
  ).trim();
  const competition = DIVISION_NAME_MAP[rawComp.toUpperCase()] || rawComp || 'Global Football';

  const rawHt = getField(raw, ['ht_score', 'htScore']);
  const hthg = parseOptionalInt(getField(raw, ['htHomeGoals', 'ht_home_goals', 'HTHG']));
  const htag = parseOptionalInt(getField(raw, ['htAwayGoals', 'ht_away_goals', 'HTAG']));
  const htScore = rawHt
    ? String(rawHt).trim()
    : hthg.valid && htag.valid
      ? `${hthg.value}-${htag.value}`
      : null;

  const xgHome = parseOptionalFloat(getField(raw, ['xg_home', 'xgHome', 'home_xg', 'homeXg']));
  const xgAway = parseOptionalFloat(getField(raw, ['xg_away', 'xgAway', 'away_xg', 'awayXg']));

  const hs = parseOptionalInt(getField(raw, ['shots_home', 'shotsHome', 'HS']));
  const as = parseOptionalInt(getField(raw, ['shots_away', 'shotsAway', 'AS']));
  const hst = parseOptionalInt(getField(raw, ['shots_on_target_home', 'shotsOnTargetHome', 'HST']));
  const ast = parseOptionalInt(getField(raw, ['shots_on_target_away', 'shotsOnTargetAway', 'AST']));

  const explicitCorners = parseOptionalInt(getField(raw, ['corners_total', 'cornersTotal']));
  const hc = parseOptionalInt(getField(raw, ['cornersHome', 'corners_home', 'HC']));
  const ac = parseOptionalInt(getField(raw, ['cornersAway', 'corners_away', 'AC']));
  const cornersHome = hc.valid ? hc.value : null;
  const cornersAway = ac.valid ? ac.value : null;
  const cornersTotal = explicitCorners.valid
    ? explicitCorners.value
    : cornersHome !== null && cornersAway !== null
      ? cornersHome + cornersAway
      : null;

  const explicitCards = parseOptionalInt(getField(raw, ['cards_total', 'cardsTotal']));
  const ch = parseOptionalInt(getField(raw, ['cardsHome', 'cards_home']));
  const ca = parseOptionalInt(getField(raw, ['cardsAway', 'cards_away']));
  const hy = parseOptionalInt(getField(raw, ['HY']));
  const ay = parseOptionalInt(getField(raw, ['AY']));
  const hr = parseOptionalInt(getField(raw, ['HR']));
  const ar = parseOptionalInt(getField(raw, ['AR']));

  const cardsHome = ch.valid
    ? ch.value
    : hy.valid || hr.valid
      ? (hy.value || 0) + (hr.value || 0)
      : null;
  const cardsAway = ca.valid
    ? ca.value
    : ay.valid || ar.valid
      ? (ay.value || 0) + (ar.value || 0)
      : null;

  let cardsTotal = null;
  if (explicitCards.valid) {
    cardsTotal = explicitCards.value;
  } else if (cardsHome !== null && cardsAway !== null) {
    cardsTotal = cardsHome + cardsAway;
  }

  const rawId = getField(raw, ['match_id', 'matchId', 'id']);
  const matchId = rawId
    ? String(rawId).trim()
    : buildCanonicalMatchId({ date: parsedDate, homeTeam, awayTeam });

  const defaultSummary =
    homeScoreRes.valid && awayScoreRes.valid
      ? `${homeTeam} ${homeScoreRes.value}-${awayScoreRes.value} ${awayTeam} (${competition})`
      : `${homeTeam} vs ${awayTeam} (${competition})`;

  const rawSummary = String(
    getField(raw, ['raw_summary', 'summary']) || defaultSummary,
  )
    .trim()
    .slice(0, 600);

  const sourceUrl = String(
    getField(raw, ['source_url', 'sourceUrl']) || defaults.sourceUrl || '',
  )
    .trim()
    .slice(0, 400);

  return {
    record: {
      match_id: matchId,
      date: parsedDate,
      competition,
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: homeScoreRes.value,
      away_score: awayScoreRes.value,
      ht_score: htScore,
      xg_home: xgHome,
      xg_away: xgAway,
      shots_home: hs.valid ? hs.value : null,
      shots_away: as.valid ? as.value : null,
      shots_on_target_home: hst.valid ? hst.value : null,
      shots_on_target_away: ast.valid ? ast.value : null,
      corners_home: cornersHome,
      corners_away: cornersAway,
      corners_total: cornersTotal,
      cards_home: cardsHome,
      cards_away: cardsAway,
      cards_total: cardsTotal,
      raw_summary: rawSummary,
      source_url: sourceUrl,
    },
  };
}

/**
 * Ingests an array of match objects or raw CSV string into the shared
 * `match_history` table inside an atomic transaction and triggers prediction
 * auto-settlement for any newly completed fixtures.
 */
export function ingestMatchRecords(rawRecords, options = {}) {
  let candidateRows = [];

  if (typeof rawRecords === 'string') {
    candidateRows = parseCsvRecords(rawRecords);
  } else if (Array.isArray(rawRecords)) {
    candidateRows = rawRecords;
  } else if (rawRecords && typeof rawRecords === 'object') {
    if (typeof rawRecords.csv === 'string') {
      candidateRows = parseCsvRecords(rawRecords.csv);
    } else if (Array.isArray(rawRecords.records)) {
      candidateRows = rawRecords.records;
    } else if (Array.isArray(rawRecords.matches)) {
      candidateRows = rawRecords.matches;
    } else {
      throw new Error('Expected an array of match records or CSV text.');
    }
  } else {
    throw new Error('Expected an array of match records or CSV text.');
  }

  const totalReceived = candidateRows.length;
  const errors = [];
  const validRecords = [];

  for (let i = 0; i < candidateRows.length; i += 1) {
    const normalized = normalizeMatchRecord(candidateRows[i], {
      competition: options.competition,
      sourceUrl: options.sourceUrl,
    });
    if (normalized.error) {
      if (errors.length < MAX_REPORTED_ERRORS) {
        errors.push(`Row ${i + 1}: ${normalized.error}`);
      }
      continue;
    }
    validRecords.push(normalized.record);
  }

  const skipped = totalReceived - validRecords.length;
  if (validRecords.length === 0) {
    return {
      totalReceived,
      imported: 0,
      skipped,
      settledPredictions: 0,
      errors,
    };
  }

  const db = options.db !== undefined ? options.db : getDb();
  const nowIso = new Date().toISOString();
  let imported = 0;
  let settledPredictions = 0;

  if (db) {
    const stmt = db.prepare(`
      INSERT INTO match_history (
        match_id, date, competition, home_team, away_team,
        home_score, away_score, ht_score, xg_home, xg_away,
        shots_home, shots_away, shots_on_target_home, shots_on_target_away,
        corners_home, corners_away, corners_total,
        cards_home, cards_away, cards_total,
        raw_summary, source_url, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(match_id) DO UPDATE SET
        competition = CASE
          WHEN excluded.competition != 'Global Football' THEN excluded.competition
          ELSE match_history.competition
        END,
        home_score = CASE
          WHEN COALESCE(match_history.is_final_locked, 0) = 1 THEN match_history.home_score
          ELSE COALESCE(excluded.home_score, match_history.home_score)
        END,
        away_score = CASE
          WHEN COALESCE(match_history.is_final_locked, 0) = 1 THEN match_history.away_score
          ELSE COALESCE(excluded.away_score, match_history.away_score)
        END,
        ht_score = CASE
          WHEN COALESCE(match_history.is_final_locked, 0) = 1 AND match_history.ht_score IS NOT NULL THEN match_history.ht_score
          ELSE COALESCE(excluded.ht_score, match_history.ht_score)
        END,
        xg_home = COALESCE(excluded.xg_home, match_history.xg_home),
        xg_away = COALESCE(excluded.xg_away, match_history.xg_away),
        shots_home = COALESCE(excluded.shots_home, match_history.shots_home),
        shots_away = COALESCE(excluded.shots_away, match_history.shots_away),
        shots_on_target_home = COALESCE(excluded.shots_on_target_home, match_history.shots_on_target_home),
        shots_on_target_away = COALESCE(excluded.shots_on_target_away, match_history.shots_on_target_away),
        corners_home = COALESCE(excluded.corners_home, match_history.corners_home),
        corners_away = COALESCE(excluded.corners_away, match_history.corners_away),
        corners_total = COALESCE(excluded.corners_total, match_history.corners_total),
        cards_home = COALESCE(excluded.cards_home, match_history.cards_home),
        cards_away = COALESCE(excluded.cards_away, match_history.cards_away),
        cards_total = COALESCE(excluded.cards_total, match_history.cards_total),
        raw_summary = CASE
          WHEN COALESCE(match_history.is_final_locked, 0) = 1 THEN match_history.raw_summary
          WHEN length(excluded.raw_summary) > length(match_history.raw_summary) THEN excluded.raw_summary
          ELSE match_history.raw_summary
        END,
        source_url = CASE
          WHEN excluded.source_url != '' THEN excluded.source_url
          ELSE match_history.source_url
        END,
        updated_at = excluded.updated_at
    `);

    const CHUNK_SIZE = 15000;
    for (let offset = 0; offset < validRecords.length; offset += CHUNK_SIZE) {
      const chunk = validRecords.slice(offset, offset + CHUNK_SIZE);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const rec of chunk) {
          stmt.run(
            rec.match_id,
            rec.date,
            rec.competition,
            rec.home_team,
            rec.away_team,
            rec.home_score,
            rec.away_score,
            rec.ht_score,
            rec.xg_home,
            rec.xg_away,
            rec.shots_home,
            rec.shots_away,
            rec.shots_on_target_home,
            rec.shots_on_target_away,
            rec.corners_home,
            rec.corners_away,
            rec.corners_total,
            rec.cards_home,
            rec.cards_away,
            rec.cards_total,
            rec.raw_summary,
            rec.source_url,
            nowIso,
          );
          imported += 1;
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    }

    if (!options.skipAutoSettle) {
      const hasUnsettled = Number(
        db.prepare(`SELECT COUNT(*) AS cnt FROM prediction_ledger WHERE was_correct IS NULL`).get()?.cnt ?? 0,
      );
      if (hasUnsettled > 0) {
        for (const rec of validRecords) {
          settledPredictions += settlePendingPredictionsForMatch(rec);
        }
      }
    }
  } else {
    for (const rec of validRecords) {
      const saved = upsertMatchRecord(rec);
      if (saved) {
        imported += 1;
        if (!options.skipAutoSettle) {
          settledPredictions += settlePendingPredictionsForMatch(saved);
        }
      }
    }
  }

  logger.memory(
    'IMPORT',
    imported,
    `skipped=${skipped}, settled=${settledPredictions}, total=${totalReceived}`,
  );

  return {
    totalReceived,
    imported,
    skipped,
    settledPredictions,
    errors,
  };
}
