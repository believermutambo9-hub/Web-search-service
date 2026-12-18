/**
 * Apex 90 Tracked ZMW Bet Slip & Bankroll ROI Service (`services/zmwSlipStore.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Persists tracked ZMW slips (`zmw_slips` & `zmw_slip_legs`) in SQLite,
 * automatically syncs leg settlements (`WON` / `LOST` / `VOID`) from
 * `verified_prediction_archive` and live/FT results, and computes exact ZMW ROI.
 */

import crypto from 'node:crypto';
import { logger } from './logger.js';
import { getDb } from './memoryService.js';
import { formatArchiveTimestampCat, normalizeArchiveFixtureKey } from './predictionArchive.js';
import { TIMEZONE } from './zambiaTime.js';

function round2(n) {
  return Number((Number(n) || 0).toFixed(2));
}

function hydrateSlipRow(slipRow, legRows = []) {
  return {
    id: Number(slipRow.id),
    slipUuid: slipRow.slip_uuid,
    title: slipRow.title,
    slipType: slipRow.slip_type === 'singles' ? 'singles' : 'multi',
    stakeZmw: round2(slipRow.stake_zmw),
    combinedOdds: round2(slipRow.combined_odds),
    potentialReturnZmw: round2(slipRow.potential_return_zmw),
    payoutZmw: round2(slipRow.payout_zmw),
    netProfitZmw: round2(slipRow.net_profit_zmw),
    status: String(slipRow.status || 'PENDING').toUpperCase(),
    sourceType: slipRow.source_type || 'screenshot_queue',
    createdAtCat: slipRow.created_at_cat,
    settledAtCat: slipRow.settled_at_cat || null,
    legs: legRows.map((l) => ({
      id: Number(l.id),
      slipId: Number(l.slip_id),
      fixtureKey: l.fixture_key,
      homeTeam: l.home_team,
      awayTeam: l.away_team,
      competition: l.competition,
      matchDateCat: l.match_date_cat,
      market: l.market,
      selection: l.selection,
      certaintyScore: round2(l.certainty_score),
      odds: round2(l.odds),
      legStakeZmw: round2(l.leg_stake_zmw),
      legStatus: String(l.leg_status || 'PENDING').toUpperCase(),
      actualFtScore: l.actual_ft_score || null,
      settledAtCat: l.settled_at_cat || null,
    })),
  };
}

