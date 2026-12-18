/**
 * Apex 90 Post-Match Archive Settlement & Win-Rate Engine (`services/settlementService.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Settles eligible `PENDING` rows in `verified_prediction_archive` strictly from
 * official Football API / verified match results (never guessing in-progress matches
 * or missing granular stats), computes real win-rate metrics, and supports safe
 * manual review overrides. Never mutates original prediction or 4-check audit columns.
 */

import { invalidateArchiveCalibrationCache } from './archiveCalibration.js';
import { logger } from './logger.js';
import { recordSettlementLessonMemory } from './memoryStore.js';
import { syncZmwSlipsFromArchive } from './zmwSlipStore.js';
import {
  evaluateSelectionOutcome,
  findCompletedMatchInHistory,
  findLiveOrFinishedMatchInState,
  getDb,
  getProviderCooldownInfo,
  getProviderLookupCache,
  isProviderCoolingDown,
  normalizeFixtureLookupKey,
  recordProviderCooldown,
  setProviderLookupCache,
  upsertMatchRecord,
} from './memoryService.js';
import {
  normalizeTeamKey,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';
import {
  extractCatDateIso,
  formatArchiveTimestampCat,
  hydrateVerifiedArchiveRow,
} from './predictionArchive.js';
import {
  queryApiFootballResult,
  queryEspnResult,
  queryFootballDataResult,
} from './resultResolver.js';
import { CACHE_TTLS } from './cacheStore.js';
import { TIMEZONE, formatZambiaDate } from './zambiaTime.js';

const FINISHED_STATUSES = new Set([
  'FT',
  'AET',
  'PEN',
  'PEN_FT',
  'FINISHED',
  'AWARDED',
  'AWD',
  'WO',
]);

const VOID_STATUSES = new Set([
  'PST',
  'POST',
  'POSTPONED',
  'CANC',
  'CANCELLED',
  'ABD',
  'ABANDONED',
  'POSTPONED_OR_VOID',
  'SUSPENDED',
]);

const SETTLEMENT_PROVIDERS = ['api-football', 'football-data.org', 'espn-soccer-api'];

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseHttpStatusFromMessage(msg = '') {
  const m = String(msg || '').match(/\bHTTP\s+(\d{3})\b/i);
  if (m) return Number.parseInt(m[1], 10);
  if (/resource_exhausted|quota|rate limit/i.test(msg)) return 429;
  if (/suspended|forbidden/i.test(msg)) return 403;
  return null;
}

/**
 * Checks whether any Football API providers are currently in SQLite `provider_cooldowns`.
 */
export function getFootballProviderCooldownState() {
  const activeCooldowns = [];
  const configuredProviders = [];
  if (process.env.API_FOOTBALL_KEY?.trim()) configuredProviders.push('api-football');
  if (process.env.FOOTBALL_DATA_API_KEY?.trim()) configuredProviders.push('football-data.org');
  configuredProviders.push('espn-soccer-api');

  for (const name of SETTLEMENT_PROVIDERS) {
    if (isProviderCoolingDown(name)) {
      const info = getProviderCooldownInfo(name);
      activeCooldowns.push({
        provider: name,
        remainingMs: info?.remainingMs || 0,
        httpStatus: info?.httpStatus || null,
        reason: info?.reason || 'Cooldown active',
      });
    }
  }

  const allExternalCoolingDown =
    configuredProviders.length > 0 &&
    configuredProviders.every((p) => isProviderCoolingDown(p));

  return {
    cooldownActive: activeCooldowns.length > 0,
    allExternalCoolingDown,
    cooldownProviders: activeCooldowns,
    configuredProviders,
  };
}

/**
 * Parses `match_date_cat` (normalized in `Africa/Lusaka`, UTC+2) into UTC epoch ms.
 * Falls back to `savedAtCat` only when `matchDateCat` has no parseable calendar date.
 */
export function parseMatchDateCatToUtcMs(matchDateCat = '', savedAtCat = '') {
  const raw = String(matchDateCat || '').trim();
  const todayCat = formatZambiaDate(new Date());

  // 1. YYYY-MM-DD HH:mm (with optional seconds & CAT label)
  const isoDateTime = raw.match(/\b(\d{4}-\d{2}-\d{2})[T,\s]+(\d{1,2}):(\d{2})\b/);
  if (isoDateTime) {
    const hh = isoDateTime[2].padStart(2, '0');
    const mm = isoDateTime[3].padStart(2, '0');
    const ms = Date.parse(`${isoDateTime[1]}T${hh}:${mm}:00+02:00`);
    if (Number.isFinite(ms)) return ms;
  }

  // 2. Date only YYYY-MM-DD
  const isoDateOnly = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (isoDateOnly) {
    // If strictly earlier calendar day than today CAT, assume day has passed (treat as 21:00 CAT on that date)
    if (isoDateOnly[1] < todayCat) {
      const ms = Date.parse(`${isoDateOnly[1]}T21:00:00+02:00`);
      if (Number.isFinite(ms)) return ms;
    }
    // If today or future without explicit kickoff clock, conservatively avoid premature API calls unless saved long ago
    const ms = Date.parse(`${isoDateOnly[1]}T23:59:00+02:00`);
    if (Number.isFinite(ms)) return ms;
  }

  // 3. "Today 20:45 CAT" / "17 Dec, 20:45 CAT"
  const timeMatch = raw.match(/\b(\d{1,2}):(\d{2})\b/);
  if (timeMatch) {
    const hh = timeMatch[1].padStart(2, '0');
    const mm = timeMatch[2].padStart(2, '0');
    if (/\btoday\b/i.test(raw)) {
      const ms = Date.parse(`${todayCat}T${hh}:${mm}:00+02:00`);
      if (Number.isFinite(ms)) return ms;
    }
    const dayMon = raw.match(
      /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i,
    );
    if (dayMon) {
      const months = {
        jan: '01',
        feb: '02',
        mar: '03',
        apr: '04',
        may: '05',
        jun: '06',
        jul: '07',
        aug: '08',
        sep: '09',
        oct: '10',
        nov: '11',
        dec: '12',
      };
      const monNum = months[dayMon[2].toLowerCase().slice(0, 3)];
      const year = todayCat.slice(0, 4);
      const dayNum = dayMon[1].padStart(2, '0');
      const ms = Date.parse(`${year}-${monNum}-${dayNum}T${hh}:${mm}:00+02:00`);
      if (Number.isFinite(ms)) return ms;
    }
  }

  // Fallback to saved_at_cat if present
  const savedMatch = String(savedAtCat || '').match(/\b(\d{4}-\d{2}-\d{2})[T,\s]+(\d{1,2}):(\d{2})/);
  if (savedMatch) {
    const ms = Date.parse(
      `${savedMatch[1]}T${savedMatch[2].padStart(2, '0')}:${savedMatch[3].padStart(2, '0')}:00+02:00`,
    );
    if (Number.isFinite(ms)) return ms;
  }

  return null;
}

/**
 * Checks whether an archived PENDING row's kickoff/date has passed by >= `minMatchAgeHours` in CAT.
 */
export function isArchiveRowEligibleForSettlement(row, minMatchAgeHours = 2.5, nowMs = Date.now()) {
  if (!row || String(row.settlement_status || 'PENDING').toUpperCase() !== 'PENDING') {
    return false;
  }
  const requiredAgeMs = Math.max(0, Number(minMatchAgeHours) || 0) * 3600_000;
  const kickoffMs = parseMatchDateCatToUtcMs(row.match_date_cat, row.saved_at_cat);
  if (kickoffMs === null) {
    // Allow when match date in CAT is strictly before today
    const dateIso = extractCatDateIso(row.match_date_cat);
    const todayCat = formatZambiaDate(new Date(nowMs));
    return dateIso < todayCat || requiredAgeMs === 0;
  }
  return nowMs - kickoffMs >= requiredAgeMs;
}

/**
 * Zero-waste query: returns pending archive rows eligible for settlement check.
 * Costs 0 external API calls.
 */
export function listEligiblePendingArchiveRows({ minMatchAgeHours = 2.5, limit = 10 } = {}) {
  const db = getDb();
  if (!db) return [];

  const rows = db
    .prepare(
      `SELECT *
       FROM verified_prediction_archive
       WHERE settlement_status = 'PENDING'
       ORDER BY id ASC`,
    )
    .all();

  const nowMs = Date.now();
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const eligible = [];
  for (const r of rows) {
    if (isArchiveRowEligibleForSettlement(r, minMatchAgeHours, nowMs)) {
      eligible.push(r);
      if (eligible.length >= safeLimit) break;
    }
  }
  return eligible;
}

function normalizeHtScoreString(raw) {
  const m = String(raw || '').match(/(\d+)\s*[-–:]\s*(\d+)/);
  if (!m) return null;
  const h = Number.parseInt(m[1], 10);
  const a = Number.parseInt(m[2], 10);
  return Number.isInteger(h) && Number.isInteger(a) ? `${h}-${a}` : null;
}

function parseHtScoreParts(htScore) {
  const m = String(htScore || '').match(/(\d+)\s*[-–:]\s*(\d+)/);
  if (!m) return null;
  const h = Number.parseInt(m[1], 10);
  const a = Number.parseInt(m[2], 10);
  if (!Number.isInteger(h) || !Number.isInteger(a)) return null;
  return { h, a };
}

function getTotalsFromStats(stats) {
  if (!stats || typeof stats !== 'object') {
    return { cornersTotal: null, cardsTotal: null, shotsTotal: null, sotTotal: null };
  }
  const cH = stats.corners?.home;
  const cA = stats.corners?.away;
  const cornersTotal =
    Number.isInteger(cH) && Number.isInteger(cA) ? cH + cA : Number.isInteger(stats.cornersTotal) ? stats.cornersTotal : null;

  const kH = stats.cards?.home;
  const kA = stats.cards?.away;
  const cardsTotal =
    Number.isInteger(kH) && Number.isInteger(kA) ? kH + kA : Number.isInteger(stats.cardsTotal) ? stats.cardsTotal : null;

  const sH = stats.shots?.home;
  const sA = stats.shots?.away;
  const shotsTotal = Number.isInteger(sH) && Number.isInteger(sA) ? sH + sA : null;

  const stH = stats.shotsOnTarget?.home;
  const stA = stats.shotsOnTarget?.away;
  const sotTotal = Number.isInteger(stH) && Number.isInteger(stA) ? stH + stA : null;

  return { cornersTotal, cardsTotal, shotsTotal, sotTotal };
}

/**
 * Deterministically grades an archived prediction against verified official final result & stats.
 * Returns `{ status: 'WON' | 'LOST' | 'VOID' | 'UNSUPPORTED_AUTO', note: string }`.
 * NEVER guesses when required stats/half-time scores are missing.
 */
export function evaluateArchivePredictionOutcome({
  market = '',
  selection = '',
  category = '',
  homeTeam = '',
  awayTeam = '',
  homeScore,
  awayScore,
  htScore = null,
  stats = null,
}) {
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore)) {
    return {
      status: 'UNSUPPORTED_AUTO',
      note: 'Final score integers unavailable for deterministic grading.',
    };
  }

  const mkt = String(market || '').toLowerCase();
  const sel = String(selection || '').toLowerCase();
  const cat = String(category || '').toLowerCase();
  const normHt = normalizeHtScoreString(htScore);
  const { cornersTotal, cardsTotal } = getTotalsFromStats(stats);
  const totalGoals = homeScore + awayScore;

  // 1. Unsupported granular/micro-event categories unless official stats exist
  if (
    cat.includes('player prop') ||
    mkt.includes('goalscorer') ||
    mkt.includes('assist') ||
    mkt.includes('save') ||
    mkt.includes('throw-in') ||
    mkt.includes('goal kick') ||
    mkt.includes('offside') ||
    mkt.includes('post') ||
    mkt.includes('crossbar') ||
    mkt.includes('tackle') ||
    mkt.includes('foul') ||
    mkt.includes('1up') ||
    mkt.includes('2up') ||
    mkt.includes('never down') ||
    mkt.includes('lead at any time') ||
    mkt.includes('minutes')
  ) {
    return {
      status: 'UNSUPPORTED_AUTO',
      note: `Market "${market}" requires granular event/player telemetry not provided by standard Football API scoreboards.`,
    };
  }

  // 2. Shots / Shots on Target
  if (mkt.includes('shot') || sel.includes('shot')) {
    const sH = stats?.shots?.home;
    const sA = stats?.shots?.away;
    const stH = stats?.shotsOnTarget?.home;
    const stA = stats?.shotsOnTarget?.away;
    const isSot = mkt.includes('target') || sel.includes('target');
    const metricTotal = isSot
      ? Number.isInteger(stH) && Number.isInteger(stA)
        ? stH + stA
        : null
      : Number.isInteger(sH) && Number.isInteger(sA)
        ? sH + sA
        : null;
    if (metricTotal === null) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: `Official post-match ${isSot ? 'shots on target' : 'shots'} stats not returned by Football API — flagged for manual review.`,
      };
    }
    const ou = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (ou) {
      const line = Number.parseFloat(ou[2]);
      if (Number.isFinite(line)) {
        const won = ou[1] === 'over' ? metricTotal > line : metricTotal < line;
        return {
          status: won ? 'WON' : 'LOST',
          note: `Official ${isSot ? 'Shots on Target' : 'Total Shots'}: ${metricTotal}.`,
        };
      }
    }
    return {
      status: 'UNSUPPORTED_AUTO',
      note: `Market "${market}" cannot be graded automatically from aggregate shots count (${metricTotal}).`,
    };
  }

  // 3. Corners
  if (mkt.includes('corner') || sel.includes('corner')) {
    if (!Number.isInteger(cornersTotal)) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: 'Official post-match corner stats unavailable from Football API — flagged for manual review.',
      };
    }
    if (mkt.includes('1st half') || mkt.includes('2nd half')) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: 'Half-split corner totals are not reported separately by the Football API.',
      };
    }
    const cH = stats?.corners?.home;
    const cA = stats?.corners?.away;
    if (
      (mkt.includes('1x2') || mkt.includes('handicap')) &&
      Number.isInteger(cH) &&
      Number.isInteger(cA)
    ) {
      const hk = normalizeTeamKey(homeTeam);
      const ak = normalizeTeamKey(awayTeam);
      if (mkt.includes('handicap')) {
        const hm = sel.match(/([+-]\d+(?:\.\d+)?)/);
        if (hm) {
          const spread = Number.parseFloat(hm[1]);
          if (hk && sel.includes(hk)) {
            return { status: cH + spread > cA ? 'WON' : 'LOST', note: `Corners ${cH}-${cA}.` };
          }
          if (ak && sel.includes(ak)) {
            return { status: cA + spread > cH ? 'WON' : 'LOST', note: `Corners ${cH}-${cA}.` };
          }
        }
      } else {
        if (sel.includes('draw')) return { status: cH === cA ? 'WON' : 'LOST', note: `Corners ${cH}-${cA}.` };
        if (hk && sel.includes(hk)) return { status: cH > cA ? 'WON' : 'LOST', note: `Corners ${cH}-${cA}.` };
        if (ak && sel.includes(ak)) return { status: cA > cH ? 'WON' : 'LOST', note: `Corners ${cH}-${cA}.` };
      }
    }
    const res = evaluateSelectionOutcome({
      market,
      selection,
      homeTeam,
      awayTeam,
      homeScore,
      awayScore,
      htScore: normHt,
      cornersTotal,
      cardsTotal,
    });
    if (res === null) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: `Corners market "${market}" (${selection}) requires manual grading.`,
      };
    }
    return { status: res ? 'WON' : 'LOST', note: `Official total corners: ${cornersTotal}.` };
  }

  // 4. Cards / Bookings
  if (mkt.includes('card') || mkt.includes('booking') || sel.includes('card') || sel.includes('booking')) {
    if (mkt.includes('sending off') || mkt.includes('red card') || mkt.includes('1st half') || mkt.includes('2nd half')) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: `Market "${market}" requires granular card timing / sending-off breakdown for manual review.`,
      };
    }
    if (!Number.isInteger(cardsTotal)) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: 'Official post-match bookings/cards stats unavailable from Football API — flagged for manual review.',
      };
    }
    const kH = stats?.cards?.home;
    const kA = stats?.cards?.away;
    if ((mkt.includes('1x2') || mkt.includes('handicap')) && Number.isInteger(kH) && Number.isInteger(kA)) {
      const hk = normalizeTeamKey(homeTeam);
      const ak = normalizeTeamKey(awayTeam);
      if (mkt.includes('handicap')) {
        const hm = sel.match(/([+-]\d+(?:\.\d+)?)/);
        if (hm) {
          const spread = Number.parseFloat(hm[1]);
          if (hk && sel.includes(hk)) {
            return { status: kH + spread > kA ? 'WON' : 'LOST', note: `Bookings ${kH}-${kA}.` };
          }
          if (ak && sel.includes(ak)) {
            return { status: kA + spread > kH ? 'WON' : 'LOST', note: `Bookings ${kH}-${kA}.` };
          }
        }
      } else {
        if (sel.includes('draw')) return { status: kH === kA ? 'WON' : 'LOST', note: `Bookings ${kH}-${kA}.` };
        if (hk && sel.includes(hk)) return { status: kH > kA ? 'WON' : 'LOST', note: `Bookings ${kH}-${kA}.` };
        if (ak && sel.includes(ak)) return { status: kA > kH ? 'WON' : 'LOST', note: `Bookings ${kH}-${kA}.` };
      }
    }
    const ou = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (ou) {
      const line = Number.parseFloat(ou[2]);
      if (Number.isFinite(line)) {
        const won = ou[1] === 'over' ? cardsTotal > line : cardsTotal < line;
        return { status: won ? 'WON' : 'LOST', note: `Official total cards: ${cardsTotal}.` };
      }
    }
    return {
      status: 'UNSUPPORTED_AUTO',
      note: `Bookings market "${market}" requires manual review.`,
    };
  }

  // 5. HT/FT (Half-Time / Full-Time)
  if (mkt.includes('ht/ft') || mkt.includes('half-time / full-time') || mkt.includes('half time/full time')) {
    const ht = parseHtScoreParts(normHt);
    if (!ht) {
      return {
        status: 'UNSUPPORTED_AUTO',
        note: 'Official half-time score unavailable for HT/FT settlement.',
      };
    }
    const htCode = ht.h > ht.a ? '1' : ht.h === ht.a ? 'x' : '2';
    const ftCode = homeScore > awayScore ? '1' : homeScore === awayScore ? 'x' : '2';
    const hk = normalizeTeamKey(homeTeam);
    const ak = normalizeTeamKey(awayTeam);

    const codeMatch = sel.match(/\b([1x2])\s*\/\s*([1x2])\b/i);
    if (codeMatch) {
      const won =
        codeMatch[1].toLowerCase() === htCode && codeMatch[2].toLowerCase() === ftCode;
      return { status: won ? 'WON' : 'LOST', note: `HT ${normHt}, FT ${homeScore}-${awayScore}.` };
    }

    const parts = sel.split('/').map((p) => p.trim());
    if (parts.length === 2) {
      const mapSide = (txt) => {
        if (txt.includes('draw') || txt === 'x') return 'x';
        if (txt.includes('home') || txt === '1' || (hk && txt.includes(hk))) return '1';
        if (txt.includes('away') || txt === '2' || (ak && txt.includes(ak))) return '2';
        return null;
      };
      const expectedHt = mapSide(parts[0]);
      const expectedFt = mapSide(parts[1]);
      if (expectedHt && expectedFt) {
        return {
          status: expectedHt === htCode && expectedFt === ftCode ? 'WON' : 'LOST',
          note: `HT ${normHt}, FT ${homeScore}-${awayScore}.`,
        };
      }
    }

    return {
      status: 'UNSUPPORTED_AUTO',
      note: 'HT/FT selection format could not be parsed automatically.',
    };
  }

  // 6. Correct Score
  if (mkt.includes('correct score')) {
    const scoreMatches = [...sel.matchAll(/(\d+)\s*[-:]\s*(\d+)/g)].map(
      (m) => `${Number(m[1])}-${Number(m[2])}`,
    );
    if (scoreMatches.length > 0) {
      const actual = `${homeScore}-${awayScore}`;
      return {
        status: scoreMatches.includes(actual) ? 'WON' : 'LOST',
        note: `Official FT score ${actual}.`,
      };
    }
    return {
      status: 'UNSUPPORTED_AUTO',
      note: 'Correct score selection requires manual review.',
    };
  }

  // 7. Win to Nil & Clean Sheet
  if (mkt.includes('win to nil') || sel.includes('win to nil')) {
    const hk = normalizeTeamKey(homeTeam);
    const ak = normalizeTeamKey(awayTeam);
    if (sel.includes('home') || (hk && sel.includes(hk))) {
      return {
        status: homeScore > awayScore && awayScore === 0 ? 'WON' : 'LOST',
        note: `FT ${homeScore}-${awayScore}.`,
      };
    }
    if (sel.includes('away') || (ak && sel.includes(ak))) {
      return {
        status: awayScore > homeScore && homeScore === 0 ? 'WON' : 'LOST',
        note: `FT ${homeScore}-${awayScore}.`,
      };
    }
  }

  if (mkt.includes('clean sheet') || sel.includes('clean sheet')) {
    const hk = normalizeTeamKey(homeTeam);
    const ak = normalizeTeamKey(awayTeam);
    const isNo = /\bno\b/.test(sel);
    if (sel.includes('home') || (hk && sel.includes(hk))) {
      const cs = awayScore === 0;
      return {
        status: (isNo ? !cs : cs) ? 'WON' : 'LOST',
        note: `FT ${homeScore}-${awayScore}.`,
      };
    }
    if (sel.includes('away') || (ak && sel.includes(ak))) {
      const cs = homeScore === 0;
      return {
        status: (isNo ? !cs : cs) ? 'WON' : 'LOST',
        note: `FT ${homeScore}-${awayScore}.`,
      };
    }
  }

  // 8. Multigoals (e.g. "1-3 Goals", "2-4 Goals")
  if (mkt.includes('multigoal') && !mkt.includes('1st half') && !mkt.includes('2nd half')) {
    const rangeMatch = sel.match(/(\d+)\s*[-–]\s*(\d+)/);
    if (rangeMatch) {
      const minG = Number.parseInt(rangeMatch[1], 10);
      const maxG = Number.parseInt(rangeMatch[2], 10);
      return {
        status: totalGoals >= minG && totalGoals <= maxG ? 'WON' : 'LOST',
        note: `Total goals: ${totalGoals}.`,
      };
    }
    if (/(\d+)\+/.test(sel)) {
      const minG = Number.parseInt(sel.match(/(\d+)\+/)[1], 10);
      return {
        status: totalGoals >= minG ? 'WON' : 'LOST',
        note: `Total goals: ${totalGoals}.`,
      };
    }
  }

  // 9. Exact Goals
  if (mkt.includes('exact goals') && !mkt.includes('1st half') && !mkt.includes('2nd half')) {
    const exactMatch = sel.match(/\b(\d+)\b/);
    if (exactMatch) {
      const target = Number.parseInt(exactMatch[1], 10);
      if (sel.includes('+')) {
        return { status: totalGoals >= target ? 'WON' : 'LOST', note: `Total goals: ${totalGoals}.` };
      }
      return { status: totalGoals === target ? 'WON' : 'LOST', note: `Total goals: ${totalGoals}.` };
    }
  }

  // 10. Draw No Bet push handling -> VOID on draw
  if ((mkt.includes('draw no bet') || sel.includes('dnb') || sel.includes('draw no bet')) && homeScore === awayScore) {
    return {
      status: 'VOID',
      note: `Match ended ${homeScore}-${awayScore} draw (Draw No Bet push).`,
    };
  }

  // 11. Combo markets like "Double Chance & Over/Under X.5" or "Double Chance & GG"
  if (mkt.includes('double chance & over/under') || mkt.includes('double chance & gg')) {
    const dcOk =
      sel.includes('1x')
        ? homeScore >= awayScore
        : sel.includes('x2')
          ? awayScore >= homeScore
          : sel.includes('12')
            ? homeScore !== awayScore
            : null;
    if (dcOk !== null) {
      const ouMatch = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
      if (ouMatch) {
        const line = Number.parseFloat(ouMatch[2]);
        const ouOk = ouMatch[1] === 'over' ? totalGoals > line : totalGoals < line;
        return {
          status: dcOk && ouOk ? 'WON' : 'LOST',
          note: `FT ${homeScore}-${awayScore} (${totalGoals} goals).`,
        };
      }
      if (sel.includes('gg') || sel.includes('btts')) {
        const btts = homeScore > 0 && awayScore > 0;
        const ggOk = sel.includes('ng') || sel.includes('no') ? !btts : btts;
        return {
          status: dcOk && ggOk ? 'WON' : 'LOST',
          note: `FT ${homeScore}-${awayScore}.`,
        };
      }
    }
  }

  // 12. Half markets missing HT score guard
  if (
    (mkt.includes('1st half') ||
      mkt.includes('first half') ||
      mkt.includes('2nd half') ||
      mkt.includes('second half')) &&
    !normHt
  ) {
    return {
      status: 'UNSUPPORTED_AUTO',
      note: 'Official half-time score unavailable from Football API — flagged for manual review.',
    };
  }

  // 13. Standard deterministic markets (1X2, Double Chance, O/U Goals, BTTS/GG/NG, Team Goals, Asian Handicap, Halves)
  const boolOutcome = evaluateSelectionOutcome({
    market,
    selection,
    homeTeam,
    awayTeam,
    homeScore,
    awayScore,
    htScore: normHt,
    cornersTotal,
    cardsTotal,
  });

  if (boolOutcome === true) {
    return {
      status: 'WON',
      note: `Settled deterministically on FT ${homeScore}-${awayScore}${normHt ? ` (HT ${normHt})` : ''}.`,
    };
  }
  if (boolOutcome === false) {
    return {
      status: 'LOST',
      note: `Settled deterministically on FT ${homeScore}-${awayScore}${normHt ? ` (HT ${normHt})` : ''}.`,
    };
  }

  return {
    status: 'UNSUPPORTED_AUTO',
    note: `Market "${market}" (${selection}) could not be graded deterministically — flagged for manual review.`,
  };
}

