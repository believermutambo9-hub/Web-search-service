/**
 * Real-Time Live Match Tracker & Adaptive Polling Service
 *
 * Tracks every currently playing football match from:
 * 1. API-Football v3 (API_FOOTBALL_KEY) — /fixtures?live=all + batched /fixtures/statistics & /fixtures?ids=...
 * 2. Football-Data.org v4 (FOOTBALL_DATA_API_KEY) — /v4/matches?status=IN_PLAY,PAUSED,LIVE & FINISHED
 * 3. Web-search live score fallback (webSearchService) when API keys are unavailable or rate-limited
 *
 * Adaptive Polling:
 * - Active live matches > 0 -> polls every 45 seconds
 * - Active live matches == 0 -> backs off to every 10 minutes
 *
 * Every tick UPSERTs snapshots into `live_matches_state` and `match_history`,
 * locks final stats on FT transitions, settles predictions in `prediction_ledger`,
 * and notifies SSE subscribers.
 */

import {
  buildOutcomeReport,
  getFinalOutcomeEngineStats,
  resolveFinalOutcome,
  sweepUnsettledOutcomes,
} from './finalOutcomeEngine.js';
import { logger } from './logger.js';
import {
  buildCanonicalMatchId,
  findLiveMatchForTeams,
  findPredictionsForMatch,
  getLiveMatchStateById,
  isProviderCoolingDown,
  listLiveMatchesState,
  listPendingRetryMatches,
  recordProviderCooldown,
  settlePendingPredictionsForMatch,
  toIsoDate,
  upsertLiveMatchState,
  upsertMatchRecord,
  upsertTeamCrest,
} from './memoryService.js';
import { paceProviderCall } from './providerPacer.js';
import { getResultResolverStats } from './resultResolver.js';
import {
  getCachedStreamsForMatch,
  scheduleStreamResolution,
} from './streamResolver.js';
import { searchWeb } from './webSearchService.js';
import {
  TIMEZONE,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  formatZambiaTimeCAT,
} from './zambiaTime.js';

const ACTIVE_POLL_INTERVAL_MS = 45 * 1000; // 45s when games are live
const IDLE_POLL_INTERVAL_MS = 10 * 60 * 1000; // 10m when 0 games are live
const SWEEPER_INTERVAL_MS = 3 * 60 * 1000; // Every 3 minutes background settlement sweeper
const HTTP_TIMEOUT_MS = 8000;
const STATS_BATCH_SIZE = 4;
const MAX_DETAILED_STATS_PER_TICK = 16;

const LIVE_STATUSES = new Set(['1H', 'HT', '2H', 'ET', 'PEN', 'BT', 'INT', 'LIVE']);
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN_FT', 'FINISHED', 'AWARDED', 'AWD', 'WO']);

const trackerState = {
  running: false,
  isPolling: false,
  timer: null,
  sweeperTimer: null,
  sweeperBootTimer: null,
  isSweeping: false,
  nextPollMs: IDLE_POLL_INTERVAL_MS,
  lastPollAt: null,
  lastSuccessAt: null,
  lastProvider: 'none',
  lastError: null,
  activeLiveCount: 0,
  settledTotal: 0,
  sweeperResolvedTotal: 0,
  consecutiveErrors: 0,
  // Tracks API-Football fixture IDs seen live so FT transitions are captured once
  trackedApiFootballIds: new Map(), // canonicalMatchId -> apiFootballFixtureId
  trackedLiveMeta: new Map(), // canonicalMatchId -> { homeTeam, awayTeam, date, competition, kickoffUtc, providerFixtureId }
  statsFetchedAt: new Map(), // canonicalMatchId -> timestamp ms
  providerCooldownUntil: {
    apiFootball: 0,
    footballData: 0,
    webFallback: 0,
  },
  footballDataFinishedCache: {
    date: '',
    fetchedAt: 0,
    matches: [],
  },
};

const sseListeners = new Set();

export function subscribeLiveUpdates(listener) {
  if (typeof listener !== 'function') return () => {};
  sseListeners.add(listener);
  return () => {
    sseListeners.delete(listener);
  };
}

function broadcastLiveSnapshot(payload) {
  for (const listener of sseListeners) {
    try {
      listener(payload);
    } catch {
      // Never allow broken listener to disrupt tracker loop
    }
  }
}

