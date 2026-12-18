/**
 * Apex 90 Dynamic Elo Rating Service (`services/eloRatingService.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Maintains pre-match Elo strength ratings (`team_elo_ratings` SQLite table)
 * updated chronologically across `match_history`, accounting for:
 *   - Home advantage (+65 Elo)
 *   - Margin-of-victory multiplier with autocorrelation damping
 *   - Competition tier K-factor weighting
 *   - Rolling 5-match Elo trajectory (`eloDelta5`) to flag surging/collapsing clubs
 */

import { logger } from './logger.js';
import {
  getAllTeamEloRecords,
  getCompletedMatchesChronological,
  getMemoryStats,
  getTeamEloRecord,
  getTeamEloSummaryStats,
  normalizeTeamKey,
  teamsMatch,
  upsertTeamEloBatch,
} from './memoryService.js';

export const BASE_ELO = 1500;
export const HOME_ADVANTAGE_ELO = 65;

const SYNC_TTL_MS = 10 * 60 * 1000;
const eloCache = new Map();
let lastSyncAt = 0;
let lastSyncLatencyMs = 0;
let lastSyncedMatchCount = 0;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function getCompetitionTierWeight(competition = '') {
  const c = String(competition || '').toLowerCase();
  if (
    /\b(world cup|euro(?:pean)? championship|champions league|copa america|africa cup|afcon|olympics)\b/.test(
      c,
    ) &&
    !c.includes('afc champions') &&
    !c.includes('caf champions')
  ) {
    return 40;
  }
  if (
    /\b(premier league|laliga|la liga|serie a|bundesliga|ligue 1|caf champions|libertadores|europa league)\b/.test(
      c,
    )
  ) {
    return 32;
  }
  if (
    /\b(eredivisie|primeira liga|championship|brasileirao|serie b|mls|j\.league|j league|super league|k league|a-league|super lig|scottish premiership|pro league)\b/.test(
      c,
    )
  ) {
    return 26;
  }
  return 20;
}

export function computeMovMultiplier(homeGoals, awayGoals, winnerPreElo, loserPreElo) {
  const goalDiff = Math.abs(Number(homeGoals) - Number(awayGoals));
  if (goalDiff === 0) return 1.0;
  const eloDiffWinner = Number(winnerPreElo) - Number(loserPreElo);
  const rawGoalFactor = Math.log(goalDiff + 1);
  const damping = 2.2 / (Math.max(-600, eloDiffWinner) * 0.001 + 2.2);
  return clamp(rawGoalFactor * damping * 1.35, 1.0, 2.75);
}

export function computeEloExpectedWin(homeElo, awayElo, homeAdvantage = HOME_ADVANTAGE_ELO) {
  const effectiveDiff = Number(homeElo) + homeAdvantage - Number(awayElo);
  const expHome = 1 / (1 + Math.pow(10, -effectiveDiff / 400));
  return {
    expHome,
    expAway: 1 - expHome,
    effectiveDiff,
  };
}

function hydrateTeamEntry(row) {
  if (!row) return null;
  let recentDeltas = [];
  try {
    const parsed = JSON.parse(row.recent_deltas_json || '[]');
    if (Array.isArray(parsed)) {
      recentDeltas = parsed.map((n) => Number(n) || 0).slice(-5);
    }
  } catch {
    recentDeltas = [];
  }
  const elo = Number(row.elo) || BASE_ELO;
  const eloDelta5 = Number(
    (
      Number.isFinite(Number(row.elo_delta_5))
        ? Number(row.elo_delta_5)
        : recentDeltas.reduce((s, v) => s + v, 0)
    ).toFixed(1),
  );
  const formTrend =
    eloDelta5 >= 25 ? 'SURGING' : eloDelta5 <= -25 ? 'COLLAPSING' : 'STEADY';

  return {
    teamKey: row.team_key,
    teamName: row.team_name,
    elo: Number(elo.toFixed(1)),
    matchesPlayed: Number(row.matches_played) || 0,
    lastMatchDate: row.last_match_date || null,
    eloDelta5,
    recentDeltas,
    competition: row.competition || '',
    formTrend,
  };
}

