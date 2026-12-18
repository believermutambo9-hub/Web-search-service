/**
 * Apex 90 Verified Prediction Archive & Strict Export Service (`services/predictionArchive.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Enforces the Strict Verified-Only Rule:
 *   - Only predictions where ALL 4 verification checks (`historical`, `webNews`,
 *     `footballApi`, `aiReasoning`) passed (`allFourPassed === true`),
 *     completeness === 100, and outcome is NOT `⛔ NOT PREDICTABLE` / blocked
 *     are eligible for copy/export or SQLite archival.
 *   - Persists queue scan telemetry in `prediction_runs` and verified picks
 *     with full 4-check audit trails in `verified_prediction_archive`.
 *   - All timestamps formatted strictly in `Africa/Lusaka` (`CAT`, `UTC+2`, `en-ZM`).
 */

import crypto from 'node:crypto';
import { APEX90_BRAND, logger } from './logger.js';
import { getMarketByIdOrName } from './marketCatalog.js';
import { getDb, normalizeTeamKey } from './memoryService.js';
import { DEFAULT_LOCALE, TIMEZONE, ZAMBIA_CURRENCY, formatZambiaDate } from './zambiaTime.js';

const FOUR_CHECK_KEYS = ['historical', 'webNews', 'footballApi', 'aiReasoning'];

/**
 * Formats a Date/timestamp strictly in `Africa/Lusaka` (`en-ZM`) with `CAT` label.
 * @param {Date|string|number} [dateInput]
 */
export function formatArchiveTimestampCat(dateInput = new Date()) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
  const safeDt = Number.isNaN(dt.getTime()) ? new Date() : dt;
  const formatted = new Intl.DateTimeFormat(DEFAULT_LOCALE || 'en-ZM', {
    timeZone: TIMEZONE || 'Africa/Lusaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(safeDt)
    .replace(/^24:/, '00:');
  return `${formatted} CAT`;
}

/**
 * Extracts `YYYY-MM-DD` from a `matchDateCat` string, falling back to today in `Africa/Lusaka`.
 * @param {string} [matchDateCat]
 */
export function extractCatDateIso(matchDateCat = '') {
  const raw = String(matchDateCat || '').trim();
  const ymd = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (ymd) return ymd[1];

  const dmy = raw.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    return `${dmy[3]}-${month}-${day}`;
  }

  return formatZambiaDate(new Date());
}

/**
 * Normalizes a fixture into a deterministic `home_vs_away_YYYY-MM-DD` archive key.
 */
export function normalizeArchiveFixtureKey(homeTeam = '', awayTeam = '', matchDateCat = '') {
  const h = normalizeTeamKey(homeTeam).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'home';
  const a = normalizeTeamKey(awayTeam).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'away';
  const dateIso = extractCatDateIso(matchDateCat);
  return `${h}_vs_${a}_${dateIso}`;
}

/**
 * Evaluates whether all 4 verification checks succeeded (`allFourPassed === true`).
 * @param {any} checkStatus
 */
export function hasAllFourChecksPassed(checkStatus) {
  const sources = checkStatus?.sources;
  if (!sources || typeof sources !== 'object') return false;
  return FOUR_CHECK_KEYS.every((k) => Boolean(sources[k]?.ok === true));
}

/**
 * Strict Verified-Only Filter:
 *   - All 4 verification checks (`1. Historical Data`, `2. Web News`, `3. Football API`, `4. AI Reasoning`) passed
 *   - Completeness === 100 (`4/4`)
 *   - Predictable === true with a non-blocked `singleOutcome`
 *   - Never `⛔ NOT PREDICTABLE`, incomplete gate, or failed match
 * @param {any} result
 */
export function isStrictVerifiedResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.predictable !== true) return false;
  if (result.isCompleteCheck !== true) return false;
  if (Number(result.completenessPct ?? 0) !== 100) return false;
  if (!hasAllFourChecksPassed(result.checkStatus)) return false;

  const outcome = result.singleOutcome;
  if (!outcome || typeof outcome !== 'object') return false;
  const market = String(outcome.market || '').trim();
  const selection = String(outcome.selection || '').trim();
  const confidence = Number(outcome.confidence);
  if (!market || !selection || !Number.isFinite(confidence)) return false;

  const verdict = String(result.verdictBadge || '').trim();
  const blockedRegex = /\b(not predictable|blocked|no pick|pass|skip|incomplete)\b/i;
  if (blockedRegex.test(verdict) || blockedRegex.test(selection) || blockedRegex.test(market)) {
    return false;
  }

  return true;
}