async function fetchJsonStrict(url, headers = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const error = new Error(`HTTP ${res.status}: ${errBody.slice(0, 140)}`);
      error.status = res.status;
      const retryAfterHeader = Number(res.headers?.get?.('retry-after'));
      const waitMatch = errBody.match(/wait\s+(\d+)\s*seconds?/i);
      const retrySec =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader
          : waitMatch
            ? Number(waitMatch[1])
            : null;
      if (retrySec && Number.isFinite(retrySec) && retrySec > 0) {
        error.retryAfterMs = Math.min(300000, Math.max(15000, (retrySec + 3) * 1000));
      }
      throw error;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function applyProviderBackoff(providerKey, err) {
  const status = Number(err?.status || 0);
  if (status === 429) {
    const cooldownMs =
      Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0
        ? err.retryAfterMs
        : providerKey === 'footballData'
          ? 65 * 1000
          : 15 * 60 * 1000;
    trackerState.providerCooldownUntil[providerKey] = Date.now() + cooldownMs;
    if (providerKey === 'footballData') {
      recordProviderCooldown('football-data.org', {
        httpStatus: 429,
        reason: err?.message || 'football-data.org rate limit',
        cooldownMs,
      });
    }
  } else if (status >= 500) {
    trackerState.providerCooldownUntil[providerKey] = Date.now() + 2 * 60 * 1000;
  }
}

function normalizeStatusCode(rawStatus) {
  const upper = String(rawStatus || '').trim().toUpperCase();
  if (['1H', 'FIRST_HALF'].includes(upper)) return '1H';
  if (['HT', 'PAUSED', 'HALFTIME', 'HALF_TIME'].includes(upper)) return 'HT';
  if (['2H', 'SECOND_HALF'].includes(upper)) return '2H';
  if (['ET', 'EXTRA_TIME'].includes(upper)) return 'ET';
  if (['PEN', 'PENALTY_SHOOTOUT', 'P'].includes(upper)) return 'PEN';
  if (['BT', 'BREAK_TIME'].includes(upper)) return 'BT';
  if (['INT', 'INTERRUPTED'].includes(upper)) return 'INT';
  if (['LIVE', 'IN_PLAY'].includes(upper)) return 'LIVE';
  if (['FT', 'FINISHED'].includes(upper)) return 'FT';
  if (['AET'].includes(upper)) return 'AET';
  if (['PEN_FT', 'PENALTIES_FINISHED'].includes(upper)) return 'PEN_FT';
  return upper || 'NS';
}

function parseIntStat(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.round(val);
  if (typeof val === 'string') {
    const num = Number.parseFloat(val.replace('%', '').trim());
    if (Number.isFinite(num)) return Math.round(num);
  }
  return null;
}

function parseFloatStat(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Number(val.toFixed(2));
  if (typeof val === 'string') {
    const num = Number.parseFloat(val.replace('%', '').trim());
    if (Number.isFinite(num)) return Number(num.toFixed(2));
  }
  return null;
}

function parseApiFootballStatistics(statsResponse = [], homeTeamId, awayTeamId) {
  const empty = {
    possession: { home: null, away: null },
    shots: { home: null, away: null },
    shotsOnTarget: { home: null, away: null },
    corners: { home: null, away: null },
    cards: { home: null, away: null },
    xg: { home: null, away: null },
  };
  if (!Array.isArray(statsResponse) || statsResponse.length === 0) return empty;

  const findSideStats = (teamId, fallbackIdx) => {
    const byId = statsResponse.find((entry) => entry?.team?.id === teamId);
    return (byId || statsResponse[fallbackIdx])?.statistics || [];
  };

  const getMetric = (statList, names) => {
    const target = statList.find((item) =>
      names.includes(String(item?.type || '').trim().toLowerCase()),
    );
    return target?.value ?? null;
  };

  const homeList = findSideStats(homeTeamId, 0);
  const awayList = findSideStats(awayTeamId, 1);

  const homeYellow = parseIntStat(getMetric(homeList, ['yellow cards'])) ?? 0;
  const homeRed = parseIntStat(getMetric(homeList, ['red cards'])) ?? 0;
  const awayYellow = parseIntStat(getMetric(awayList, ['yellow cards'])) ?? 0;
  const awayRed = parseIntStat(getMetric(awayList, ['red cards'])) ?? 0;
  const hasCardMetric =
    getMetric(homeList, ['yellow cards', 'red cards']) !== null ||
    getMetric(awayList, ['yellow cards', 'red cards']) !== null;

  return {
    possession: {
      home: parseFloatStat(getMetric(homeList, ['ball possession'])),
      away: parseFloatStat(getMetric(awayList, ['ball possession'])),
    },
    shots: {
      home: parseIntStat(getMetric(homeList, ['total shots'])),
      away: parseIntStat(getMetric(awayList, ['total shots'])),
    },
    shotsOnTarget: {
      home: parseIntStat(getMetric(homeList, ['shots on goal', 'shots on target'])),
      away: parseIntStat(getMetric(awayList, ['shots on goal', 'shots on target'])),
    },
    corners: {
      home: parseIntStat(getMetric(homeList, ['corner kicks', 'corners'])),
      away: parseIntStat(getMetric(awayList, ['corner kicks', 'corners'])),
    },
    cards: hasCardMetric
      ? { home: homeYellow + homeRed, away: awayYellow + awayRed }
      : { home: null, away: null },
    xg: {
      home: parseFloatStat(getMetric(homeList, ['expected_goals', 'expected goals'])),
      away: parseFloatStat(getMetric(awayList, ['expected_goals', 'expected goals'])),
    },
  };
}

function normalizeApiFootballEvents(events = [], homeTeamName = '', awayTeamName = '') {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const ev of events) {
    const rawType = String(ev?.type || '').toLowerCase();
    const detail = String(ev?.detail || '').toLowerCase();
    if (rawType !== 'goal' && rawType !== 'card') continue;
    const teamName = String(ev?.team?.name || '').trim();
    const side =
      teamName && homeTeamName && teamName.toLowerCase() === homeTeamName.toLowerCase()
        ? 'home'
        : teamName && awayTeamName && teamName.toLowerCase() === awayTeamName.toLowerCase()
          ? 'away'
          : null;

    out.push({
      type: rawType === 'goal' ? 'goal' : detail.includes('red') ? 'red_card' : 'yellow_card',
      detail: String(ev?.detail || ev?.type || '').trim(),
      minute: Number.isInteger(ev?.time?.elapsed) ? ev.time.elapsed : null,
      extraMinute: Number.isInteger(ev?.time?.extra) ? ev.time.extra : null,
      team: teamName,
      side,
      player: String(ev?.player?.name || '').trim() || null,
      assist: String(ev?.assist?.name || '').trim() || null,
    });
  }
  return out.slice(0, 40);
}

function extractGoalMinutesAndCardsFromEvents(events = []) {
  const goalMinutes = [];
  let homeCardsFromEvents = 0;
  let awayCardsFromEvents = 0;
  let sawCards = false;

  for (const ev of events) {
    if (ev?.type === 'goal') {
      const minLabel =
        ev.minute !== null
          ? ev.extraMinute
            ? `${ev.minute}+${ev.extraMinute}'`
            : `${ev.minute}'`
          : '';
      goalMinutes.push({
        minute: ev.minute,
        extraMinute: ev.extraMinute ?? null,
        label: minLabel,
        side: ev.side,
        team: ev.team,
        player: ev.player,
      });
    } else if (ev?.type === 'yellow_card' || ev?.type === 'red_card') {
      sawCards = true;
      if (ev.side === 'home') homeCardsFromEvents += 1;
      else if (ev.side === 'away') awayCardsFromEvents += 1;
    }
  }

  return {
    goalMinutes,
    cardsFromEvents: sawCards ? { home: homeCardsFromEvents, away: awayCardsFromEvents } : null,
  };
}