function normalizeLookupOutcome(candidate, fallbackSource) {
  if (!candidate) return null;
  const rawStatus = String(candidate.status || candidate.final_status || '').trim().toUpperCase();
  const isVoid = VOID_STATUSES.has(rawStatus);
  const homeScore = Number.isInteger(candidate.homeScore)
    ? candidate.homeScore
    : Number.isInteger(candidate.home_score)
      ? candidate.home_score
      : null;
  const awayScore = Number.isInteger(candidate.awayScore)
    ? candidate.awayScore
    : Number.isInteger(candidate.away_score)
      ? candidate.away_score
      : null;
  const isFinished =
    FINISHED_STATUSES.has(rawStatus) && Number.isInteger(homeScore) && Number.isInteger(awayScore);

  if (!isVoid && !isFinished) return null;

  const htScore = normalizeHtScoreString(candidate.htScore || candidate.ht_score);
  const stats =
    candidate.stats && typeof candidate.stats === 'object'
      ? candidate.stats
      : {
          corners: {
            home: Number.isInteger(candidate.corners_home) ? candidate.corners_home : null,
            away: Number.isInteger(candidate.corners_away) ? candidate.corners_away : null,
          },
          cards: {
            home: Number.isInteger(candidate.cards_home) ? candidate.cards_home : null,
            away: Number.isInteger(candidate.cards_away) ? candidate.cards_away : null,
          },
          cornersTotal: Number.isInteger(candidate.corners_total) ? candidate.corners_total : null,
          cardsTotal: Number.isInteger(candidate.cards_total) ? candidate.cards_total : null,
        };

  return {
    kind: isVoid ? 'VOID' : 'FINISHED',
    rawStatus,
    statusReason: candidate.statusReason || candidate.status_reason || null,
    homeScore,
    awayScore,
    htScore,
    stats,
    source: candidate.provider || candidate.verification_source || fallbackSource,
  };
}

