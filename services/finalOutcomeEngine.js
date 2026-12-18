/**
 * Apex 90 Unified Final Outcome Engine (`services/finalOutcomeEngine.js`)
 *
 * Guarantees reliable determination, SQLite persistence, prediction settlement,
 * and clear human + structured communication of every finished football match:
 *   - Normalized finished statuses: FT, AET, PEN, PEN_FT, FINISHED, AWARDED, AWD, WO
 *   - Clean void mapping: PST, POSTPONED, CANC, CANCELLED, ABD -> POSTPONED_OR_VOID
 *   - 4-Layer Lookup Waterfall (Pair or Single-Team):
 *       1. Local SQLite `match_history` & `live_matches_state` (<5ms)
 *       2. Primary Football API (`API_FOOTBALL_KEY`)
 *       3. Secondary Football API (`FOOTBALL_DATA_API_KEY`) + ESPN Scoreboard
 *       4. Verified Web Search Fallback (`TAVILY_API_KEY` / `SERPER_API_KEY` / live RSS, >= 2 matching sources)
 *   - Persistent Retry Queue (`PENDING_OUTCOME` from kickoff+105m up to 48h, 3-minute sweeper)
 */

import { CACHE_TTLS, InMemoryTTLCache } from './cacheStore.js';
import { logger } from './logger.js';
import {
  buildCanonicalMatchId,
  findCompletedMatchInHistory,
  findLatestMatchForTeam,
  findLiveOrFinishedMatchInState,
  findPredictionsForMatch,
  getLiveMatchStateById,
  listPendingRetryMatches,
  listUnsettledPredictions,
  normalizeTeamName,
  settlePendingPredictionsWithDetails,
  toIsoDate,
  upsertLiveMatchState,
  upsertMatchRecord,
  voidPredictionsForMatch,
} from './memoryService.js';
import {
  queryApiFootballResult,
  queryEspnResult,
  queryFootballDataResult,
  querySingleTeamScoreboardOutcome,
  querySingleTeamWebOutcome,
  queryWebConsensusResult,
} from './resultResolver.js';
import {
  TIMEZONE,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  formatZambiaTimeCAT,
} from './zambiaTime.js';

const FINISHED_STATUS_CODES = new Set([
  'FT',
  'AET',
  'PEN',
  'PEN_FT',
  'FINISHED',
  'AWARDED',
  'AWD',
  'WO',
]);

const VOID_STATUS_CODES = new Set([
  'PST',
  'POST',
  'POSTPONED',
  'CANC',
  'CANCELLED',
  'ABD',
  'ABANDONED',
  'POSTPONED_OR_VOID',
]);

const outcomeCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.LIVE_SCORES,
  maxEntries: 350,
});

const engineStats = {
  lastSweepAt: null,
  lastSweepCat: null,
  totalResolved: 0,
  totalPredictionsSettled: 0,
  totalPendingRetries: 0,
};

export function getFinalOutcomeEngineStats() {
  return { ...engineStats };
}

/**
 * Normalizes any provider or database status into a unified Apex 90 outcome descriptor.
 * @param {string} [rawStatus='']
 * @param {boolean} [hasScores=false]
 */
export function normalizeOutcomeStatus(rawStatus = '', hasScores = false) {
  const upper = String(rawStatus || '').trim().toUpperCase();

  if (VOID_STATUS_CODES.has(upper)) {
    const rawVoidReason = upper.startsWith('PST') || upper.startsWith('POST')
      ? 'POSTPONED'
      : upper.startsWith('CANC')
        ? 'CANCELLED'
        : upper.startsWith('ABD') || upper.startsWith('ABAND')
          ? 'ABANDONED'
          : 'POSTPONED_OR_VOID';
    const voidLabel =
      rawVoidReason === 'POSTPONED_OR_VOID' ? 'POSTPONED / VOID' : `${rawVoidReason} / VOID`;
    return {
      rawStatus: upper,
      normalizedStatus: 'POSTPONED_OR_VOID',
      dbStatus: rawVoidReason === 'ABANDONED' ? 'ABD' : rawVoidReason === 'POSTPONED_OR_VOID' ? 'POSTPONED' : rawVoidReason,
      isFinished: false,
      isPostponedOrVoid: true,
      isPendingOutcome: false,
      statusLabel: voidLabel,
      rawVoidReason,
    };
  }

  if (upper === 'PENDING_OUTCOME' || upper === 'PENDING_RESULT') {
    return {
      rawStatus: upper,
      normalizedStatus: 'PENDING_OUTCOME',
      dbStatus: 'PENDING_OUTCOME',
      isFinished: false,
      isPostponedOrVoid: false,
      isPendingOutcome: true,
      statusLabel: '⏳ AWAITING VERIFIED FINAL SCORE',
      rawVoidReason: null,
    };
  }

  // Note: ESPN / API-Football may emit 'PEN' either during shootout or at final penalties
  if (FINISHED_STATUS_CODES.has(upper)) {
    if (upper === 'AET') {
      return {
        rawStatus: upper,
        normalizedStatus: 'AET',
        dbStatus: 'AET',
        isFinished: true,
        isPostponedOrVoid: false,
        isPendingOutcome: false,
        statusLabel: 'FINAL AFTER EXTRA TIME (AET)',
        rawVoidReason: null,
      };
    }
    if (upper === 'PEN' || upper === 'PEN_FT') {
      return {
        rawStatus: upper,
        normalizedStatus: 'PEN',
        dbStatus: 'PEN_FT',
        isFinished: true,
        isPostponedOrVoid: false,
        isPendingOutcome: false,
        statusLabel: 'FINAL ON PENALTIES (PEN)',
        rawVoidReason: null,
      };
    }
    if (upper === 'AWD' || upper === 'AWARDED') {
      return {
        rawStatus: upper,
        normalizedStatus: 'AWARDED',
        dbStatus: 'AWD',
        isFinished: true,
        isPostponedOrVoid: false,
        isPendingOutcome: false,
        statusLabel: 'FINAL (AWARDED)',
        rawVoidReason: null,
      };
    }
    if (upper === 'WO') {
      return {
        rawStatus: upper,
        normalizedStatus: 'WO',
        dbStatus: 'WO',
        isFinished: true,
        isPostponedOrVoid: false,
        isPendingOutcome: false,
        statusLabel: 'FINAL (WALKOVER)',
        rawVoidReason: null,
      };
    }
    return {
      rawStatus: upper,
      normalizedStatus: 'FT',
      dbStatus: 'FT',
      isFinished: true,
      isPostponedOrVoid: false,
      isPendingOutcome: false,
      statusLabel: 'FINAL (FT)',
      rawVoidReason: null,
    };
  }

  if (hasScores && upper === 'PEN_FT') {
    return {
      rawStatus: upper,
      normalizedStatus: 'PEN',
      dbStatus: 'PEN_FT',
      isFinished: true,
      isPostponedOrVoid: false,
      isPendingOutcome: false,
      statusLabel: 'FINAL ON PENALTIES (PEN)',
      rawVoidReason: null,
    };
  }

  return {
    rawStatus: upper || 'NS',
    normalizedStatus: upper || 'NS',
    dbStatus: upper || 'NS',
    isFinished: false,
    isPostponedOrVoid: false,
    isPendingOutcome: false,
    statusLabel: upper || 'SCHEDULED',
    rawVoidReason: null,
  };
}