function normalizeApiFootballFixture(f, stats = null) {
  const homeTeam = String(f?.teams?.home?.name || '').trim();
  const awayTeam = String(f?.teams?.away?.name || '').trim();
  if (!homeTeam || !awayTeam) return null;

  const dateIso = toIsoDate(f?.fixture?.date || new Date().toISOString());
  const matchId = buildCanonicalMatchId({ date: dateIso, homeTeam, awayTeam });
  const status = normalizeStatusCode(f?.fixture?.status?.short);
  const elapsedMinute = Number.isInteger(f?.fixture?.status?.elapsed)
    ? f.fixture.status.elapsed
    : null;
  const homeScore = Number.isInteger(f?.goals?.home) ? f.goals.home : null;
  const awayScore = Number.isInteger(f?.goals?.away) ? f.goals.away : null;
  const htHome = f?.score?.halftime?.home;
  const htAway = f?.score?.halftime?.away;
  const htScore =
    Number.isInteger(htHome) && Number.isInteger(htAway) ? `${htHome}-${htAway}` : null;

  const events = normalizeApiFootballEvents(f?.events, homeTeam, awayTeam);
  const parsedEv = extractGoalMinutesAndCardsFromEvents(events);
  const resolvedStats = stats || {
    possession: { home: null, away: null },
    shots: { home: null, away: null },
    shotsOnTarget: { home: null, away: null },
    corners: { home: null, away: null },
    cards: parsedEv.cardsFromEvents || { home: null, away: null },
    xg: { home: null, away: null },
  };
  if (
    resolvedStats.cards.home === null &&
    resolvedStats.cards.away === null &&
    parsedEv.cardsFromEvents
  ) {
    resolvedStats.cards = parsedEv.cardsFromEvents;
  }

  const fetchedAt = new Date().toISOString();
  const homeCrestRec = upsertTeamCrest({
    teamId: f?.teams?.home?.id ?? null,
    teamName: homeTeam,
    provider: 'api-football',
    apiCrestUrl: f?.teams?.home?.logo || null,
    fetchedAt,
  });
  const awayCrestRec = upsertTeamCrest({
    teamId: f?.teams?.away?.id ?? null,
    teamName: awayTeam,
    provider: 'api-football',
    apiCrestUrl: f?.teams?.away?.logo || null,
    fetchedAt,
  });

  return {
    provider: 'api-football',
    data_source: 'api-football',
    fetched_at: fetchedAt,
    providerFixtureId: f?.fixture?.id ?? null,
    matchId,
    date: dateIso,
    kickoffUtc: f?.fixture?.date || null,
    competition: String(f?.league?.name || 'Global Football').trim(),
    country: String(f?.league?.country || '').trim(),
    homeTeam,
    awayTeam,
    homeTeamId: f?.teams?.home?.id ?? null,
    awayTeamId: f?.teams?.away?.id ?? null,
    homeCrestUrl: homeCrestRec?.crest_url ?? null,
    awayCrestUrl: awayCrestRec?.crest_url ?? null,
    status,
    elapsedMinute,
    homeScore,
    awayScore,
    htScore,
    stats: resolvedStats,
    events,
    goalMinutes: parsedEv.goalMinutes,
  };
}

async function fetchFromApiFootball() {
  const apiKey = process.env.API_FOOTBALL_KEY?.trim();
  if (!apiKey) return null;
  if (Date.now() < trackerState.providerCooldownUntil.apiFootball) return null;

  const headers = { 'x-apisports-key': apiKey };
  const liveData = await fetchJsonStrict(
    'https://v3.football.api-sports.io/fixtures?live=all',
    headers,
  );
  const liveFixtures = Array.isArray(liveData?.response) ? liveData.response : [];

  const activeCanonicalIds = new Set();
  const normalizedList = [];
  const statTargets = [];

  for (const f of liveFixtures) {
    const norm = normalizeApiFootballFixture(f);
    if (!norm) continue;
    activeCanonicalIds.add(norm.matchId);
    if (norm.providerFixtureId) {
      trackerState.trackedApiFootballIds.set(norm.matchId, norm.providerFixtureId);
    }
    normalizedList.push({ raw: f, norm });

    // Fetch detailed stats every ~90s per match (or first time seen) to protect quotas
    const lastStatFetch = trackerState.statsFetchedAt.get(norm.matchId) || 0;
    if (
      norm.providerFixtureId &&
      statTargets.length < MAX_DETAILED_STATS_PER_TICK &&
      Date.now() - lastStatFetch >= 85 * 1000
    ) {
      statTargets.push({ raw: f, norm });
    }
  }

  // Batch detailed statistics calls
  for (let i = 0; i < statTargets.length; i += STATS_BATCH_SIZE) {
    const batch = statTargets.slice(i, i + STATS_BATCH_SIZE);
    await Promise.all(
      batch.map(async ({ raw, norm }) => {
        try {
          const statRes = await fetchJsonStrict(
            `https://v3.football.api-sports.io/fixtures/statistics?fixture=${encodeURIComponent(String(norm.providerFixtureId))}`,
            headers,
          );
          norm.stats = parseApiFootballStatistics(
            statRes?.response,
            raw?.teams?.home?.id,
            raw?.teams?.away?.id,
          );
          trackerState.statsFetchedAt.set(norm.matchId, Date.now());
        } catch (err) {
          applyProviderBackoff('apiFootball', err);
        }
      }),
    );
  }

  // Detect any tracked matches that just dropped out of live=all (likely transitioned to FT)
  const finishedIdsToFetch = [];
  for (const [matchId, fixtureId] of trackerState.trackedApiFootballIds.entries()) {
    if (!activeCanonicalIds.has(matchId) && fixtureId) {
      finishedIdsToFetch.push({ matchId, fixtureId });
    }
  }

  if (finishedIdsToFetch.length > 0) {
    const idChunk = finishedIdsToFetch.slice(0, 20);
    const idsParam = idChunk.map((item) => item.fixtureId).join('-');
    try {
      const finishedData = await fetchJsonStrict(
        `https://v3.football.api-sports.io/fixtures?ids=${encodeURIComponent(idsParam)}`,
        headers,
      );
      const finishedFixtures = Array.isArray(finishedData?.response) ? finishedData.response : [];
      for (const ff of finishedFixtures) {
        let finalStats = null;
        if (ff?.fixture?.id) {
          try {
            const statRes = await fetchJsonStrict(
              `https://v3.football.api-sports.io/fixtures/statistics?fixture=${encodeURIComponent(String(ff.fixture.id))}`,
              headers,
            );
            finalStats = parseApiFootballStatistics(
              statRes?.response,
              ff?.teams?.home?.id,
              ff?.teams?.away?.id,
            );
          } catch {
            finalStats = null;
          }
        }
        const normFinished = normalizeApiFootballFixture(ff, finalStats);
        if (normFinished) {
          normalizedList.push({ raw: ff, norm: normFinished });
          if (FINISHED_STATUSES.has(normFinished.status)) {
            trackerState.trackedApiFootballIds.delete(normFinished.matchId);
          }
        }
      }
    } catch (err) {
      applyProviderBackoff('apiFootball', err);
    }
  }

  return {
    provider: 'api-football',
    matches: normalizedList.map((item) => item.norm),
  };
}