function populateMemoryCache(records) {
  eloCache.clear();
  for (const r of records) {
    const hydrated = hydrateTeamEntry(r);
    if (hydrated?.teamKey) {
      eloCache.set(hydrated.teamKey, hydrated);
    }
  }
}

let activeAsyncSyncPromise = null;

function warmEloCacheFromSqlite() {
  if (eloCache.size > 0) return eloCache.size;
  const existingRows = getAllTeamEloRecords();
  if (existingRows.length > 0) {
    populateMemoryCache(existingRows);
    lastSyncAt = Date.now();
  }
  return eloCache.size;
}

/**
 * Synchronizes `team_elo_ratings` chronologically from `match_history`.
 * Uses fast SQLite transaction batching on cold start or incremental catch-up.
 */
export function syncEloRatings({ force = false } = {}) {
  const startedAt = Date.now();
  const summary = getTeamEloSummaryStats();
  const memStats = getMemoryStats();
  const completedCount = Number(memStats.completedStoredMatches || 0);

  // Fast return if warm in memory and no material match count growth
  if (
    !force &&
    eloCache.size > 0 &&
    Date.now() - lastSyncAt < SYNC_TTL_MS &&
    completedCount <= lastSyncedMatchCount + 5
  ) {
    return {
      ok: true,
      mode: 'cached',
      teamCount: eloCache.size,
      matchesProcessed: 0,
      latencyMs: Date.now() - startedAt,
    };
  }

  // Load persisted SQLite Elo ratings if already built up to latest match date
  if (!force && summary.teamCount > 0) {
    const latestMemDate = memStats.latestMatchDate || '';
    const latestEloDate = summary.latestMatchDate || '';
    const existingRows = getAllTeamEloRecords();
    if (existingRows.length > 0 && (!latestMemDate || latestEloDate >= latestMemDate)) {
      populateMemoryCache(existingRows);
      lastSyncAt = Date.now();
      lastSyncedMatchCount = completedCount;
      return {
        ok: true,
        mode: 'sqlite-warm',
        teamCount: eloCache.size,
        matchesProcessed: 0,
        latencyMs: Date.now() - startedAt,
      };
    }

    // Incremental catch-up for newer completed matches (no artificial 5000 cap)
    if (existingRows.length > 0 && latestEloDate && latestMemDate > latestEloDate) {
      const newerMatches = getCompletedMatchesChronological({ afterDate: latestEloDate });
      if (newerMatches.length > 0) {
        const stateMap = new Map();
        for (const r of existingRows) {
          const h = hydrateTeamEntry(r);
          if (h) stateMap.set(h.teamKey, { ...h });
        }
        const touched = applyChronologicalMatches(stateMap, newerMatches);
        if (touched.length > 0) {
          upsertTeamEloBatch(touched, { replaceAll: false });
        }
        for (const [k, v] of stateMap.entries()) {
          eloCache.set(k, v);
        }
        lastSyncAt = Date.now();
        lastSyncLatencyMs = Date.now() - startedAt;
        lastSyncedMatchCount = completedCount;
        logger.memory(
          'ELO_INC',
          touched.length,
          `Incremental Elo catch-up (${newerMatches.length} matches) in ${lastSyncLatencyMs}ms`,
        );
        return {
          ok: true,
          mode: 'incremental',
          teamCount: stateMap.size,
          matchesProcessed: newerMatches.length,
          latencyMs: lastSyncLatencyMs,
        };
      }
    }
  }

  // Full chronological pass across completed matches in match_history
  const allMatches = getCompletedMatchesChronological();
  const stateMap = new Map();
  applyChronologicalMatches(stateMap, allMatches);

  const allEntries = [...stateMap.values()];
  upsertTeamEloBatch(allEntries, { replaceAll: true });
  eloCache.clear();
  for (const entry of allEntries) {
    eloCache.set(entry.teamKey, entry);
  }

  lastSyncAt = Date.now();
  lastSyncLatencyMs = Date.now() - startedAt;
  lastSyncedMatchCount = completedCount;

  logger.memory(
    'ELO_SYNC',
    allEntries.length,
    `Synced ${allMatches.length} chronological matches into team_elo_ratings in ${lastSyncLatencyMs}ms`,
  );

  return {
    ok: true,
    mode: 'full',
    teamCount: allEntries.length,
    matchesProcessed: allMatches.length,
    latencyMs: lastSyncLatencyMs,
  };
}