/**
 * Generates the unambiguous structured & human-readable `outcomeReport`.
 * @param {{
 *   homeTeam: string,
 *   awayTeam: string,
 *   homeScore?: number | null,
 *   awayScore?: number | null,
 *   htScore?: string | null,
 *   status?: string,
 *   statusReason?: string | null,
 *   lastKnownStatus?: string | null,
 *   date?: string,
 *   competition?: string,
 *   kickoffUtc?: string | null,
 *   extraTimeScore?: string | null,
 *   penaltyScore?: string | null,
 *   settledPredictions?: Array<Record<string, unknown>>,
 *   nextRetryAt?: string | null,
 *   truthGate?: Record<string, unknown> | null,
 * }} params
 */
export function buildOutcomeReport({
  homeTeam = '',
  awayTeam = '',
  homeScore = null,
  awayScore = null,
  htScore = null,
  status = 'FT',
  statusReason = null,
  lastKnownStatus = null,
  date = '',
  competition = 'Global Football',
  kickoffUtc = null,
  extraTimeScore = null,
  penaltyScore = null,
  settledPredictions = [],
  nextRetryAt = null,
  truthGate = null,
} = {}) {
  const hasScores = Number.isInteger(homeScore) && Number.isInteger(awayScore);
  const norm = normalizeOutcomeStatus(status, hasScores);
  const resolvedAtIso = new Date().toISOString();
  const resolvedAtCat = formatZambiaTimeCAT(resolvedAtIso);
  const kickoffCat = kickoffUtc
    ? formatZambiaDateTimeCAT(kickoffUtc)
    : date
      ? `${String(date).slice(0, 10)} (CAT)`
      : null;

  const cleanPreds = Array.isArray(settledPredictions)
    ? settledPredictions.map((p) => {
        const st = String(p.status || 'PENDING').toUpperCase();
        const badge =
          p.badge ||
          (st === 'WON' ? '✅ WON' : st === 'LOST' ? '❌ LOST' : st === 'VOID' ? '⚪ VOID' : '⏳ PENDING');
        return {
          predictionId: p.predictionId || p.prediction_id || null,
          slipId: p.slipId || p.slip_id || null,
          market: p.market || p.predicted_market || '',
          selection: p.selection || p.predicted_selection || '',
          confidence: Number(p.confidence) || null,
          status: st,
          badge,
          actualResult: p.actualResult || p.actual_result || null,
          settledAt: p.settledAt || p.settled_at || null,
        };
      })
    : [];

  const primarySettlement = cleanPreds[0] || null;

  if (norm.isPostponedOrVoid) {
    const cleanReason = statusReason ? String(statusReason).trim() : null;
    const reasonParen = cleanReason && cleanReason.toUpperCase() !== norm.rawVoidReason ? ` — ${cleanReason}` : '';
    const singleOutcome = {
      kind: 'POSTPONED_OR_VOID',
      status: norm.rawVoidReason || 'POSTPONED',
      statusLabel: norm.statusLabel,
      scoreline: null,
      actualResult: norm.rawVoidReason || 'POSTPONED',
      settlementStatus: 'VOID',
      settlementBadge: '⚪ VOID',
      recordedPick: primarySettlement ? `${primarySettlement.market}: ${primarySettlement.selection}` : null,
    };
    return {
      statusLabel: norm.statusLabel,
      normalizedStatus: 'POSTPONED_OR_VOID',
      statusReason: cleanReason || norm.rawVoidReason,
      isFinished: false,
      isPostponedOrVoid: true,
      finalScore: null,
      htScore: null,
      extraTimeScore: null,
      penaltyScore: null,
      winner: `${norm.rawVoidReason === 'POSTPONED_OR_VOID' ? 'Postponed' : norm.rawVoidReason} / Void`,
      winningClub: null,
      winnerCallout: `${norm.rawVoidReason}${reasonParen} — open picks settled as ⚪ VOID`,
      summaryText: `⚠️ ${norm.statusLabel}: ${homeTeam} vs ${awayTeam} (${norm.rawVoidReason}${reasonParen}) — affected pick marked ⚪ VOID.`,
      singleOutcome,
      competition,
      date: date || null,
      kickoffCat,
      resolvedAtCat,
      timezone: TIMEZONE,
      truthGate: truthGate || { verified: true, lockedFinal: false, verificationMethod: 'status-report' },
      settledPredictions: cleanPreds,
    };
  }

  if (!hasScores || norm.isPendingOutcome || !norm.isFinished) {
    const cleanLastKnown = lastKnownStatus ? String(lastKnownStatus).trim() : null;
    const lastKnownText = cleanLastKnown ? ` Last known status: ${cleanLastKnown}.` : '';
    const retryText = nextRetryAt ? ` Next automatic check at ${formatZambiaTimeCAT(nextRetryAt)}.` : '';
    const singleOutcome = {
      kind: 'PENDING_OUTCOME',
      status: 'PENDING_OUTCOME',
      statusLabel: '⏳ AWAITING VERIFIED FINAL SCORE',
      scoreline: null,
      actualResult: 'Pending',
      settlementStatus: 'PENDING',
      settlementBadge: '⏳ PENDING',
      recordedPick: primarySettlement ? `${primarySettlement.market}: ${primarySettlement.selection}` : null,
    };
    return {
      statusLabel: '⏳ AWAITING VERIFIED FINAL SCORE',
      normalizedStatus: 'PENDING_OUTCOME',
      lastKnownStatus: cleanLastKnown,
      isFinished: false,
      isPostponedOrVoid: false,
      finalScore: null,
      htScore: htScore || null,
      extraTimeScore: null,
      penaltyScore: null,
      winner: 'Awaiting Verified Final Score',
      winningClub: null,
      winnerCallout: cleanLastKnown
        ? `⏳ AWAITING VERIFIED FINAL SCORE · Last known: ${cleanLastKnown}`
        : '⏳ AWAITING VERIFIED FINAL SCORE',
      summaryText: `⏳ AWAITING VERIFIED FINAL SCORE: ${homeTeam} vs ${awayTeam} (${date || formatZambiaDate()} CAT).${lastKnownText}${retryText}`,
      singleOutcome,
      competition,
      date: date || null,
      kickoffCat,
      resolvedAtCat,
      timezone: TIMEZONE,
      truthGate: { verified: false, lockedFinal: false, verificationMethod: 'unconfirmed-pending' },
      settledPredictions: cleanPreds,
    };
  }

  const finalScore = `${homeScore} - ${awayScore}`;
  const diff = Math.abs(homeScore - awayScore);
  let winner = 'Draw';
  let winningClub = null;
  let winnerCallout = 'Match ended in a draw';

  if (homeScore > awayScore) {
    winner = 'Home Win';
    winningClub = homeTeam;
    winnerCallout = `${homeTeam} won by ${diff} goal${diff === 1 ? '' : 's'}`;
  } else if (awayScore > homeScore) {
    winner = 'Away Win';
    winningClub = awayTeam;
    winnerCallout = `${awayTeam} won by ${diff} goal${diff === 1 ? '' : 's'}`;
  }

  const extraBits = [];
  if (htScore) extraBits.push(`HT: ${htScore}`);
  if (extraTimeScore) extraBits.push(`AET: ${extraTimeScore}`);
  if (penaltyScore) extraBits.push(`Pens: ${penaltyScore}`);
  const parenPart = extraBits.length > 0 ? ` (${extraBits.join(', ')})` : '';

  const settlementTag = primarySettlement ? ` · ${primarySettlement.badge}` : '';
  const summaryText = `🏁 ${norm.statusLabel}: ${homeTeam} ${finalScore} ${awayTeam} (${winner}${parenPart})${settlementTag}.`;

  const singleOutcome = {
    kind: 'FINAL_OUTCOME',
    status: norm.normalizedStatus,
    statusLabel: norm.statusLabel,
    scoreline: finalScore,
    actualResult: winner,
    settlementStatus: primarySettlement?.status || null,
    settlementBadge: primarySettlement?.badge || null,
    recordedPick: primarySettlement ? `${primarySettlement.market}: ${primarySettlement.selection}` : null,
  };

  return {
    statusLabel: norm.statusLabel,
    normalizedStatus: norm.normalizedStatus,
    isFinished: true,
    isPostponedOrVoid: false,
    finalScore,
    htScore: htScore || null,
    extraTimeScore: extraTimeScore || null,
    penaltyScore: penaltyScore || null,
    winner,
    winningClub,
    winnerCallout,
    summaryText,
    singleOutcome,
    competition,
    date: date || null,
    kickoffCat,
    resolvedAtCat,
    timezone: TIMEZONE,
    truthGate: truthGate || { verified: true, lockedFinal: true, verificationMethod: 'verified-outcome' },
    settledPredictions: cleanPreds,
  };
}