/**
 * Fetches official finished / void result for one fixture strictly respecting
 * SQLite local cache, `provider_lookup_cache`, and `provider_cooldowns`.
 */
async function resolveOfficialResultForArchiveRow(row) {
  const competition = String(row.competition || '').trim();
  const rawHome = String(row.home_team || '').trim();
  const rawAway = String(row.away_team || '').trim();
  const resolvedHome = resolveCanonicalTeamName(rawHome, competition || null);
  const resolvedAway = resolveCanonicalTeamName(rawAway, competition || null);
  const homeTeam = resolvedHome.canonical || rawHome;
  const awayTeam = resolvedAway.canonical || rawAway;
  if (resolvedHome.matchedByAlias || resolvedAway.matchedByAlias) {
    logger.alias('SETTLE_NORMALIZE', `${rawHome} vs ${rawAway} -> ${homeTeam} vs ${awayTeam}`, {
      competition: competition || 'Auto',
    });
  }
  const dateIso = extractCatDateIso(row.match_date_cat);

  // 1. Local SQLite match_history / live_matches_state (0 API calls)
  const localHistory = findCompletedMatchInHistory({ homeTeam, awayTeam, date: dateIso });
  if (localHistory && Number.isInteger(localHistory.home_score) && Number.isInteger(localHistory.away_score)) {
    const norm = normalizeLookupOutcome(
      { ...localHistory, status: localHistory.final_status || 'FT' },
      localHistory.verification_source || 'sqlite-history',
    );
    if (norm) return { result: norm, usedExternalApi: false, cooldownHit: false };
  }

  const localLive = findLiveOrFinishedMatchInState({ homeTeam, awayTeam, date: dateIso });
  if (localLive) {
    const norm = normalizeLookupOutcome(localLive, localLive.resolution_provider || 'live-tracker');
    if (norm) return { result: norm, usedExternalApi: false, cooldownHit: false };
  }

  // 2. SQLite provider_lookup_cache (0 API calls)
  const fixtureKey = normalizeFixtureLookupKey({ homeTeam, awayTeam, competition });
  if (fixtureKey) {
    const cachedHit = getProviderLookupCache({
      sourceType: 'settlementResult',
      fixtureKey,
      matchDateCat: dateIso,
    });
    if (cachedHit?.hit && cachedHit.payload) {
      return { result: cachedHit.payload, usedExternalApi: false, cooldownHit: false };
    }
  }

  // 3. Official Football APIs (respecting provider_cooldowns)
  let cooldownHit = false;
  let usedExternalApi = false;

  const tryProvider = async (providerName, fn) => {
    if (isProviderCoolingDown(providerName)) {
      cooldownHit = true;
      return null;
    }
    usedExternalApi = true;
    try {
      const res = await fn();
      if (!res?.ok) {
        const msg = String(res?.error || res?.reason || '');
        const httpStatus = parseHttpStatusFromMessage(msg);
        if (httpStatus && [401, 403, 429, 432].includes(httpStatus)) {
          cooldownHit = true;
          recordProviderCooldown(providerName, { httpStatus, reason: msg });
        }
        return null;
      }
      return normalizeLookupOutcome(res, providerName);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const httpStatus = err?.status || parseHttpStatusFromMessage(msg);
      if (httpStatus && [401, 403, 429, 432].includes(httpStatus)) {
        cooldownHit = true;
        recordProviderCooldown(providerName, { httpStatus, reason: msg });
      }
      return null;
    }
  };

  let resolved = null;
  if (process.env.API_FOOTBALL_KEY?.trim()) {
    resolved = await tryProvider('api-football', () =>
      queryApiFootballResult({ homeTeam, awayTeam, date: dateIso }),
    );
  }
  if (!resolved && process.env.FOOTBALL_DATA_API_KEY?.trim()) {
    resolved = await tryProvider('football-data.org', () =>
      queryFootballDataResult({ homeTeam, awayTeam, date: dateIso }),
    );
  }
  if (!resolved) {
    resolved = await tryProvider('espn-soccer-api', () =>
      queryEspnResult({ homeTeam, awayTeam, date: dateIso }),
    );
  }

  if (resolved) {
    if (fixtureKey) {
      setProviderLookupCache({
        sourceType: 'settlementResult',
        fixtureKey,
        matchDateCat: dateIso,
        provider: resolved.source || 'football-api',
        statusTag: resolved.kind === 'VOID' ? 'VOID' : 'FINISHED',
        payload: resolved,
        ttlMs: CACHE_TTLS.FINISHED_FIXTURE || 6 * 3600_000,
      });
    }
    if (resolved.kind === 'FINISHED') {
      try {
        upsertMatchRecord({
          match_id: fixtureKey ? `${fixtureKey}:${dateIso}` : undefined,
          date: dateIso,
          competition,
          home_team: homeTeam,
          away_team: awayTeam,
          home_score: resolved.homeScore,
          away_score: resolved.awayScore,
          ht_score: resolved.htScore,
          corners_home: resolved.stats?.corners?.home ?? null,
          corners_away: resolved.stats?.corners?.away ?? null,
          cards_home: resolved.stats?.cards?.home ?? null,
          cards_away: resolved.stats?.cards?.away ?? null,
          raw_summary: `${homeTeam} ${resolved.homeScore}-${resolved.awayScore} ${awayTeam} (${resolved.rawStatus})`,
          is_final_locked: 1,
          final_status: resolved.rawStatus || 'FT',
          verification_source: resolved.source,
          isAuthoritativeApi: true,
        });
      } catch {
        // Non-fatal history sync
      }
    }
  }

  return { result: resolved, usedExternalApi, cooldownHit };
}