/**
 * Non-blocking startup / background Elo sync that yields between chunks
 * so HTTP probes and live requests are never stalled on large match archives.
 */
export function syncEloRatingsAsync({ force = false } = {}) {
  if (activeAsyncSyncPromise) return activeAsyncSyncPromise;
  activeAsyncSyncPromise = (async () => {
    try {
      const startedAt = Date.now();
      const summary = getTeamEloSummaryStats();
      if (!force && summary.teamCount > 0) {
        warmEloCacheFromSqlite();
      }
      const memStats = getMemoryStats();
      const completedCount = Number(memStats.completedStoredMatches || 0);
      const latestMemDate = memStats.latestMatchDate || '';
      const latestEloDate = summary.latestMatchDate || '';

      if (!force && summary.teamCount > 0 && (!latestMemDate || latestEloDate >= latestMemDate)) {
        lastSyncAt = Date.now();
        lastSyncedMatchCount = completedCount;
        return {
          ok: true,
          mode: 'sqlite-warm',
          teamCount: eloCache.size,
          matchesProcessed: 0,
          latencyMs: Date.now() - startedAt,
        };
      }

      if (!force && summary.teamCount > 0 && latestEloDate && latestMemDate > latestEloDate) {
        return syncEloRatings({ force: false });
      }

      // Full rebuild in non-blocking chunks of 25,000 matches
      const allMatches = getCompletedMatchesChronological();
      const stateMap = new Map();
      const CHUNK_SIZE = 25000;
      for (let i = 0; i < allMatches.length; i += CHUNK_SIZE) {
        applyChronologicalMatches(stateMap, allMatches.slice(i, i + CHUNK_SIZE));
        if (i + CHUNK_SIZE < allMatches.length) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }

      const allEntries = [...stateMap.values()];
      upsertTeamEloBatch(allEntries, { replaceAll: true });
      eloCache.clear();
      for (const entry of allEntries) {
        eloCache.set(entry.teamKey, entry);
      }

      lastSyncAt = Date.now();
      lastSyncLatencyMs = Date.now() - startedAt;
      lastSyncedMatchCount = completedCount;

      logger.memory(
        'ELO_SYNC',
        allEntries.length,
        `Async chunked Elo sync (${allMatches.length} matches) in ${lastSyncLatencyMs}ms`,
      );

      return {
        ok: true,
        mode: 'full-async',
        teamCount: allEntries.length,
        matchesProcessed: allMatches.length,
        latencyMs: lastSyncLatencyMs,
      };
    } finally {
      activeAsyncSyncPromise = null;
    }
  })();
  return activeAsyncSyncPromise;
}