function normalizeFootballDataMatch(m) {
  const homeTeam = String(m?.homeTeam?.shortName || m?.homeTeam?.name || '').trim();
  const awayTeam = String(m?.awayTeam?.shortName || m?.awayTeam?.name || '').trim();
  if (!homeTeam || !awayTeam) return null;

  const dateIso = toIsoDate(m?.utcDate || new Date().toISOString());
  const matchId = buildCanonicalMatchId({ date: dateIso, homeTeam, awayTeam });
  const rawStatus = String(m?.status || '').toUpperCase();
  const status =
    rawStatus === 'IN_PLAY' || rawStatus === 'LIVE'
      ? 'LIVE'
      : rawStatus === 'PAUSED'
        ? 'HT'
        : rawStatus === 'FINISHED'
          ? 'FT'
          : normalizeStatusCode(rawStatus);

  const ftHome = m?.score?.fullTime?.home;
  const ftAway = m?.score?.fullTime?.away;
  const htHome = m?.score?.halfTime?.home;
  const htAway = m?.score?.halfTime?.away;

  const homeScore = Number.isInteger(ftHome) ? ftHome : Number.isInteger(htHome) ? htHome : null;
  const awayScore = Number.isInteger(ftAway) ? ftAway : Number.isInteger(htAway) ? htAway : null;
  const htScore =
    Number.isInteger(htHome) && Number.isInteger(htAway) ? `${htHome}-${htAway}` : null;

  let elapsedMinute = Number.isInteger(m?.minute) ? m.minute : null;
  if (elapsedMinute === null && LIVE_STATUSES.has(status) && m?.utcDate) {
    const diffMin = Math.floor((Date.now() - Date.parse(m.utcDate)) / 60000);
    if (diffMin >= 0 && diffMin <= 130) {
      elapsedMinute = status === 'HT' ? 45 : Math.min(90, Math.max(1, diffMin));
    }
  }

  const fetchedAt = new Date().toISOString();
  const homeCrestRec = upsertTeamCrest({
    teamId: m?.homeTeam?.id ?? null,
    teamName: m?.homeTeam?.name || homeTeam,
    provider: 'football-data.org',
    apiCrestUrl: m?.homeTeam?.crest || null,
    fetchedAt,
  });
  const awayCrestRec = upsertTeamCrest({
    teamId: m?.awayTeam?.id ?? null,
    teamName: m?.awayTeam?.name || awayTeam,
    provider: 'football-data.org',
    apiCrestUrl: m?.awayTeam?.crest || null,
    fetchedAt,
  });

  return {
    provider: 'football-data.org',
    data_source: 'football-data.org',
    fetched_at: fetchedAt,
    providerFixtureId: m?.id ?? null,
    matchId,
    date: dateIso,
    kickoffUtc: m?.utcDate || null,
    competition: String(m?.competition?.name || 'Global Football').trim(),
    country: String(m?.area?.name || '').trim(),
    homeTeam,
    awayTeam,
    homeTeamId: m?.homeTeam?.id ?? null,
    awayTeamId: m?.awayTeam?.id ?? null,
    homeCrestUrl: homeCrestRec?.crest_url ?? null,
    awayCrestUrl: awayCrestRec?.crest_url ?? null,
    status,
    elapsedMinute,
    homeScore,
    awayScore,
    htScore,
    stats: {
      possession: { home: null, away: null },
      shots: { home: null, away: null },
      shotsOnTarget: { home: null, away: null },
      corners: { home: null, away: null },
      cards: { home: null, away: null },
      xg: { home: null, away: null },
    },
    events: [],
    goalMinutes: [],
  };
}

const FOOTBALL_DATA_FINISHED_CACHE_MS = 5 * 60 * 1000;

async function fetchFromFootballData() {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (!apiKey) return null;
  if (
    Date.now() < trackerState.providerCooldownUntil.footballData ||
    isProviderCoolingDown('football-data.org')
  ) {
    return null;
  }

  const headers = { 'X-Auth-Token': apiKey };
  const today = formatZambiaDate();

  await paceProviderCall('fapi:api.football-data.org', 2200);
  const liveRes = await fetchJsonStrict(
    'https://api.football-data.org/v4/matches?status=IN_PLAY,PAUSED,LIVE',
    headers,
  );

  // Reuse FINISHED matches for 5 minutes to avoid doubling football-data.org free-tier usage
  let finishedMatches = trackerState.footballDataFinishedCache.matches;
  const finishedCacheStale =
    trackerState.footballDataFinishedCache.date !== today ||
    Date.now() - trackerState.footballDataFinishedCache.fetchedAt >= FOOTBALL_DATA_FINISHED_CACHE_MS;

  if (finishedCacheStale && !isProviderCoolingDown('football-data.org')) {
    await paceProviderCall('fapi:api.football-data.org', 2200);
    try {
      const finishedTodayRes = await fetchJsonStrict(
        `https://api.football-data.org/v4/matches?status=FINISHED&dateFrom=${today}&dateTo=${today}`,
        headers,
      );
      finishedMatches = Array.isArray(finishedTodayRes?.matches) ? finishedTodayRes.matches : [];
      trackerState.footballDataFinishedCache = {
        date: today,
        fetchedAt: Date.now(),
        matches: finishedMatches,
      };
    } catch (err) {
      if (Number(err?.status || 0) === 429) {
        applyProviderBackoff('footballData', err);
      }
    }
  }

  const combined = [
    ...(Array.isArray(liveRes?.matches) ? liveRes.matches : []),
    ...(Array.isArray(finishedMatches) ? finishedMatches : []),
  ];

  const byId = new Map();
  for (const m of combined) {
    const norm = normalizeFootballDataMatch(m);
    if (!norm) continue;
    byId.set(norm.matchId, norm);
  }

  return {
    provider: 'football-data.org',
    matches: Array.from(byId.values()),
  };
}