/**
 * Queries all eligible `PENDING` archive rows and settles finished/void fixtures
 * strictly against official results, respecting quota limits & provider cooldowns.
 * Never alters original `single_outcome`, `certainty_score`, or `check_*_json` audit columns.
 *
 * @param {{
 *   minMatchAgeHours?: number;
 *   maxBatch?: number;
 *   pacingDelayMs?: number;
 * }} [options]
 */
export async function settlePendingPredictions({
  minMatchAgeHours = 2.0,
  maxBatch = 10,
  pacingDelayMs = 650,
} = {}) {
  const db = getDb();
  if (!db) {
    return {
      ok: false,
      checked: 0,
      won: 0,
      lost: 0,
      void: 0,
      stillPending: 0,
      unsupportedAuto: 0,
      skippedCooldown: false,
      error: 'SQLite database unavailable.',
    };
  }

  const eligibleRows = listEligiblePendingArchiveRows({ minMatchAgeHours, limit: maxBatch });
  const totalPendingCount = Number(
    db.prepare(`SELECT COUNT(*) AS cnt FROM verified_prediction_archive WHERE settlement_status = 'PENDING'`).get()?.cnt || 0,
  );

  if (eligibleRows.length === 0) {
    return {
      ok: true,
      checked: 0,
      won: 0,
      lost: 0,
      void: 0,
      stillPending: totalPendingCount,
      unsupportedAuto: 0,
      skippedCooldown: false,
      checkedAtCat: formatArchiveTimestampCat(new Date()),
    };
  }

  const cooldownInfo = getFootballProviderCooldownState();
  let won = 0;
  let lost = 0;
  let voidCount = 0;
  let unsupportedAuto = 0;
  let stillPending = 0;
  let anyCooldownHit = cooldownInfo.cooldownActive;

  const updateStmt = db.prepare(
    `UPDATE verified_prediction_archive
     SET settlement_status = ?,
         actual_ft_score = ?,
         actual_ht_score = ?,
         actual_stats_json = ?,
         settled_at_cat = ?,
         settlement_source = ?,
         settlement_note = ?
     WHERE id = ? AND settlement_status = 'PENDING'`,
  );

  for (let i = 0; i < eligibleRows.length; i += 1) {
    const row = eligibleRows[i];
    const { result, usedExternalApi, cooldownHit } = await resolveOfficialResultForArchiveRow(row);
    if (cooldownHit) anyCooldownHit = true;

    if (!result) {
      stillPending += 1;
    } else if (result.kind === 'VOID') {
      const settledAtCat = formatArchiveTimestampCat(new Date());
      const note = result.statusReason
        ? `Match ${result.rawStatus}: ${result.statusReason}`
        : `Match marked ${result.rawStatus} by ${result.source}`;
      updateStmt.run(
        'VOID',
        null,
        null,
        null,
        settledAtCat,
        result.source || 'football-api',
        note,
        row.id,
      );
      voidCount += 1;
      logger.settle('VOID', `${row.home_team} vs ${row.away_team} — ${note}`);
    } else if (result.kind === 'FINISHED') {
      const settledAtCat = formatArchiveTimestampCat(new Date());
      const ftScore = `${result.homeScore}-${result.awayScore}`;
      const canonicalHome = resolveCanonicalTeamName(row.home_team, row.competition || null).canonical || row.home_team;
      const canonicalAway = resolveCanonicalTeamName(row.away_team, row.competition || null).canonical || row.away_team;
      const graded = evaluateArchivePredictionOutcome({
        market: row.selected_market,
        selection: row.single_outcome,
        category: row.target_market_category,
        homeTeam: canonicalHome,
        awayTeam: canonicalAway,
        homeScore: result.homeScore,
        awayScore: result.awayScore,
        htScore: result.htScore,
        stats: result.stats,
      });

      const statsJson =
        result.stats && typeof result.stats === 'object' ? JSON.stringify(result.stats) : null;

      updateStmt.run(
        graded.status,
        ftScore,
        result.htScore || null,
        statsJson,
        settledAtCat,
        result.source || 'football-api',
        graded.note,
        row.id,
      );

      if (graded.status === 'WON') won += 1;
      else if (graded.status === 'LOST') lost += 1;
      else if (graded.status === 'VOID') voidCount += 1;
      else unsupportedAuto += 1;

      try {
        recordSettlementLessonMemory({
          row,
          status: graded.status,
          ftScore,
          note: graded.note,
        });
      } catch {
        // Non-fatal memory lesson recording
      }

      logger.settle(
        graded.status,
        `${row.home_team} vs ${row.away_team} (${ftScore}) · ${row.selected_market}: ${row.single_outcome}`,
        { source: result.source },
      );
    } else {
      stillPending += 1;
    }

    if (usedExternalApi && i < eligibleRows.length - 1 && pacingDelayMs > 0) {
      await sleep(Math.max(500, Math.min(1000, pacingDelayMs)));
    }
  }

  if (won > 0 || lost > 0 || voidCount > 0) {
    invalidateArchiveCalibrationCache();
    try {
      syncZmwSlipsFromArchive();
    } catch {
      // Non-fatal slip sync failure
    }
  }

  const remainingPendingCount = Number(
    db.prepare(`SELECT COUNT(*) AS cnt FROM verified_prediction_archive WHERE settlement_status = 'PENDING'`).get()?.cnt || 0,
  );

  return {
    ok: true,
    checked: eligibleRows.length,
    won,
    lost,
    void: voidCount,
    unsupportedAuto,
    stillPending: remainingPendingCount || stillPending,
    skippedCooldown: Boolean(cooldownInfo.allExternalCoolingDown || anyCooldownHit),
    cooldownProviders: cooldownInfo.cooldownProviders,
    checkedAtCat: formatArchiveTimestampCat(new Date()),
  };
}