function recomputeParentSlipStatus(db, slipId) {
  const slip = db.prepare(`SELECT * FROM zmw_slips WHERE id = ?`).get(slipId);
  if (!slip) return null;

  const legs = db
    .prepare(`SELECT * FROM zmw_slip_legs WHERE slip_id = ? ORDER BY id ASC`)
    .all(slipId);

  if (legs.length === 0) return slip;

  const stakeZmw = Number(slip.stake_zmw) || 0;
  const slipType = slip.slip_type === 'singles' ? 'singles' : 'multi';

  let nextStatus = 'PENDING';
  let payoutZmw = 0;
  let netProfitZmw = 0;
  let settledAtCat = slip.settled_at_cat || null;

  if (slipType === 'multi') {
    const anyLost = legs.some((l) => String(l.leg_status).toUpperCase() === 'LOST');
    const anyPending = legs.some(
      (l) => !['WON', 'LOST', 'VOID'].includes(String(l.leg_status).toUpperCase()),
    );
    const wonLegs = legs.filter((l) => String(l.leg_status).toUpperCase() === 'WON');
    const allVoid = legs.every((l) => String(l.leg_status).toUpperCase() === 'VOID');

    if (anyLost) {
      nextStatus = 'LOST';
      payoutZmw = 0;
      netProfitZmw = round2(-stakeZmw);
      settledAtCat = settledAtCat || formatArchiveTimestampCat(new Date());
    } else if (!anyPending) {
      if (allVoid) {
        nextStatus = 'VOID';
        payoutZmw = round2(stakeZmw);
        netProfitZmw = 0;
      } else {
        const effectiveOdds = wonLegs.reduce((acc, l) => acc * Math.max(1.01, Number(l.odds) || 1.01), 1);
        nextStatus = 'WON';
        payoutZmw = round2(stakeZmw * effectiveOdds);
        netProfitZmw = round2(payoutZmw - stakeZmw);
      }
      settledAtCat = settledAtCat || formatArchiveTimestampCat(new Date());
    } else {
      nextStatus = 'PENDING';
      payoutZmw = 0;
      netProfitZmw = 0;
      settledAtCat = null;
    }
  } else {
    const anyPending = legs.some(
      (l) => !['WON', 'LOST', 'VOID'].includes(String(l.leg_status).toUpperCase()),
    );
    let totalLegStake = 0;
    let totalReturn = 0;
    let wonCount = 0;
    let lostCount = 0;
    let voidCount = 0;

    for (const l of legs) {
      const st = String(l.leg_status || 'PENDING').toUpperCase();
      const lStake = Number(l.leg_stake_zmw) > 0 ? Number(l.leg_stake_zmw) : stakeZmw / legs.length;
      totalLegStake += lStake;
      if (st === 'WON') {
        wonCount += 1;
        totalReturn += lStake * Math.max(1.01, Number(l.odds) || 1.01);
      } else if (st === 'VOID') {
        voidCount += 1;
        totalReturn += lStake;
      } else if (st === 'LOST') {
        lostCount += 1;
      }
    }

    if (anyPending) {
      nextStatus = 'PENDING';
      payoutZmw = round2(totalReturn);
      netProfitZmw = 0;
      settledAtCat = null;
    } else {
      const basisStake = totalLegStake > 0 ? totalLegStake : stakeZmw;
      payoutZmw = round2(totalReturn);
      netProfitZmw = round2(totalReturn - basisStake);
      if (voidCount === legs.length) nextStatus = 'VOID';
      else if (netProfitZmw >= 0 && wonCount > 0) nextStatus = 'WON';
      else if (lostCount > 0 && netProfitZmw < 0) nextStatus = 'LOST';
      else nextStatus = wonCount > 0 ? 'WON' : 'LOST';
      settledAtCat = settledAtCat || formatArchiveTimestampCat(new Date());
    }
  }

  db.prepare(
    `UPDATE zmw_slips
     SET status = ?, payout_zmw = ?, net_profit_zmw = ?, settled_at_cat = ?
     WHERE id = ?`,
  ).run(nextStatus, payoutZmw, netProfitZmw, settledAtCat, slipId);

  return db.prepare(`SELECT * FROM zmw_slips WHERE id = ?`).get(slipId);
}

/**
 * Syncs pending ZMW slip legs with settled rows in `verified_prediction_archive`.
 */