async function fetchFromWebFallback() {
  if (Date.now() < trackerState.providerCooldownUntil.webFallback) {
    return null;
  }
  trackerState.providerCooldownUntil.webFallback = Date.now() + 3 * 60 * 1000;

  const res = await searchWeb({
    query: 'live football scores today in play premier league champions league la liga',
    mode: 'football',
    focus: 'live_scores',
    maxResults: 5,
  });

  const sources = Array.isArray(res?.sources) ? res.sources : [];
  const today = formatZambiaDate();
  const extracted = [];
  const scoreRegex =
    /\b([A-Z][A-Za-z.'&-]{2,20}(?:\s+[A-Z][A-Za-z.'&-]{1,15}){0,2})\s+(\d{1,2})\s*[-–:]\s*(\d{1,2})\s+([A-Z][A-Za-z.'&-]{2,20}(?:\s+[A-Z][A-Za-z.'&-]{1,15}){0,2})(?:\s*\(?(\d{1,3})'|HT|FT)?/g;

  for (const src of sources) {
    const txt = `${src.title || ''} ${src.snippet || ''}`;
    let m;
    scoreRegex.lastIndex = 0;
    while ((m = scoreRegex.exec(txt)) !== null) {
      const homeTeam = m[1].trim();
      const homeScore = Number.parseInt(m[2], 10);
      const awayScore = Number.parseInt(m[3], 10);
      const awayTeam = m[4].trim();
      if (homeScore > 12 || awayScore > 12) continue;

      const tail = m[0].slice(-6).toUpperCase();
      const minute = m[5] ? Number.parseInt(m[5], 10) : null;
      let status = 'FT';
      if (minute !== null && minute > 0 && minute <= 125) {
        status = minute <= 45 ? '1H' : '2H';
      } else if (tail.includes('HT')) {
        status = 'HT';
      } else if (/\blive\b|\bnow\b/i.test(txt)) {
        status = 'LIVE';
      }

      extracted.push({
        provider: 'web-live-fallback',
        matchId: buildCanonicalMatchId({ date: today, homeTeam, awayTeam }),
        date: today,
        competition: 'Live Football Slate',
        country: '',
        homeTeam,
        awayTeam,
        status,
        elapsedMinute: minute,
        homeScore,
        awayScore,
        htScore: null,
        stats: {
          possession: { home: null, away: null },
          shots: { home: null, away: null },
          shotsOnTarget: { home: null, away: null },
          corners: { home: null, away: null },
          cards: { home: null, away: null },
          xg: { home: null, away: null },
        },
        events: [],
        goalMinutes: [],
      });
    }
  }

  return {
    provider: 'web-live-fallback',
    matches: extracted.slice(0, 20),
  };
}

function persistTrackedMatch(snapshot) {
  const nowIso = new Date().toISOString();
  const s = snapshot.stats || {};

  upsertLiveMatchState({
    match_id: snapshot.matchId,
    date: snapshot.date,
    competition: snapshot.competition,
    country: snapshot.country,
    home_team: snapshot.homeTeam,
    away_team: snapshot.awayTeam,
    status: snapshot.status,
    elapsed_minute: snapshot.elapsedMinute,
    home_score: snapshot.homeScore,
    away_score: snapshot.awayScore,
    ht_score: snapshot.htScore,
    stats: s,
    events: snapshot.events || [],
    kickoff_utc: snapshot.kickoffUtc || null,
    resolution_provider: snapshot.provider || null,
    home_team_id: snapshot.homeTeamId ?? null,
    away_team_id: snapshot.awayTeamId ?? null,
    home_crest_url: snapshot.homeCrestUrl ?? null,
    away_crest_url: snapshot.awayCrestUrl ?? null,
    data_source: snapshot.data_source || snapshot.provider || '',
    fetched_at: snapshot.fetched_at || nowIso,
    last_updated: nowIso,
  });

  const isTerminalFinished =
    FINISHED_STATUSES.has(snapshot.status) &&
    Number.isInteger(snapshot.homeScore) &&
    Number.isInteger(snapshot.awayScore);

  const savedHistory = upsertMatchRecord({
    match_id: snapshot.matchId,
    date: snapshot.date,
    competition: snapshot.competition,
    home_team: snapshot.homeTeam,
    away_team: snapshot.awayTeam,
    home_score: snapshot.homeScore,
    away_score: snapshot.awayScore,
    ht_score: snapshot.htScore,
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
    goal_minutes_json: JSON.stringify(snapshot.goalMinutes || []),
    events_json: JSON.stringify(snapshot.events || []),
    raw_summary: `${snapshot.homeTeam} ${snapshot.homeScore ?? '?'}-${snapshot.awayScore ?? '?'} ${snapshot.awayTeam} [${snapshot.status}${snapshot.elapsedMinute ? ` ${snapshot.elapsedMinute}'` : ''}] (${snapshot.competition})`,
    is_final_locked: isTerminalFinished ? 1 : 0,
    final_status: isTerminalFinished ? snapshot.status : '',
    verification_source: isTerminalFinished ? `live-tracker:${snapshot.provider || 'sports-api'}` : '',
    home_team_id: snapshot.homeTeamId ?? null,
    away_team_id: snapshot.awayTeamId ?? null,
    home_crest_url: snapshot.homeCrestUrl ?? null,
    away_crest_url: snapshot.awayCrestUrl ?? null,
    data_source: snapshot.data_source || snapshot.provider || '',
    fetched_at: snapshot.fetched_at || nowIso,
    isAuthoritativeApi: isTerminalFinished,
  });

  let settledCount = 0;
  if (isTerminalFinished && savedHistory) {
    settledCount = settlePendingPredictionsForMatch(savedHistory);
    if (settledCount > 0) {
      upsertLiveMatchState({
        match_id: snapshot.matchId,
        date: snapshot.date,
        competition: snapshot.competition,
        home_team: snapshot.homeTeam,
        away_team: snapshot.awayTeam,
        status: snapshot.status,
        settled_count: settledCount,
        resolution_tier: 'live-tracker',
        resolution_provider: snapshot.provider || 'live-tracker',
        next_retry_at: null,
        last_updated: nowIso,
      });
    }
  }

  return settledCount;
}

export function computeLiveMomentum(match) {
  const s = match?.stats || {};
  const possH = s.possession?.home ?? 50;
  const possA = s.possession?.away ?? 50;
  const shotsH = s.shots?.home ?? 0;
  const shotsA = s.shots?.away ?? 0;
  const sotH = s.shotsOnTarget?.home ?? 0;
  const sotA = s.shotsOnTarget?.away ?? 0;
  const cornersH = s.corners?.home ?? 0;
  const cornersA = s.corners?.away ?? 0;
  const cardsH = s.cards?.home ?? 0;
  const cardsA = s.cards?.away ?? 0;

  const rawHome = possH * 0.35 + shotsH * 3 + sotH * 6 + cornersH * 2.5 - cardsH * 1.5;
  const rawAway = possA * 0.35 + shotsA * 3 + sotA * 6 + cornersA * 2.5 - cardsA * 1.5;
  const total = Math.max(1, rawHome + rawAway);
  const homePressurePct = Math.round((rawHome / total) * 100);
  const awayPressurePct = 100 - homePressurePct;

  let dominantSide = 'balanced';
  if (homePressurePct >= 58) dominantSide = 'home';
  else if (awayPressurePct >= 58) dominantSide = 'away';

  const redCards = (match?.events || []).filter((e) => e.type === 'red_card');

  return {
    homePressurePct,
    awayPressurePct,
    dominantSide,
    totalGoals: (match?.score?.home ?? 0) + (match?.score?.away ?? 0),
    totalCorners: cornersH + cornersA,
    totalCards: cardsH + cardsA,
    redCardCount: redCards.length,
    latestEvent:
      Array.isArray(match?.events) && match.events.length > 0
        ? match.events[match.events.length - 1]
        : null,
  };
}

export async function runLiveTrackerTick({ force = false } = {}) {
  if (trackerState.isPolling) {
    return {
      skipped: true,
      activeLiveCount: trackerState.activeLiveCount,
      provider: trackerState.lastProvider,
    };
  }

  trackerState.isPolling = true;
  trackerState.lastPollAt = new Date().toISOString();

  try {
    let feedResult = null;
    const errors = [];

    if (process.env.API_FOOTBALL_KEY?.trim()) {
      try {
        feedResult = await fetchFromApiFootball();
      } catch (err) {
        applyProviderBackoff('apiFootball', err);
        errors.push(`api-football: ${err?.message || err}`);
      }
    }

    if (!feedResult && process.env.FOOTBALL_DATA_API_KEY?.trim()) {
      try {
        feedResult = await fetchFromFootballData();
      } catch (err) {
        applyProviderBackoff('footballData', err);
        errors.push(`football-data: ${err?.message || err}`);
      }
    }

    if (!feedResult && (force || !process.env.API_FOOTBALL_KEY?.trim() && !process.env.FOOTBALL_DATA_API_KEY?.trim())) {
      try {
        feedResult = await fetchFromWebFallback();
      } catch (err) {
        errors.push(`web-fallback: ${err?.message || err}`);
      }
    }

    let settledThisTick = 0;
    const matches = Array.isArray(feedResult?.matches) ? feedResult.matches : [];
    const seenIdsThisTick = new Set();

    for (const snap of matches) {
      seenIdsThisTick.add(snap.matchId);
      settledThisTick += persistTrackedMatch(snap);
      if (LIVE_STATUSES.has(snap.status)) {
        trackerState.trackedLiveMeta.set(snap.matchId, {
          matchId: snap.matchId,
          homeTeam: snap.homeTeam,
          awayTeam: snap.awayTeam,
          date: snap.date,
          competition: snap.competition,
          kickoffUtc: snap.kickoffUtc || null,
          providerFixtureId: snap.providerFixtureId || null,
        });
        scheduleStreamResolution(snap);
      } else if (FINISHED_STATUSES.has(snap.status)) {
        trackerState.trackedLiveMeta.delete(snap.matchId);
      }
    }

    // Any previously live match that dropped out of the feed without emitting FT:
    // hand off immediately to the unified finalOutcomeEngine so zero matches drop silently.
    const disappearedLive = [];
    for (const [mId, meta] of trackerState.trackedLiveMeta.entries()) {
      if (!seenIdsThisTick.has(mId)) {
        disappearedLive.push(meta);
        trackerState.trackedLiveMeta.delete(mId);
      }
    }
    for (const meta of disappearedLive.slice(0, 6)) {
      resolveFinalOutcome({
        matchId: meta.matchId,
        homeTeam: meta.homeTeam,
        awayTeam: meta.awayTeam,
        date: meta.date,
        competition: meta.competition,
        kickoffUtc: meta.kickoffUtc,
        providerFixtureId: meta.providerFixtureId,
      })
        .then((res) => {
          if (res?.resolved && res?.settledCount > 0) {
            trackerState.settledTotal += res.settledCount;
            trackerState.sweeperResolvedTotal += 1;
          }
        })
        .catch(() => {});
    }

    const activeCount = matches.filter((m) => LIVE_STATUSES.has(m.status)).length;
    trackerState.activeLiveCount = activeCount;
    trackerState.settledTotal += settledThisTick;
    trackerState.lastProvider = feedResult?.provider || trackerState.lastProvider;
    trackerState.lastSuccessAt = new Date().toISOString();
    trackerState.lastError = errors.length > 0 ? errors.join(' | ') : null;
    trackerState.consecutiveErrors = 0;
    trackerState.nextPollMs =
      activeCount > 0 ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS;

    const currentMatches = listLiveMatchesState({ includeFinishedMinutes: 120 }).map((m) =>
      enrichLiveMatchSnapshot(m, { scheduleStreams: false }),
    );

    broadcastLiveSnapshot({
      type: 'live_update',
      updatedAt: trackerState.lastSuccessAt,
      liveCount: currentMatches.filter((m) => m.isLive).length,
      matches: currentMatches,
    });

    if (activeCount > 0) {
      const sampleMatch = matches.find((m) => LIVE_STATUSES.has(m.status));
      const sampleLabel = sampleMatch
        ? `${sampleMatch.homeTeam} ${sampleMatch.homeScore ?? 0}-${sampleMatch.awayScore ?? 0} ${sampleMatch.awayTeam}`
        : `${activeCount} matches`;
      logger.live(
        `${activeCount} live`,
        `provider=${trackerState.lastProvider}`,
        { sample: sampleLabel, tracked: matches.length, nextPollSec: Math.round(trackerState.nextPollMs / 1000) },
      );
    }
    if (settledThisTick > 0) {
      logger.memory('SETTLE', settledThisTick, 'Auto-settled predictions from completed live fixtures');
    }

    return {
      skipped: false,
      provider: trackerState.lastProvider,
      activeLiveCount: activeCount,
      trackedInTick: matches.length,
      settledThisTick,
      nextPollMs: trackerState.nextPollMs,
    };
  } catch (err) {
    trackerState.consecutiveErrors += 1;
    trackerState.lastError = err?.message || 'Live tracker error';
    trackerState.nextPollMs = Math.min(
      IDLE_POLL_INTERVAL_MS,
      ACTIVE_POLL_INTERVAL_MS * Math.pow(2, Math.min(trackerState.consecutiveErrors, 4)),
    );
    logger.warn('Live tracker poll warning', trackerState.lastError);
    return {
      skipped: false,
      error: trackerState.lastError,
      activeLiveCount: trackerState.activeLiveCount,
      nextPollMs: trackerState.nextPollMs,
    };
  } finally {
    trackerState.isPolling = false;
  }
}

export async function runSettlementSweeperTick({ force = false } = {}) {
  if (trackerState.isSweeping) {
    return { skipped: true };
  }
  trackerState.isSweeping = true;
  try {
    const summary = await sweepUnsettledOutcomes({ force, maxPerRun: 12 });
    if (summary.resolvedCount > 0 || summary.settledPredictionsCount > 0) {
      trackerState.sweeperResolvedTotal += summary.resolvedCount;
      trackerState.settledTotal += summary.settledPredictionsCount;

      const currentMatches = listLiveMatchesState({ includeFinishedMinutes: 120 }).map((m) =>
        enrichLiveMatchSnapshot(m, { scheduleStreams: false }),
      );
      broadcastLiveSnapshot({
        type: 'live_update',
        updatedAt: new Date().toISOString(),
        liveCount: currentMatches.filter((m) => m.isLive).length,
        matches: currentMatches,
      });
    }
    return summary;
  } catch (err) {
    logger.warn('Settlement sweeper tick warning', err?.message || err);
    return { skipped: false, error: err?.message || 'Sweeper error' };
  } finally {
    trackerState.isSweeping = false;
  }
}

function scheduleNextTick() {
  if (!trackerState.running) return;
  if (trackerState.timer) {
    clearTimeout(trackerState.timer);
  }
  trackerState.timer = setTimeout(async () => {
    await runLiveTrackerTick();
    scheduleNextTick();
  }, trackerState.nextPollMs);

  // Do not keep Node event loop pinned if shutting down
  if (typeof trackerState.timer?.unref === 'function') {
    trackerState.timer.unref();
  }
}

export function startLiveTracker() {
  if (trackerState.running) return getLiveTrackerStatus();
  trackerState.running = true;
  logger.success(
    'Background live match tracker & 3m settlement sweeper started (45s active / 10m idle + 3m sweeper)',
  );

  // Run first check shortly after startup without blocking Express listen
  const bootTimer = setTimeout(async () => {
    await runLiveTrackerTick();
    scheduleNextTick();
  }, 1500);
  if (typeof bootTimer?.unref === 'function') {
    bootTimer.unref();
  }

  // Initial background settlement sweep shortly after boot, then every 3 minutes
  trackerState.sweeperBootTimer = setTimeout(() => {
    void runSettlementSweeperTick({ force: false });
  }, 8000);
  if (typeof trackerState.sweeperBootTimer?.unref === 'function') {
    trackerState.sweeperBootTimer.unref();
  }

  if (trackerState.sweeperTimer) {
    clearInterval(trackerState.sweeperTimer);
  }
  trackerState.sweeperTimer = setInterval(() => {
    void runSettlementSweeperTick({ force: false });
  }, SWEEPER_INTERVAL_MS);
  if (typeof trackerState.sweeperTimer?.unref === 'function') {
    trackerState.sweeperTimer.unref();
  }

  return getLiveTrackerStatus();
}

export function stopLiveTracker() {
  trackerState.running = false;
  if (trackerState.timer) {
    clearTimeout(trackerState.timer);
    trackerState.timer = null;
  }
  if (trackerState.sweeperBootTimer) {
    clearTimeout(trackerState.sweeperBootTimer);
    trackerState.sweeperBootTimer = null;
  }
  if (trackerState.sweeperTimer) {
    clearInterval(trackerState.sweeperTimer);
    trackerState.sweeperTimer = null;
  }
  logger.info('Background live match tracker & settlement sweeper stopped');
}

export function getLiveTrackerStatus() {
  const resolverStats = getResultResolverStats();
  const outcomeStats = getFinalOutcomeEngineStats();
  const dueRetries = listPendingRetryMatches().length;
  return {
    running: trackerState.running,
    isPolling: trackerState.isPolling,
    pollIntervalMs: trackerState.nextPollMs,
    mode: trackerState.activeLiveCount > 0 ? 'active_45s' : 'idle_10m',
    activeLiveCount: trackerState.activeLiveCount,
    lastPollAt: trackerState.lastPollAt,
    lastSuccessAt: trackerState.lastSuccessAt,
    lastSuccessCat: trackerState.lastSuccessAt ? formatZambiaTimeCAT(trackerState.lastSuccessAt) : null,
    timezone: TIMEZONE,
    lastProvider: trackerState.lastProvider,
    lastError: trackerState.lastError,
    settledTotal: trackerState.settledTotal,
    sweeper: {
      intervalMs: SWEEPER_INTERVAL_MS,
      isSweeping: trackerState.isSweeping,
      sweeperResolvedTotal: trackerState.sweeperResolvedTotal,
      pendingRetryCount: dueRetries,
      ...resolverStats,
      ...outcomeStats,
    },
  };
}

function enrichLiveMatchSnapshot(match, { scheduleStreams = true } = {}) {
  if (!match) return null;
  const streams = getCachedStreamsForMatch(match);
  if (scheduleStreams && match.isLive) {
    scheduleStreamResolution(match);
  }
  const settledPredictions = findPredictionsForMatch({
    matchId: match.matchId,
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    date: match.date,
  });
  const isVoidState = ['PST', 'POST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED', 'POSTPONED_OR_VOID'].includes(
    String(match.status || '').toUpperCase(),
  );
  const isPendingOutcomeState =
    match.status === 'PENDING_OUTCOME' || match.status === 'PENDING_RESULT';
  const lastKnownStatus =
    match.elapsedMinute !== null
      ? `${match.elapsedMinute}' (${match.score?.home ?? 0}-${match.score?.away ?? 0})`
      : null;
  const outcomeReport =
    match.isFinished || isVoidState || isPendingOutcomeState
      ? buildOutcomeReport({
          homeTeam: match.homeTeam,
          awayTeam: match.awayTeam,
          homeScore: match.isFinished ? match.score?.home ?? 0 : null,
          awayScore: match.isFinished ? match.score?.away ?? 0 : null,
          htScore: match.score?.halftime || null,
          status: match.status,
          statusReason: match.statusReason || null,
          lastKnownStatus,
          date: match.date,
          competition: match.competition,
          kickoffUtc: match.kickoffUtc || null,
          settledPredictions,
        })
      : null;

  return {
    ...match,
    kickoffCat: match.kickoffUtc ? formatZambiaDateTimeCAT(match.kickoffUtc) : null,
    lastUpdatedCat: match.lastUpdated ? formatZambiaTimeCAT(match.lastUpdated) : null,
    momentum: computeLiveMomentum(match),
    streams: Array.isArray(streams) ? streams : [],
    settledPredictions,
    outcomeReport,
  };
}

export function getLiveMatches({ league = '', team = '', includeRecentFinished = true } = {}) {
  const rows = listLiveMatchesState({
    includeFinishedMinutes: includeRecentFinished ? 120 : 0,
    league,
    team,
  });

  return rows.map((m) => enrichLiveMatchSnapshot(m, { scheduleStreams: true }));
}

export function getLiveMatchDetail(matchId) {
  const match = getLiveMatchStateById(matchId);
  if (!match) return null;
  return enrichLiveMatchSnapshot(match, { scheduleStreams: true });
}

export function findLiveMatchContext({ homeTeam = '', awayTeam = '', query = '' } = {}) {
  const match = findLiveMatchForTeams({ homeTeam, awayTeam, query });
  if (!match) return null;
  return enrichLiveMatchSnapshot(match, { scheduleStreams: false });
}

export function formatLiveMatchForPrompt(liveMatch) {
  if (!liveMatch) return '';
  const s = liveMatch.stats || {};
  const minText =
    liveMatch.elapsedMinute !== null && liveMatch.elapsedMinute !== undefined
      ? `${liveMatch.elapsedMinute}'`
      : liveMatch.status;
  const stateLabel = liveMatch.isLive
    ? `CURRENTLY PLAYING LIVE (${liveMatch.status} · ${minText})`
    : `RECENTLY FINISHED (${liveMatch.status})`;

  const lines = [
    `<live_match_state>`,
    `Match: ${liveMatch.homeTeam} vs ${liveMatch.awayTeam} (${liveMatch.competition})`,
    `Status: ${stateLabel}${liveMatch.lastUpdated ? ` · Updated ${formatZambiaTimeCAT(liveMatch.lastUpdated)}` : ''}`,
    `Current Score: ${liveMatch.homeTeam} ${liveMatch.score.home} - ${liveMatch.score.away} ${liveMatch.awayTeam}` +
      (liveMatch.score.halftime ? ` (HT: ${liveMatch.score.halftime})` : ''),
  ];

  const statBits = [];
  if (s.possession?.home !== null && s.possession?.away !== null) {
    statBits.push(`Possession ${s.possession.home}%-${s.possession.away}%`);
  }
  if (s.shots?.home !== null && s.shots?.away !== null) {
    statBits.push(`Shots ${s.shots.home}-${s.shots.away}`);
  }
  if (s.shotsOnTarget?.home !== null && s.shotsOnTarget?.away !== null) {
    statBits.push(`Shots on Target ${s.shotsOnTarget.home}-${s.shotsOnTarget.away}`);
  }
  if (s.corners?.home !== null && s.corners?.away !== null) {
    statBits.push(`Corners ${s.corners.home}-${s.corners.away}`);
  }
  if (s.cards?.home !== null && s.cards?.away !== null) {
    statBits.push(`Cards ${s.cards.home}-${s.cards.away}`);
  }
  if (s.xg?.home !== null && s.xg?.away !== null) {
    statBits.push(`Live xG ${s.xg.home}-${s.xg.away}`);
  }
  if (statBits.length > 0) {
    lines.push(`Live In-Game Stats: ${statBits.join(' | ')}`);
  }

  if (liveMatch.momentum) {
    lines.push(
      `Momentum Pressure: ${liveMatch.homeTeam} ${liveMatch.momentum.homePressurePct}% vs ${liveMatch.awayTeam} ${liveMatch.momentum.awayPressurePct}% (Dominant: ${liveMatch.momentum.dominantSide})`,
    );
  }

  if (Array.isArray(liveMatch.events) && liveMatch.events.length > 0) {
    const timeline = liveMatch.events
      .map((ev) => {
        const min = ev.minute !== null ? `${ev.minute}'` : '';
        const icon =
          ev.type === 'goal' ? 'GOAL' : ev.type === 'red_card' ? 'RED CARD' : 'YELLOW';
        return `${min} ${icon} ${ev.team}${ev.player ? ` (${ev.player})` : ''}`.trim();
      })
      .join(' ; ');
    lines.push(`Match Events Timeline: ${timeline}`);
  }

  if (liveMatch.isLive) {
    lines.push(
      `CRITICAL IN-PLAY INSTRUCTION: This match is CURRENTLY IN PROGRESS. Do NOT describe it as an upcoming or unstarted fixture. Base your assessment on the live scoreline (${liveMatch.score.home}-${liveMatch.score.away} at ${minText}), remaining game time, live stats/momentum, and pre-match historical memory.`,
    );
  }
  lines.push(`</live_match_state>`);
  return lines.join('\n');
}