/**
 * Allows manual settlement of a specific archived prediction (`WON` | `LOST` | `VOID`)
 * with optional FT score and factual note without altering original prediction or 4-check JSON.
 */
export function manualSettleArchiveRow(
  id,
  { status, actualFtScore = null, settlementNote = '' } = {},
) {
  const db = getDb();
  if (!db) {
    return { ok: false, statusCode: 503, error: 'SQLite database unavailable.' };
  }

  const rowId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(rowId) || rowId <= 0) {
    return { ok: false, statusCode: 400, error: 'Valid numeric archive id is required.' };
  }

  const normalizedStatus = String(status || '').trim().toUpperCase();
  if (!['WON', 'LOST', 'VOID'].includes(normalizedStatus)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Manual settlement status must be WON, LOST, or VOID.',
    };
  }

  const existing = db
    .prepare(`SELECT * FROM verified_prediction_archive WHERE id = ?`)
    .get(rowId);
  if (!existing) {
    return { ok: false, statusCode: 404, error: `Archive record #${rowId} not found.` };
  }

  const cleanScore =
    typeof actualFtScore === 'string' && actualFtScore.trim()
      ? actualFtScore.trim().slice(0, 24)
      : existing.actual_ft_score || null;
  const cleanNote =
    typeof settlementNote === 'string' && settlementNote.trim()
      ? settlementNote.trim().slice(0, 280)
      : `Manually marked ${normalizedStatus}`;
  const settledAtCat = formatArchiveTimestampCat(new Date());

  db.prepare(
    `UPDATE verified_prediction_archive
     SET settlement_status = ?,
         actual_ft_score = ?,
         settled_at_cat = ?,
         settlement_source = 'manual',
         settlement_note = ?
     WHERE id = ?`,
  ).run(normalizedStatus, cleanScore, settledAtCat, cleanNote, rowId);

  const updated = db
    .prepare(`SELECT * FROM verified_prediction_archive WHERE id = ?`)
    .get(rowId);

  logger.settle(
    `MANUAL_${normalizedStatus}`,
    `#${rowId} ${existing.home_team} vs ${existing.away_team} — ${cleanScore || 'no score'} (${cleanNote})`,
  );

  invalidateArchiveCalibrationCache();
  try {
    syncZmwSlipsFromArchive();
  } catch {
    // Non-fatal slip sync failure
  }
  try {
    recordSettlementLessonMemory({
      row: existing,
      status: normalizedStatus,
      ftScore: cleanScore || '',
      note: cleanNote,
    });
  } catch {
    // Non-fatal memory lesson recording
  }

  return {
    ok: true,
    record: hydrateVerifiedArchiveRow(updated),
  };
}