function parseHtParts(htScore) {
  if (!htScore || typeof htScore !== 'string') return { htHomeScore: null, htAwayScore: null };
  const parts = htScore.split(/[-–:]/).map((s) => Number.parseInt(s.trim(), 10));
  if (Number.isInteger(parts[0]) && Number.isInteger(parts[1])) {
    return { htHomeScore: parts[0], htAwayScore: parts[1] };
  }
  return { htHomeScore: null, htAwayScore: null };
}

/**
 * Resolves the guaranteed final outcome for either a matchup (`homeTeam` + `awayTeam`)
 * or a single club (`team`, e.g., `"Did Arsenal win?"`) across the 4-layer waterfall.
 *
 * @param {{
 *   matchId?: string,
 *   homeTeam?: string,
 *   awayTeam?: string,
 *   team?: string,
 *   date?: string,
 *   competition?: string,
 *   kickoffUtc?: string | null,
 *   providerFixtureId?: string | number | null,
 *   previousRetryCount?: number,
 *   previousPendingSince?: string | null,
 *   bypassCache?: boolean,
 *   officialCorrection?: boolean,
 * }} [params={}]
 */
export async function resolveFinalOutcome({
  matchId = '',
  homeTeam = '',
  awayTeam = '',
  team = '',
  date = '',
  competition = 'Global Football',
  kickoffUtc = null,
  providerFixtureId = null,
  previousRetryCount = 0,
  previousPendingSince = null,
  bypassCache = false,
  officialCorrection = false,
} = {}) {
  let cleanHome = String(homeTeam || '').trim();
  let cleanAway = String(awayTeam || '').trim();
  const singleTeam = String(team || '').trim();

  if ((!cleanHome || !cleanAway) && !singleTeam && !matchId) {
    return { ok: false, error: 'homeTeam + awayTeam or team is required' };
  }

  const targetDate = date
    ? toIsoDate(date)
    : kickoffUtc
      ? toIsoDate(kickoffUtc)
      : formatZambiaDate();

  // LAYER 1: Instant SQLite Check (`match_history` & `live_matches_state`)
  if (!bypassCache) {
    if (matchId) {
      const liveById = getLiveMatchStateById(matchId);
      if (liveById && liveById.isFinished && Number.isInteger(liveById.score?.home) && Number.isInteger(liveById.score?.away)) {
        const settleRes = settlePendingPredictionsWithDetails({
          match_id: liveById.matchId,
          date: liveById.date,
          home_team: liveById.homeTeam,
          away_team: liveById.awayTeam,
          home_score: liveById.score.home,
          away_score: liveById.score.away,
          ht_score: liveById.score.halftime,
          corners_total:
            typeof liveById.stats?.corners?.home === 'number' && typeof liveById.stats?.corners?.away === 'number'
              ? liveById.stats.corners.home + liveById.stats.corners.away
              : null,
          cards_total:
            typeof liveById.stats?.cards?.home === 'number' && typeof liveById.stats?.cards?.away === 'number'
              ? liveById.stats.cards.home + liveById.stats.cards.away
              : null,
        });
        const norm = normalizeOutcomeStatus(liveById.status, true);
        const { htHomeScore, htAwayScore } = parseHtParts(liveById.score.halftime);
        const outcomeReport = buildOutcomeReport({
          homeTeam: liveById.homeTeam,
          awayTeam: liveById.awayTeam,
          homeScore: liveById.score.home,
          awayScore: liveById.score.away,
          htScore: liveById.score.halftime,
          status: norm.normalizedStatus,
          date: liveById.date,
          competition: liveById.competition,
          kickoffUtc: liveById.kickoffUtc,
          settledPredictions: settleRes.allMatchingPredictions,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: true,
          tier: 'layer1-sqlite-memory',
          provider: liveById.resolutionProvider || 'live_matches_state',
          matchId: liveById.matchId,
          date: liveById.date,
          competition: liveById.competition,
          homeTeam: liveById.homeTeam,
          awayTeam: liveById.awayTeam,
          homeScore: liveById.score.home,
          awayScore: liveById.score.away,
          htHomeScore,
          htAwayScore,
          htScore: liveById.score.halftime,
          status: norm.normalizedStatus,
          settledCount: settleRes.settledCount,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-live-state', ok: true, status: norm.normalizedStatus }],
        };
      }
    }

    if (cleanHome && cleanAway) {
      const inHistory = findCompletedMatchInHistory({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
      });
      if (inHistory && Number.isInteger(inHistory.home_score) && Number.isInteger(inHistory.away_score)) {
        const settleRes = settlePendingPredictionsWithDetails(inHistory);
        if (settleRes.settledCount > 0) {
          engineStats.totalPredictionsSettled += settleRes.settledCount;
          logger.memory(
            'SETTLE',
            settleRes.settledCount,
            `Settled ${settleRes.settledCount} predictions from SQLite FT ${inHistory.home_team} ${inHistory.home_score}-${inHistory.away_score} ${inHistory.away_team}`,
          );
          logger.success(
            `Final outcome settled (${inHistory.home_team} ${inHistory.home_score}-${inHistory.away_score} ${inHistory.away_team})`,
            `${settleRes.settledCount} prediction(s) graded`,
          );
        }
        const finalStatus = inHistory.final_status || 'FT';
        const { htHomeScore, htAwayScore } = parseHtParts(inHistory.ht_score);
        const truthGate = {
          verified: true,
          lockedFinal: Number(inHistory.is_final_locked) === 1,
          verificationMethod: inHistory.verification_source || 'match_history',
          independentSourceCount: 1,
        };
        const outcomeReport = buildOutcomeReport({
          homeTeam: inHistory.home_team,
          awayTeam: inHistory.away_team,
          homeScore: inHistory.home_score,
          awayScore: inHistory.away_score,
          htScore: inHistory.ht_score || null,
          status: finalStatus,
          date: inHistory.date,
          competition: inHistory.competition,
          truthGate,
          settledPredictions: settleRes.allMatchingPredictions,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: true,
          tier: 'layer1-sqlite-memory',
          provider: inHistory.verification_source || 'match_history',
          matchId: inHistory.match_id,
          date: inHistory.date,
          competition: inHistory.competition,
          homeTeam: inHistory.home_team,
          awayTeam: inHistory.away_team,
          homeScore: inHistory.home_score,
          awayScore: inHistory.away_score,
          htHomeScore,
          htAwayScore,
          htScore: inHistory.ht_score || null,
          status: outcomeReport.normalizedStatus,
          truthGate,
          settledCount: settleRes.settledCount,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-match-history', ok: true, status: outcomeReport.normalizedStatus }],
        };
      }

      const inLiveState = findLiveOrFinishedMatchInState({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        date: targetDate,
      });
      if (inLiveState && VOID_STATUS_CODES.has(String(inLiveState.status || '').toUpperCase())) {
        const voidedCount = voidPredictionsForMatch({
          matchId: inLiveState.matchId,
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          date: inLiveState.date,
          statusLabel: inLiveState.status,
          statusReason: inLiveState.statusReason || null,
        });
        const matchingPreds = findPredictionsForMatch({
          matchId: inLiveState.matchId,
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          date: inLiveState.date,
        });
        const outcomeReport = buildOutcomeReport({
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          homeScore: null,
          awayScore: null,
          status: inLiveState.status,
          statusReason: inLiveState.statusReason || null,
          date: inLiveState.date,
          competition: inLiveState.competition,
          kickoffUtc: inLiveState.kickoffUtc,
          settledPredictions: matchingPreds,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: false,
          isPostponedOrVoid: true,
          tier: 'layer1-sqlite-memory',
          provider: inLiveState.resolutionProvider || 'live_matches_state',
          matchId: inLiveState.matchId,
          date: inLiveState.date,
          competition: inLiveState.competition,
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          homeScore: null,
          awayScore: null,
          htHomeScore: null,
          htAwayScore: null,
          htScore: null,
          status: 'POSTPONED_OR_VOID',
          statusReason: inLiveState.statusReason || null,
          settledCount: voidedCount,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-live-state', ok: true, status: 'POSTPONED_OR_VOID' }],
        };
      }
      if (
        inLiveState &&
        inLiveState.isFinished &&
        Number.isInteger(inLiveState.score?.home) &&
        Number.isInteger(inLiveState.score?.away)
      ) {
        const settleRes = settlePendingPredictionsWithDetails({
          match_id: inLiveState.matchId,
          date: inLiveState.date,
          home_team: inLiveState.homeTeam,
          away_team: inLiveState.awayTeam,
          home_score: inLiveState.score.home,
          away_score: inLiveState.score.away,
          ht_score: inLiveState.score.halftime,
          corners_total:
            typeof inLiveState.stats?.corners?.home === 'number' &&
            typeof inLiveState.stats?.corners?.away === 'number'
              ? inLiveState.stats.corners.home + inLiveState.stats.corners.away
              : null,
          cards_total:
            typeof inLiveState.stats?.cards?.home === 'number' &&
            typeof inLiveState.stats?.cards?.away === 'number'
              ? inLiveState.stats.cards.home + inLiveState.stats.cards.away
              : null,
        });
        const norm = normalizeOutcomeStatus(inLiveState.status, true);
        const { htHomeScore, htAwayScore } = parseHtParts(inLiveState.score.halftime);
        const outcomeReport = buildOutcomeReport({
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          homeScore: inLiveState.score.home,
          awayScore: inLiveState.score.away,
          htScore: inLiveState.score.halftime,
          status: norm.normalizedStatus,
          date: inLiveState.date,
          competition: inLiveState.competition,
          kickoffUtc: inLiveState.kickoffUtc,
          settledPredictions: settleRes.allMatchingPredictions,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: true,
          tier: 'layer1-sqlite-memory',
          provider: inLiveState.resolutionProvider || 'live_matches_state',
          matchId: inLiveState.matchId,
          date: inLiveState.date,
          competition: inLiveState.competition,
          homeTeam: inLiveState.homeTeam,
          awayTeam: inLiveState.awayTeam,
          homeScore: inLiveState.score.home,
          awayScore: inLiveState.score.away,
          htHomeScore,
          htAwayScore,
          htScore: inLiveState.score.halftime,
          status: norm.normalizedStatus,
          settledCount: settleRes.settledCount,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-live-state', ok: true, status: norm.normalizedStatus }],
        };
      }
    } else if (singleTeam) {
      const latestTeamMatch = findLatestMatchForTeam(singleTeam, date ? targetDate : '');
      if (latestTeamMatch?.history) {
        const h = latestTeamMatch.history;
        const settleRes = settlePendingPredictionsWithDetails(h);
        const finalStatus = h.final_status || 'FT';
        const { htHomeScore, htAwayScore } = parseHtParts(h.ht_score);
        const truthGate = {
          verified: true,
          lockedFinal: Number(h.is_final_locked) === 1,
          verificationMethod: h.verification_source || 'match_history',
          independentSourceCount: 1,
        };
        const outcomeReport = buildOutcomeReport({
          homeTeam: h.home_team,
          awayTeam: h.away_team,
          homeScore: h.home_score,
          awayScore: h.away_score,
          htScore: h.ht_score || null,
          status: finalStatus,
          date: h.date,
          competition: h.competition,
          truthGate,
          settledPredictions: settleRes.allMatchingPredictions,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: true,
          tier: 'layer1-sqlite-memory',
          provider: h.verification_source || 'match_history',
          matchId: h.match_id,
          date: h.date,
          competition: h.competition,
          homeTeam: h.home_team,
          awayTeam: h.away_team,
          homeScore: h.home_score,
          awayScore: h.away_score,
          htHomeScore,
          htAwayScore,
          htScore: h.ht_score || null,
          status: outcomeReport.normalizedStatus,
          truthGate,
          settledCount: settleRes.settledCount,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-team-history', ok: true, status: outcomeReport.normalizedStatus }],
        };
      }
      if (
        latestTeamMatch?.live &&
        VOID_STATUS_CODES.has(String(latestTeamMatch.live.status || '').toUpperCase())
      ) {
        const lm = latestTeamMatch.live;
        const preds = findPredictionsForMatch({
          matchId: lm.matchId,
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          date: lm.date,
        });
        const outcomeReport = buildOutcomeReport({
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          homeScore: null,
          awayScore: null,
          status: lm.status,
          statusReason: lm.statusReason || null,
          date: lm.date,
          competition: lm.competition,
          kickoffUtc: lm.kickoffUtc,
          settledPredictions: preds,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: false,
          isPostponedOrVoid: true,
          tier: 'layer1-sqlite-memory',
          provider: 'live_matches_state',
          matchId: lm.matchId,
          date: lm.date,
          competition: lm.competition,
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          homeScore: null,
          awayScore: null,
          htHomeScore: null,
          htAwayScore: null,
          htScore: null,
          status: 'POSTPONED_OR_VOID',
          statusReason: lm.statusReason || null,
          settledCount: 0,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-live-team', ok: true, status: 'POSTPONED_OR_VOID' }],
        };
      }
      if (latestTeamMatch?.live && latestTeamMatch.live.isFinished) {
        const lm = latestTeamMatch.live;
        const preds = findPredictionsForMatch({
          matchId: lm.matchId,
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          date: lm.date,
        });
        const norm = normalizeOutcomeStatus(lm.status, true);
        const { htHomeScore, htAwayScore } = parseHtParts(lm.score?.halftime);
        const outcomeReport = buildOutcomeReport({
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          homeScore: lm.score.home,
          awayScore: lm.score.away,
          htScore: lm.score.halftime,
          status: norm.normalizedStatus,
          date: lm.date,
          competition: lm.competition,
          kickoffUtc: lm.kickoffUtc,
          settledPredictions: preds,
        });
        return {
          ok: true,
          resolved: true,
          isFinished: true,
          tier: 'layer1-sqlite-memory',
          provider: 'live_matches_state',
          matchId: lm.matchId,
          date: lm.date,
          competition: lm.competition,
          homeTeam: lm.homeTeam,
          awayTeam: lm.awayTeam,
          homeScore: lm.score.home,
          awayScore: lm.score.away,
          htHomeScore,
          htAwayScore,
          htScore: lm.score.halftime,
          status: norm.normalizedStatus,
          settledCount: 0,
          settledPredictions: outcomeReport.settledPredictions,
          outcomeReport,
          attempts: [{ layer: 1, provider: 'sqlite-live-team', ok: true, status: norm.normalizedStatus }],
        };
      }
    }
  }

  const canonicalId =
    matchId ||
    (cleanHome && cleanAway
      ? buildCanonicalMatchId({ date: targetDate, homeTeam: cleanHome, awayTeam: cleanAway })
      : `team_${normalizeTeamName(singleTeam)}_${targetDate}`);
  const cacheKey = `final-outcome:${canonicalId}:${targetDate}`;

  const computeWaterfall = async () => {
    /** @type {Array<Record<string, unknown>>} */
    const attempts = [];
    let resolvedCandidate = null;
    let resolutionTier = '';

    // Single-team external resolution path (API / Football-Data / ESPN -> Web Consensus)
    if (!cleanHome || !cleanAway) {
      const scoreboardHit = await querySingleTeamScoreboardOutcome({
        team: singleTeam,
        date: targetDate,
      });
      attempts.push({
        layer: '2-3',
        provider: scoreboardHit.provider || 'scoreboard-single-team',
        ok: scoreboardHit.ok,
        status: scoreboardHit.status || null,
        reason: scoreboardHit.reason || null,
      });
      const sbNorm = normalizeOutcomeStatus(
        scoreboardHit.status,
        Number.isInteger(scoreboardHit.homeScore) && Number.isInteger(scoreboardHit.awayScore),
      );
      if (scoreboardHit.ok && (sbNorm.isFinished || sbNorm.isPostponedOrVoid)) {
        resolvedCandidate = scoreboardHit;
        resolutionTier = 'layer2-3-scoreboard-api';
      } else {
        const webHit = await querySingleTeamWebOutcome({
          team: singleTeam,
          date: targetDate,
          bypassCache,
        });
        attempts.push({
          layer: 4,
          provider: webHit.provider || 'web-single-team',
          ok: webHit.ok,
          status: webHit.status || null,
          reason: webHit.reason || null,
        });
        if (webHit.ok && Number.isInteger(webHit.homeScore) && Number.isInteger(webHit.awayScore)) {
          resolvedCandidate = webHit;
          resolutionTier = 'layer4-web-consensus';
        }
      }

      if (resolvedCandidate) {
        cleanHome = resolvedCandidate.homeTeam || cleanHome || singleTeam;
        cleanAway = resolvedCandidate.awayTeam || cleanAway || 'Opponent';
      }
    } else {
      // Pair matchup 4-Layer Waterfall
      const hasApiFootball = Boolean(process.env.API_FOOTBALL_KEY?.trim());
      const hasFootballData = Boolean(process.env.FOOTBALL_DATA_API_KEY?.trim());

      // LAYER 2: Primary Football API (API-Football)
      let layer2Result = null;
      if (hasApiFootball) {
        layer2Result = await queryApiFootballResult({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          date: targetDate,
          providerFixtureId,
        });
        attempts.push({
          layer: 2,
          provider: 'api-football',
          ok: layer2Result.ok,
          status: layer2Result.status || null,
          reason: layer2Result.reason || layer2Result.error || null,
        });
      }

      const l2Norm = normalizeOutcomeStatus(
        layer2Result?.status,
        Number.isInteger(layer2Result?.homeScore) && Number.isInteger(layer2Result?.awayScore),
      );
      const l2Finished = Boolean(
        layer2Result?.ok &&
          l2Norm.isFinished &&
          Number.isInteger(layer2Result.homeScore) &&
          Number.isInteger(layer2Result.awayScore),
      );
      const l2NeedsCrossCheck =
        !l2Finished || l2Norm.isPostponedOrVoid || !layer2Result?.htScore;

      if (l2Finished && !l2NeedsCrossCheck) {
        resolvedCandidate = layer2Result;
        resolutionTier = 'layer2-api-football';
      }

      // LAYER 3: Secondary Football API (`Football-Data.org` + `ESPN`)
      if (!resolvedCandidate && l2NeedsCrossCheck) {
        let layer3Result = null;
        if (hasFootballData) {
          layer3Result = await queryFootballDataResult({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            date: targetDate,
          });
          attempts.push({
            layer: 3,
            provider: 'football-data.org',
            ok: layer3Result.ok,
            status: layer3Result.status || null,
            reason: layer3Result.reason || layer3Result.error || null,
          });
        }

        const l3Norm = normalizeOutcomeStatus(
          layer3Result?.status,
          Number.isInteger(layer3Result?.homeScore) && Number.isInteger(layer3Result?.awayScore),
        );
        const l3Terminal = Boolean(
          layer3Result?.ok &&
            (l3Norm.isPostponedOrVoid ||
              (l3Norm.isFinished &&
                Number.isInteger(layer3Result.homeScore) &&
                Number.isInteger(layer3Result.awayScore))),
        );

        if (!l3Terminal || !layer3Result?.htScore) {
          const espnResult = await queryEspnResult({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            date: targetDate,
          });
          attempts.push({
            layer: 3,
            provider: 'espn-soccer-api',
            ok: espnResult.ok,
            status: espnResult.status || null,
            reason: espnResult.reason || null,
          });
          const espnNorm = normalizeOutcomeStatus(
            espnResult?.status,
            Number.isInteger(espnResult?.homeScore) && Number.isInteger(espnResult?.awayScore),
          );
          const espnTerminal = Boolean(
            espnResult?.ok &&
              (espnNorm.isPostponedOrVoid ||
                (espnNorm.isFinished &&
                  Number.isInteger(espnResult.homeScore) &&
                  Number.isInteger(espnResult.awayScore))),
          );

          if (espnTerminal) {
            if (l3Terminal && !layer3Result.htScore && espnResult.htScore) {
              layer3Result.htScore = espnResult.htScore;
              layer3Result.htHomeScore = espnResult.htHomeScore;
              layer3Result.htAwayScore = espnResult.htAwayScore;
            } else if (!l3Terminal) {
              layer3Result = espnResult;
            }
          }
        }

        const finalL3Norm = normalizeOutcomeStatus(
          layer3Result?.status,
          Number.isInteger(layer3Result?.homeScore) && Number.isInteger(layer3Result?.awayScore),
        );
        const finalL3Terminal = Boolean(
          layer3Result?.ok &&
            (finalL3Norm.isPostponedOrVoid ||
              (finalL3Norm.isFinished &&
                Number.isInteger(layer3Result.homeScore) &&
                Number.isInteger(layer3Result.awayScore))),
        );

        if (l2Finished) {
          if (!layer2Result.htScore && layer3Result?.htScore) {
            layer2Result.htScore = layer3Result.htScore;
            layer2Result.htHomeScore = layer3Result.htHomeScore;
            layer2Result.htAwayScore = layer3Result.htAwayScore;
          }
          resolvedCandidate = layer2Result;
          resolutionTier = 'layer2-api-football';
        } else if (finalL3Terminal) {
          resolvedCandidate = layer3Result;
          resolutionTier = 'layer3-secondary-api';
        } else if (l2Norm.isPostponedOrVoid && layer2Result?.ok) {
          resolvedCandidate = layer2Result;
          resolutionTier = 'layer2-api-football';
        }
      }

      // LAYER 4: Verified Web Search Fallback (Tavily / Serper / Multi-Engine, >= 2 matching sources)
      if (!resolvedCandidate) {
        const layer4Result = await queryWebConsensusResult({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          date: targetDate,
          bypassCache,
        });
        attempts.push({
          layer: 4,
          provider: layer4Result.provider || 'web-search',
          ok: layer4Result.ok,
          status: layer4Result.status || null,
          reason: layer4Result.reason || null,
        });
        const l4Norm = normalizeOutcomeStatus(
          layer4Result?.status,
          Number.isInteger(layer4Result?.homeScore) && Number.isInteger(layer4Result?.awayScore),
        );
        if (
          layer4Result?.ok &&
          (l4Norm.isPostponedOrVoid ||
            (l4Norm.isFinished &&
              Number.isInteger(layer4Result.homeScore) &&
              Number.isInteger(layer4Result.awayScore)))
        ) {
          resolvedCandidate = layer4Result;
          resolutionTier = 'layer4-web-consensus';
        }
      }
    }

    const nowIso = new Date().toISOString();
    const resolvedHasScores = Boolean(
      resolvedCandidate &&
        Number.isInteger(resolvedCandidate.homeScore) &&
        Number.isInteger(resolvedCandidate.awayScore),
    );
    const candNorm = normalizeOutcomeStatus(resolvedCandidate?.status, resolvedHasScores);

    // A) Confirmed Finished Match (FT / AET / PEN / FINISHED / AWARDED / WO)
    // Strict Truth-First Gate: must come from an authoritative sports API OR >= 2 independent web sources
    const verifiedByTruthGate = Boolean(
      resolvedCandidate &&
        (resolvedCandidate.isAuthoritativeApi === true ||
          Number(resolvedCandidate.independentSourceCount || 0) >= 2),
    );
    if (resolvedCandidate && candNorm.isFinished && resolvedHasScores && verifiedByTruthGate) {
      const s = resolvedCandidate.stats || {};
      const finalComp =
        resolvedCandidate.competition && resolvedCandidate.competition !== 'Global Football'
          ? resolvedCandidate.competition
          : competition || 'Global Football';
      const finalDate = resolvedCandidate.date || targetDate;
      const finalHome = resolvedCandidate.homeTeam || cleanHome;
      const finalAway = resolvedCandidate.awayTeam || cleanAway;
      const finalMatchId =
        matchId ||
        buildCanonicalMatchId({ date: finalDate, homeTeam: finalHome, awayTeam: finalAway });

      const truthGate = {
        verified: true,
        lockedFinal: true,
        verificationMethod: resolvedCandidate.verificationMethod || resolutionTier,
        independentSourceCount: resolvedCandidate.independentSourceCount || 1,
        isAuthoritativeApi: Boolean(resolvedCandidate.isAuthoritativeApi),
      };

      const savedHistory = upsertMatchRecord({
        match_id: finalMatchId,
        date: finalDate,
        competition: finalComp,
        home_team: finalHome,
        away_team: finalAway,
        home_score: resolvedCandidate.homeScore,
        away_score: resolvedCandidate.awayScore,
        ht_score: resolvedCandidate.htScore || null,
        xg_home: s.xg?.home ?? null,
        xg_away: s.xg?.away ?? null,
        possession_home: s.possession?.home ?? null,
        possession_away: s.possession?.away ?? null,
        shots_home: s.shots?.home ?? null,
        shots_away: s.shots?.away ?? null,
        shots_on_target_home: s.shotsOnTarget?.home ?? null,
        shots_on_target_away: s.shotsOnTarget?.away ?? null,
        corners_home: s.corners?.home ?? null,
        corners_away: s.corners?.away ?? null,
        cards_home: s.cards?.home ?? null,
        cards_away: s.cards?.away ?? null,
        events_json: JSON.stringify(resolvedCandidate.events || []),
        raw_summary: `${finalHome} ${resolvedCandidate.homeScore}-${resolvedCandidate.awayScore} ${finalAway} [${candNorm.statusLabel}] (${finalComp}) via ${resolvedCandidate.provider}`,
        source_url: resolvedCandidate.sourceUrl || '',
        is_final_locked: 1,
        final_status: candNorm.dbStatus,
        verification_source: `${resolutionTier}:${resolvedCandidate.provider}`,
        isAuthoritativeApi: Boolean(resolvedCandidate.isAuthoritativeApi),
        officialCorrection: Boolean(officialCorrection),
      });

      // Use authoritative/immutable match_history scoreline as single source of truth
      const officialHomeScore = Number.isInteger(savedHistory?.home_score)
        ? savedHistory.home_score
        : resolvedCandidate.homeScore;
      const officialAwayScore = Number.isInteger(savedHistory?.away_score)
        ? savedHistory.away_score
        : resolvedCandidate.awayScore;
      const officialHtScore = savedHistory?.ht_score || resolvedCandidate.htScore || null;

      const settleRes = savedHistory
        ? settlePendingPredictionsWithDetails(savedHistory)
        : { settledCount: 0, newlySettled: [], allMatchingPredictions: [] };

      upsertLiveMatchState({
        match_id: finalMatchId,
        date: finalDate,
        competition: finalComp,
        country: resolvedCandidate.country || '',
        home_team: finalHome,
        away_team: finalAway,
        status: candNorm.dbStatus,
        elapsed_minute: 90,
        home_score: officialHomeScore,
        away_score: officialAwayScore,
        ht_score: officialHtScore,
        stats: s,
        events: resolvedCandidate.events || [],
        kickoff_utc: kickoffUtc || resolvedCandidate.kickoffUtc || null,
        retry_count: previousRetryCount,
        next_retry_at: null,
        resolution_tier: resolutionTier,
        resolution_provider: resolvedCandidate.provider,
        settled_count: settleRes.settledCount,
        last_updated: nowIso,
      });

      engineStats.totalResolved += 1;
      engineStats.totalPredictionsSettled += settleRes.settledCount;

      const outcomeReport = buildOutcomeReport({
        homeTeam: finalHome,
        awayTeam: finalAway,
        homeScore: officialHomeScore,
        awayScore: officialAwayScore,
        htScore: officialHtScore,
        status: savedHistory?.final_status || candNorm.normalizedStatus,
        date: finalDate,
        competition: finalComp,
        kickoffUtc: kickoffUtc || resolvedCandidate.kickoffUtc || null,
        extraTimeScore: resolvedCandidate.extraTimeScore || null,
        penaltyScore: resolvedCandidate.penaltyScore || null,
        truthGate,
        settledPredictions: settleRes.allMatchingPredictions,
      });

      logger.success(
        outcomeReport.summaryText,
        `Tier=${resolutionTier} Provider=${resolvedCandidate.provider} Locked=true Settled=${settleRes.settledCount}`,
      );
      logger.memory(
        'OUTCOME',
        `${finalHome} ${officialHomeScore}-${officialAwayScore} ${finalAway}`,
        `Locked FINAL (${candNorm.statusLabel}) · Settled=${settleRes.settledCount} prediction(s)`,
      );

      return {
        ok: true,
        resolved: true,
        isFinished: true,
        tier: resolutionTier,
        provider: resolvedCandidate.provider,
        matchId: savedHistory?.match_id || finalMatchId,
        date: finalDate,
        competition: finalComp,
        homeTeam: finalHome,
        awayTeam: finalAway,
        homeScore: officialHomeScore,
        awayScore: officialAwayScore,
        htHomeScore: resolvedCandidate.htHomeScore ?? null,
        htAwayScore: resolvedCandidate.htAwayScore ?? null,
        htScore: officialHtScore,
        extraTimeScore: resolvedCandidate.extraTimeScore || null,
        penaltyScore: resolvedCandidate.penaltyScore || null,
        status: outcomeReport.normalizedStatus,
        truthGate,
        settledCount: settleRes.settledCount,
        settledPredictions: outcomeReport.settledPredictions,
        outcomeReport,
        attempts,
      };
    }

    // B) Confirmed Postponed / Cancelled / Abandoned -> Mark VOID cleanly
    if (resolvedCandidate && candNorm.isPostponedOrVoid) {
      const finalHome = resolvedCandidate.homeTeam || cleanHome || singleTeam;
      const finalAway = resolvedCandidate.awayTeam || cleanAway || 'Opponent';
      const finalMatchId =
        matchId ||
        buildCanonicalMatchId({ date: targetDate, homeTeam: finalHome, awayTeam: finalAway });
      const statusReason = resolvedCandidate.statusReason || null;

      const voidedCount = voidPredictionsForMatch({
        matchId: finalMatchId,
        homeTeam: finalHome,
        awayTeam: finalAway,
        date: targetDate,
        statusLabel: candNorm.rawVoidReason || 'POSTPONED',
        statusReason,
      });

      upsertLiveMatchState({
        match_id: finalMatchId,
        date: targetDate,
        competition: competition || 'Global Football',
        home_team: finalHome,
        away_team: finalAway,
        status: candNorm.dbStatus,
        home_score: null,
        away_score: null,
        kickoff_utc: kickoffUtc || null,
        retry_count: previousRetryCount,
        next_retry_at: null,
        resolution_tier: resolutionTier,
        resolution_provider: resolvedCandidate.provider,
        settled_count: voidedCount,
        status_reason: statusReason,
        last_updated: nowIso,
      });

      const matchingPreds = findPredictionsForMatch({
        matchId: finalMatchId,
        homeTeam: finalHome,
        awayTeam: finalAway,
        date: targetDate,
      });

      const truthGate = {
        verified: true,
        lockedFinal: false,
        verificationMethod: resolvedCandidate.verificationMethod || resolutionTier,
        independentSourceCount: resolvedCandidate.independentSourceCount || 1,
      };

      const outcomeReport = buildOutcomeReport({
        homeTeam: finalHome,
        awayTeam: finalAway,
        homeScore: null,
        awayScore: null,
        status: candNorm.normalizedStatus === 'POSTPONED_OR_VOID' ? candNorm.dbStatus : candNorm.normalizedStatus,
        statusReason,
        date: targetDate,
        competition,
        kickoffUtc,
        truthGate,
        settledPredictions: matchingPreds,
      });

      logger.success(
        outcomeReport.summaryText,
        `Tier=${resolutionTier} Voided=${voidedCount}`,
      );
      logger.memory(
        'VOID',
        `${finalHome} vs ${finalAway}`,
        `Confirmed ${candNorm.rawVoidReason}${statusReason ? ` (${statusReason})` : ''} · Voided=${voidedCount} prediction(s)`,
      );

      return {
        ok: true,
        resolved: true,
        isFinished: false,
        isPostponedOrVoid: true,
        tier: resolutionTier,
        provider: resolvedCandidate.provider,
        matchId: finalMatchId,
        date: targetDate,
        competition,
        homeTeam: finalHome,
        awayTeam: finalAway,
        homeScore: null,
        awayScore: null,
        htHomeScore: null,
        htAwayScore: null,
        htScore: null,
        status: 'POSTPONED_OR_VOID',
        statusReason,
        truthGate,
        settledCount: voidedCount,
        settledPredictions: outcomeReport.settledPredictions,
        outcomeReport,
        attempts,
      };
    }

    // C) Persistent Retry Queue (`PENDING_OUTCOME`, 3-minute base interval up to 48h window)
    // Strict Truth-First Honesty: never fabricate or guess a scoreline when unconfirmed.
    const displayHome = cleanHome || singleTeam;
    const displayAway = cleanAway || 'Scheduled Opponent';
    const nextRetryCount = (Number(previousRetryCount) || 0) + 1;
    const retryIntervalMins = nextRetryCount <= 3 ? 3 : Math.min(15, 3 * Math.pow(2, nextRetryCount - 3));
    const nextRetryAt = new Date(Date.now() + retryIntervalMins * 60 * 1000).toISOString();
    const pendingSince = previousPendingSince || nowIso;

    const existingLive = getLiveMatchStateById(canonicalId);
    let lastKnownStatus = null;
    if (resolvedCandidate && !candNorm.isFinished && !candNorm.isPostponedOrVoid) {
      lastKnownStatus = Number.isInteger(resolvedCandidate.homeScore) && Number.isInteger(resolvedCandidate.awayScore)
        ? `${resolvedCandidate.status || 'IN-PLAY'} (${resolvedCandidate.homeScore}-${resolvedCandidate.awayScore})`
        : resolvedCandidate.status || null;
    } else if (existingLive) {
      if (existingLive.elapsedMinute !== null) {
        lastKnownStatus = `${existingLive.status} ${existingLive.elapsedMinute}' (${existingLive.score?.home ?? 0}-${existingLive.score?.away ?? 0})`;
      } else if (existingLive.status && existingLive.status !== 'PENDING_OUTCOME') {
        lastKnownStatus = existingLive.status;
      }
    }

    if (cleanHome && cleanAway) {
      upsertLiveMatchState({
        match_id: canonicalId,
        date: targetDate,
        competition: competition || 'Global Football',
        home_team: displayHome,
        away_team: displayAway,
        status: 'PENDING_OUTCOME',
        kickoff_utc: kickoffUtc || `${targetDate}T12:00:00+02:00`,
        retry_count: nextRetryCount,
        next_retry_at: nextRetryAt,
        pending_since: pendingSince,
        resolution_tier: 'layer4-retry-queue',
        resolution_provider: 'pending-outcome-queue',
        status_reason: lastKnownStatus,
        last_updated: nowIso,
      });

      logger.live(
        `${displayHome} vs ${displayAway}`,
        `⏳ AWAITING VERIFIED FINAL SCORE (attempt #${nextRetryCount}, next retry in ${retryIntervalMins}m at ${formatZambiaTimeCAT(nextRetryAt)}${lastKnownStatus ? `, last known: ${lastKnownStatus}` : ''})`,
      );
    }

    const matchingPreds =
      cleanHome && cleanAway
        ? findPredictionsForMatch({
            matchId: canonicalId,
            homeTeam: displayHome,
            awayTeam: displayAway,
            date: targetDate,
          })
        : [];

    const outcomeReport = buildOutcomeReport({
      homeTeam: displayHome,
      awayTeam: displayAway,
      homeScore: null,
      awayScore: null,
      status: 'PENDING_OUTCOME',
      lastKnownStatus,
      date: targetDate,
      competition,
      kickoffUtc,
      nextRetryAt,
      settledPredictions: matchingPreds,
    });

    return {
      ok: true,
      resolved: false,
      isFinished: false,
      tier: 'layer4-retry-queue',
      provider: 'pending-outcome-queue',
      matchId: canonicalId,
      date: targetDate,
      competition,
      homeTeam: displayHome,
      awayTeam: displayAway,
      homeScore: null,
      awayScore: null,
      htHomeScore: null,
      htAwayScore: null,
      htScore: null,
      status: 'PENDING_OUTCOME',
      lastKnownStatus,
      truthGate: outcomeReport.truthGate,
      retryCount: nextRetryCount,
      nextRetryAt,
      pendingSince,
      settledCount: 0,
      settledPredictions: outcomeReport.settledPredictions,
      outcomeReport,
      attempts,
    };
  };

  if (bypassCache) {
    return computeWaterfall();
  }
  const { value } = await outcomeCache.getOrCompute(cacheKey, CACHE_TTLS.LIVE_SCORES, computeWaterfall);
  return value;
}

/**
 * 3-Minute Background Sweeper for the Unified Final Outcome Engine:
 * Re-checks all `PENDING_OUTCOME` matches (from kickoff + 105 mins up to 48 hours)
 * and unsettled `prediction_ledger` predictions until FT / POSTPONED_OR_VOID is confirmed.
 *
 * @param {{ force?: boolean, maxPerRun?: number }} [options={}]
 */
export async function sweepUnsettledOutcomes({ force = false, maxPerRun = 12 } = {}) {
  const startedAt = Date.now();
  const candidatesMap = new Map();

  // 1. Due retries or stalled live snapshots from `live_matches_state`
  const pendingLive = listPendingRetryMatches();
  for (const m of pendingLive) {
    const key = `${normalizeTeamName(m.homeTeam)}__${normalizeTeamName(m.awayTeam)}__${String(m.date).slice(0, 10)}`;
    if (!candidatesMap.has(key)) {
      candidatesMap.set(key, {
        matchId: m.matchId,
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        date: m.date,
        competition: m.competition,
        kickoffUtc: m.kickoffUtc,
        retryCount: m.retryCount || 0,
        pendingSince: m.pendingSince || null,
      });
    }
  }

  // 2. Open predictions in `prediction_ledger` past kickoff + 105 mins (up to 48-96h window)
  const openPreds = listUnsettledPredictions({ withinHours: 96 });
  const nowMs = Date.now();
  const todayZambia = formatZambiaDate();

  for (const p of openPreds) {
    const matchDateStr = String(p.match_date || '').slice(0, 10);
    const createdMs = Date.parse(p.created_at);
    const createdPastMatchWindow = !Number.isNaN(createdMs) && nowMs - createdMs >= 105 * 60 * 1000;
    const isPastDate = /^\d{4}-\d{2}-\d{2}$/.test(matchDateStr) && matchDateStr < todayZambia;
    if (!force && !isPastDate && !createdPastMatchWindow) {
      continue;
    }

    const key = `${normalizeTeamName(p.home_team)}__${normalizeTeamName(p.away_team)}__${matchDateStr}`;
    if (!candidatesMap.has(key)) {
      candidatesMap.set(key, {
        matchId: p.match_id,
        homeTeam: p.home_team,
        awayTeam: p.away_team,
        date: matchDateStr || todayZambia,
        competition: p.league || 'Global Football',
        kickoffUtc: null,
        retryCount: 0,
        pendingSince: null,
      });
    }
  }

  const targets = [...candidatesMap.values()].slice(0, Math.max(1, maxPerRun));
  let resolvedCount = 0;
  let settledPredictionsCount = 0;
  let queuedRetryCount = 0;

  for (const t of targets) {
    try {
      const outcome = await resolveFinalOutcome({
        matchId: t.matchId,
        homeTeam: t.homeTeam,
        awayTeam: t.awayTeam,
        date: t.date,
        competition: t.competition,
        kickoffUtc: t.kickoffUtc,
        previousRetryCount: t.retryCount,
        previousPendingSince: t.pendingSince,
        bypassCache: force,
      });
      if (outcome?.resolved) {
        resolvedCount += 1;
        settledPredictionsCount += outcome.settledCount || 0;
      } else {
        queuedRetryCount += 1;
      }
    } catch (err) {
      logger.warn(`Outcome sweeper failed for ${t.homeTeam} vs ${t.awayTeam}`, err?.message || err);
    }
  }

  engineStats.lastSweepAt = new Date().toISOString();
  engineStats.lastSweepCat = formatZambiaTimeCAT(engineStats.lastSweepAt);
  engineStats.totalPendingRetries = queuedRetryCount;

  if (targets.length > 0) {
    logger.memory(
      'OUTCOME_SWEEP',
      targets.length,
      `Resolved=${resolvedCount}, SettledPreds=${settledPredictionsCount}, Retrying=${queuedRetryCount} (${Date.now() - startedAt}ms)`,
    );
  }

  return {
    scannedCount: targets.length,
    resolvedCount,
    settledPredictionsCount,
    queuedRetryCount,
    elapsedMs: Date.now() - startedAt,
    sweptAtCat: engineStats.lastSweepCat,
  };
}
