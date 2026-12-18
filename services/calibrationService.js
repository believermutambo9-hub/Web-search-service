/**
 * Apex 90 Self-Learning Calibration Service (`services/calibrationService.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Reads settled outcomes from SQLite `prediction_ledger`, tracks real win rate
 * vs. predicted probability across market families and leagues, computes
 * Bayesian-shrunk calibration offsets + raised slip inclusion bars for
 * underperforming buckets, and feeds `GET /api/accuracy`.
 */

import { APEX90_BRAND, logger } from './logger.js';
import { getSettledPredictionsForCalibration } from './memoryService.js';
import { TIMEZONE, formatZambiaDateTimeCAT } from './zambiaTime.js';

const CACHE_TTL_MS = 30 * 1000;
const LOG_DEDUP_MS = 5 * 60 * 1000;

let cachedReport = null;
let cachedAt = 0;
const recentLogTimestamps = new Map();

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

/**
 * Normalizes raw market + selection strings into consistent calibration buckets
 * (`1X2`, `Over 1.5`, `Over 2.5`, `BTTS`, `Double Chance`, `Corners`, `Cards`, etc.).
 */
export function normalizeMarketBucket(market = '', selection = '') {
  const mkt = String(market || '').trim().toLowerCase();
  const sel = String(selection || '').trim().toLowerCase();

  if (mkt.includes('corner') || sel.includes('corner')) return 'Corners';
  if (mkt.includes('card') || sel.includes('card')) return 'Cards';
  if (mkt.includes('1st half') || mkt.includes('first half') || sel.includes('1st half') || sel.includes('1h ')) {
    return '1st Half';
  }
  if (mkt.includes('2nd half') || mkt.includes('second half') || sel.includes('2nd half') || sel.includes('2h ')) {
    return '2nd Half';
  }
  if (mkt.includes('handicap') || sel.includes('handicap')) return 'Handicap';
  if (mkt.includes('team goal') || /\bover\s+0\.5\s+goals\b/i.test(sel) && !sel.includes('1st half')) {
    if (mkt.includes('team')) return 'Team Goals';
  }
  if (mkt.includes('btts') || sel.includes('btts') || sel.includes('both teams')) return 'BTTS';
  if (/\bover\s+1\.5\b/i.test(sel)) return 'Over 1.5';
  if (/\bover\s+2\.5\b/i.test(sel)) return 'Over 2.5';
  if (/\bunder\s+(?:2\.5|3\.5)\b/i.test(sel)) return 'Under Goals';
  if (
    mkt.includes('double chance') ||
    /\b(1x|x2|12)\b/.test(sel) ||
    sel.includes('or draw')
  ) {
    return 'Double Chance';
  }
  if (mkt.includes('1x2') || mkt.includes('match result') || mkt.includes('winner') || sel.includes('win') || sel === 'draw') {
    return '1X2';
  }
  if (mkt.includes('goal') || sel.includes('goal')) return 'Goals';
  return String(market || 'Other').trim() || 'Other';
}