function buildCheckAuditPayload(checkEntry) {
  if (!checkEntry || typeof checkEntry !== 'object') {
    return {
      ok: false,
      status: 'failed',
      provider: null,
      cacheHit: false,
      sampleCount: null,
      detail: 'Unavailable',
    };
  }
  const sampleCount =
    typeof checkEntry.sampleCount === 'number'
      ? checkEntry.sampleCount
      : typeof checkEntry.sourcesCount === 'number'
        ? checkEntry.sourcesCount
        : typeof checkEntry.matchedRecords === 'number'
          ? checkEntry.matchedRecords
          : null;
  return {
    ok: Boolean(checkEntry.ok),
    status: String(checkEntry.status || (checkEntry.ok ? 'ok' : 'failed')),
    provider: checkEntry.provider ? String(checkEntry.provider) : null,
    cacheHit: Boolean(checkEntry.cacheHit || checkEntry.cached),
    sampleCount,
    detail: String(checkEntry.detail || checkEntry.reason || ''),
  };
}

/**
 * Builds clean Verified-Only Text & Markdown export reports formatted in `Africa/Lusaka` (`CAT`).
 * @param {Array<any>} [results]
 * @param {{ screenshotType?: string; totalDetected?: number; checkedAtCat?: string; fileName?: string }} [meta]
 */
export function buildVerifiedExportReports(results = [], meta = {}) {
  const list = Array.isArray(results) ? results : [];
  const verified = list.filter(isStrictVerifiedResult);
  const exportedAtCat = meta.checkedAtCat || formatArchiveTimestampCat(new Date());
  const sourceLabel = meta.fileName || 'Match Screenshot Queue';
  const totalScanned = Number(meta.totalDetected) || list.length;

  const verifiedPicks = verified.map((r, idx) => {
    const o = r.singleOutcome;
    const marketSpec = getMarketByIdOrName(o.market);
    const category = o.categoryName || marketSpec?.categoryName || 'Match Market';
    return {
      position: idx + 1,
      homeTeam: r.homeTeam,
      awayTeam: r.awayTeam,
      competition: r.competition || 'Unspecified Competition',
      kickoffCat: r.kickoffCat || r.extractedFixture?.matchDateCat || 'CAT (UTC+2)',
      category,
      market: o.market,
      selection: o.selection,
      confidence: Number(o.confidence),
      fairOdds: typeof o.fairOdds === 'number' ? o.fairOdds : null,
      completeness: '100/100 · 4/4',
      reasoning: String(o.reasoning || '').trim(),
      visibleMarketsOrOdds: Array.isArray(r.extractedFixture?.visibleMarketsOrOdds)
        ? r.extractedFixture.visibleMarketsOrOdds
        : [],
    };
  });

  if (verifiedPicks.length === 0) {
    return {
      verifiedCount: 0,
      exportedAtCat,
      verifiedPicks: [],
      textReport: '',
      markdownReport: '',
    };
  }

  const textLines = [
    `${APEX90_BRAND.name} (${APEX90_BRAND.code}) — Verified-Only Predictions Summary`,
    `Generated: ${exportedAtCat} (${TIMEZONE}, ${DEFAULT_LOCALE}) | Currency: ${ZAMBIA_CURRENCY}`,
    `Source: ${sourceLabel} | Verified Picks: ${verifiedPicks.length} of ${totalScanned} scanned | Completeness: 100/100 · 4/4 Checks`,
    '----------------------------------------------------------------',
  ];

  const mdLines = [
    `# ${APEX90_BRAND.name} (${APEX90_BRAND.code}) — Verified-Only Predictions`,
    `- **Generated:** ${exportedAtCat} (\`${TIMEZONE}\` · \`${DEFAULT_LOCALE}\` · \`${ZAMBIA_CURRENCY}\`)`,
    `- **Source:** ${sourceLabel}`,
    `- **Verified Picks:** ${verifiedPicks.length} / ${totalScanned} scanned (Completeness: \`100/100 · 4/4\`)`,
    '',
  ];

  for (const pick of verifiedPicks) {
    const fairStr = pick.fairOdds ? ` | Fair Odds: ${pick.fairOdds.toFixed(2)}` : '';
    textLines.push(
      `${pick.position}. ${pick.homeTeam} vs ${pick.awayTeam} (${pick.competition} · ${pick.kickoffCat})`,
      `   Pick: ${pick.market} — ${pick.selection}`,
      `   Certainty: ${pick.confidence}%${fairStr} | Gate: ${pick.completeness} (${pick.category})`,
    );
    if (pick.reasoning) {
      textLines.push(`   Evidence: ${pick.reasoning}`);
    }
    textLines.push('');

    mdLines.push(
      `### ${pick.position}. ${pick.homeTeam} vs ${pick.awayTeam}`,
      `- **Competition & Kickoff:** ${pick.competition} · ${pick.kickoffCat}`,
      `- **Single Outcome:** **${pick.market} — ${pick.selection}**`,
      `- **Metrics:** ${pick.confidence}% certainty${fairStr ? ` · Fair Odds ${pick.fairOdds.toFixed(2)}` : ''} · \`${pick.completeness}\` · ${pick.category}`,
    );
    if (pick.reasoning) {
      mdLines.push(`- **Evidence:** ${pick.reasoning}`);
    }
    mdLines.push('');
  }

  return {
    verifiedCount: verifiedPicks.length,
    exportedAtCat,
    verifiedPicks,
    textReport: textLines.join('\n').trim(),
    markdownReport: mdLines.join('\n').trim(),
  };
}

