/**
 * Apex 90 Verified Archive Calibration Weighting (`services/archiveCalibration.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Computes real WON vs LOST hit rates from `verified_prediction_archive`
 * (and `prediction_ledger`) to adjust Stage 2 market ranking scores based on
 * actual historical outcomes rather than theory alone.
 */

import { normalizeMarketBucket } from './calibrationService.js';
import { getDb } from './memoryService.js';

const CACHE_TTL_MS = 30 * 1000;

let cachedSnapshot = null;
let cachedAt = 0;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export function invalidateArchiveCalibrationCache() {
  cachedSnapshot = null;
  cachedAt = 0;
}

function summarizeRows(rows = []) {
  let won = 0;
  let lost = 0;
  let certaintySum = 0;

  for (const row of rows) {
    const c = clamp(Number(row.certainty) || 76, 30, 98);
    certaintySum += c;
    if (row.won) won += 1;
    else lost += 1;
  }

  const total = won + lost;
  const winRatePct = total > 0 ? Number(((won / total) * 100).toFixed(1)) : 0;
  const avgCertaintyPct = total > 0 ? Number((certaintySum / total).toFixed(1)) : 0;
  const gapPct = Number((winRatePct - avgCertaintyPct).toFixed(1));

  let scoreAdjustment = 0;
  let status = 'INSUFFICIENT_SAMPLE';

  if (total >= 3) {
    const sampleWeight = Math.min(1, total / 8);
    if (gapPct <= -6 || winRatePct < 60) {
      const deficit = Math.min(-4, gapPct <= -6 ? gapPct : winRatePct - 76);
      scoreAdjustment = Number(clamp(deficit * 0.45 * sampleWeight, -10, -1.2).toFixed(1));
      status = 'PENALIZED';
    } else if (total >= 4 && winRatePct >= 80) {
      scoreAdjustment = Number(clamp((winRatePct - 74) * 0.18 * sampleWeight, 0.8, 3.5).toFixed(1));
      status = 'REINFORCED';
    } else {
      status = 'NEUTRAL';
    }
  }

  return {
    total,
    won,
    lost,
    winRatePct,
    avgCertaintyPct,
    gapPct,
    scoreAdjustment,
    status,
  };
}

export function getArchiveCalibrationSnapshot({ bypassCache = false } = {}) {
  if (!bypassCache && cachedSnapshot && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedSnapshot;
  }

  const db = getDb();
  const byExactMarket = new Map();
  const byBucket = new Map();
  const byCategory = new Map();

  if (db) {
    try {
      const archiveRows = db
        .prepare(
          `SELECT target_market_category, selected_market, single_outcome, certainty_score, settlement_status
           FROM verified_prediction_archive
           WHERE settlement_status IN ('WON', 'LOST')`,
        )
        .all();

      for (const r of archiveRows) {
        const won = String(r.settlement_status || '').toUpperCase() === 'WON';
        const certainty = Number(r.certainty_score) || 76;
        const mktKey = String(r.selected_market || '').trim().toLowerCase();
        const catKey = String(r.target_market_category || '').trim().toLowerCase();
        const bucketKey = normalizeMarketBucket(r.selected_market, r.single_outcome).toLowerCase();

        const item = { won, certainty };
        if (mktKey) {
          if (!byExactMarket.has(mktKey)) byExactMarket.set(mktKey, []);
          byExactMarket.get(mktKey).push(item);
        }
        if (bucketKey) {
          if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
          byBucket.get(bucketKey).push(item);
        }
        if (catKey) {
          if (!byCategory.has(catKey)) byCategory.set(catKey, []);
          byCategory.get(catKey).push(item);
        }
      }
    } catch {
      // Ignore if archive table is not yet initialized
    }

    try {
      const ledgerRows = db
        .prepare(
          `SELECT predicted_market, predicted_selection, confidence, actual_result
           FROM prediction_ledger
           WHERE actual_result IN ('WON', 'LOST')`,
        )
        .all();

      for (const r of ledgerRows) {
        const won = String(r.actual_result || '').toUpperCase() === 'WON';
        const certainty = Number(r.confidence) || 76;
        const bucketKey = normalizeMarketBucket(r.predicted_market, r.predicted_selection).toLowerCase();
        if (bucketKey) {
          if (!byBucket.has(bucketKey)) byBucket.set(bucketKey, []);
          byBucket.get(bucketKey).push({ won, certainty });
        }
      }
    } catch {
      // Ignore if prediction_ledger is unavailable
    }
  }

  const exactStats = new Map();
  for (const [k, rows] of byExactMarket.entries()) {
    exactStats.set(k, summarizeRows(rows));
  }
  const bucketStats = new Map();
  for (const [k, rows] of byBucket.entries()) {
    bucketStats.set(k, summarizeRows(rows));
  }
  const categoryStats = new Map();
  for (const [k, rows] of byCategory.entries()) {
    categoryStats.set(k, summarizeRows(rows));
  }

  cachedSnapshot = { exactStats, bucketStats, categoryStats };
  cachedAt = Date.now();
  return cachedSnapshot;
}

/**
 * Returns a bounded calibration adjustment from actual settled WON/LOST outcomes.
 */
export function getArchiveMarketCalibrationAdjustment({
  market = '',
  category = '',
  selection = '',
} = {}) {
  const snap = getArchiveCalibrationSnapshot();
  const mktKey = String(market || '').trim().toLowerCase();
  const catKey = String(category || '').trim().toLowerCase();
  const bucketName = normalizeMarketBucket(market, selection);
  const bucketKey = bucketName.toLowerCase();

  const exact = mktKey ? snap.exactStats.get(mktKey) : null;
  const bucket = bucketKey ? snap.bucketStats.get(bucketKey) : null;
  const cat = catKey ? snap.categoryStats.get(catKey) : null;

  const chosen =
    exact && exact.total >= 3
      ? { scope: market, ...exact }
      : bucket && bucket.total >= 3
        ? { scope: bucketName, ...bucket }
        : cat && cat.total >= 4
          ? { scope: category, ...cat }
          : null;

  if (!chosen) {
    return {
      scoreAdjustment: 0,
      winRatePct: null,
      avgCertaintyPct: null,
      sampleCount: exact?.total ?? bucket?.total ?? 0,
      won: 0,
      lost: 0,
      status: 'INSUFFICIENT_SAMPLE',
      reason: '',
    };
  }

  let reason = '';
  if (chosen.scoreAdjustment > 0) {
    reason = `Archive calibration +${chosen.scoreAdjustment}: ${chosen.scope} hitting ${chosen.winRatePct}% (${chosen.won}/${chosen.total} settled WON)`;
  } else if (chosen.scoreAdjustment < 0) {
    reason = `Archive calibration ${chosen.scoreAdjustment}: ${chosen.scope} hitting ${chosen.winRatePct}% vs ${chosen.avgCertaintyPct}% avg predicted (${chosen.won}/${chosen.total} settled)`;
  }

  return {
    scoreAdjustment: chosen.scoreAdjustment,
    winRatePct: chosen.winRatePct,
    avgCertaintyPct: chosen.avgCertaintyPct,
    sampleCount: chosen.total,
    won: chosen.won,
    lost: chosen.lost,
    status: chosen.status,
    reason,
  };
}