function calcAccuracyPct(won, lost) {
  const denom = won + lost;
  if (denom <= 0) return null;
  return Number(((won / denom) * 100).toFixed(1));
}

function resolveCertaintyBand(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return '76-82';
  if (n >= 90) return '90+';
  if (n >= 83) return '83-89';
  return '76-82';
}

/**
 * Computes real win-rate metrics from `verified_prediction_archive`
 * (`WON` vs `LOST`, strictly excluding `PENDING` and `VOID` from accuracy denominator).
 */
export function getVerifiedArchiveAccuracy() {
  const db = getDb();
  if (!db) {
    return {
      ok: false,
      timezone: TIMEZONE,
      totals: {
        totalArchived: 0,
        won: 0,
        lost: 0,
        void: 0,
        pending: 0,
        unsupportedAuto: 0,
        settledDecisive: 0,
        accuracyPct: null,
      },
      byCategory: [],
      byMarket: [],
      byCertaintyBand: [],
    };
  }

  const rows = db
    .prepare(
      `SELECT target_market_category, selected_market, certainty_score, settlement_status
       FROM verified_prediction_archive`,
    )
    .all();

  const totals = {
    totalArchived: rows.length,
    won: 0,
    lost: 0,
    void: 0,
    pending: 0,
    unsupportedAuto: 0,
    settledDecisive: 0,
    accuracyPct: null,
  };

  const categoryMap = new Map();
  const marketMap = new Map();
  const bandMap = new Map([
    ['76-82', { band: '76-82', won: 0, lost: 0, void: 0, pending: 0, unsupportedAuto: 0 }],
    ['83-89', { band: '83-89', won: 0, lost: 0, void: 0, pending: 0, unsupportedAuto: 0 }],
    ['90+', { band: '90+', won: 0, lost: 0, void: 0, pending: 0, unsupportedAuto: 0 }],
  ]);

  const bumpBucket = (bucket, status) => {
    if (status === 'WON') bucket.won += 1;
    else if (status === 'LOST') bucket.lost += 1;
    else if (status === 'VOID') bucket.void += 1;
    else if (status === 'UNSUPPORTED_AUTO') bucket.unsupportedAuto += 1;
    else bucket.pending += 1;
  };

  for (const r of rows) {
    const st = String(r.settlement_status || 'PENDING').toUpperCase();
    bumpBucket(totals, st);

    const cat = String(r.target_market_category || 'General');
    if (!categoryMap.has(cat)) {
      categoryMap.set(cat, { category: cat, won: 0, lost: 0, void: 0, pending: 0, unsupportedAuto: 0 });
    }
    bumpBucket(categoryMap.get(cat), st);

    const mkt = String(r.selected_market || 'Unknown');
    if (!marketMap.has(mkt)) {
      marketMap.set(mkt, {
        market: mkt,
        category: cat,
        won: 0,
        lost: 0,
        void: 0,
        pending: 0,
        unsupportedAuto: 0,
      });
    }
    bumpBucket(marketMap.get(mkt), st);

    const band = resolveCertaintyBand(r.certainty_score);
    bumpBucket(bandMap.get(band), st);
  }

  totals.settledDecisive = totals.won + totals.lost;
  totals.accuracyPct = calcAccuracyPct(totals.won, totals.lost);

  const finalizeBuckets = (iter) =>
    Array.from(iter).map((b) => ({
      ...b,
      settledDecisive: b.won + b.lost,
      accuracyPct: calcAccuracyPct(b.won, b.lost),
    }));

  const byCategory = finalizeBuckets(categoryMap.values()).sort(
    (a, b) => b.won + b.lost - (a.won + a.lost) || b.won - a.won,
  );
  const byMarket = finalizeBuckets(marketMap.values()).sort(
    (a, b) => b.won + b.lost - (a.won + a.lost) || b.won - a.won,
  );
  const byCertaintyBand = finalizeBuckets(bandMap.values());

  return {
    ok: true,
    timezone: TIMEZONE,
    computedAtCat: formatArchiveTimestampCat(new Date()),
    totals,
    byCategory,
    byMarket,
    byCertaintyBand,
  };
}

export default {
  getFootballProviderCooldownState,
  parseMatchDateCatToUtcMs,
  isArchiveRowEligibleForSettlement,
  listEligiblePendingArchiveRows,
  evaluateArchivePredictionOutcome,
  settlePendingPredictions,
  manualSettleArchiveRow,
  getVerifiedArchiveAccuracy,
};