/**
 * Automatically archives the queue run summary into `prediction_runs` and persists
 * ONLY strictly verified (`4/4`, completeness 100, non-blocked) predictions into
 * `verified_prediction_archive` using `INSERT OR IGNORE` idempotency.
 *
 * @param {{
 *   runUuid?: string;
 *   screenshotType?: string;
 *   totalDetected?: number;
 *   results?: Array<any>;
 * }} [params]
 */
export function saveScreenshotRunAndVerifiedPicks({
  runUuid = '',
  screenshotType = 'single_match',
  totalDetected = 0,
  results = [],
} = {}) {
  const db = getDb();
  if (!db) {
    return { ok: false, runId: null, runUuid: runUuid || null, savedCount: 0, skippedDuplicates: 0 };
  }

  const list = Array.isArray(results) ? results : [];
  const verifiedList = list.filter(isStrictVerifiedResult);
  const blockedCount = Math.max(0, list.length - verifiedList.length);
  const normalizedType = ['single_match', 'fixture_list', 'bet_slip'].includes(screenshotType)
    ? screenshotType
    : list.length > 1
      ? 'fixture_list'
      : 'single_match';
  const cleanUuid =
    typeof runUuid === 'string' && runUuid.trim() ? runUuid.trim() : crypto.randomUUID();
  const createdAtCat = formatArchiveTimestampCat(new Date());
  const detectedCount = Math.max(Number(totalDetected) || 0, list.length);

  db.prepare(
    `INSERT INTO prediction_runs (
      run_uuid, screenshot_type, total_detected, verified_count, blocked_count, created_at_cat
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_uuid) DO UPDATE SET
      screenshot_type = excluded.screenshot_type,
      total_detected = excluded.total_detected,
      verified_count = excluded.verified_count,
      blocked_count = excluded.blocked_count`,
  ).run(
    cleanUuid,
    normalizedType,
    detectedCount,
    verifiedList.length,
    blockedCount,
    createdAtCat,
  );

  const runRow = db
    .prepare(`SELECT id FROM prediction_runs WHERE run_uuid = ?`)
    .get(cleanUuid);
  const runId = runRow ? Number(runRow.id) : null;

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO verified_prediction_archive (
      run_id,
      fixture_key,
      home_team,
      away_team,
      competition,
      match_date_cat,
      target_market_category,
      selected_market,
      single_outcome,
      certainty_score,
      completeness_score,
      check_historical_json,
      check_web_news_json,
      check_football_api_json,
      check_ai_reasoning_json,
      saved_at_cat,
      settlement_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
  );

  let savedCount = 0;
  let skippedDuplicates = 0;

  for (const item of verifiedList) {
    const o = item.singleOutcome;
    const homeTeam = String(item.homeTeam || item.extractedFixture?.homeTeam || '').trim();
    const awayTeam = String(item.awayTeam || item.extractedFixture?.awayTeam || '').trim();
    const competition = String(
      item.competition || item.extractedFixture?.competition || 'Unspecified Competition',
    ).trim();
    const matchDateCat = String(
      item.kickoffCat || item.extractedFixture?.matchDateCat || extractCatDateIso(''),
    ).trim();
    const fixtureKey = normalizeArchiveFixtureKey(homeTeam, awayTeam, matchDateCat);
    const marketSpec = getMarketByIdOrName(o.market);
    const categoryName = String(
      o.categoryName || marketSpec?.categoryName || 'Match Market',
    ).trim();
    const selectedMarket = String(o.market || '').trim();
    const singleOutcomeText = String(o.selection || '').trim();
    const certaintyScore = Number(Number(o.confidence).toFixed(2));
    const sources = item.checkStatus?.sources || {};

    const info = insertStmt.run(
      runId,
      fixtureKey,
      homeTeam,
      awayTeam,
      competition,
      matchDateCat,
      categoryName,
      selectedMarket,
      singleOutcomeText,
      certaintyScore,
      100,
      JSON.stringify(buildCheckAuditPayload(sources.historical)),
      JSON.stringify(buildCheckAuditPayload(sources.webNews)),
      JSON.stringify(buildCheckAuditPayload(sources.footballApi)),
      JSON.stringify(buildCheckAuditPayload(sources.aiReasoning)),
      createdAtCat,
    );

    if (Number(info?.changes || 0) > 0) {
      savedCount += 1;
    } else {
      skippedDuplicates += 1;
    }
  }

  logger.archive(
    'SAVE_RUN',
    `Run ${cleanUuid.slice(0, 8)} (${normalizedType}) · detected=${detectedCount} · verified=${verifiedList.length} · blocked=${blockedCount} · inserted=${savedCount} · dupSkipped=${skippedDuplicates}`,
  );

  return {
    ok: true,
    runId,
    runUuid: cleanUuid,
    createdAtCat,
    verifiedCount: verifiedList.length,
    blockedCount,
    savedCount,
    skippedDuplicates,
  };
}