export function syncZmwSlipsFromArchive() {
  const db = getDb();
  if (!db) return { ok: false, updatedLegs: 0, updatedSlips: 0 };

  const pendingLegs = db
    .prepare(
      `SELECT l.*, s.id AS parent_slip_id
       FROM zmw_slip_legs l
       JOIN zmw_slips s ON s.id = l.slip_id
       WHERE l.leg_status = 'PENDING'`,
    )
    .all();

  if (pendingLegs.length === 0) {
    return { ok: true, updatedLegs: 0, updatedSlips: 0 };
  }

  const archiveSettled = db
    .prepare(
      `SELECT fixture_key, home_team, away_team, selected_market, single_outcome,
              settlement_status, actual_ft_score, settled_at_cat
       FROM verified_prediction_archive
       WHERE settlement_status IN ('WON', 'LOST', 'VOID')
       ORDER BY id DESC
       LIMIT 400`,
    )
    .all();

  let updatedLegs = 0;
  const touchedSlips = new Set();

  const updateLegStmt = db.prepare(
    `UPDATE zmw_slip_legs
     SET leg_status = ?, actual_ft_score = ?, settled_at_cat = ?
     WHERE id = ?`,
  );

  for (const leg of pendingLegs) {
    const legMarket = String(leg.market || '').trim().toLowerCase();
    const legSel = String(leg.selection || '').trim().toLowerCase();
    const legHome = String(leg.home_team || '').trim().toLowerCase();
    const legAway = String(leg.away_team || '').trim().toLowerCase();

    const match = archiveSettled.find((a) => {
      const sameFixture =
        a.fixture_key === leg.fixture_key ||
        (String(a.home_team || '').trim().toLowerCase() === legHome &&
          String(a.away_team || '').trim().toLowerCase() === legAway);
      if (!sameFixture) return false;
      const aMkt = String(a.selected_market || '').trim().toLowerCase();
      const aSel = String(a.single_outcome || '').trim().toLowerCase();
      return aMkt === legMarket && aSel === legSel;
    });

    if (match) {
      updateLegStmt.run(
        String(match.settlement_status).toUpperCase(),
        match.actual_ft_score || null,
        match.settled_at_cat || formatArchiveTimestampCat(new Date()),
        leg.id,
      );
      updatedLegs += 1;
      touchedSlips.add(Number(leg.slip_id));
    }
  }

  for (const slipId of touchedSlips) {
    recomputeParentSlipStatus(db, slipId);
  }

  if (updatedLegs > 0) {
    logger.archive(
      'ZMW_SLIP_SYNC',
      `Updated ${updatedLegs} leg(s) across ${touchedSlips.size} tracked ZMW slip(s)`,
    );
  }

  return {
    ok: true,
    updatedLegs,
    updatedSlips: touchedSlips.size,
  };
}