export function normalizeLeagueKey(league = '') {
  let clean = String(league || '')
    .trim()
    .replace(/^\d{4}(?:[-/]\d{2,4})?\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Global Football';

  const lower = clean.toLowerCase();
  if (lower === 'laliga' || lower === 'spanish laliga' || lower === 'la liga') return 'La Liga';
  if (lower === 'english premier league' || lower === 'premier league') return 'Premier League';
  if (lower === 'italian serie a' || lower === 'serie a') return 'Serie A';
  if (lower === 'german bundesliga' || lower === 'bundesliga') return 'Bundesliga';
  if (lower === 'french ligue 1' || lower === 'ligue 1') return 'Ligue 1';
  if (lower === 'portuguese primeira liga' || lower === 'primeira liga') return 'Primeira Liga';
  if (lower === 'dutch eredivisie' || lower === 'eredivisie') return 'Eredivisie';
  if (lower === 'uefa champions league' || lower === 'champions league') return 'UEFA Champions League';
  return clean;
}

function summarizeBucketStats(items, keyName, labelValue) {
  let won = 0;
  let lost = 0;
  let predSum = 0;
  let returnUnits = 0;

  for (const item of items) {
    const conf = clamp(Number(item.confidence) || 50, 15, 96);
    predSum += conf;
    const fairOdds = 100 / conf;
    if (item.won) {
      won += 1;
      returnUnits += fairOdds;
    } else {
      lost += 1;
    }
  }

  const total = won + lost;
  const actualWinRatePct = total > 0 ? Number(((won / total) * 100).toFixed(1)) : 0;
  const avgPredictedPct = total > 0 ? Number((predSum / total).toFixed(1)) : 0;
  const calibrationGapPct = Number((actualWinRatePct - avgPredictedPct).toFixed(1));
  const roiPct = total > 0 ? Number((((returnUnits - total) / total) * 100).toFixed(1)) : 0;

  // Auto-calibration offset:
  // If settled sample >= 3 and actual win rate trails predicted confidence by > 5 pts,
  // shrink confidence downward and raise slip inclusion minimum bar until recovered.
  let calibrationOffset = 0;
  let inclusionBarBoost = 0;
  let status = 'INSUFFICIENT_SAMPLE';

  if (total >= 3) {
    const sampleWeight = Math.min(1, total / 8);
    if (calibrationGapPct <= -5) {
      calibrationOffset = Number(
        clamp(calibrationGapPct * sampleWeight, -18, -1.5).toFixed(1),
      );
      inclusionBarBoost = Math.round(clamp(Math.abs(calibrationOffset) * 0.55, 2, 10));
      status = 'PENALIZED_UNDERPERFORMING';
    } else if (total >= 5 && calibrationGapPct >= 4) {
      calibrationOffset = Number(
        clamp(calibrationGapPct * 0.25 * sampleWeight, 0.5, 2.0).toFixed(1),
      );
      status = 'OUTPERFORMING';
    } else {
      status = 'WELL_CALIBRATED';
    }
  }

  return {
    [keyName]: labelValue,
    total,
    won,
    lost,
    actualWinRatePct,
    avgPredictedPct,
    calibrationGapPct,
    roiPct,
    calibrationOffset,
    inclusionBarBoost,
    status,
  };
}

export function invalidateCalibrationCache() {
  cachedReport = null;
  cachedAt = 0;
}

/**
 * Computes full self-learning calibration report across settled ledger records.
 */
export function getCalibrationReport({ bypassCache = false } = {}) {
  if (!bypassCache && cachedReport && Date.now() - cachedAt < CACHE_TTL_MS) {
    return cachedReport;
  }

  const settledRows = getSettledPredictionsForCalibration();
  let totalWon = 0;
  let totalLost = 0;
  let predSum = 0;
  let returnUnits = 0;

  const marketGroups = new Map();
  const leagueGroups = new Map();
  const leagueMarketGroups = new Map();
  const probBucketMap = new Map([
    ['70-79%', []],
    ['80-89%', []],
    ['90%+', []],
  ]);

  for (const row of settledRows) {
    const conf = clamp(Number(row.confidence) || 50, 15, 96);
    predSum += conf;
    if (row.won) {
      totalWon += 1;
      returnUnits += 100 / conf;
    } else {
      totalLost += 1;
    }

    const mktBucket = normalizeMarketBucket(row.market, row.selection);
    if (!marketGroups.has(mktBucket)) marketGroups.set(mktBucket, []);
    marketGroups.get(mktBucket).push(row);

    const leagueKey = normalizeLeagueKey(row.league);
    if (!leagueGroups.has(leagueKey)) leagueGroups.set(leagueKey, []);
    leagueGroups.get(leagueKey).push(row);

    const lmKey = `${leagueKey}::${mktBucket}`;
    if (!leagueMarketGroups.has(lmKey)) leagueMarketGroups.set(lmKey, []);
    leagueMarketGroups.get(lmKey).push(row);

    if (conf >= 90) {
      probBucketMap.get('90%+').push(row);
    } else if (conf >= 80) {
      probBucketMap.get('80-89%').push(row);
    } else if (conf >= 70) {
      probBucketMap.get('70-79%').push(row);
    }
  }

  const totalSettled = totalWon + totalLost;
  const winRatePct = totalSettled > 0 ? Number(((totalWon / totalSettled) * 100).toFixed(1)) : 0;
  const avgPredictedPct = totalSettled > 0 ? Number((predSum / totalSettled).toFixed(1)) : 0;
  const roiPct = totalSettled > 0 ? Number((((returnUnits - totalSettled) / totalSettled) * 100).toFixed(1)) : 0;

  const byMarket = [...marketGroups.entries()]
    .map(([mkt, rows]) => summarizeBucketStats(rows, 'market', mkt))
    .sort((a, b) => b.total - a.total || b.actualWinRatePct - a.actualWinRatePct);

  const byLeague = [...leagueGroups.entries()]
    .map(([lg, rows]) => summarizeBucketStats(rows, 'league', lg))
    .sort((a, b) => b.actualWinRatePct - a.actualWinRatePct || b.total - a.total);

  const byLeagueMarket = [...leagueMarketGroups.entries()]
    .filter(([, rows]) => rows.length >= 3)
    .map(([key, rows]) => {
      const [lg, mkt] = key.split('::');
      return {
        ...summarizeBucketStats(rows, 'leagueMarket', key),
        league: lg,
        market: mkt,
      };
    })
    .sort((a, b) => b.total - a.total || Math.abs(b.calibrationGapPct) - Math.abs(a.calibrationGapPct));

  const probabilityBuckets = [...probBucketMap.entries()].map(([bucket, rows]) =>
    summarizeBucketStats(rows, 'bucket', bucket),
  );

  const bestLeagues = byLeague
    .filter((l) => l.league !== 'Global Football' || byLeague.length === 1)
    .sort((a, b) => {
      const scoreA = a.actualWinRatePct * Math.min(1, a.total / 3);
      const scoreB = b.actualWinRatePct * Math.min(1, b.total / 3);
      return scoreB - scoreA;
    })
    .slice(0, 8);

  const calibrationAdjustments = [
    ...byLeagueMarket
      .filter((lm) => lm.calibrationOffset !== 0)
      .map((lm) => ({
        scope: 'league_market',
        target: `${lm.league} · ${lm.market}`,
        sampleSize: lm.total,
        actualWinRatePct: lm.actualWinRatePct,
        avgPredictedPct: lm.avgPredictedPct,
        calibrationOffset: lm.calibrationOffset,
        inclusionBarBoost: lm.inclusionBarBoost,
        status: lm.status,
      })),
    ...byMarket
      .filter((m) => m.calibrationOffset !== 0)
      .map((m) => ({
        scope: 'market',
        target: m.market,
        sampleSize: m.total,
        actualWinRatePct: m.actualWinRatePct,
        avgPredictedPct: m.avgPredictedPct,
        calibrationOffset: m.calibrationOffset,
        inclusionBarBoost: m.inclusionBarBoost,
        status: m.status,
      })),
    ...byLeague
      .filter((l) => l.calibrationOffset !== 0)
      .map((l) => ({
        scope: 'league',
        target: l.league,
        sampleSize: l.total,
        actualWinRatePct: l.actualWinRatePct,
        avgPredictedPct: l.avgPredictedPct,
        calibrationOffset: l.calibrationOffset,
        inclusionBarBoost: l.inclusionBarBoost,
        status: l.status,
      })),
  ];

  const report = {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    timezone: TIMEZONE,
    updatedAtCat: formatZambiaDateTimeCAT(new Date()),
    overall: {
      totalSettled,
      won: totalWon,
      lost: totalLost,
      winRatePct,
      avgPredictedPct,
      calibrationGapPct: Number((winRatePct - avgPredictedPct).toFixed(1)),
      roiPct,
    },
    byMarket,
    byLeague,
    byLeagueMarket,
    probabilityBuckets,
    bestLeagues,
    calibrationAdjustments,
  };

  cachedReport = report;
  cachedAt = Date.now();
  return report;
}

export function getCalibrationHealthSummary() {
  const report = getCalibrationReport();
  const absGap = Math.abs(report.overall?.calibrationGapPct || 0);
  const health =
    report.overall.totalSettled < 5
      ? 'WARMING_UP'
      : absGap <= 5
        ? 'WELL_CALIBRATED'
        : absGap <= 10
          ? 'MODERATE_DRIFT'
          : 'NEEDS_SHRINKAGE';
  return {
    health,
    overall: report.overall,
    probabilityBuckets: report.probabilityBuckets,
    activeAdjustmentCount: report.calibrationAdjustments.length,
    topAdjustments: report.calibrationAdjustments.slice(0, 6),
    bestLeagues: report.bestLeagues.slice(0, 5),
  };
}

/**
 * Applies historical league-market + global market + league calibration offset
 * to a raw model probability and raises the slip inclusion bar whenever a bucket underperforms.
 */
export function applyCalibrationAdjustment({
  market = '',
  selection = '',
  league = '',
  rawProbability = 50,
  baseMinBar = 75,
  logAdjustment = false,
} = {}) {
  const report = getCalibrationReport();
  const marketBucket = normalizeMarketBucket(market, selection);
  const leagueKey = normalizeLeagueKey(league);

  const lmEntry =
    leagueKey !== 'Global Football'
      ? (report.byLeagueMarket || []).find(
          (lm) => lm.league.toLowerCase() === leagueKey.toLowerCase() && lm.market === marketBucket,
        )
      : null;
  const mktEntry = report.byMarket.find((m) => m.market === marketBucket);
  const leagueEntry = report.byLeague.find(
    (l) => l.league.toLowerCase() === leagueKey.toLowerCase(),
  );

  let marketOffset = mktEntry ? mktEntry.calibrationOffset : 0;
  let leagueOffset =
    leagueEntry && leagueKey !== 'Global Football' ? leagueEntry.calibrationOffset * 0.5 : 0;
  let leagueMarketOffset = 0;

  if (lmEntry && lmEntry.total >= 3) {
    leagueMarketOffset = lmEntry.calibrationOffset;
    // Blend 65% specific league-market bucket with 35% global market + league baseline
    marketOffset = Number((0.35 * marketOffset + 0.65 * leagueMarketOffset).toFixed(1));
    leagueOffset = Number((0.35 * leagueOffset).toFixed(1));
  }

  const combinedOffset = Number(clamp(marketOffset + leagueOffset, -20, 3).toFixed(1));
  const raisedInclusionBar = Math.max(
    lmEntry?.inclusionBarBoost || 0,
    mktEntry?.inclusionBarBoost || 0,
    leagueEntry && leagueKey !== 'Global Football' ? leagueEntry.inclusionBarBoost : 0,
  );

  const adjustedProbability = Number(
    clamp(Number(rawProbability) + combinedOffset, 5, 96).toFixed(1),
  );
  const effectiveMinBar = clamp(Number(baseMinBar) + raisedInclusionBar, 50, 95);

  const reasons = [];
  if (leagueMarketOffset < 0 && lmEntry) {
    reasons.push(
      `League-Market calibration ${leagueMarketOffset}% on ${leagueKey} · ${marketBucket} (actual ${lmEntry.actualWinRatePct}% vs predicted ${lmEntry.avgPredictedPct}% over ${lmEntry.total} settled)`,
    );
  }
  if (marketOffset < 0 && mktEntry && !leagueMarketOffset) {
    reasons.push(
      `Calibration ${marketOffset}% on ${marketBucket} (actual ${mktEntry.actualWinRatePct}% vs predicted ${mktEntry.avgPredictedPct}% over ${mktEntry.total} settled)`,
    );
  }
  if (leagueOffset < 0 && leagueEntry) {
    reasons.push(
      `League calibration ${leagueOffset.toFixed(1)}% on ${leagueKey} (actual ${leagueEntry.actualWinRatePct}% over ${leagueEntry.total} settled)`,
    );
  }

  if (logAdjustment && combinedOffset !== 0) {
    const dedupKey = `${marketBucket}::${leagueKey}`;
    const lastLogged = recentLogTimestamps.get(dedupKey) || 0;
    if (Date.now() - lastLogged > LOG_DEDUP_MS) {
      recentLogTimestamps.set(dedupKey, Date.now());
      logger.predict(
        `CALIBRATION (${marketBucket} / ${leagueKey})`,
        `${rawProbability}% -> ${adjustedProbability}% (offset ${combinedOffset > 0 ? '+' : ''}${combinedOffset}%)`,
        `minBar=${effectiveMinBar}%`,
        combinedOffset < 0 ? 'CALIBRATION_PENALTY' : 'CALIBRATION_BOOST',
      );
    }
  }

  return {
    adjustedProbability,
    rawProbability: Number(rawProbability),
    marketBucket,
    leagueKey,
    offsetApplied: combinedOffset,
    leagueMarketOffset,
    marketOffset,
    leagueOffset: Number(leagueOffset.toFixed(1)),
    raisedInclusionBar,
    effectiveMinBar,
    underperforming: combinedOffset < 0,
    reasons,
  };
}