function applyChronologicalMatches(stateMap, matches) {
  const touchedKeys = new Set();

  const getOrCreate = (teamName, competition) => {
    const key = normalizeTeamKey(teamName);
    if (!key) return null;
    let cur = stateMap.get(key);
    if (!cur) {
      cur = {
        teamKey: key,
        teamName: String(teamName).trim(),
        elo: BASE_ELO,
        matchesPlayed: 0,
        lastMatchDate: null,
        eloDelta5: 0,
        recentDeltas: [],
        competition: String(competition || ''),
        formTrend: 'STEADY',
      };
      stateMap.set(key, cur);
    }
    return cur;
  };

  for (const m of matches) {
    const hs = Number(m.home_score ?? m.homeScore);
    const as = Number(m.away_score ?? m.awayScore);
    if (!Number.isInteger(hs) || !Number.isInteger(as)) continue;

    const home = getOrCreate(m.home_team ?? m.homeTeam, m.competition);
    const away = getOrCreate(m.away_team ?? m.awayTeam, m.competition);
    if (!home || !away || home.teamKey === away.teamKey) continue;

    const { expHome, expAway } = computeEloExpectedWin(home.elo, away.elo, HOME_ADVANTAGE_ELO);
    const actualHome = hs > as ? 1 : hs === as ? 0.5 : 0;
    const actualAway = 1 - actualHome;

    const kBase = getCompetitionTierWeight(m.competition);
    const winnerPre = hs >= as ? home.elo : away.elo;
    const loserPre = hs >= as ? away.elo : home.elo;
    const mov = computeMovMultiplier(hs, as, winnerPre, loserPre);
    const kEffective = kBase * mov;

    const deltaHome = Number((kEffective * (actualHome - expHome)).toFixed(2));
    const deltaAway = Number((kEffective * (actualAway - expAway)).toFixed(2));

    home.elo = Number(clamp(home.elo + deltaHome, 950, 2350).toFixed(1));
    away.elo = Number(clamp(away.elo + deltaAway, 950, 2350).toFixed(1));
    home.matchesPlayed += 1;
    away.matchesPlayed += 1;

    const matchDate = String(m.date || '').slice(0, 10) || home.lastMatchDate;
    home.lastMatchDate = matchDate;
    away.lastMatchDate = matchDate;

    if (m.competition && m.competition !== 'Global Football') {
      home.competition = m.competition;
      away.competition = m.competition;
    }

    home.recentDeltas = [...home.recentDeltas, deltaHome].slice(-5);
    away.recentDeltas = [...away.recentDeltas, deltaAway].slice(-5);
    home.eloDelta5 = Number(home.recentDeltas.reduce((s, v) => s + v, 0).toFixed(1));
    away.eloDelta5 = Number(away.recentDeltas.reduce((s, v) => s + v, 0).toFixed(1));
    home.formTrend =
      home.eloDelta5 >= 25 ? 'SURGING' : home.eloDelta5 <= -25 ? 'COLLAPSING' : 'STEADY';
    away.formTrend =
      away.eloDelta5 >= 25 ? 'SURGING' : away.eloDelta5 <= -25 ? 'COLLAPSING' : 'STEADY';

    touchedKeys.add(home.teamKey);
    touchedKeys.add(away.teamKey);
  }

  return [...touchedKeys].map((k) => stateMap.get(k)).filter(Boolean);
}

/**
 * Updates Elo ratings incrementally after a newly settled FT match.
 */
export function updateEloAfterMatch({
  homeTeam,
  awayTeam,
  homeScore,
  awayScore,
  competition = 'Global Football',
  date = new Date().toISOString().slice(0, 10),
}) {
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore)) return null;
  if (eloCache.size === 0) {
    warmEloCacheFromSqlite();
  }

  const hKey = normalizeTeamKey(homeTeam);
  const aKey = normalizeTeamKey(awayTeam);
  if (!hKey || !aKey || hKey === aKey) return null;

  const tempMap = new Map();
  const hCur = eloCache.get(hKey) || hydrateTeamEntry(getTeamEloRecord(homeTeam));
  const aCur = eloCache.get(aKey) || hydrateTeamEntry(getTeamEloRecord(awayTeam));
  if (hCur) tempMap.set(hKey, { ...hCur });
  if (aCur) tempMap.set(aKey, { ...aCur });

  const updated = applyChronologicalMatches(tempMap, [
    {
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: homeScore,
      away_score: awayScore,
      competition,
      date,
    },
  ]);

  if (updated.length > 0) {
    upsertTeamEloBatch(updated, { replaceAll: false });
    for (const u of updated) {
      eloCache.set(u.teamKey, u);
    }
  }
  return updated;
}

/**
 * Looks up a club's active Elo rating & 5-match trajectory.
 */
export function getTeamElo(teamName) {
  if (eloCache.size === 0) {
    warmEloCacheFromSqlite();
    if (eloCache.size === 0) {
      void syncEloRatingsAsync();
    }
  }

  const clean = String(teamName || '').trim();
  const key = normalizeTeamKey(clean);
  if (!key) {
    return {
      teamKey: '',
      teamName: clean || 'Unknown',
      elo: BASE_ELO,
      matchesPlayed: 0,
      lastMatchDate: null,
      eloDelta5: 0,
      recentDeltas: [],
      competition: '',
      formTrend: 'STEADY',
      known: false,
    };
  }

  const direct = eloCache.get(key);
  if (direct) return { ...direct, known: true };

  // Fuzzy alias match against cached Elo keys
  for (const entry of eloCache.values()) {
    if (teamsMatch(entry.teamKey, key)) {
      return { ...entry, known: true };
    }
  }

  const dbRow = getTeamEloRecord(clean);
  if (dbRow) {
    const hydrated = hydrateTeamEntry(dbRow);
    if (hydrated) {
      eloCache.set(hydrated.teamKey, hydrated);
      return { ...hydrated, known: true };
    }
  }

  return {
    teamKey: key,
    teamName: clean,
    elo: BASE_ELO,
    matchesPlayed: 0,
    lastMatchDate: null,
    eloDelta5: 0,
    recentDeltas: [],
    competition: '',
    formTrend: 'STEADY',
    known: false,
  };
}