export function createZmwSlip({
  title = '',
  slipType = 'multi',
  stakeZmw = 50,
  legs = [],
  sourceType = 'screenshot_queue',
} = {}) {
  const db = getDb();
  if (!db) {
    return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };
  }

  const cleanLegs = (Array.isArray(legs) ? legs : []).filter(
    (l) => l && String(l.homeTeam || '').trim() && String(l.awayTeam || '').trim() && String(l.selection || '').trim(),
  );
  if (cleanLegs.length === 0) {
    return { ok: false, statusCode: 400, error: 'At least one verified leg is required to save a ZMW slip.' };
  }

  const cleanStake = Number(stakeZmw);
  if (!Number.isFinite(cleanStake) || cleanStake <= 0) {
    return { ok: false, statusCode: 400, error: 'Stake must be a positive ZMW amount.' };
  }

  const cleanType = slipType === 'singles' ? 'singles' : 'multi';
  const normalizedLegs = cleanLegs.map((l) => {
    const odds = Math.max(1.01, Math.min(250, Number(l.odds) || Number(l.fairOdds) || 1.25));
    const certainty = Math.max(1, Math.min(100, Number(l.certaintyScore ?? l.confidence) || 76));
    const matchDateCat = String(l.matchDateCat || '').trim() || formatArchiveTimestampCat(new Date()).slice(0, 10);
    const homeTeam = String(l.homeTeam).trim();
    const awayTeam = String(l.awayTeam).trim();
    return {
      fixtureKey: l.fixtureKey || normalizeArchiveFixtureKey(homeTeam, awayTeam, matchDateCat),
      homeTeam,
      awayTeam,
      competition: String(l.competition || 'Global Football').trim(),
      matchDateCat,
      market: String(l.market || 'Match Market').trim(),
      selection: String(l.selection).trim(),
      certaintyScore: round2(certainty),
      odds: round2(odds),
      legStakeZmw: cleanType === 'singles' ? round2(cleanStake / cleanLegs.length) : 0,
    };
  });

  const combinedOdds =
    cleanType === 'multi'
      ? round2(normalizedLegs.reduce((acc, l) => acc * l.odds, 1))
      : round2(normalizedLegs.reduce((acc, l) => acc + l.odds, 0) / normalizedLegs.length);

  const potentialReturnZmw =
    cleanType === 'multi'
      ? round2(cleanStake * combinedOdds)
      : round2(normalizedLegs.reduce((acc, l) => acc + l.legStakeZmw * l.odds, 0));

  const createdAtCat = formatArchiveTimestampCat(new Date());
  const slipUuid = `ZMW-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const cleanTitle =
    String(title || '').trim() ||
    `${cleanLegs.length}-Leg ${cleanType === 'singles' ? 'Singles' : 'Accumulator'} (${normalizedLegs[0].homeTeam} vs ${normalizedLegs[0].awayTeam}${cleanLegs.length > 1 ? ` +${cleanLegs.length - 1}` : ''})`;

  const insertSlip = db.prepare(
    `INSERT INTO zmw_slips (
      slip_uuid, title, slip_type, stake_zmw, combined_odds, potential_return_zmw,
      payout_zmw, net_profit_zmw, status, source_type, created_at_cat
    ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'PENDING', ?, ?)`,
  );

  const insertLeg = db.prepare(
    `INSERT INTO zmw_slip_legs (
      slip_id, fixture_key, home_team, away_team, competition, match_date_cat,
      market, selection, certainty_score, odds, leg_stake_zmw, leg_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
  );

  let slipId = null;
  db.exec('BEGIN');
  try {
    const info = insertSlip.run(
      slipUuid,
      cleanTitle,
      cleanType,
      round2(cleanStake),
      combinedOdds,
      potentialReturnZmw,
      String(sourceType || 'screenshot_queue'),
      createdAtCat,
    );
    slipId = Number(info.lastInsertRowid);
    for (const leg of normalizedLegs) {
      insertLeg.run(
        slipId,
        leg.fixtureKey,
        leg.homeTeam,
        leg.awayTeam,
        leg.competition,
        leg.matchDateCat,
        leg.market,
        leg.selection,
        leg.certaintyScore,
        leg.odds,
        leg.legStakeZmw,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  syncZmwSlipsFromArchive();
  const slipRow = db.prepare(`SELECT * FROM zmw_slips WHERE id = ?`).get(slipId);
  const legRows = db.prepare(`SELECT * FROM zmw_slip_legs WHERE slip_id = ? ORDER BY id ASC`).all(slipId);

  logger.archive('ZMW_SLIP_CREATE', `${slipUuid} · ZMW ${round2(cleanStake)} @ ${combinedOdds} (${cleanLegs.length} legs)`);

  return {
    ok: true,
    slip: hydrateSlipRow(slipRow, legRows),
  };
}

export function listZmwSlipsAndSummary({ status = '', limit = 40 } = {}) {
  const db = getDb();
  if (!db) {
    return {
      ok: false,
      timezone: TIMEZONE,
      slips: [],
      summary: {
        totalSlips: 0,
        pendingSlips: 0,
        wonSlips: 0,
        lostSlips: 0,
        voidSlips: 0,
        totalStakedZmw: 0,
        settledStakedZmw: 0,
        totalReturnedZmw: 0,
        netProfitZmw: 0,
        roiPct: null,
      },
    };
  }

  syncZmwSlipsFromArchive();

  const allSlips = db.prepare(`SELECT * FROM zmw_slips ORDER BY id DESC`).all();
  let pendingSlips = 0;
  let wonSlips = 0;
  let lostSlips = 0;
  let voidSlips = 0;
  let totalStakedZmw = 0;
  let settledStakedZmw = 0;
  let totalReturnedZmw = 0;
  let netProfitZmw = 0;

  for (const s of allSlips) {
    const st = String(s.status || 'PENDING').toUpperCase();
    const stake = Number(s.stake_zmw) || 0;
    totalStakedZmw += stake;
    if (st === 'WON') {
      wonSlips += 1;
      settledStakedZmw += stake;
      totalReturnedZmw += Number(s.payout_zmw) || 0;
      netProfitZmw += Number(s.net_profit_zmw) || 0;
    } else if (st === 'LOST') {
      lostSlips += 1;
      settledStakedZmw += stake;
      netProfitZmw += Number(s.net_profit_zmw) || -stake;
    } else if (st === 'VOID') {
      voidSlips += 1;
      totalReturnedZmw += Number(s.payout_zmw) || stake;
    } else {
      pendingSlips += 1;
    }
  }

  const roiPct = settledStakedZmw > 0 ? round2((netProfitZmw / settledStakedZmw) * 100) : null;

  const cleanStatus = String(status || '').trim().toUpperCase();
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit), 10) || 40));
  const filteredSlips = allSlips
    .filter((s) => !['PENDING', 'WON', 'LOST', 'VOID'].includes(cleanStatus) || String(s.status).toUpperCase() === cleanStatus)
    .slice(0, safeLimit);

  const legStmt = db.prepare(`SELECT * FROM zmw_slip_legs WHERE slip_id = ? ORDER BY id ASC`);
  const hydrated = filteredSlips.map((s) => hydrateSlipRow(s, legStmt.all(s.id)));

  return {
    ok: true,
    timezone: TIMEZONE,
    slips: hydrated,
    summary: {
      totalSlips: allSlips.length,
      pendingSlips,
      wonSlips,
      lostSlips,
      voidSlips,
      totalStakedZmw: round2(totalStakedZmw),
      settledStakedZmw: round2(settledStakedZmw),
      totalReturnedZmw: round2(totalReturnedZmw),
      netProfitZmw: round2(netProfitZmw),
      roiPct,
    },
  };
}