function safeParseJson(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function hydrateVerifiedArchiveRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    runId: row.run_id !== null && row.run_id !== undefined ? Number(row.run_id) : null,
    fixtureKey: row.fixture_key,
    homeTeam: row.home_team,
    awayTeam: row.away_team,
    competition: row.competition,
    matchDateCat: row.match_date_cat,
    targetMarketCategory: row.target_market_category,
    selectedMarket: row.selected_market,
    singleOutcome: row.single_outcome,
    certaintyScore: Number(row.certainty_score),
    completenessScore: Number(row.completeness_score),
    savedAtCat: row.saved_at_cat,
    settlementStatus: String(row.settlement_status || 'PENDING').toUpperCase(),
    actualFtScore: row.actual_ft_score || null,
    actualHtScore: row.actual_ht_score || null,
    actualStats: safeParseJson(row.actual_stats_json, null),
    settledAtCat: row.settled_at_cat || null,
    settlementSource: row.settlement_source || null,
    settlementNote: row.settlement_note || null,
    checkAudit: {
      historical: safeParseJson(row.check_historical_json, {}),
      webNews: safeParseJson(row.check_web_news_json, {}),
      footballApi: safeParseJson(row.check_football_api_json, {}),
      aiReasoning: safeParseJson(row.check_ai_reasoning_json, {}),
    },
  };
}

/**
 * Lists recent verified predictions from `verified_prediction_archive` with optional
 * `date` (`YYYY-MM-DD` in CAT), `runId`, or `status` filtering.
 * @param {{ date?: string; runId?: number | string | null; status?: string; limit?: number }} [filters]
 */
export function listVerifiedArchive({ date = '', runId = null, status = '', limit = 50 } = {}) {
  const db = getDb();
  if (!db) return [];

  const clauses = [];
  const params = [];

  const cleanDate = String(date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    clauses.push(`(match_date_cat LIKE ? OR saved_at_cat LIKE ?)`);
    params.push(`%${cleanDate}%`, `%${cleanDate}%`);
  }

  if (runId !== null && runId !== undefined && String(runId).trim() !== '') {
    const parsedRunId = Number.parseInt(String(runId), 10);
    if (Number.isInteger(parsedRunId) && parsedRunId > 0) {
      clauses.push(`run_id = ?`);
      params.push(parsedRunId);
    }
  }

  const cleanStatus = String(status || '').trim().toUpperCase();
  if (['PENDING', 'WON', 'LOST', 'VOID', 'UNSUPPORTED_AUTO'].includes(cleanStatus)) {
    clauses.push(`settlement_status = ?`);
    params.push(cleanStatus);
  }

  const safeLimit = Math.max(1, Math.min(200, Number.parseInt(String(limit), 10) || 50));
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(safeLimit);

  const rows = db
    .prepare(
      `SELECT *
       FROM verified_prediction_archive
       ${whereSql}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(...params);

  return rows.map(hydrateVerifiedArchiveRow);
}

/**
 * Lists recent screenshot queue runs from `prediction_runs`.
 * @param {{ limit?: number }} [options]
 */
export function listPredictionRuns({ limit = 25 } = {}) {
  const db = getDb();
  if (!db) return [];

  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit), 10) || 25));
  const rows = db
    .prepare(
      `SELECT id, run_uuid, screenshot_type, total_detected, verified_count, blocked_count, created_at_cat
       FROM prediction_runs
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(safeLimit);

  return rows.map((r) => ({
    id: Number(r.id),
    runUuid: r.run_uuid,
    screenshotType: r.screenshot_type,
    totalDetected: Number(r.total_detected),
    verifiedCount: Number(r.verified_count),
    blockedCount: Number(r.blocked_count),
    createdAtCat: r.created_at_cat,
  }));
}

export default {
  formatArchiveTimestampCat,
  extractCatDateIso,
  normalizeArchiveFixtureKey,
  hasAllFourChecksPassed,
  isStrictVerifiedResult,
  buildVerifiedExportReports,
  saveScreenshotRunAndVerifiedPicks,
  hydrateVerifiedArchiveRow,
  listVerifiedArchive,
  listPredictionRuns,
};