/**
 * Computes full pre-match Elo edge including +65 home advantage and 5-match momentum deltas.
 */
export function getMatchupEloEdge(homeTeam, awayTeam) {
  const home = getTeamElo(homeTeam);
  const away = getTeamElo(awayTeam);
  const { expHome, expAway, effectiveDiff } = computeEloExpectedWin(
    home.elo,
    away.elo,
    HOME_ADVANTAGE_ELO,
  );

  // Subtle trajectory bonus if a team is surging (+>=25 Elo over last 5) vs collapsing (<=-25)
  const trajectoryShift = clamp((home.eloDelta5 - away.eloDelta5) * 0.25, -35, 35);
  const adjustedDiff = effectiveDiff + trajectoryShift;
  const adjustedExpHome = 1 / (1 + Math.pow(10, -adjustedDiff / 400));

  return {
    home,
    away,
    homeElo: home.elo,
    awayElo: away.elo,
    effectiveHomeElo: Number((home.elo + HOME_ADVANTAGE_ELO).toFixed(1)),
    eloDiff: Number(effectiveDiff.toFixed(1)),
    trajectoryAdjustedDiff: Number(adjustedDiff.toFixed(1)),
    eloWinExpectancyHome: Number((adjustedExpHome * 100).toFixed(1)),
    eloWinExpectancyAway: Number(((1 - adjustedExpHome) * 100).toFixed(1)),
    rawExpHome: Number((expHome * 100).toFixed(1)),
    rawExpAway: Number((expAway * 100).toFixed(1)),
    homeDelta5: home.eloDelta5,
    awayDelta5: away.eloDelta5,
    homeTrend: home.formTrend,
    awayTrend: away.formTrend,
  };
}

export function getEloDiagnostics() {
  if (eloCache.size === 0) {
    warmEloCacheFromSqlite();
  }
  const all = [...eloCache.values()].sort((a, b) => b.elo - a.elo);
  const avgElo =
    all.length > 0
      ? Number((all.reduce((s, r) => s + r.elo, 0) / all.length).toFixed(1))
      : BASE_ELO;
  const surgingTeams = [...all]
    .filter((t) => t.eloDelta5 >= 25 && t.matchesPlayed >= 5)
    .sort((a, b) => b.eloDelta5 - a.eloDelta5)
    .slice(0, 6)
    .map((t) => ({ teamName: t.teamName, elo: t.elo, eloDelta5: t.eloDelta5, trend: t.formTrend }));
  const collapsingTeams = [...all]
    .filter((t) => t.eloDelta5 <= -25 && t.matchesPlayed >= 5)
    .sort((a, b) => a.eloDelta5 - b.eloDelta5)
    .slice(0, 6)
    .map((t) => ({ teamName: t.teamName, elo: t.elo, eloDelta5: t.eloDelta5, trend: t.formTrend }));

  return {
    activeTeamCount: all.length,
    homeAdvantageElo: HOME_ADVANTAGE_ELO,
    avgElo,
    lastSyncLatencyMs,
    lastSyncedDate: all.reduce((max, t) => (t.lastMatchDate && t.lastMatchDate > max ? t.lastMatchDate : max), '') || null,
    topTeams: all.slice(0, 8).map((t) => ({
      teamName: t.teamName,
      elo: t.elo,
      matchesPlayed: t.matchesPlayed,
      eloDelta5: t.eloDelta5,
      trend: t.formTrend,
    })),
    surgingTeams,
    collapsingTeams,
  };
}