export function manualSettleZmwSlip(slipId, { status } = {}) {
  const db = getDb();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };

  const idNum = Number.parseInt(String(slipId), 10);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    return { ok: false, statusCode: 400, error: 'Valid numeric slip id is required.' };
  }

  const nextStatus = String(status || '').trim().toUpperCase();
  if (!['WON', 'LOST', 'VOID'].includes(nextStatus)) {
    return { ok: false, statusCode: 400, error: 'Status must be WON, LOST, or VOID.' };
  }

  const slip = db.prepare(`SELECT * FROM zmw_slips WHERE id = ?`).get(idNum);
  if (!slip) {
    return { ok: false, statusCode: 404, error: `Slip #${idNum} not found.` };
  }

  const stake = Number(slip.stake_zmw) || 0;
  const odds = Number(slip.combined_odds) || 1;
  const payout = nextStatus === 'WON' ? round2(stake * odds) : nextStatus === 'VOID' ? round2(stake) : 0;
  const profit = nextStatus === 'WON' ? round2(payout - stake) : nextStatus === 'LOST' ? round2(-stake) : 0;
  const settledAtCat = formatArchiveTimestampCat(new Date());

  db.exec('BEGIN');
  try {
    db.prepare(
      `UPDATE zmw_slips
       SET status = ?, payout_zmw = ?, net_profit_zmw = ?, settled_at_cat = ?
       WHERE id = ?`,
    ).run(nextStatus, payout, profit, settledAtCat, idNum);
    db.prepare(
      `UPDATE zmw_slip_legs
       SET leg_status = ?, settled_at_cat = ?
       WHERE slip_id = ? AND leg_status = 'PENDING'`,
    ).run(nextStatus, settledAtCat, idNum);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const updated = db.prepare(`SELECT * FROM zmw_slips WHERE id = ?`).get(idNum);
  const legs = db.prepare(`SELECT * FROM zmw_slip_legs WHERE slip_id = ? ORDER BY id ASC`).all(idNum);

  return {
    ok: true,
    slip: hydrateSlipRow(updated, legs),
  };
}

export function deleteZmwSlip(slipId) {
  const db = getDb();
  if (!db) return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };

  const idNum = Number.parseInt(String(slipId), 10);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    return { ok: false, statusCode: 400, error: 'Valid numeric slip id is required.' };
  }

  const info = db.prepare(`DELETE FROM zmw_slips WHERE id = ?`).run(idNum);
  if (Number(info?.changes || 0) === 0) {
    return { ok: false, statusCode: 404, error: `Slip #${idNum} not found.` };
  }

  return { ok: true };
}
