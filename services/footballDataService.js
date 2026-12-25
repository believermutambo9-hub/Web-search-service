/**
 * Apex 90 Global Football Intelligence Data Service
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Supports:
 * 1. Football-Data.org v4 (FOOTBALL_DATA_API_KEY)
 * 2. API-Football / API-Sports v3 (API_FOOTBALL_KEY) — covers global & lower divisions
 * 3. Graceful fallback to multi-engine webSearchService when API keys are unset or
 *    a competition falls outside free-tier API coverage.
 *
 * Tiered Caching:
 * - Live scores & fixtures: 2 minutes
 * - Injury & lineup news: 30 minutes (via webSearchService)
 * - Standings, form & H2H: 6 hours
 */

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { CACHE_TTLS, InMemoryTTLCache } from './cacheStore.js';
import { logger } from './logger.js';
import {
  clearProviderCooldown,
  getProviderCooldownInfo,
  getProviderLookupCache,
  getProviderLookupCacheStats,
  ingestHistoricalMatches,
  ingestStructuredMatchContext,
  isProviderCoolingDown,
  listProviderCooldowns,
  normalizeFixtureLookupKey,
  recordProviderCooldown,
  resolveCanonicalTeamDisplayName,
  setProviderLookupCache,
  teamsMatch,
  upsertTeamCrest,
} from './memoryService.js';
import { paceProviderCall } from './providerPacer.js';
import {
  getVerifiedArticle,
  runMultiMarketMatchSearch,
  searchWeb,
} from './webSearchService.js';
import {
  TIMEZONE,
  addZambiaDays,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
} from './zambiaTime.js';

const API_TIMEOUT_MS = 8000;

const fixturesCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.LIVE_SCORES,
  maxEntries: 200,
});
const standingsH2HCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.STANDINGS_H2H,
  maxEntries: 250,
});
const footballDataHttpCache = new InMemoryTTLCache({
  defaultTtlMs: 15 * 60 * 1000,
  maxEntries: 200,
});
const footballDataInFlight = new Map();
const FOOTBALL_DATA_WINDOW_MS = 60 * 1000;
const FOOTBALL_DATA_MAX_REQ_PER_WINDOW = 6; // Headroom below free-tier 10 req/min limit (shared with live tracker)
const footballDataReqTimestamps = [];

function resolveFootballDataCacheTtl(urlStr) {
  const lower = String(urlStr || '').toLowerCase();
  if (lower.includes('/head2head')) return 6 * 60 * 60 * 1000;
  if (lower.includes('/standings')) return 30 * 60 * 1000;
  if (lower.includes('/matches') && lower.includes('status=finished')) return 30 * 60 * 1000;
  if (lower.includes('/v4/competitions/pl') && !lower.includes('/matches')) return 15 * 60 * 1000;
  if (lower.includes('/matches')) return 5 * 60 * 1000;
  return 10 * 60 * 1000;
}

function getFootballDataWindowRetryMs() {
  const cutoff = Date.now() - FOOTBALL_DATA_WINDOW_MS;
  while (footballDataReqTimestamps.length > 0 && footballDataReqTimestamps[0] <= cutoff) {
    footballDataReqTimestamps.shift();
  }
  if (footballDataReqTimestamps.length >= FOOTBALL_DATA_MAX_REQ_PER_WINDOW) {
    return Math.max(5000, footballDataReqTimestamps[0] + FOOTBALL_DATA_WINDOW_MS - Date.now() + 1000);
  }
  return 0;
}

const FOOTBALL_DATA_COMPETITIONS = {
  'premier league': 'PL',
  epl: 'PL',
  pl: 'PL',
  'la liga': 'PD',
  laliga: 'PD',
  pd: 'PD',
  'serie a': 'SA',
  sa: 'SA',
  bundesliga: 'BL1',
  bl1: 'BL1',
  'ligue 1': 'FL1',
  fl1: 'FL1',
  'champions league': 'CL',
  ucl: 'CL',
  cl: 'CL',
  championship: 'ELC',
  elc: 'ELC',
  eredivisie: 'DED',
  'primeira liga': 'PPL',
  brasileirao: 'BSA',
  'world cup': 'WC',
  euros: 'EC',
};

const API_FOOTBALL_LEAGUES = {
  'premier league': 39,
  epl: 39,
  pl: 39,
  championship: 40,
  'league one': 41,
  'league two': 42,
  'la liga': 140,
  laliga: 140,
  'serie a': 135,
  'serie b': 136,
  bundesliga: 78,
  '2. bundesliga': 79,
  'ligue 1': 61,
  'champions league': 2,
  ucl: 2,
  'europa league': 3,
  uel: 3,
  'conference league': 848,
  'caf champions league': 12,
  caf: 12,
  afcon: 6,
  'k league': 292,
  'k league 1': 292,
  'k league 2': 293,
  brasileirao: 71,
  'brasileirao serie b': 72,
  'copa libertadores': 13,
  'liga profesional': 128,
  mls: 253,
  'j1 league': 98,
  'saudi pro league': 307,
  eredivisie: 88,
  'primeira liga': 94,
};

const VALID_FOOTBALL_DATA_STATUSES = new Set([
  'SCHEDULED',
  'TIMED',
  'IN_PLAY',
  'PAUSED',
  'FINISHED',
  'SUSPENDED',
  'POSTPONED',
  'CANCELLED',
  'AWARDED',
]);

const DEFAULT_FOOTBALL_DATA_DISCOVERY_CODES = ['PL', 'PD', 'SA', 'BL1', 'FL1', 'CL', 'ELC', 'DED', 'PPL', 'BSA'];

function sanitizeApiToken(raw, envName = 'API_KEY') {
  if (typeof raw !== 'string') {
    return { valid: false, token: '', reason: `${envName} is missing` };
  }
  const trimmed = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!trimmed) {
    return { valid: false, token: '', reason: `${envName} is empty` };
  }
  if (/[\s\r\n\t\x00-\x1f\x7f]/.test(trimmed)) {
    return { valid: false, token: '', reason: `${envName} contains invalid whitespace or control characters` };
  }
  if (/^(?:MY|YOUR|REPLACE|PLACEHOLDER|CHANGEME|NULL|UNDEFINED)/i.test(trimmed)) {
    return { valid: false, token: '', reason: `${envName} contains an unconfigured placeholder value` };
  }
  if (trimmed.length < 8) {
    return { valid: false, token: '', reason: `${envName} appears malformed (too short)` };
  }
  return { valid: true, token: trimmed, reason: null };
}

function isValidIsoDateString(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const parsed = Date.parse(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === raw;
}

function validateFootballDataStatusParam(rawStatus) {
  if (typeof rawStatus !== 'string' || !rawStatus.trim()) return null;
  const tokens = rawStatus
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => VALID_FOOTBALL_DATA_STATUSES.has(s));
  return tokens.length > 0 ? [...new Set(tokens)].join(',') : null;
}

function buildFootballDataUrl(pathname, params = {}) {
  const cleanPath = String(pathname || '').startsWith('/') ? String(pathname) : `/${String(pathname || '')}`;
  const url = new URL(`https://api.football-data.org${cleanPath}`);

  if (params.dateFrom || params.dateTo) {
    const df = isValidIsoDateString(params.dateFrom) ? params.dateFrom : null;
    const dt = isValidIsoDateString(params.dateTo) ? params.dateTo : null;
    if (df && dt) {
      if (df <= dt) {
        url.searchParams.set('dateFrom', df);
        url.searchParams.set('dateTo', dt);
      } else {
        url.searchParams.set('dateFrom', dt);
        url.searchParams.set('dateTo', df);
      }
    } else if (df) {
      url.searchParams.set('dateFrom', df);
      url.searchParams.set('dateTo', df);
    } else if (dt) {
      url.searchParams.set('dateFrom', dt);
      url.searchParams.set('dateTo', dt);
    }
  }

  if (params.status) {
    const validStatus = validateFootballDataStatusParam(params.status);
    if (validStatus) {
      url.searchParams.set('status', validStatus);
    }
  }

  if (params.limit !== undefined && params.limit !== null && params.limit !== '') {
    const n = Number.parseInt(String(params.limit), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 100) {
      url.searchParams.set('limit', String(n));
    }
  }

  return url.toString();
}

function resolveFootballDataCode(league) {
  if (!league || typeof league !== 'string') return null;
  const cleaned = league.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!cleaned || cleaned === 'unspecified competition' || cleaned === 'unknown') return null;
  if (FOOTBALL_DATA_COMPETITIONS[cleaned]) return FOOTBALL_DATA_COMPETITIONS[cleaned];
  if (cleaned.includes('english premier') || cleaned.includes('england premier')) return 'PL';
  if (cleaned.includes('spanish la liga') || cleaned.includes('primera division')) return 'PD';
  if (cleaned.includes('italian serie a')) return 'SA';
  if (cleaned.includes('german bundesliga') || cleaned.includes('bundesliga 1')) return 'BL1';
  if (cleaned.includes('french ligue 1')) return 'FL1';
  if (cleaned.includes('uefa champions')) return 'CL';
  if (cleaned.includes('efl championship') || cleaned.includes('english championship')) return 'ELC';
  if (cleaned.includes('dutch eredivisie')) return 'DED';
  if (cleaned.includes('portuguese primeira') || cleaned.includes('liga portugal')) return 'PPL';
  if (cleaned.includes('brazil') && cleaned.includes('serie a')) return 'BSA';

  const multiWordKeys = Object.keys(FOOTBALL_DATA_COMPETITIONS)
    .filter((k) => k.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const name of multiWordKeys) {
    if (cleaned.includes(name)) return FOOTBALL_DATA_COMPETITIONS[name];
  }

  const upper = league.trim().toUpperCase();
  if (/^[A-Z0-9]{2,4}$/.test(upper) && Object.values(FOOTBALL_DATA_COMPETITIONS).includes(upper)) {
    return upper;
  }
  return null;
}

function resolveApiFootballLeagueId(league) {
  if (!league || typeof league !== 'string') return null;
  const key = league.trim().toLowerCase();
  if (API_FOOTBALL_LEAGUES[key]) return API_FOOTBALL_LEAGUES[key];
  for (const [name, id] of Object.entries(API_FOOTBALL_LEAGUES)) {
    if (key.includes(name)) return id;
  }
  return null;
}

function getTodayIsoDate() {
  return formatZambiaDate();
}

function getCurrentFootballSeasonYear() {
  const now = new Date();
  const month = now.getUTCMonth() + 1;
  const year = now.getUTCFullYear();
  return month >= 7 ? year : year - 1;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = API_TIMEOUT_MS) {
  let hostKey = 'external';
  try {
    hostKey = new URL(url).hostname || 'external';
  } catch {
    hostKey = 'external';
  }
  const isFootballData = hostKey === 'api.football-data.org';

  if (isFootballData) {
    const cached = footballDataHttpCache.get(url);
    if (cached !== null && cached !== undefined) {
      return cached;
    }
    if (footballDataInFlight.has(url)) {
      return footballDataInFlight.get(url);
    }
    const waitMs = getFootballDataWindowRetryMs();
    if (waitMs > 0) {
      const budgetErr = new Error(
        `football-data.org local budget guard active (free tier 10 req/min); failing over for ${Math.ceil(waitMs / 1000)}s`,
      );
      budgetErr.httpStatus = 429;
      budgetErr.isLocalBudgetGuard = true;
      budgetErr.retryAfterMs = waitMs;
      throw budgetErr;
    }
  }

  const runRequest = async () => {
    const minSpacingMs = isFootballData ? 2200 : 180;
    await paceProviderCall(`fapi:${hostKey}`, minSpacingMs);

    if (isFootballData) {
      footballDataReqTimestamps.push(Date.now());
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
        err.httpStatus = res.status;
        const retryAfterHeader = Number(res.headers?.get?.('retry-after'));
        const waitMatch = body.match(/wait\s+(\d+)\s*seconds?/i);
        const retrySec = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader
          : waitMatch
            ? Number(waitMatch[1])
            : null;
        if (retrySec && Number.isFinite(retrySec) && retrySec > 0) {
          err.retryAfterMs = Math.min(300000, Math.max(15000, (retrySec + 3) * 1000));
        }
        throw err;
      }
      const json = await res.json();
      if (isFootballData) {
        footballDataHttpCache.set(url, json, resolveFootballDataCacheTtl(url));
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  };

  if (!isFootballData) {
    return runRequest();
  }

  const inFlightPromise = runRequest().finally(() => {
    footballDataInFlight.delete(url);
  });
  footballDataInFlight.set(url, inFlightPromise);
  return inFlightPromise;
}

/* -------------------------------------------------------------------------- */
/* Football-Data.org v4 Helpers                                               */
/* -------------------------------------------------------------------------- */

async function fetchFootballDataMatches({ date, league, team }) {
  const tokenCheck = sanitizeApiToken(process.env.FOOTBALL_DATA_API_KEY, 'FOOTBALL_DATA_API_KEY');
  if (!tokenCheck.valid) return null;

  const targetDate = isValidIsoDateString(date) ? date : getTodayIsoDate();
  const code = resolveFootballDataCode(league);
  const endpointUrl = buildFootballDataUrl(
    code ? `/v4/competitions/${encodeURIComponent(code)}/matches` : '/v4/matches',
    { dateFrom: targetDate, dateTo: targetDate },
  );

  const data = await fetchJsonWithTimeout(endpointUrl, { 'X-Auth-Token': tokenCheck.token });
  let matches = Array.isArray(data?.matches) ? data.matches : [];

  if (team && typeof team === 'string') {
    const needle = team.trim().toLowerCase();
    matches = matches.filter(
      (m) =>
        m.homeTeam?.name?.toLowerCase().includes(needle) ||
        m.homeTeam?.shortName?.toLowerCase().includes(needle) ||
        m.awayTeam?.name?.toLowerCase().includes(needle) ||
        m.awayTeam?.shortName?.toLowerCase().includes(needle),
    );
  }

  const fetchedAt = new Date().toISOString();
  return matches.slice(0, 25).map((m) => {
    const homeName = m.homeTeam?.shortName || m.homeTeam?.name || 'Home';
    const awayName = m.awayTeam?.shortName || m.awayTeam?.name || 'Away';
    const homeCrest = upsertTeamCrest({
      teamId: m.homeTeam?.id ?? null,
      teamName: m.homeTeam?.name || homeName,
      provider: 'football-data.org',
      apiCrestUrl: m.homeTeam?.crest || null,
      fetchedAt,
    });
    const awayCrest = upsertTeamCrest({
      teamId: m.awayTeam?.id ?? null,
      teamName: m.awayTeam?.name || awayName,
      provider: 'football-data.org',
      apiCrestUrl: m.awayTeam?.crest || null,
      fetchedAt,
    });
    return {
      id: m.id,
      competition: m.competition?.name || code || 'Football',
      utcDate: m.utcDate,
      status: m.status,
      matchday: m.matchday ?? null,
      homeTeam: homeName,
      awayTeam: awayName,
      homeTeamId: m.homeTeam?.id ?? null,
      awayTeamId: m.awayTeam?.id ?? null,
      homeCrestUrl: homeCrest?.crest_url ?? null,
      awayCrestUrl: awayCrest?.crest_url ?? null,
      crest_url: {
        home: homeCrest?.crest_url ?? null,
        away: awayCrest?.crest_url ?? null,
      },
      score:
        m.score?.fullTime?.home !== null && m.score?.fullTime?.home !== undefined
          ? `${m.score.fullTime.home} - ${m.score.fullTime.away}`
          : null,
      provider: 'football-data.org',
      data_source: 'football-data.org',
      fetched_at: fetchedAt,
    };
  });
}

function extractFootballDataCompletedRecords(finishedMatches = [], fallbackComp = 'Global Football') {
  const out = [];
  for (const m of finishedMatches) {
    const hg = m?.score?.fullTime?.home;
    const ag = m?.score?.fullTime?.away;
    const hName = m?.homeTeam?.name || m?.homeTeam?.shortName;
    const aName = m?.awayTeam?.name || m?.awayTeam?.shortName;
    if (!hName || !aName || typeof hg !== 'number' || typeof ag !== 'number') continue;
    const htH = m?.score?.halfTime?.home;
    const htA = m?.score?.halfTime?.away;
    out.push({
      match_id: m.id ? `fd_${m.id}` : undefined,
      date: m.utcDate || new Date().toISOString(),
      competition: m.competition?.name || fallbackComp,
      homeTeam: hName,
      awayTeam: aName,
      homeGoals: hg,
      awayGoals: ag,
      ht_score: typeof htH === 'number' && typeof htA === 'number' ? `${htH}-${htA}` : null,
      raw_summary: `${hName} ${hg}-${ag} ${aName} (${m.competition?.name || fallbackComp})`,
    });
  }
  return out;
}

async function fetchFootballDataTeamMatchesAndStandings({
  homeTeam,
  awayTeam,
  competition,
  date = '',
  timeoutMs = API_TIMEOUT_MS,
  strictErrors = false,
}) {
  const tokenCheck = sanitizeApiToken(process.env.FOOTBALL_DATA_API_KEY, 'FOOTBALL_DATA_API_KEY');
  if (!tokenCheck.valid) {
    if (strictErrors) {
      const err = new Error(tokenCheck.reason);
      err.code = 'INVALID_TOKEN';
      throw err;
    }
    return null;
  }
  const apiKey = tokenCheck.token;

  const canonHome = resolveCanonicalTeamDisplayName(homeTeam);
  const canonAway = resolveCanonicalTeamDisplayName(awayTeam);
  const rawDatePart = String(date || '').slice(0, 10);
  const targetDateCat = isValidIsoDateString(rawDatePart) ? rawDatePart : getTodayIsoDate();

  let code = resolveFootballDataCode(competition);
  let discoveredFixture = null;

  // Query Africa/Lusaka CAT date window (-1..+1 UTC days) to find fixture & competition code if missing
  if (!code || targetDateCat) {
    try {
      const dateFrom = addZambiaDays(targetDateCat, -1);
      const dateTo = addZambiaDays(targetDateCat, 1);
      const matchesEndpoint = buildFootballDataUrl('/v4/matches', { dateFrom, dateTo });
      const dayMatchesRes = await fetchJsonWithTimeout(
        matchesEndpoint,
        { 'X-Auth-Token': apiKey },
        timeoutMs,
      );
      const allDay = Array.isArray(dayMatchesRes?.matches) ? dayMatchesRes.matches : [];
      discoveredFixture =
        allDay.find((m) => {
          const hMatch = teamsMatch(m.homeTeam?.name, canonHome) || teamsMatch(m.homeTeam?.shortName, canonHome);
          const aMatch = teamsMatch(m.awayTeam?.name, canonAway) || teamsMatch(m.awayTeam?.shortName, canonAway);
          const catDate = m.utcDate ? formatZambiaDate(m.utcDate) : '';
          return hMatch && aMatch && (!targetDateCat || !catDate || catDate === targetDateCat || Math.abs(Date.parse(catDate) - Date.parse(targetDateCat)) <= 86400000);
        }) ||
        allDay.find(
          (m) =>
            (teamsMatch(m.homeTeam?.name, canonHome) || teamsMatch(m.homeTeam?.shortName, canonHome)) &&
            (teamsMatch(m.awayTeam?.name, canonAway) || teamsMatch(m.awayTeam?.shortName, canonAway)),
        ) ||
        null;

      if (!code && discoveredFixture?.competition?.code) {
        code = discoveredFixture.competition.code;
      }
    } catch (err) {
      if (strictErrors && (!code || err?.httpStatus === 400 || err?.httpStatus === 401 || err?.httpStatus === 403)) {
        throw err;
      }
    }
  }

  let standingsData = null;
  let table = [];
  if (code) {
    standingsData = await fetchJsonWithTimeout(
      buildFootballDataUrl(`/v4/competitions/${encodeURIComponent(code)}/standings`),
      { 'X-Auth-Token': apiKey },
      timeoutMs,
    );
    table = standingsData?.standings?.[0]?.table || [];
  } else {
    // Fallback discovery across top football-data.org competitions (capped & bail fast on 429)
    for (const candidateCode of DEFAULT_FOOTBALL_DATA_DISCOVERY_CODES.slice(0, 3)) {
      let candidateStandings = null;
      try {
        candidateStandings = await fetchJsonWithTimeout(
          buildFootballDataUrl(`/v4/competitions/${encodeURIComponent(candidateCode)}/standings`),
          { 'X-Auth-Token': apiKey },
          Math.min(timeoutMs, 3500),
        );
      } catch (discErr) {
        if (discErr?.httpStatus === 429 || discErr?.httpStatus === 403 || discErr?.httpStatus === 401) {
          if (strictErrors) throw discErr;
          break;
        }
        candidateStandings = null;
      }
      const candidateTable = candidateStandings?.standings?.[0]?.table || [];
      if (!candidateTable.length) continue;
      const hasHome = candidateTable.some(
        (r) =>
          teamsMatch(r.team?.name, canonHome) ||
          teamsMatch(r.team?.shortName, canonHome),
      );
      const hasAway = candidateTable.some(
        (r) =>
          teamsMatch(r.team?.name, canonAway) ||
          teamsMatch(r.team?.shortName, canonAway),
      );
      if (hasHome && hasAway) {
        code = candidateCode;
        standingsData = candidateStandings;
        table = candidateTable;
        break;
      }
    }
  }

  const findTeamRow = (name) =>
    table.find(
      (r) =>
        teamsMatch(r.team?.name, name) ||
        teamsMatch(r.team?.shortName, name) ||
        String(r.team?.tla || '').toLowerCase() === String(name || '').trim().toLowerCase(),
    ) || null;

  const homeRow = findTeamRow(canonHome);
  const awayRow = findTeamRow(canonAway);

  const homeTeamId = homeRow?.team?.id || discoveredFixture?.homeTeam?.id || null;
  const awayTeamId = awayRow?.team?.id || discoveredFixture?.awayTeam?.id || null;

  if (!homeTeamId && !awayTeamId) {
    if (strictErrors) {
      throw new Error(`football-data.org found no matching team/fixture for ${canonHome} vs ${canonAway}`);
    }
    return null;
  }

  const rawCompletedMatches = [];
  const fetchLastMatches = async (teamId, teamName) => {
    const cleanId = Number.parseInt(String(teamId || ''), 10);
    if (!Number.isFinite(cleanId) || cleanId <= 0) return null;
    const res = await fetchJsonWithTimeout(
      buildFootballDataUrl(`/v4/teams/${cleanId}/matches`, { status: 'FINISHED', limit: 15 }),
      { 'X-Auth-Token': apiKey },
      timeoutMs,
    );
    const finished = (res?.matches || []).slice(-15);
    rawCompletedMatches.push(
      ...extractFootballDataCompletedRecords(finished, standingsData?.competition?.name || competition || 'Football'),
    );
    return summarizeTeamFormFromFootballData(finished, cleanId, teamName);
  };

  const cleanHomeId = Number.parseInt(String(homeTeamId || ''), 10);
  const [homeForm, awayForm, upcomingMatch] = await Promise.all([
    fetchLastMatches(homeTeamId, canonHome),
    fetchLastMatches(awayTeamId, canonAway),
    !discoveredFixture && Number.isFinite(cleanHomeId) && cleanHomeId > 0
      ? fetchJsonWithTimeout(
          buildFootballDataUrl(`/v4/teams/${cleanHomeId}/matches`, { status: 'SCHEDULED,TIMED', limit: 5 }),
          { 'X-Auth-Token': apiKey },
          timeoutMs,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  let h2h = null;
  const targetFixture =
    discoveredFixture ||
    (upcomingMatch?.matches || []).find(
      (m) =>
        m.homeTeam?.id === awayTeamId ||
        m.awayTeam?.id === awayTeamId ||
        teamsMatch(m.homeTeam?.name, canonAway) ||
        teamsMatch(m.awayTeam?.name, canonAway),
    );

  const cleanFixtureId = Number.parseInt(String(targetFixture?.id || ''), 10);
  if (Number.isFinite(cleanFixtureId) && cleanFixtureId > 0) {
    const h2hData = await fetchJsonWithTimeout(
      buildFootballDataUrl(`/v4/matches/${cleanFixtureId}/head2head`, { limit: 8 }),
      { 'X-Auth-Token': apiKey },
      timeoutMs,
    ).catch(() => null);

    if (h2hData?.matches) {
      rawCompletedMatches.push(
        ...extractFootballDataCompletedRecords(
          h2hData.matches,
          standingsData?.competition?.name || discoveredFixture?.competition?.name || 'Football',
        ),
      );
      h2h = {
        aggregates: h2hData.aggregates || null,
        recentMeetings: h2hData.matches.slice(0, 6).map((m) => ({
          date: m.utcDate?.slice(0, 10),
          competition: m.competition?.name,
          home: m.homeTeam?.shortName || m.homeTeam?.name,
          away: m.awayTeam?.shortName || m.awayTeam?.name,
          score: `${m.score?.fullTime?.home ?? '?'}-${m.score?.fullTime?.away ?? '?'}`,
        })),
      };
    }
  }

  const fetchedAt = new Date().toISOString();
  const homeCrestRec = upsertTeamCrest({
    teamId: homeTeamId,
    teamName: homeRow?.team?.name || discoveredFixture?.homeTeam?.name || canonHome,
    provider: 'football-data.org',
    apiCrestUrl: homeRow?.team?.crest || discoveredFixture?.homeTeam?.crest || null,
    fetchedAt,
  });
  const awayCrestRec = upsertTeamCrest({
    teamId: awayTeamId,
    teamName: awayRow?.team?.name || discoveredFixture?.awayTeam?.name || canonAway,
    provider: 'football-data.org',
    apiCrestUrl: awayRow?.team?.crest || discoveredFixture?.awayTeam?.crest || null,
    fetchedAt,
  });

  return {
    provider: 'football-data.org',
    data_source: 'football-data.org',
    fetched_at: fetchedAt,
    homeTeamId: homeTeamId ?? null,
    awayTeamId: awayTeamId ?? null,
    homeCrestUrl: homeCrestRec?.crest_url ?? null,
    awayCrestUrl: awayCrestRec?.crest_url ?? null,
    competition:
      standingsData?.competition?.name ||
      discoveredFixture?.competition?.name ||
      code ||
      competition ||
      'Global Football',
    kickoffUtc: targetFixture?.utcDate || null,
    standings: {
      home: homeRow
        ? {
            position: homeRow.position,
            points: homeRow.points,
            played: homeRow.playedGames,
            goalDifference: homeRow.goalDifference,
            won: homeRow.won,
            draw: homeRow.draw,
            lost: homeRow.lost,
          }
        : null,
      away: awayRow
        ? {
            position: awayRow.position,
            points: awayRow.points,
            played: awayRow.playedGames,
            goalDifference: awayRow.goalDifference,
            won: awayRow.won,
            draw: awayRow.draw,
            lost: awayRow.lost,
          }
        : null,
      pointsGap:
        homeRow && awayRow ? Math.abs(homeRow.points - awayRow.points) : null,
    },
    homeForm,
    awayForm,
    h2h,
    rawCompletedMatches,
  };
}

/**
 * Fetches top-10 league table standings using Football-Data.org, API-Football,
 * or SSRF-safe web search + page extraction fallback (cached 6 hours).
 *
 * @param {object} [params]
 * @param {string} [params.league]
 * @param {string} [params.homeTeam]
 * @param {string} [params.awayTeam]
 * @param {boolean} [params.bypassCache=false]
 */
export async function getLeagueStandings({
  league = '',
  homeTeam = '',
  awayTeam = '',
  bypassCache = false,
} = {}) {
  const rawLeague = typeof league === 'string' ? league.trim() : '';
  const cleanLeague =
    rawLeague && rawLeague.toLowerCase() !== 'unspecified competition' ? rawLeague : '';
  const cleanHome = typeof homeTeam === 'string' ? homeTeam.trim() : '';
  const cleanAway = typeof awayTeam === 'string' ? awayTeam.trim() : '';

  if (!cleanLeague && !cleanHome && !cleanAway) {
    return {
      ok: false,
      league: '',
      source: 'none',
      cached: false,
      rows: [],
      sources: [],
      limitations: ['No league or team provided to look up standings.'],
    };
  }

  const cacheKey = `standings-top10:${cleanLeague.toLowerCase()}:${cleanHome.toLowerCase()}:${cleanAway.toLowerCase()}`;
  const matchesAnalyzed = (teamName) => {
    if (!teamName) return false;
    const lower = teamName.toLowerCase();
    return Boolean(
      (cleanHome && (lower.includes(cleanHome.toLowerCase()) || cleanHome.toLowerCase().includes(lower))) ||
        (cleanAway && (lower.includes(cleanAway.toLowerCase()) || cleanAway.toLowerCase().includes(lower))),
    );
  };

  const { value, cached } = await standingsH2HCache.getOrCompute(
    cacheKey,
    CACHE_TTLS.STANDINGS_H2H,
    async () => {
      // 1. Try Football-Data.org
      const fdCode = resolveFootballDataCode(cleanLeague);
      const fdKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
      if (fdKey && fdCode) {
        try {
          const data = await fetchJsonWithTimeout(
            `https://api.football-data.org/v4/competitions/${encodeURIComponent(fdCode)}/standings`,
            { 'X-Auth-Token': fdKey },
          );
          const table = data?.standings?.[0]?.table || [];
          if (table.length > 0) {
            const rows = table.slice(0, 10).map((r) => {
              const teamName = r.team?.shortName || r.team?.name || 'Team';
              return {
                position: r.position,
                team: teamName,
                played: r.playedGames,
                won: r.won,
                draw: r.draw,
                lost: r.lost,
                goalDifference: r.goalDifference,
                points: r.points,
                isAnalyzedTeam: matchesAnalyzed(teamName) || matchesAnalyzed(r.team?.name || ''),
              };
            });
            return {
              ok: true,
              league: data?.competition?.name || cleanLeague || fdCode,
              source: 'football-data.org',
              rows,
              sources: [
                {
                  title: `${data?.competition?.name || cleanLeague} Standings (Football-Data.org)`,
                  url: 'https://www.football-data.org/',
                  snippet: `Top ${rows.length} league standings retrieved.`,
                  favicon: 'https://www.google.com/s2/favicons?domain=football-data.org&sz=64',
                  provider: 'football-data.org',
                },
              ],
              limitations: [],
            };
          }
        } catch {
          // Fall through cleanly to API-Football or web search
        }
      }

      // 2. Try API-Football
      const afLeagueId = resolveApiFootballLeagueId(cleanLeague);
      const afKey = process.env.API_FOOTBALL_KEY?.trim();
      if (afKey && afLeagueId) {
        try {
          const season = getCurrentFootballSeasonYear();
          const data = await fetchJsonWithTimeout(
            `https://v3.football.api-sports.io/standings?league=${afLeagueId}&season=${season}`,
            { 'x-apisports-key': afKey },
          );
          const leagueObj = data?.response?.[0]?.league;
          const table = leagueObj?.standings?.[0] || [];
          if (table.length > 0) {
            const rows = table.slice(0, 10).map((r) => {
              const teamName = r.team?.name || 'Team';
              return {
                position: r.rank,
                team: teamName,
                played: r.all?.played ?? 0,
                won: r.all?.win ?? 0,
                draw: r.all?.draw ?? 0,
                lost: r.all?.lose ?? 0,
                goalDifference: r.goalsDiff ?? 0,
                points: r.points ?? 0,
                isAnalyzedTeam: matchesAnalyzed(teamName),
              };
            });
            return {
              ok: true,
              league: leagueObj?.name || cleanLeague,
              source: 'api-football',
              rows,
              sources: [
                {
                  title: `${leagueObj?.name || cleanLeague} Standings (API-Football)`,
                  url: 'https://www.api-football.com/',
                  snippet: `Top ${rows.length} league standings retrieved.`,
                  favicon: 'https://www.google.com/s2/favicons?domain=api-football.com&sz=64',
                  provider: 'api-football',
                },
              ],
              limitations: [],
            };
          }
        } catch {
          // Fall through cleanly to web search
        }
      }

      // 2.5 Try ESPN Public Soccer API Standings (Zero-Key)
      try {
        let targetSlugs = [];
        if (cleanLeague) {
          const directSlug = resolveEspnDirectSlug(cleanLeague);
          if (directSlug) {
            targetSlugs = [directSlug];
          }
        }
        if (targetSlugs.length === 0 && (cleanHome || cleanAway)) {
          const probeSlugs = ESPN_GLOBAL_DISCOVERY_SLUGS.slice(0, 8);
          const rosters = await Promise.all(
            probeSlugs.map(async (slug) => ({ slug, teams: await getEspnLeagueTeamsCached(slug) })),
          );
          for (const { slug, teams } of rosters) {
            const matchedHome = cleanHome ? teams.some((t) => espnTeamsMatch(t.name, cleanHome)) : false;
            const matchedAway = cleanAway ? teams.some((t) => espnTeamsMatch(t.name, cleanAway)) : false;
            if ((cleanHome && cleanAway && matchedHome && matchedAway) || matchedHome || matchedAway) {
              targetSlugs.push(slug);
              break;
            }
          }
        }
        if (targetSlugs.length === 0 && cleanLeague) {
          targetSlugs = resolveEspnSlugs(cleanLeague).slice(0, 2);
        }

        for (const slug of targetSlugs) {
          const standingsJson = await fetchJsonWithTimeout(
            `https://site.api.espn.com/apis/v2/sports/soccer/${slug}/standings`,
            {},
            5500,
          ).catch(() => null);
          const groupNode = standingsJson?.children?.[0];
          const entries = groupNode?.standings?.entries || [];
          if (entries.length > 0) {
            const statNum = (statsArr, name) => {
              const found = (statsArr || []).find((s) => s?.name === name);
              return found && Number.isFinite(Number(found.value)) ? Number(found.value) : null;
            };
            const rows = entries.slice(0, 10).map((entry, idx) => {
              const teamName = String(
                entry?.team?.displayName || entry?.team?.shortDisplayName || entry?.team?.name || 'Team',
              ).trim();
              const statsArr = entry?.stats || [];
              const rank = statNum(statsArr, 'rank');
              return {
                position: rank && rank > 0 ? rank : idx + 1,
                team: teamName,
                played: statNum(statsArr, 'gamesPlayed'),
                won: statNum(statsArr, 'wins'),
                draw: statNum(statsArr, 'ties'),
                lost: statNum(statsArr, 'losses'),
                goalDifference: statNum(statsArr, 'pointDifferential'),
                points: statNum(statsArr, 'points') ?? 0,
                isAnalyzedTeam:
                  matchesAnalyzed(teamName) ||
                  matchesAnalyzed(entry?.team?.shortDisplayName || '') ||
                  matchesAnalyzed(entry?.team?.abbreviation || ''),
              };
            });
            const resolvedLeagueName =
              groupNode?.name || standingsJson?.name || cleanLeague || slug;
            return {
              ok: true,
              league: resolvedLeagueName,
              source: 'espn-soccer-api',
              rows,
              sources: [
                {
                  title: `${resolvedLeagueName} Standings (ESPN Soccer)`,
                  url: `https://www.espn.com/soccer/standings/_/league/${slug}`,
                  snippet: `Top ${rows.length} standings rows retrieved from live ESPN standings feed.`,
                  favicon: 'https://www.google.com/s2/favicons?domain=espn.com&sz=64',
                  provider: 'espn-soccer-api',
                },
              ],
              limitations: [],
            };
          }
        }
      } catch {
        // Fall through cleanly to web search
      }

      // 3. Graceful fallback: web search + SSRF-safe page verification + structured Gemini extraction
      const seasonStart = getCurrentFootballSeasonYear();
      const targetSubject = cleanLeague || `${cleanHome} ${cleanAway}`.trim();
      const leagueHint = /premier league/i.test(targetSubject)
        ? `${targetSubject} English`
        : targetSubject;
      const standingsQuery = `${leagueHint} table standings ${seasonStart}-${String(seasonStart + 1).slice(-2)} (site:skysports.com OR site:bbc.com/sport/football OR site:espn.com/soccer/standings OR site:sofascore.com)`;

      const searchRes = await searchWeb(standingsQuery, {
        footballEnrich: false,
        deepAnalysis: true,
        maxResults: 8,
        bypassCache,
      });

      const scoreCandidate = (src) => {
        const titleUrl = `${src.title || ''} ${src.url || ''}`.toLowerCase();
        const snippet = String(src.snippet || '');
        let score = 0;
        if (snippet.includes('|') && /\bpts\b|\bgd\b|\bpl\b/i.test(snippet)) score += 30;
        if (titleUrl.includes('skysports.com')) score += 12;
        if (titleUrl.includes('bbc.com/sport')) score += 10;
        if (cleanLeague && titleUrl.includes(cleanLeague.toLowerCase())) score += 8;
        if (
          /premier league/i.test(cleanLeague) &&
          (titleUrl.includes('russian') || titleUrl.includes('rus.1') || titleUrl.includes('championship'))
        ) {
          score -= 40;
        }
        return score;
      };

      const candidates = [...(searchRes.sources || [])]
        .sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
        .slice(0, 4);

      const fetchedPages = await Promise.all(
        candidates.map((c) => getVerifiedArticle(c.url, c.title, bypassCache).catch(() => null)),
      );

      const pageBlocks = candidates.map((c, idx) => {
        const page = fetchedPages[idx];
        const excerpt = page?.articleTextRetrieved ? page.articleExcerpt : '';
        const snippetText = c.snippet || '';
        const bodyText =
          excerpt && snippetText && !excerpt.includes(snippetText.slice(0, 40))
            ? `${snippetText}\n${excerpt}`
            : excerpt || snippetText || 'No table text retrieved.';
        return `[${idx + 1}] ${c.title}\nURL: ${c.url}\nData: ${bodyText}`;
      });

      const geminiKey = process.env.GEMINI_API_KEY?.trim();
      if (!geminiKey || pageBlocks.length === 0) {
        return {
          ok: false,
          league: cleanLeague || targetSubject,
          source: searchRes.provider || 'web_fallback',
          rows: [],
          sources: searchRes.sources || [],
          limitations: [
            'Structured standings could not be retrieved without football API keys or extractable table data.',
          ],
        };
      }

      try {
        const ai = new GoogleGenAI({
          apiKey: geminiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
        });

        const extractPayload = {
          contents: `Target competition/match: ${cleanLeague || `${cleanHome} vs ${cleanAway}`}\n\nRetrieved standings sources:\n${pageBlocks.join('\n\n---\n\n')}`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              'Extract the current top 10 football league standings rows ONLY from the retrieved source text for the target competition. ' +
              'Ignore tables from different leagues or divisions (e.g. ignore Russian Premier League or Championship if English Premier League is requested). ' +
              'Never invent, guess, or extrapolate positions, points, or goal differences. ' +
              'If fewer than 3 real standings rows appear in the text, return an empty rows array and explain why in limitation.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                league_name: { type: Type.STRING },
                rows: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      position: { type: Type.INTEGER },
                      team: { type: Type.STRING },
                      played: { type: Type.INTEGER },
                      won: { type: Type.INTEGER },
                      draw: { type: Type.INTEGER },
                      lost: { type: Type.INTEGER },
                      goalDifference: { type: Type.INTEGER },
                      points: { type: Type.INTEGER },
                    },
                    required: ['position', 'team', 'points'],
                  },
                },
                limitation: { type: Type.STRING },
              },
              required: ['league_name', 'rows'],
            },
          },
        };

        let extractRes = null;
        try {
          extractRes = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            ...extractPayload,
          });
        } catch {
          extractRes = await ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            ...extractPayload,
          });
        }

        const rawJson = (extractRes.text || '{}')
          .trim()
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        const parsed = JSON.parse(rawJson || '{}');
        const extractedRows = Array.isArray(parsed.rows)
          ? parsed.rows
              .slice(0, 10)
              .sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0))
              .map((r) => ({
                position: Number(r.position) || 0,
                team: String(r.team || '').trim(),
                played: r.played !== undefined && r.played !== null ? Number(r.played) : null,
                won: r.won !== undefined && r.won !== null ? Number(r.won) : null,
                draw: r.draw !== undefined && r.draw !== null ? Number(r.draw) : null,
                lost: r.lost !== undefined && r.lost !== null ? Number(r.lost) : null,
                goalDifference:
                  r.goalDifference !== undefined && r.goalDifference !== null
                    ? Number(r.goalDifference)
                    : null,
                points: Number(r.points) || 0,
                isAnalyzedTeam: matchesAnalyzed(r.team || ''),
              }))
              .filter((r) => r.team && r.position > 0)
          : [];

        return {
          ok: extractedRows.length > 0,
          league: parsed.league_name || cleanLeague || targetSubject,
          source: `web_extract (${searchRes.provider || 'search'})`,
          rows: extractedRows,
          sources: searchRes.sources || [],
          limitations:
            extractedRows.length === 0
              ? [parsed.limitation || 'Standings table numbers were not present in retrieved snippets/pages.']
              : parsed.limitation
                ? [parsed.limitation]
                : [],
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Parse error';
        logger.error('getLeagueStandings extraction failed', errMsg);
        return {
          ok: false,
          league: cleanLeague || targetSubject,
          source: 'web_fallback',
          rows: [],
          sources: searchRes.sources || [],
          limitations: ['Unable to parse standings table from web search results.'],
        };
      }
    },
    { bypassCache },
  );

  return { ...value, cached };
}

function summarizeTeamFormFromFootballData(matches, teamId, teamName) {
  const summarize = (list) => {
    const last = list.slice(-5);
    const sequence = [];
    const matchHistory = [];
    let gf = 0;
    let ga = 0;
    let cleanSheets = 0;
    let failedToScore = 0;
    let bttsCount = 0;
    let over25Count = 0;
    let htGf = 0;
    let htGa = 0;
    let htCounted = 0;

    for (const m of last) {
      const isHome = m.homeTeam?.id === teamId;
      const scored = isHome ? m.score?.fullTime?.home : m.score?.fullTime?.away;
      const conceded = isHome ? m.score?.fullTime?.away : m.score?.fullTime?.home;
      if (typeof scored === 'number' && typeof conceded === 'number') {
        gf += scored;
        ga += conceded;
        if (conceded === 0) cleanSheets += 1;
        if (scored === 0) failedToScore += 1;
        if (scored > 0 && conceded > 0) bttsCount += 1;
        if (scored + conceded >= 3) over25Count += 1;
        const result = scored > conceded ? 'W' : scored === conceded ? 'D' : 'L';
        sequence.push(result);
        matchHistory.push({
          result,
          points: result === 'W' ? 3 : result === 'D' ? 1 : 0,
          goalsFor: scored,
          goalsAgainst: conceded,
          opponent: isHome
            ? m.awayTeam?.shortName || m.awayTeam?.name || 'Opponent'
            : m.homeTeam?.shortName || m.homeTeam?.name || 'Opponent',
          isHome,
          date: m.utcDate?.slice(0, 10) || null,
        });
      }
      const htScored = isHome ? m.score?.halfTime?.home : m.score?.halfTime?.away;
      const htConceded = isHome ? m.score?.halfTime?.away : m.score?.halfTime?.home;
      if (typeof htScored === 'number' && typeof htConceded === 'number') {
        htGf += htScored;
        htGa += htConceded;
        htCounted += 1;
      }
    }

    const n = sequence.length;
    return {
      matchesCounted: n,
      form: sequence.join(''),
      matchHistory,
      goalsScored: gf,
      goalsConceded: ga,
      avgGoalsFor: n > 0 ? Number((gf / n).toFixed(2)) : null,
      avgGoalsAgainst: n > 0 ? Number((ga / n).toFixed(2)) : null,
      cleanSheets,
      cleanSheetRate: n > 0 ? Math.round((cleanSheets / n) * 100) : null,
      failedToScore,
      bttsRate: n > 0 ? Math.round((bttsCount / n) * 100) : null,
      over25Rate: n > 0 ? Math.round((over25Count / n) * 100) : null,
      firstHalfGoalsFor: htCounted > 0 ? htGf : null,
      firstHalfGoalsAgainst: htCounted > 0 ? htGa : null,
      secondHalfGoalsFor: htCounted > 0 ? Math.max(0, gf - htGf) : null,
      secondHalfGoalsAgainst: htCounted > 0 ? Math.max(0, ga - htGa) : null,
    };
  };

  return {
    team: teamName,
    overallLast5: summarize(matches),
    homeSplit: summarize(matches.filter((m) => m.homeTeam?.id === teamId)),
    awaySplit: summarize(matches.filter((m) => m.awayTeam?.id === teamId)),
  };
}

/* -------------------------------------------------------------------------- */
/* API-Football (API-Sports) v3 Helpers                                       */
/* -------------------------------------------------------------------------- */

async function fetchApiFootballFixtures({ date, league, team }) {
  const apiKey = process.env.API_FOOTBALL_KEY?.trim();
  if (!apiKey) return null;

  const url = new URL('https://v3.football.api-sports.io/fixtures');
  if (date === 'live') {
    url.searchParams.set('live', 'all');
  } else {
    url.searchParams.set('date', date || getTodayIsoDate());
  }

  const leagueId = resolveApiFootballLeagueId(league);
  if (leagueId) {
    url.searchParams.set('league', String(leagueId));
    url.searchParams.set('season', String(getCurrentFootballSeasonYear()));
  }

  const data = await fetchJsonWithTimeout(url.toString(), { 'x-apisports-key': apiKey });
  let list = Array.isArray(data?.response) ? data.response : [];

  if (team && typeof team === 'string') {
    const needle = team.trim().toLowerCase();
    list = list.filter(
      (f) =>
        f.teams?.home?.name?.toLowerCase().includes(needle) ||
        f.teams?.away?.name?.toLowerCase().includes(needle),
    );
  }

  const fetchedAt = new Date().toISOString();
  return list.slice(0, 25).map((f) => {
    const homeCrest = upsertTeamCrest({
      teamId: f.teams?.home?.id ?? null,
      teamName: f.teams?.home?.name || 'Home',
      provider: 'api-football',
      apiCrestUrl: f.teams?.home?.logo || null,
      fetchedAt,
    });
    const awayCrest = upsertTeamCrest({
      teamId: f.teams?.away?.id ?? null,
      teamName: f.teams?.away?.name || 'Away',
      provider: 'api-football',
      apiCrestUrl: f.teams?.away?.logo || null,
      fetchedAt,
    });
    return {
      id: f.fixture?.id,
      competition: `${f.league?.country ? `${f.league.country} · ` : ''}${f.league?.name || 'Football'}`,
      utcDate: f.fixture?.date,
      status: f.fixture?.status?.short || f.fixture?.status?.long || 'SCHEDULED',
      elapsed: f.fixture?.status?.elapsed ?? null,
      homeTeam: f.teams?.home?.name || 'Home',
      awayTeam: f.teams?.away?.name || 'Away',
      homeTeamId: f.teams?.home?.id ?? null,
      awayTeamId: f.teams?.away?.id ?? null,
      homeCrestUrl: homeCrest?.crest_url ?? null,
      awayCrestUrl: awayCrest?.crest_url ?? null,
      crest_url: {
        home: homeCrest?.crest_url ?? null,
        away: awayCrest?.crest_url ?? null,
      },
      score:
        f.goals?.home !== null && f.goals?.home !== undefined
          ? `${f.goals.home} - ${f.goals.away}`
          : null,
      provider: 'api-football',
      data_source: 'api-football',
      fetched_at: fetchedAt,
    };
  });
}

function extractApiFootballCompletedRecords(fixtures = [], fallbackComp = 'Global Football') {
  const out = [];
  for (const f of fixtures) {
    if (!['FT', 'AET', 'PEN'].includes(f?.fixture?.status?.short)) continue;
    const hName = f?.teams?.home?.name;
    const aName = f?.teams?.away?.name;
    const hg = f?.goals?.home;
    const ag = f?.goals?.away;
    if (!hName || !aName || typeof hg !== 'number' || typeof ag !== 'number') continue;
    const htH = f?.score?.halftime?.home;
    const htA = f?.score?.halftime?.away;
    out.push({
      match_id: f.fixture?.id ? `af_${f.fixture.id}` : undefined,
      date: f.fixture?.date || new Date().toISOString(),
      competition: f.league?.name || fallbackComp,
      homeTeam: hName,
      awayTeam: aName,
      homeGoals: hg,
      awayGoals: ag,
      ht_score: typeof htH === 'number' && typeof htA === 'number' ? `${htH}-${htA}` : null,
      raw_summary: `${hName} ${hg}-${ag} ${aName} (${f.league?.name || fallbackComp})`,
    });
  }
  return out;
}

async function fetchApiFootballMatchContext({
  homeTeam,
  awayTeam,
  competition,
  date = '',
  timeoutMs = API_TIMEOUT_MS,
  strictErrors = false,
}) {
  const tokenCheck = sanitizeApiToken(process.env.API_FOOTBALL_KEY, 'API_FOOTBALL_KEY');
  if (!tokenCheck.valid) {
    if (strictErrors) {
      const err = new Error(tokenCheck.reason);
      err.code = 'INVALID_TOKEN';
      throw err;
    }
    return null;
  }
  const apiKey = tokenCheck.token;

  const canonHome = resolveCanonicalTeamDisplayName(homeTeam);
  const canonAway = resolveCanonicalTeamDisplayName(awayTeam);
  const rawDatePart = String(date || '').slice(0, 10);
  const targetDateCat = isValidIsoDateString(rawDatePart) ? rawDatePart : getTodayIsoDate();
  const headers = { 'x-apisports-key': apiKey };
  const season = getCurrentFootballSeasonYear();

  const extractApiSportsError = (payload) => {
    const errs = payload?.errors;
    if (!errs) return null;
    if (Array.isArray(errs) && errs.length > 0) return errs.join('; ');
    if (typeof errs === 'object' && Object.keys(errs).length > 0) {
      return Object.entries(errs)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ');
    }
    return null;
  };

  const makeApiSportsError = (msg, status = null) => {
    const err = new Error(msg);
    if (status) err.httpStatus = status;
    if (status === 403 || /suspend|access/i.test(msg)) {
      err.code = 'ACCOUNT_SUSPENDED';
    }
    return err;
  };

  const searchTeamId = async (name) => {
    let res;
    try {
      res = await fetchJsonWithTimeout(
        `https://v3.football.api-sports.io/teams?search=${encodeURIComponent(name)}`,
        headers,
        timeoutMs,
      );
    } catch (err) {
      if (err?.httpStatus === 403 || /suspend/i.test(String(err?.message || ''))) {
        err.code = 'ACCOUNT_SUSPENDED';
      }
      throw err;
    }
    const apiErr = extractApiSportsError(res);
    if (apiErr && strictErrors) {
      throw makeApiSportsError(apiErr);
    }
    const candidates = Array.isArray(res?.response) ? res.response : [];
    const matched = candidates.find((c) => teamsMatch(c?.team?.name, name)) || candidates[0];
    return matched?.team || null;
  };

  const [homeInfo, awayInfo] = await Promise.all([
    searchTeamId(canonHome),
    searchTeamId(canonAway),
  ]);

  if (!homeInfo?.id || !awayInfo?.id) {
    if (strictErrors) {
      throw new Error(
        `API-Football could not resolve team IDs (${!homeInfo?.id ? canonHome : ''}${!homeInfo?.id && !awayInfo?.id ? ' & ' : ''}${!awayInfo?.id ? canonAway : ''})`,
      );
    }
    return null;
  }

  const leagueId = resolveApiFootballLeagueId(competition);

  const [homeLastRes, awayLastRes, h2hRes, standingsRes, dateFixtureRes] = await Promise.all([
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures?team=${homeInfo.id}&last=15`,
      headers,
      timeoutMs,
    ),
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures?team=${awayInfo.id}&last=15`,
      headers,
      timeoutMs,
    ),
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures/headtohead?h2h=${homeInfo.id}-${awayInfo.id}&last=8`,
      headers,
      timeoutMs,
    ).catch((err) => {
      if (strictErrors) throw err;
      return null;
    }),
    leagueId
      ? fetchJsonWithTimeout(
          `https://v3.football.api-sports.io/standings?league=${leagueId}&season=${season}`,
          headers,
          timeoutMs,
        ).catch(() => null)
      : Promise.resolve(null),
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures?team=${homeInfo.id}&date=${targetDateCat}&timezone=${encodeURIComponent(TIMEZONE)}`,
      headers,
      timeoutMs,
    ).catch(() => null),
  ]);

  if (strictErrors) {
    for (const payload of [homeLastRes, awayLastRes, h2hRes]) {
      const apiErr = extractApiSportsError(payload);
      if (apiErr) {
        throw makeApiSportsError(apiErr);
      }
    }
  }

  const summarizeApiFootballForm = (fixtures, teamId, teamName) => {
    const finished = (fixtures || []).filter((f) => ['FT', 'AET', 'PEN'].includes(f.fixture?.status?.short));
    const calc = (arr) => {
      const last = arr.slice(0, 5).reverse();
      const seq = [];
      const matchHistory = [];
      let gf = 0;
      let ga = 0;
      let cleanSheets = 0;
      let failedToScore = 0;
      let bttsCount = 0;
      let over25Count = 0;
      let htGf = 0;
      let htGa = 0;
      let htCounted = 0;

      for (const f of last) {
        const isHome = f.teams?.home?.id === teamId;
        const s = isHome ? f.goals?.home : f.goals?.away;
        const c = isHome ? f.goals?.away : f.goals?.home;
        if (typeof s === 'number' && typeof c === 'number') {
          gf += s;
          ga += c;
          if (c === 0) cleanSheets += 1;
          if (s === 0) failedToScore += 1;
          if (s > 0 && c > 0) bttsCount += 1;
          if (s + c >= 3) over25Count += 1;
          const result = s > c ? 'W' : s === c ? 'D' : 'L';
          seq.push(result);
          matchHistory.push({
            result,
            points: result === 'W' ? 3 : result === 'D' ? 1 : 0,
            goalsFor: s,
            goalsAgainst: c,
            opponent: isHome
              ? f.teams?.away?.name || 'Opponent'
              : f.teams?.home?.name || 'Opponent',
            isHome,
            date: f.fixture?.date?.slice(0, 10) || null,
          });
        }
        const hts = isHome ? f.score?.halftime?.home : f.score?.halftime?.away;
        const htc = isHome ? f.score?.halftime?.away : f.score?.halftime?.home;
        if (typeof hts === 'number' && typeof htc === 'number') {
          htGf += hts;
          htGa += htc;
          htCounted += 1;
        }
      }

      const n = seq.length;
      return {
        matchesCounted: n,
        form: seq.join(''),
        matchHistory,
        goalsScored: gf,
        goalsConceded: ga,
        avgGoalsFor: n > 0 ? Number((gf / n).toFixed(2)) : null,
        avgGoalsAgainst: n > 0 ? Number((ga / n).toFixed(2)) : null,
        cleanSheets,
        cleanSheetRate: n > 0 ? Math.round((cleanSheets / n) * 100) : null,
        failedToScore,
        bttsRate: n > 0 ? Math.round((bttsCount / n) * 100) : null,
        over25Rate: n > 0 ? Math.round((over25Count / n) * 100) : null,
        firstHalfGoalsFor: htCounted > 0 ? htGf : null,
        firstHalfGoalsAgainst: htCounted > 0 ? htGa : null,
        secondHalfGoalsFor: htCounted > 0 ? Math.max(0, gf - htGf) : null,
        secondHalfGoalsAgainst: htCounted > 0 ? Math.max(0, ga - htGa) : null,
      };
    };

    return {
      team: teamName,
      overallLast5: calc(finished),
      homeSplit: calc(finished.filter((f) => f.teams?.home?.id === teamId)),
      awaySplit: calc(finished.filter((f) => f.teams?.away?.id === teamId)),
    };
  };

  const matchedDateFixture =
    (dateFixtureRes?.response || []).find(
      (f) => f.teams?.home?.id === awayInfo.id || f.teams?.away?.id === awayInfo.id,
    ) || null;

  const table = standingsRes?.response?.[0]?.league?.standings?.[0] || [];
  const findRow = (id) => table.find((r) => r.team?.id === id) || null;
  const hRow = findRow(homeInfo.id);
  const aRow = findRow(awayInfo.id);

  const resolvedComp =
    matchedDateFixture?.league?.name ||
    standingsRes?.response?.[0]?.league?.name ||
    homeLastRes?.response?.[0]?.league?.name ||
    competition ||
    'Global Football';

  const rawCompletedMatches = [
    ...extractApiFootballCompletedRecords(homeLastRes?.response, resolvedComp),
    ...extractApiFootballCompletedRecords(awayLastRes?.response, resolvedComp),
    ...extractApiFootballCompletedRecords(h2hRes?.response, resolvedComp),
  ];

  const fetchedAt = new Date().toISOString();
  const homeCrestRec = upsertTeamCrest({
    teamId: homeInfo?.id ?? null,
    teamName: homeInfo?.name || canonHome,
    provider: 'api-football',
    apiCrestUrl: homeInfo?.logo || matchedDateFixture?.teams?.home?.logo || null,
    fetchedAt,
  });
  const awayCrestRec = upsertTeamCrest({
    teamId: awayInfo?.id ?? null,
    teamName: awayInfo?.name || canonAway,
    provider: 'api-football',
    apiCrestUrl: awayInfo?.logo || matchedDateFixture?.teams?.away?.logo || null,
    fetchedAt,
  });

  return {
    provider: 'api-football',
    data_source: 'api-football',
    fetched_at: fetchedAt,
    homeTeamId: homeInfo?.id ?? null,
    awayTeamId: awayInfo?.id ?? null,
    homeCrestUrl: homeCrestRec?.crest_url ?? null,
    awayCrestUrl: awayCrestRec?.crest_url ?? null,
    competition: resolvedComp,
    kickoffUtc: matchedDateFixture?.fixture?.date || null,
    standings: {
      home: hRow
        ? {
            position: hRow.rank,
            points: hRow.points,
            played: hRow.all?.played,
            goalDifference: hRow.goalsDiff,
            won: hRow.all?.win,
            draw: hRow.all?.draw,
            lost: hRow.all?.lose,
          }
        : null,
      away: aRow
        ? {
            position: aRow.rank,
            points: aRow.points,
            played: aRow.all?.played,
            goalDifference: aRow.goalsDiff,
            won: aRow.all?.win,
            draw: aRow.all?.draw,
            lost: aRow.all?.lose,
          }
        : null,
      pointsGap: hRow && aRow ? Math.abs(hRow.points - aRow.points) : null,
    },
    homeForm: summarizeApiFootballForm(homeLastRes?.response, homeInfo.id, homeInfo.name),
    awayForm: summarizeApiFootballForm(awayLastRes?.response, awayInfo.id, awayInfo.name),
    h2h: h2hRes?.response
      ? {
          aggregates: null,
          recentMeetings: h2hRes.response.slice(0, 6).map((f) => ({
            date: f.fixture?.date?.slice(0, 10),
            competition: f.league?.name,
            home: f.teams?.home?.name,
            away: f.teams?.away?.name,
            score: `${f.goals?.home ?? '?'}-${f.goals?.away ?? '?'}`,
          })),
        }
      : null,
    rawCompletedMatches,
  };
}

/* -------------------------------------------------------------------------- */
/* ESPN Public Global Soccer API Helpers (Zero-Key Structured Fallback)       */
/* -------------------------------------------------------------------------- */

const ESPN_COMPETITION_SLUGS = {
  'premier league': 'eng.1',
  epl: 'eng.1',
  pl: 'eng.1',
  championship: 'eng.2',
  'efl championship': 'eng.2',
  'fa cup': 'eng.fa',
  'english fa cup': 'eng.fa',
  'efl cup': 'eng.league_cup',
  'carabao cup': 'eng.league_cup',
  wsl: 'eng.w.1',
  "women's super league": 'eng.w.1',
  'la liga': 'esp.1',
  laliga: 'esp.1',
  bundesliga: 'ger.1',
  '2. bundesliga': 'ger.2',
  'bundesliga 2': 'ger.2',
  'serie a': 'ita.1',
  'serie b': 'ita.2',
  'ligue 1': 'fra.1',
  'champions league': 'uefa.champions',
  ucl: 'uefa.champions',
  'europa league': 'uefa.europa',
  'conference league': 'uefa.europa.conf',
  'uefa conference league': 'uefa.europa.conf',
  eredivisie: 'ned.1',
  'primeira liga': 'por.1',
  'turkish super lig': 'tur.1',
  'super lig': 'tur.1',
  'scottish premiership': 'sco.1',
  'swiss super league': 'sui.1',
  'austrian bundesliga': 'aut.1',
  'belgian pro league': 'bel.1',
  brasileirao: 'bra.1',
  'brazil - serie a': 'bra.1',
  'liga profesional': 'arg.1',
  'argentina - liga profesional': 'arg.1',
  'liga mx': 'mex.1',
  'mexico - liga mx': 'mex.1',
  mls: 'usa.1',
  'usa - mls': 'usa.1',
  'saudi pro league': 'ksa.1',
  'j1 league': 'jpn.1',
  'japan - j1 league': 'jpn.1',
  'a-league': 'aus.1',
  'copa libertadores': 'conmebol.libertadores',
  'copa sudamericana': 'conmebol.sudamericana',
  afcon: 'caf.nations',
  'world cup': 'fifa.world',
};

const ESPN_GLOBAL_DISCOVERY_SLUGS = [
  'eng.1',
  'esp.1',
  'ger.1',
  'ita.1',
  'fra.1',
  'uefa.champions',
  'uefa.europa',
  'uefa.europa.conf',
  'eng.2',
  'eng.fa',
  'eng.league_cup',
  'ger.2',
  'ita.2',
  'eng.w.1',
  'bra.1',
  'arg.1',
  'mex.1',
  'usa.1',
  'ned.1',
  'por.1',
  'tur.1',
  'sco.1',
  'sui.1',
  'aut.1',
  'ksa.1',
  'jpn.1',
  'aus.1',
];

function normalizeEspnTeamToken(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|club|de|la|el|the|rj|sp|mg|rs|ec|united|city)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function espnTeamsMatch(candidateName, targetName) {
  const aRaw = String(candidateName || '').toLowerCase().trim();
  const bRaw = String(targetName || '').toLowerCase().trim();
  if (!aRaw || !bRaw) return false;
  if (aRaw === bRaw) return true;
  if (teamsMatch(candidateName, targetName)) return true;

  const aliases = {
    'man utd': 'manchester united',
    'man united': 'manchester united',
    'man city': 'manchester city',
    spurs: 'tottenham hotspur',
    tottenham: 'tottenham hotspur',
    wolves: 'wolverhampton wanderers',
    psg: 'paris saint germain',
    'paris sg': 'paris saint germain',
    barca: 'barcelona',
    atleti: 'atletico madrid',
    inter: 'internazionale',
    'inter milan': 'internazionale',
    bayern: 'bayern munich',
    dortmund: 'borussia dortmund',
    leverkusen: 'bayer leverkusen',
    'sporting cp': 'sporting',
    'ac milan': 'milan',
    newcastle: 'newcastle united',
    brighton: 'brighton and hove albion',
    'west ham': 'west ham united',
    'west brom': 'west bromwich albion',
    qpr: 'queens park rangers',
    'sheffield weds': 'sheffield wednesday',
    'nottm forest': 'nottingham forest',
    "nott'm forest": 'nottingham forest',
    hull: 'hull city',
    birmingham: 'birmingham city',
    cardiff: 'cardiff city',
    leicester: 'leicester city',
    coventry: 'coventry city',
    swansea: 'swansea city',
    stoke: 'stoke city',
    norwich: 'norwich city',
    ipswich: 'ipswich town',
    luton: 'luton town',
    oxford: 'oxford united',
    preston: 'preston north end',
    blackburn: 'blackburn rovers',
    derby: 'derby county',
    plymouth: 'plymouth argyle',
  };
  const aAlias = aliases[aRaw] || aRaw;
  const bAlias = aliases[bRaw] || bRaw;
  if (aAlias === bAlias || teamsMatch(aAlias, bAlias)) return true;

  const aNorm = normalizeEspnTeamToken(aAlias);
  const bNorm = normalizeEspnTeamToken(bAlias);
  if (!aNorm || !bNorm) return false;
  return aNorm === bNorm || (aNorm.length >= 6 && bNorm.length >= 6 && (aNorm.includes(bNorm) || bNorm.includes(aNorm)));
}

function resolveEspnDirectSlug(competition) {
  const key = String(competition || '').toLowerCase().trim();
  if (!key) return null;
  if (ESPN_COMPETITION_SLUGS[key]) {
    return ESPN_COMPETITION_SLUGS[key];
  }
  for (const [label, slug] of Object.entries(ESPN_COMPETITION_SLUGS)) {
    if (key.includes(label)) {
      return slug;
    }
  }
  return null;
}

function resolveEspnSlugs(competition) {
  const direct = resolveEspnDirectSlug(competition);
  if (direct) {
    return [direct, ...ESPN_GLOBAL_DISCOVERY_SLUGS.filter((s) => s !== direct)];
  }
  return ESPN_GLOBAL_DISCOVERY_SLUGS;
}

async function getEspnLeagueTeamsCached(slug) {
  const res = await standingsH2HCache.getOrCompute(
    `espn-teams:${slug}`,
    CACHE_TTLS.STANDINGS_H2H,
    async () => {
      const data = await fetchJsonWithTimeout(
        `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams`,
        {},
        3500,
      ).catch(() => null);
      const list = data?.sports?.[0]?.leagues?.[0]?.teams || [];
      return list.map((item) => ({
        id: String(item?.team?.id || ''),
        name: String(item?.team?.displayName || item?.team?.name || ''),
        shortName: String(item?.team?.abbreviation || ''),
      }));
    },
  );
  return Array.isArray(res.value) ? res.value : [];
}

function summarizeEspnSchedule(events, teamId, teamName) {
  const list = Array.isArray(events) ? events : [];
  const completed = list
    .filter((ev) => ev?.competitions?.[0]?.status?.type?.completed)
    .sort((a, b) => Date.parse(a.date || '') - Date.parse(b.date || ''));

  const calc = (subset) => {
    const last = subset.slice(-5);
    const seq = [];
    const matchHistory = [];
    let gf = 0;
    let ga = 0;
    let cleanSheets = 0;
    let failedToScore = 0;
    let bttsCount = 0;
    let over25Count = 0;

    for (const ev of last) {
      const comp = ev?.competitions?.[0];
      const competitors = comp?.competitors || [];
      const me = competitors.find((c) => String(c?.team?.id) === String(teamId));
      const opp = competitors.find((c) => String(c?.team?.id) !== String(teamId));
      if (!me || !opp) continue;

      const rawMyScore = me?.score?.value ?? me?.score;
      const rawOppScore = opp?.score?.value ?? opp?.score;
      const scored = Number.parseInt(String(rawMyScore), 10);
      const conceded = Number.parseInt(String(rawOppScore), 10);
      if (!Number.isInteger(scored) || !Number.isInteger(conceded)) continue;

      const isHome = me?.homeAway === 'home';
      gf += scored;
      ga += conceded;
      if (conceded === 0) cleanSheets += 1;
      if (scored === 0) failedToScore += 1;
      if (scored > 0 && conceded > 0) bttsCount += 1;
      if (scored + conceded >= 3) over25Count += 1;
      const result = scored > conceded ? 'W' : scored === conceded ? 'D' : 'L';
      seq.push(result);
      matchHistory.push({
        result,
        points: result === 'W' ? 3 : result === 'D' ? 1 : 0,
        goalsFor: scored,
        goalsAgainst: conceded,
        opponent: opp?.team?.abbreviation || opp?.team?.displayName || 'Opponent',
        isHome,
        date: String(ev?.date || '').slice(0, 10) || null,
      });
    }

    const n = seq.length;
    return {
      matchesCounted: n,
      form: seq.join(''),
      matchHistory,
      goalsScored: gf,
      goalsConceded: ga,
      avgGoalsFor: n > 0 ? Number((gf / n).toFixed(2)) : null,
      avgGoalsAgainst: n > 0 ? Number((ga / n).toFixed(2)) : null,
      cleanSheets,
      cleanSheetRate: n > 0 ? Math.round((cleanSheets / n) * 100) : null,
      failedToScore,
      bttsRate: n > 0 ? Math.round((bttsCount / n) * 100) : null,
      over25Rate: n > 0 ? Math.round((over25Count / n) * 100) : null,
      firstHalfGoalsFor: null,
      firstHalfGoalsAgainst: null,
      secondHalfGoalsFor: null,
      secondHalfGoalsAgainst: null,
    };
  };

  return {
    team: teamName,
    overallLast5: calc(completed),
    homeSplit: calc(
      completed.filter((ev) =>
        ev?.competitions?.[0]?.competitors?.some(
          (c) => String(c?.team?.id) === String(teamId) && c?.homeAway === 'home',
        ),
      ),
    ),
    awaySplit: calc(
      completed.filter((ev) =>
        ev?.competitions?.[0]?.competitors?.some(
          (c) => String(c?.team?.id) === String(teamId) && c?.homeAway === 'away',
        ),
      ),
    ),
  };
}

async function fetchEspnMatchContext({ homeTeam, awayTeam, competition }) {
  const startedAt = Date.now();
  const directSlug = resolveEspnDirectSlug(competition);
  const candidateSlugs = resolveEspnSlugs(competition);
  let resolvedSlug = null;
  let homeSlug = null;
  let awaySlug = null;
  let homeMeta = null;
  let awayMeta = null;

  // Fast path: if competition maps directly to an ESPN slug, check that single league first
  if (directSlug) {
    const primaryTeams = await getEspnLeagueTeamsCached(directSlug);
    const h = primaryTeams.find((t) => espnTeamsMatch(t.name, homeTeam));
    const a = primaryTeams.find((t) => espnTeamsMatch(t.name, awayTeam));
    if (h && a) {
      resolvedSlug = directSlug;
      homeSlug = directSlug;
      awaySlug = directSlug;
      homeMeta = h;
      awayMeta = a;
    }
  }

  // Probe remaining candidate slugs in parallel batches of 10 with a 5s discovery budget
  if (!resolvedSlug) {
    const remainingSlugs = directSlug
      ? candidateSlugs.filter((s) => s !== directSlug)
      : candidateSlugs;
    for (let i = 0; i < remainingSlugs.length; i += 10) {
      if (Date.now() - startedAt > 5000) break;
      const batch = remainingSlugs.slice(i, i + 10);
      const rosters = await Promise.all(
        batch.map(async (slug) => ({ slug, teams: await getEspnLeagueTeamsCached(slug) })),
      );
      for (const { slug, teams } of rosters) {
        const sameH = teams.find((t) => espnTeamsMatch(t.name, homeTeam));
        const sameA = teams.find((t) => espnTeamsMatch(t.name, awayTeam));
        if (sameH && sameA) {
          resolvedSlug = slug;
          homeSlug = slug;
          awaySlug = slug;
          homeMeta = sameH;
          awayMeta = sameA;
          break;
        }
      }
      if (resolvedSlug) break;
      for (const { slug, teams } of rosters) {
        if (!homeMeta) {
          const foundH = teams.find((t) => espnTeamsMatch(t.name, homeTeam));
          if (foundH) {
            homeMeta = foundH;
            homeSlug = slug;
          }
        }
        if (!awayMeta) {
          const foundA = teams.find((t) => espnTeamsMatch(t.name, awayTeam));
          if (foundA) {
            awayMeta = foundA;
            awaySlug = slug;
          }
        }
        if (homeMeta && awayMeta) {
          resolvedSlug = homeSlug || awaySlug || slug;
          break;
        }
      }
      if (resolvedSlug) break;
    }
  }

  if (!resolvedSlug || !homeMeta?.id || !awayMeta?.id) {
    return null;
  }

  const effectiveHomeSlug = homeSlug || resolvedSlug;
  const effectiveAwaySlug = awaySlug || resolvedSlug;

  const [homeSched, awaySched, standingsJson, awayStandingsJson] = await Promise.all([
    fetchJsonWithTimeout(
      `https://site.api.espn.com/apis/site/v2/sports/soccer/${effectiveHomeSlug}/teams/${homeMeta.id}/schedule`,
      {},
      6500,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://site.api.espn.com/apis/site/v2/sports/soccer/${effectiveAwaySlug}/teams/${awayMeta.id}/schedule`,
      {},
      6500,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://site.api.espn.com/apis/v2/sports/soccer/${effectiveHomeSlug}/standings`,
      {},
      6500,
    ).catch(() => null),
    effectiveAwaySlug !== effectiveHomeSlug
      ? fetchJsonWithTimeout(
          `https://site.api.espn.com/apis/v2/sports/soccer/${effectiveAwaySlug}/standings`,
          {},
          6500,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const homeEvents = Array.isArray(homeSched?.events) ? homeSched.events : [];
  const awayEvents = Array.isArray(awaySched?.events) ? awaySched.events : [];
  if (homeEvents.length === 0 && awayEvents.length === 0) {
    return null;
  }

  // Standings lookup
  const homeEntries = standingsJson?.children?.[0]?.standings?.entries || [];
  const awayEntries =
    (awayStandingsJson?.children?.[0]?.standings?.entries || []).length > 0
      ? awayStandingsJson.children[0].standings.entries
      : homeEntries;
  const parseStandingRow = (teamId, tableEntries) => {
    const idx = tableEntries.findIndex((e) => String(e?.team?.id) === String(teamId));
    if (idx === -1) return null;
    const statsArr = tableEntries[idx]?.stats || [];
    const statVal = (name) => {
      const found = statsArr.find((s) => s?.name === name);
      return found && Number.isFinite(Number(found.value)) ? Number(found.value) : null;
    };
    return {
      position: idx + 1,
      points: statVal('points') ?? 0,
      played: statVal('gamesPlayed') ?? 0,
      goalDifference: statVal('pointDifferential') ?? 0,
      won: statVal('wins'),
      draw: statVal('ties'),
      lost: statVal('losses'),
    };
  };

  const hStand = parseStandingRow(homeMeta.id, homeEntries);
  const aStand = parseStandingRow(awayMeta.id, awayEntries);

  // Locate next upcoming/live H2H kickoff + completed H2H meetings
  const nowMs = Date.now();
  let upcomingKickoff = null;
  const h2hMeetings = [];
  for (const ev of homeEvents) {
    const comps = ev?.competitions?.[0]?.competitors || [];
    const hasHome = comps.some((c) => String(c?.team?.id) === String(homeMeta.id));
    const hasAway = comps.some((c) => String(c?.team?.id) === String(awayMeta.id));
    if (!hasHome || !hasAway) continue;

    const comp = ev.competitions[0];
    if (comp?.status?.type?.completed) {
      const hSide = comps.find((c) => c?.homeAway === 'home') || comps[0];
      const aSide = comps.find((c) => c?.homeAway === 'away') || comps[1];
      h2hMeetings.push({
        date: String(ev.date || '').slice(0, 10),
        competition: standingsJson?.children?.[0]?.name || resolvedSlug,
        home: hSide?.team?.displayName,
        away: aSide?.team?.displayName,
        score: `${hSide?.score?.value ?? hSide?.score ?? '?'}-${aSide?.score?.value ?? aSide?.score ?? '?'}`,
      });
    } else if (!upcomingKickoff && ev?.date) {
      const ms = Date.parse(ev.date);
      if (!Number.isNaN(ms) && ms >= nowMs - 6 * 3600_000) {
        upcomingKickoff = ev.date;
      }
    }
  }

  const compLabel =
    standingsJson?.children?.[0]?.name ||
    homeSched?.team?.standingSummary ||
    competition ||
    resolvedSlug;

  const rawCompletedMatches = [];
  const seenCompletedKeys = new Set();
  for (const ev of [...homeEvents, ...awayEvents]) {
    const comp = ev?.competitions?.[0];
    if (!comp?.status?.type?.completed) continue;
    const comps = comp?.competitors || [];
    const hSide = comps.find((c) => c?.homeAway === 'home') || comps[0];
    const aSide = comps.find((c) => c?.homeAway === 'away') || comps[1];
    const hName = hSide?.team?.displayName || hSide?.team?.name;
    const aName = aSide?.team?.displayName || aSide?.team?.name;
    const hScore = Number.parseInt(String(hSide?.score?.value ?? hSide?.score), 10);
    const aScore = Number.parseInt(String(aSide?.score?.value ?? aSide?.score), 10);
    const dateStr = String(ev?.date || '').slice(0, 10);
    if (!hName || !aName || !Number.isInteger(hScore) || !Number.isInteger(aScore) || !dateStr) continue;
    const key = `${dateStr}:${hName.toLowerCase()}:${aName.toLowerCase()}`;
    if (seenCompletedKeys.has(key)) continue;
    seenCompletedKeys.add(key);
    rawCompletedMatches.push({
      date: dateStr,
      competition: compLabel,
      homeTeam: hName,
      awayTeam: aName,
      homeScore: hScore,
      awayScore: aScore,
      homeGoals: hScore,
      awayGoals: aScore,
    });
  }

  return {
    provider: 'espn-soccer-api',
    competition: compLabel,
    kickoffUtc: upcomingKickoff,
    standings: {
      home: hStand,
      away: aStand,
      pointsGap: hStand && aStand ? Math.abs(hStand.points - aStand.points) : null,
    },
    homeForm: summarizeEspnSchedule(homeEvents, homeMeta.id, homeMeta.name),
    awayForm: summarizeEspnSchedule(awayEvents, awayMeta.id, awayMeta.name),
    h2h: {
      aggregates: null,
      recentMeetings: h2hMeetings.slice(-6).reverse(),
    },
    rawCompletedMatches,
  };
}

/* -------------------------------------------------------------------------- */
/* Premier League Official Pulselive API (PL, PL2 U21, PDL, PL Cup, EFL)      */
/* -------------------------------------------------------------------------- */

const PULSELIVE_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Origin: 'https://www.premierleague.com',
};
const PULSELIVE_YOUTH_COMPS = [16, 6, 9, 10, 13, 18, 35];
const PULSELIVE_SENIOR_COMPS = [1, 12, 4, 5, 20, 43];

function isYouthOrAcademyHint(text) {
  return /\b(u(?:23|21|19|18|17)|under[-\s]*(?:21|23|18|19)|reserves?|pl2|premier\s+league\s+2|professional\s+development|pdl|youth)\b/i.test(
    String(text || ''),
  ) || /\s+u$/i.test(String(text || '').trim());
}

async function getPulseliveTeamsCached(compsList) {
  const compsKey = compsList.join(',');
  const res = await standingsH2HCache.getOrCompute(
    `pulselive-teams:${compsKey}`,
    CACHE_TTLS.STANDINGS_H2H,
    async () => {
      const page0 = await fetchJsonWithTimeout(
        `https://footballapi.pulselive.com/football/teams?comps=${compsKey}&pageSize=100&page=0`,
        PULSELIVE_HEADERS,
        4500,
      ).catch(() => null);
      const all = Array.isArray(page0?.content) ? [...page0.content] : [];
      const numPages = Number(page0?.pageInfo?.numPages || 1);
      if (numPages > 1 && numPages <= 4) {
        const extra = await Promise.all(
          Array.from({ length: numPages - 1 }, (_, idx) =>
            fetchJsonWithTimeout(
              `https://footballapi.pulselive.com/football/teams?comps=${compsKey}&pageSize=100&page=${idx + 1}`,
              PULSELIVE_HEADERS,
              4000,
            ).catch(() => null),
          ),
        );
        for (const p of extra) {
          if (Array.isArray(p?.content)) all.push(...p.content);
        }
      }
      const seen = new Map();
      for (const item of all) {
        const id = Number(item?.id);
        const name = String(item?.name || '').trim();
        if (!Number.isFinite(id) || !name || seen.has(id)) continue;
        seen.set(id, { id, name, shortName: String(item?.shortName || item?.club?.abbr || '') });
      }
      return [...seen.values()];
    },
  );
  return Array.isArray(res.value) ? res.value : [];
}

function summarizePulseliveFixtures(fixtures, teamId, teamName) {
  const list = Array.isArray(fixtures) ? fixtures : [];
  const completed = list
    .filter((f) => String(f?.status || '').toUpperCase() === 'C' && Array.isArray(f?.teams) && f.teams.length >= 2)
    .sort((a, b) => Number(a?.kickoff?.millis || 0) - Number(b?.kickoff?.millis || 0));

  const calc = (subset) => {
    const last = subset.slice(-5);
    const seq = [];
    const matchHistory = [];
    let gf = 0;
    let ga = 0;
    let cleanSheets = 0;
    let failedToScore = 0;
    let bttsCount = 0;
    let over25Count = 0;

    for (const f of last) {
      const homeEntry = f.teams[0];
      const awayEntry = f.teams[1];
      const isHome = Number(homeEntry?.team?.id) === Number(teamId);
      const isAway = Number(awayEntry?.team?.id) === Number(teamId);
      if (!isHome && !isAway) continue;

      const me = isHome ? homeEntry : awayEntry;
      const opp = isHome ? awayEntry : homeEntry;
      const scored = Number.parseInt(String(me?.score), 10);
      const conceded = Number.parseInt(String(opp?.score), 10);
      if (!Number.isInteger(scored) || !Number.isInteger(conceded)) continue;

      gf += scored;
      ga += conceded;
      if (conceded === 0) cleanSheets += 1;
      if (scored === 0) failedToScore += 1;
      if (scored > 0 && conceded > 0) bttsCount += 1;
      if (scored + conceded >= 3) over25Count += 1;
      const result = scored > conceded ? 'W' : scored === conceded ? 'D' : 'L';
      seq.push(result);
      const dateStr = Number.isFinite(Number(f?.kickoff?.millis))
        ? formatZambiaDate(new Date(Number(f.kickoff.millis)))
        : null;
      matchHistory.push({
        result,
        points: result === 'W' ? 3 : result === 'D' ? 1 : 0,
        goalsFor: scored,
        goalsAgainst: conceded,
        opponent: opp?.team?.shortName || opp?.team?.name || 'Opponent',
        isHome,
        date: dateStr,
      });
    }

    const n = seq.length;
    return {
      matchesCounted: n,
      form: seq.join(''),
      matchHistory,
      goalsScored: gf,
      goalsConceded: ga,
      avgGoalsFor: n > 0 ? Number((gf / n).toFixed(2)) : null,
      avgGoalsAgainst: n > 0 ? Number((ga / n).toFixed(2)) : null,
      cleanSheets,
      cleanSheetRate: n > 0 ? Math.round((cleanSheets / n) * 100) : null,
      failedToScore,
      bttsRate: n > 0 ? Math.round((bttsCount / n) * 100) : null,
      over25Rate: n > 0 ? Math.round((over25Count / n) * 100) : null,
      firstHalfGoalsFor: null,
      firstHalfGoalsAgainst: null,
      secondHalfGoalsFor: null,
      secondHalfGoalsAgainst: null,
    };
  };

  return {
    team: teamName,
    overallLast5: calc(completed),
    homeSplit: calc(completed.filter((f) => Number(f?.teams?.[0]?.team?.id) === Number(teamId))),
    awaySplit: calc(completed.filter((f) => Number(f?.teams?.[1]?.team?.id) === Number(teamId))),
  };
}

async function fetchPulseliveLatestStandings(compId) {
  try {
    const cs = await fetchJsonWithTimeout(
      `https://footballapi.pulselive.com/football/competitions/${compId}/compseasons?pageSize=2`,
      PULSELIVE_HEADERS,
      3500,
    );
    const latestSeason = cs?.content?.[0];
    if (!latestSeason?.id) return null;
    const st = await fetchJsonWithTimeout(
      `https://footballapi.pulselive.com/football/standings?comps=${compId}&compSeasons=${latestSeason.id}`,
      PULSELIVE_HEADERS,
      4000,
    );
    return {
      compId,
      seasonLabel: latestSeason.label || st?.compSeason?.label || '',
      entries: Array.isArray(st?.tables?.[0]?.entries) ? st.tables[0].entries : [],
    };
  } catch {
    return null;
  }
}

async function fetchPulseliveMatchContext({ homeTeam, awayTeam, competition }) {
  const isYouth =
    isYouthOrAcademyHint(homeTeam) ||
    isYouthOrAcademyHint(awayTeam) ||
    isYouthOrAcademyHint(competition);

  const compGroups = isYouth
    ? [PULSELIVE_YOUTH_COMPS, PULSELIVE_SENIOR_COMPS]
    : [PULSELIVE_SENIOR_COMPS, PULSELIVE_YOUTH_COMPS];

  let activeComps = null;
  let homeMeta = null;
  let awayMeta = null;

  for (const grp of compGroups) {
    const teams = await getPulseliveTeamsCached(grp);
    const findBest = (target) => {
      const exact = teams.find((t) => String(t.name).toLowerCase() === String(target).toLowerCase());
      if (exact) return exact;
      return teams.find((t) => espnTeamsMatch(t.name, target)) || null;
    };
    const h = findBest(homeTeam);
    const a = findBest(awayTeam);
    if (h && a) {
      activeComps = grp;
      homeMeta = h;
      awayMeta = a;
      break;
    }
  }

  if (!activeComps || !homeMeta?.id || !awayMeta?.id) {
    return null;
  }

  const compsParam = activeComps.join(',');
  const standingsCandidates = isYouth ? [16, 6] : [1, 12];

  const [homeCompletedRes, awayCompletedRes, homeUpcomingRes, ...standTables] = await Promise.all([
    fetchJsonWithTimeout(
      `https://footballapi.pulselive.com/football/fixtures?comps=${compsParam}&teams=${homeMeta.id}&statuses=C&pageSize=30&sort=desc`,
      PULSELIVE_HEADERS,
      5500,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://footballapi.pulselive.com/football/fixtures?comps=${compsParam}&teams=${awayMeta.id}&statuses=C&pageSize=30&sort=desc`,
      PULSELIVE_HEADERS,
      5500,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://footballapi.pulselive.com/football/fixtures?comps=${compsParam}&teams=${homeMeta.id}&statuses=U,L&pageSize=20&sort=asc`,
      PULSELIVE_HEADERS,
      4500,
    ).catch(() => null),
    ...standingsCandidates.map((cid) => fetchPulseliveLatestStandings(cid)),
  ]);

  const homeFixtures = Array.isArray(homeCompletedRes?.content) ? homeCompletedRes.content : [];
  const awayFixtures = Array.isArray(awayCompletedRes?.content) ? awayCompletedRes.content : [];
  const upcomingFixtures = Array.isArray(homeUpcomingRes?.content) ? homeUpcomingRes.content : [];

  if (homeFixtures.length === 0 && awayFixtures.length === 0 && upcomingFixtures.length === 0) {
    return null;
  }

  const parseStandingRow = (teamId) => {
    for (const tbl of standTables) {
      if (!tbl?.entries?.length) continue;
      const row = tbl.entries.find((e) => Number(e?.team?.id) === Number(teamId));
      if (!row) continue;
      return {
        position: Number(row.position) || null,
        points: Number(row.overall?.points ?? 0),
        played: Number(row.overall?.played ?? 0),
        goalDifference: Number(row.overall?.goalsDifference ?? 0),
        won: Number(row.overall?.won ?? 0),
        draw: Number(row.overall?.drawn ?? 0),
        lost: Number(row.overall?.lost ?? 0),
        seasonLabel: tbl.seasonLabel,
      };
    }
    return null;
  };

  const hStand = parseStandingRow(homeMeta.id);
  const aStand = parseStandingRow(awayMeta.id);

  let upcomingKickoff = null;
  let upcomingCompName = null;
  const nowMs = Date.now();
  for (const uf of upcomingFixtures) {
    const ids = (uf?.teams || []).map((t) => Number(t?.team?.id));
    if (ids.includes(Number(homeMeta.id)) && ids.includes(Number(awayMeta.id))) {
      const ms = Number(uf?.kickoff?.millis);
      if (Number.isFinite(ms) && ms >= nowMs - 6 * 3600_000) {
        upcomingKickoff = new Date(ms).toISOString();
        upcomingCompName = uf?.gameweek?.compSeason?.competition?.description || null;
        break;
      }
    }
  }

  const compLabel =
    upcomingCompName ||
    hStand?.seasonLabel ||
    aStand?.seasonLabel ||
    homeFixtures[0]?.gameweek?.compSeason?.competition?.description ||
    competition ||
    (isYouth ? 'Premier League 2' : 'English Football');

  const h2hMeetings = [];
  const rawCompletedMatches = [];
  const seenKeys = new Set();

  for (const f of [...homeFixtures, ...awayFixtures]) {
    if (String(f?.status || '').toUpperCase() !== 'C' || !Array.isArray(f?.teams) || f.teams.length < 2) continue;
    const hEntry = f.teams[0];
    const aEntry = f.teams[1];
    const hId = Number(hEntry?.team?.id);
    const aId = Number(aEntry?.team?.id);
    const hName = String(hEntry?.team?.name || '').trim();
    const aName = String(aEntry?.team?.name || '').trim();
    const hScore = Number.parseInt(String(hEntry?.score), 10);
    const aScore = Number.parseInt(String(aEntry?.score), 10);
    const ms = Number(f?.kickoff?.millis);
    const dateStr = Number.isFinite(ms) ? formatZambiaDate(new Date(ms)) : '';
    if (!hName || !aName || !Number.isInteger(hScore) || !Number.isInteger(aScore) || !dateStr) continue;

    const key = `${dateStr}:${hName.toLowerCase()}:${aName.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const fComp = f?.gameweek?.compSeason?.competition?.description || compLabel;
    rawCompletedMatches.push({
      date: dateStr,
      competition: fComp,
      homeTeam: hName,
      awayTeam: aName,
      homeScore: hScore,
      awayScore: aScore,
      homeGoals: hScore,
      awayGoals: aScore,
    });

    if (
      (hId === Number(homeMeta.id) && aId === Number(awayMeta.id)) ||
      (hId === Number(awayMeta.id) && aId === Number(homeMeta.id))
    ) {
      h2hMeetings.push({
        date: dateStr,
        competition: fComp,
        home: hName,
        away: aName,
        score: `${hScore}-${aScore}`,
      });
    }
  }

  return {
    provider: 'pulselive-pl-api',
    competition: compLabel,
    kickoffUtc: upcomingKickoff,
    standings: {
      home: hStand
        ? {
            position: hStand.position,
            points: hStand.points,
            played: hStand.played,
            goalDifference: hStand.goalDifference,
            won: hStand.won,
            draw: hStand.draw,
            lost: hStand.lost,
          }
        : null,
      away: aStand
        ? {
            position: aStand.position,
            points: aStand.points,
            played: aStand.played,
            goalDifference: aStand.goalDifference,
            won: aStand.won,
            draw: aStand.draw,
            lost: aStand.lost,
          }
        : null,
      pointsGap: hStand && aStand ? Math.abs(hStand.points - aStand.points) : null,
    },
    homeForm: summarizePulseliveFixtures(homeFixtures, homeMeta.id, homeMeta.name),
    awayForm: summarizePulseliveFixtures(awayFixtures, awayMeta.id, awayMeta.name),
    h2h: {
      aggregates: null,
      recentMeetings: h2hMeetings
        .sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .slice(0, 6),
    },
    rawCompletedMatches,
  };
}

async function fetchEspnFixtures({ date, league, team }) {
  const slugs = resolveEspnSlugs(league).slice(0, league ? 1 : 6);
  const cleanDate = date && date !== 'live' ? date.replace(/-/g, '') : '';
  const results = await Promise.all(
    slugs.map(async (slug) => {
      const qs = cleanDate ? `?dates=${cleanDate}` : '';
      const data = await fetchJsonWithTimeout(
        `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard${qs}`,
        {},
        6000,
      ).catch(() => null);
      const compName = data?.leagues?.[0]?.name || slug;
      const fetchedAt = new Date().toISOString();
      return (data?.events || []).map((ev) => {
        const comp = ev?.competitions?.[0];
        const competitors = comp?.competitors || [];
        const h = competitors.find((c) => c?.homeAway === 'home') || competitors[0];
        const a = competitors.find((c) => c?.homeAway === 'away') || competitors[1];
        const state = comp?.status?.type?.state;
        const completed = Boolean(comp?.status?.type?.completed);
        const homeCrest = upsertTeamCrest({
          teamId: h?.team?.id ?? null,
          teamName: h?.team?.displayName || 'Home',
          provider: 'espn-soccer-api',
          apiCrestUrl: h?.team?.logo || null,
          fetchedAt,
        });
        const awayCrest = upsertTeamCrest({
          teamId: a?.team?.id ?? null,
          teamName: a?.team?.displayName || 'Away',
          provider: 'espn-soccer-api',
          apiCrestUrl: a?.team?.logo || null,
          fetchedAt,
        });
        return {
          id: ev?.id,
          competition: compName,
          utcDate: ev?.date || '',
          status: state === 'in' ? 'LIVE' : completed ? 'FINISHED' : 'SCHEDULED',
          elapsed: comp?.status?.clock ?? null,
          homeTeam: h?.team?.displayName || 'Home',
          awayTeam: a?.team?.displayName || 'Away',
          homeTeamId: h?.team?.id ?? null,
          awayTeamId: a?.team?.id ?? null,
          homeCrestUrl: homeCrest?.crest_url ?? null,
          awayCrestUrl: awayCrest?.crest_url ?? null,
          crest_url: {
            home: homeCrest?.crest_url ?? null,
            away: awayCrest?.crest_url ?? null,
          },
          score:
            (state === 'in' || completed) && h?.score !== undefined && a?.score !== undefined
              ? `${h.score} - ${a.score}`
              : null,
          provider: 'espn-soccer-api',
          data_source: 'espn-soccer-api',
          fetched_at: fetchedAt,
        };
      });
    }),
  );

  let flat = results.flat();
  if (date === 'live') {
    flat = flat.filter((f) => f.status === 'LIVE');
  }
  if (team && typeof team === 'string') {
    const needle = team.trim().toLowerCase();
    flat = flat.filter(
      (f) =>
        f.homeTeam.toLowerCase().includes(needle) || f.awayTeam.toLowerCase().includes(needle),
    );
  }
  return flat.slice(0, 25);
}

/**
 * Queries ESPN public scoreboards across all configured global leagues for upcoming fixtures.
 * Never requires API keys and strictly preserves UTC kickoff & competition metadata.
 */
export async function fetchEspnUpcomingFixturesGlobal({
  date = '',
  leagues = [],
  limit = 60,
  bypassCache = false,
} = {}) {
  const targetSlugs =
    Array.isArray(leagues) && leagues.length > 0
      ? [...new Set(leagues.flatMap((lg) => resolveEspnSlugs(lg).slice(0, 2)))]
      : ESPN_GLOBAL_DISCOVERY_SLUGS;

  const cleanDate =
    typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
      ? date.trim().replace(/-/g, '')
      : '';
  const qs = cleanDate ? `?dates=${cleanDate}` : '';
  const cacheKey = `espn-upcoming:${cleanDate || 'today'}:${targetSlugs.join(',')}`;

  const { value } = await fixturesCache.getOrCompute(
    cacheKey,
    CACHE_TTLS.LIVE_SCORES,
    async () => {
      const settled = await Promise.allSettled(
        targetSlugs.map(async (slug) => {
          const data = await fetchJsonWithTimeout(
            `https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard${qs}`,
            {},
            4000,
          );
          const compName = data?.leagues?.[0]?.name || slug;
          const fetchedAt = new Date().toISOString();
          return (data?.events || []).map((ev) => {
            const comp = ev?.competitions?.[0];
            const competitors = comp?.competitors || [];
            const h = competitors.find((c) => c?.homeAway === 'home') || competitors[0];
            const a = competitors.find((c) => c?.homeAway === 'away') || competitors[1];
            const state = comp?.status?.type?.state;
            const completed = Boolean(comp?.status?.type?.completed);
            const statusName = String(comp?.status?.type?.name || '').toUpperCase();
            const status =
              statusName.includes('POSTPONED') || statusName.includes('CANCELED')
                ? 'POSTPONED'
                : state === 'in'
                  ? 'LIVE'
                  : completed
                    ? 'FINISHED'
                    : 'SCHEDULED';
            const homeName = h?.team?.displayName || h?.team?.name || '';
            const awayName = a?.team?.displayName || a?.team?.name || '';
            const homeCrest = homeName
              ? upsertTeamCrest({
                  teamId: h?.team?.id ?? null,
                  teamName: homeName,
                  provider: 'espn-soccer-api',
                  apiCrestUrl: h?.team?.logo || null,
                  fetchedAt,
                })
              : null;
            const awayCrest = awayName
              ? upsertTeamCrest({
                  teamId: a?.team?.id ?? null,
                  teamName: awayName,
                  provider: 'espn-soccer-api',
                  apiCrestUrl: a?.team?.logo || null,
                  fetchedAt,
                })
              : null;
            return {
              id: ev?.id,
              competition: compName,
              slug,
              utcDate: ev?.date || '',
              status,
              elapsed: comp?.status?.clock ?? null,
              homeTeam: homeName,
              awayTeam: awayName,
              homeTeamId: h?.team?.id ?? null,
              awayTeamId: a?.team?.id ?? null,
              homeCrestUrl: homeCrest?.crest_url ?? null,
              awayCrestUrl: awayCrest?.crest_url ?? null,
              crest_url: {
                home: homeCrest?.crest_url ?? null,
                away: awayCrest?.crest_url ?? null,
              },
              score:
                (state === 'in' || completed) && h?.score !== undefined && a?.score !== undefined
                  ? `${h.score} - ${a.score}`
                  : null,
              provider: 'espn-soccer-api',
              data_source: 'espn-soccer-api',
              fetched_at: fetchedAt,
            };
          });
        }),
      );

      const flat = [];
      for (const res of settled) {
        if (res.status === 'fulfilled' && Array.isArray(res.value)) {
          for (const f of res.value) {
            if (f.homeTeam && f.awayTeam) flat.push(f);
          }
        }
      }
      return flat;
    },
    { bypassCache },
  );

  return (Array.isArray(value) ? value : []).slice(0, Math.max(10, Number(limit) || 60));
}

/* -------------------------------------------------------------------------- */
/* Public Exported Functions                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Fetches today's/upcoming fixtures and live scores across global leagues.
 * Cached for 2 minutes; gracefully falls back to webSearchService if keys are unset.
 *
 * @param {object} [params]
 * @param {string} [params.date]
 * @param {string} [params.league]
 * @param {string} [params.team]
 * @param {boolean} [params.bypassCache=false]
 */
export async function getFixturesAndLiveScores({ date, league, team, bypassCache = false } = {}) {
  const cleanDate = typeof date === 'string' && date.trim() ? date.trim() : getTodayIsoDate();
  const cleanLeague = typeof league === 'string' ? league.trim() : '';
  const cleanTeam = typeof team === 'string' ? team.trim() : '';

  const cacheKey = `fixtures:${cleanDate}:${cleanLeague.toLowerCase()}:${cleanTeam.toLowerCase()}`;

  const { value, cached } = await fixturesCache.getOrCompute(
    cacheKey,
    CACHE_TTLS.LIVE_SCORES,
    async () => {
      const apiErrors = [];

      // Try API-Football first for global/lower divisions or live scores, then Football-Data.org
      if (process.env.API_FOOTBALL_KEY?.trim()) {
        try {
          const matches = await fetchApiFootballFixtures({
            date: cleanDate,
            league: cleanLeague,
            team: cleanTeam,
          });
          if (matches && matches.length > 0) {
            ingestHistoricalMatches(
              matches.map((m) => {
                const parts = String(m.score || '').split(/[-–:]/).map((s) => Number.parseInt(s.trim(), 10));
                return {
                  date: m.utcDate,
                  competition: m.competition,
                  homeTeam: m.homeTeam,
                  awayTeam: m.awayTeam,
                  homeGoals: Number.isInteger(parts[0]) ? parts[0] : null,
                  awayGoals: Number.isInteger(parts[1]) ? parts[1] : null,
                  raw_summary: `${m.homeTeam} vs ${m.awayTeam} (${m.status})`,
                };
              }),
            );
            return buildStructuredFixturesOutput(matches, 'api-football', cleanDate, cleanLeague);
          }
        } catch (err) {
          apiErrors.push(`api-football: ${err?.message}`);
        }
      }

      if (process.env.FOOTBALL_DATA_API_KEY?.trim()) {
        try {
          const matches = await fetchFootballDataMatches({
            date: cleanDate,
            league: cleanLeague,
            team: cleanTeam,
          });
          if (matches && matches.length > 0) {
            ingestHistoricalMatches(
              matches.map((m) => {
                const parts = String(m.score || '').split(/[-–:]/).map((s) => Number.parseInt(s.trim(), 10));
                return {
                  date: m.utcDate,
                  competition: m.competition,
                  homeTeam: m.homeTeam,
                  awayTeam: m.awayTeam,
                  homeGoals: Number.isInteger(parts[0]) ? parts[0] : null,
                  awayGoals: Number.isInteger(parts[1]) ? parts[1] : null,
                  raw_summary: `${m.homeTeam} vs ${m.awayTeam} (${m.status})`,
                };
              }),
            );
            return buildStructuredFixturesOutput(matches, 'football-data.org', cleanDate, cleanLeague);
          }
        } catch (err) {
          apiErrors.push(`football-data.org: ${err?.message}`);
        }
      }

      try {
        const espnMatches = await fetchEspnFixtures({
          date: cleanDate,
          league: cleanLeague,
          team: cleanTeam,
        });
        if (espnMatches && espnMatches.length > 0) {
          ingestHistoricalMatches(
            espnMatches.map((m) => {
              const parts = String(m.score || '').split(/[-–:]/).map((s) => Number.parseInt(s.trim(), 10));
              return {
                date: m.utcDate,
                competition: m.competition,
                homeTeam: m.homeTeam,
                awayTeam: m.awayTeam,
                homeGoals: Number.isInteger(parts[0]) ? parts[0] : null,
                awayGoals: Number.isInteger(parts[1]) ? parts[1] : null,
                raw_summary: `${m.homeTeam} vs ${m.awayTeam} (${m.status})`,
              };
            }),
          );
          return buildStructuredFixturesOutput(espnMatches, 'espn-soccer-api', cleanDate, cleanLeague);
        }
      } catch (err) {
        apiErrors.push(`espn-soccer-api: ${err?.message}`);
      }

      // Graceful fallback to free multi-engine web search
      const searchParts = [
        cleanTeam,
        cleanLeague || 'football',
        cleanDate === 'live' ? 'live scores today' : `fixtures schedule scores ${cleanDate}`,
      ]
        .filter(Boolean)
        .join(' ');

      const webFallback = await searchWeb(searchParts, {
        focus: 'live_scores',
        topic: 'news',
        deepAnalysis: true,
        bypassCache,
      });

      return {
        ok: webFallback.ok,
        source: `web_fallback (${webFallback.provider})`,
        date: cleanDate,
        league: cleanLeague || 'Global',
        team: cleanTeam || null,
        fixtures: [],
        llmContext: webFallback.llmContext,
        sources: webFallback.sources,
        limitations:
          apiErrors.length > 0
            ? apiErrors
            : ['Structured football API keys not configured; used live web search fallback.'],
      };
    },
    { bypassCache },
  );

  return { ...value, cached };
}

function buildStructuredFixturesOutput(fixtures, provider, date, league) {
  const lines = fixtures.map(
    (f, i) =>
      `${i + 1}. [${f.competition}] ${f.homeTeam} vs ${f.awayTeam} | Kickoff: ${f.utcDate} | Status: ${f.status}${f.score ? ` | Score: ${f.score}` : ''}`,
  );

  const apiUrl =
    provider === 'api-football'
      ? 'https://www.api-football.com/'
      : provider === 'espn-soccer-api'
        ? 'https://www.espn.com/soccer/'
        : 'https://www.football-data.org/';

  return {
    ok: true,
    source: provider,
    date,
    league: league || 'Global',
    fixtures,
    llmContext: `[1] Structured Fixtures Feed (${provider}, Date: ${date})\n${lines.join('\n')}`,
    sources: [
      {
        title: `${provider} Fixtures & Live Scores (${date})`,
        url: apiUrl,
        snippet: `${fixtures.length} structured fixtures retrieved for ${league || 'global competitions'}.`,
        favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(new URL(apiUrl).hostname)}&sz=64`,
        provider,
      },
    ],
    limitations: [],
  };
}

function deriveDeterministicTeamSignals(teamName, formObj, splitKey, standingRow) {
  const strong = [];
  const weak = [];
  const overall = formObj?.overallLast5;
  const split = formObj?.[splitKey];

  if (overall?.matchesCounted > 0) {
    if (overall.avgGoalsFor !== null && overall.avgGoalsFor >= 1.8) {
      strong.push(
        `${teamName} attacking output: ${overall.avgGoalsFor} goals/game (${overall.goalsScored} in last ${overall.matchesCounted})`,
      );
    } else if (overall.avgGoalsFor !== null && overall.avgGoalsFor <= 0.9) {
      weak.push(
        `${teamName} low scoring output: ${overall.avgGoalsFor} goals/game (${overall.failedToScore} failed to score in last ${overall.matchesCounted})`,
      );
    }

    if (overall.cleanSheetRate !== null && overall.cleanSheetRate >= 50) {
      strong.push(
        `${teamName} solid defense: ${overall.cleanSheetRate}% clean sheets (${overall.cleanSheets}/${overall.matchesCounted})`,
      );
    } else if (overall.avgGoalsAgainst !== null && overall.avgGoalsAgainst >= 1.6) {
      weak.push(
        `${teamName} defensive vulnerability: ${overall.avgGoalsAgainst} goals conceded/game`,
      );
    }

    if (
      overall.firstHalfGoalsFor !== null &&
      overall.secondHalfGoalsFor !== null &&
      overall.secondHalfGoalsAgainst !== null
    ) {
      if (overall.firstHalfGoalsFor >= overall.matchesCounted) {
        strong.push(
          `${teamName} fast starter: ${overall.firstHalfGoalsFor} 1st-half goals in last ${overall.matchesCounted}`,
        );
      }
      if (overall.secondHalfGoalsAgainst >= overall.matchesCounted) {
        weak.push(
          `${teamName} 2nd-half drop-off: ${overall.secondHalfGoalsAgainst} goals conceded after halftime`,
        );
      }
    }
  }

  if (split?.matchesCounted >= 3) {
    const label = splitKey === 'homeSplit' ? 'home' : 'away';
    if (split.avgGoalsFor !== null && split.avgGoalsFor >= 1.8) {
      strong.push(
        `${teamName} strong ${label} split: ${split.form || 'N/A'} (${split.goalsScored} GF in ${split.matchesCounted} ${label} games)`,
      );
    }
    if (split.avgGoalsAgainst !== null && split.avgGoalsAgainst >= 1.6) {
      weak.push(
        `${teamName} porous ${label} split: ${split.goalsConceded} GA in ${split.matchesCounted} ${label} games`,
      );
    }
  }

  if (standingRow) {
    if (standingRow.position <= 4) {
      strong.push(`${teamName} top-4 league standing (#${standingRow.position}, ${standingRow.points} pts)`);
    } else if (standingRow.position >= 15) {
      weak.push(`${teamName} lower-table standing (#${standingRow.position}, ${standingRow.points} pts)`);
    }
  }

  return { strong, weak };
}

/**
 * Strong vs. Weak Mismatch Engine across 6 dimensions:
 * 1. Attacking Output
 * 2. Defensive Vulnerability
 * 3. Home vs. Away Split
 * 4. Set-Piece & Corners / Cards Profile
 * 5. Half-Time / Second-Half Trends
 * 6. Squad & Tactical Mismatches
 *
 * @param {object} [params]
 * @param {string} [params.homeTeam]
 * @param {string} [params.awayTeam]
 * @param {string} [params.competition]
 * @param {any} [params.structured]
 * @param {any} [params.statsSearch]
 * @param {any} [params.oddsSearch]
 * @param {any} [params.injurySearch]
 * @param {boolean} [params.useLlmExtraction=true]
 * @param {boolean} [params.bypassCache=false]
 */
export async function analyzeTeamStrengthsAndWeaknesses({
  homeTeam,
  awayTeam,
  competition = '',
  structured = null,
  statsSearch = null,
  oddsSearch = null,
  injurySearch = null,
  useLlmExtraction = true,
  bypassCache = false,
} = {}) {
  const cleanHome = typeof homeTeam === 'string' ? homeTeam.trim() : '';
  const cleanAway = typeof awayTeam === 'string' ? awayTeam.trim() : '';
  const cleanComp = typeof competition === 'string' ? competition.trim() : '';

  if (!cleanHome || !cleanAway) {
    return {
      ok: false,
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      mismatchSummary: { homeStrong: [], homeWeak: [], awayStrong: [], awayWeak: [] },
      dimensions: {},
      sources: [],
      limitations: ['Both homeTeam and awayTeam are required for mismatch analysis.'],
    };
  }

  // If called standalone without pre-fetched search packets, gather structured + 3 parallel searches
  let activeStructured = structured;
  let activeStats = statsSearch;
  let activeOdds = oddsSearch;
  let activeInjury = injurySearch;

  if (!activeStats && !activeOdds && !activeInjury) {
    const [fdOrAf, multi] = await Promise.all([
      (async () => {
        if (process.env.FOOTBALL_DATA_API_KEY?.trim()) {
          const fd = await fetchFootballDataTeamMatchesAndStandings({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            competition: cleanComp,
          }).catch(() => null);
          if (fd) return fd;
        }
        if (process.env.API_FOOTBALL_KEY?.trim()) {
          const af = await fetchApiFootballMatchContext({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            competition: cleanComp,
          }).catch(() => null);
          if (af) return af;
        }
        const espn = await fetchEspnMatchContext({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
        }).catch(() => null);
        if (espn) return espn;
        return null;
      })(),
      runMultiMarketMatchSearch({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        competition: cleanComp,
        bypassCache,
      }),
    ]);

    activeStructured = activeStructured || fdOrAf;
    activeStats = multi.statsSearch;
    activeOdds = multi.oddsSearch;
    activeInjury = multi.injurySearch;
  }

  const detHome = deriveDeterministicTeamSignals(
    cleanHome,
    activeStructured?.homeForm,
    'homeSplit',
    activeStructured?.standings?.home,
  );
  const detAway = deriveDeterministicTeamSignals(
    cleanAway,
    activeStructured?.awayForm,
    'awaySplit',
    activeStructured?.standings?.away,
  );

  const combinedSources = [];
  const seen = new Set();
  for (const s of [
    ...(activeStats?.sources || []),
    ...(activeOdds?.sources || []),
    ...(activeInjury?.sources || []),
  ]) {
    if (s?.url && !seen.has(s.url)) {
      seen.add(s.url);
      combinedSources.push(s);
    }
  }

  const compactChannel = (title, res, limit = 4) => {
    const srcs = (res?.sources || []).slice(0, limit);
    if (!srcs.length) return null;
    const lines = srcs.map((s, i) => `[${i + 1}] ${s.title}: ${(s.snippet || '').slice(0, 320)}`);
    return `=== ${title} ===\n${lines.join('\n')}`;
  };

  const evidenceBrief = [
    compactChannel('TEAM STATS, xG, SPLITS, CORNERS & CARDS', activeStats, 4),
    compactChannel('MARKET LINES & ODDS MOVEMENT', activeOdds, 3),
    compactChannel('INJURIES, SUSPENSIONS & LINEUPS', activeInjury, 4),
  ]
    .filter(Boolean)
    .join('\n\n');

  const deterministicDimensionSummary = {
    attackingOutput: {
      home: activeStructured?.homeForm?.overallLast5
        ? `${activeStructured.homeForm.overallLast5.avgGoalsFor ?? '?'} GF/g`
        : 'Via web stats',
      away: activeStructured?.awayForm?.overallLast5
        ? `${activeStructured.awayForm.overallLast5.avgGoalsFor ?? '?'} GF/g`
        : 'Via web stats',
    },
    defensiveVulnerability: {
      home: activeStructured?.homeForm?.overallLast5
        ? `${activeStructured.homeForm.overallLast5.avgGoalsAgainst ?? '?'} GA/g (${activeStructured.homeForm.overallLast5.cleanSheetRate ?? '?'}% CS)`
        : 'Via web stats',
      away: activeStructured?.awayForm?.overallLast5
        ? `${activeStructured.awayForm.overallLast5.avgGoalsAgainst ?? '?'} GA/g (${activeStructured.awayForm.overallLast5.cleanSheetRate ?? '?'}% CS)`
        : 'Via web stats',
    },
    homeAwaySplit: {
      home: activeStructured?.homeForm?.homeSplit?.form || 'Via web stats',
      away: activeStructured?.awayForm?.awaySplit?.form || 'Via web stats',
    },
    cornersAndCards: 'Extracted from stats/odds sources',
    halfTimeTrends: {
      home: activeStructured?.homeForm?.overallLast5?.firstHalfGoalsFor ?? 'Via web stats',
      away: activeStructured?.awayForm?.overallLast5?.firstHalfGoalsFor ?? 'Via web stats',
    },
    squadMismatches: 'Extracted from injury/lineup sources',
  };

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (!useLlmExtraction || !geminiKey || !evidenceBrief) {
    return {
      ok: true,
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      competition: activeStructured?.competition || cleanComp || 'Unspecified Competition',
      mismatchSummary: {
        homeStrong: detHome.strong,
        homeWeak: detHome.weak,
        awayStrong: detAway.strong,
        awayWeak: detAway.weak,
      },
      dimensions: deterministicDimensionSummary,
      sources: combinedSources,
    };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey: geminiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const extractPayload = {
      contents: [
        `Match: ${cleanHome} (Home) vs ${cleanAway} (Away) | Competition: ${cleanComp || 'Football'}`,
        detHome.strong.length || detHome.weak.length || detAway.strong.length || detAway.weak.length
          ? `Structured Signals:\nHome Strong: ${detHome.strong.join('; ')}\nHome Weak: ${detHome.weak.join('; ')}\nAway Strong: ${detAway.strong.join('; ')}\nAway Weak: ${detAway.weak.join('; ')}`
          : null,
        evidenceBrief,
      ]
        .filter(Boolean)
        .join('\n\n'),
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Compare Strong vs. Weak profiles for Home and Away teams across all 6 dimensions: ' +
          '(1) Attacking Output, (2) Defensive Vulnerability, (3) Home vs. Away Split, ' +
          '(4) Corners & Cards averages, (5) Half-Time / 2nd-Half trends, (6) Squad injuries/suspensions. ' +
          'Extract concise bullet points directly from the provided context. Never invent stats.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            homeStrong: { type: Type.ARRAY, items: { type: Type.STRING } },
            homeWeak: { type: Type.ARRAY, items: { type: Type.STRING } },
            awayStrong: { type: Type.ARRAY, items: { type: Type.STRING } },
            awayWeak: { type: Type.ARRAY, items: { type: Type.STRING } },
            attacking_mismatch: { type: Type.STRING },
            defensive_mismatch: { type: Type.STRING },
            home_away_split: { type: Type.STRING },
            corners_cards_profile: { type: Type.STRING },
            halftime_trends: { type: Type.STRING },
            squad_tactical_mismatches: { type: Type.STRING },
          },
          required: ['homeStrong', 'homeWeak', 'awayStrong', 'awayWeak'],
        },
      },
    };

    let extractRes = null;
    try {
      extractRes = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        ...extractPayload,
      });
    } catch (primaryErr) {
      const status = primaryErr && typeof primaryErr === 'object' ? primaryErr.status : null;
      if (status === 429 || status === 503) {
        extractRes = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          ...extractPayload,
        });
      } else {
        throw primaryErr;
      }
    }

    const parsed = JSON.parse((extractRes.text || '{}').trim());
    return {
      ok: true,
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      competition: activeStructured?.competition || cleanComp || 'Unspecified Competition',
      mismatchSummary: {
        homeStrong: parsed.homeStrong?.length ? parsed.homeStrong : detHome.strong,
        homeWeak: parsed.homeWeak?.length ? parsed.homeWeak : detHome.weak,
        awayStrong: parsed.awayStrong?.length ? parsed.awayStrong : detAway.strong,
        awayWeak: parsed.awayWeak?.length ? parsed.awayWeak : detAway.weak,
      },
      dimensions: {
        attackingOutput: parsed.attacking_mismatch || deterministicDimensionSummary.attackingOutput,
        defensiveVulnerability:
          parsed.defensive_mismatch || deterministicDimensionSummary.defensiveVulnerability,
        homeAwaySplit: parsed.home_away_split || deterministicDimensionSummary.homeAwaySplit,
        cornersAndCards:
          parsed.corners_cards_profile || deterministicDimensionSummary.cornersAndCards,
        halfTimeTrends: parsed.halftime_trends || deterministicDimensionSummary.halfTimeTrends,
        squadMismatches:
          parsed.squad_tactical_mismatches || deterministicDimensionSummary.squadMismatches,
      },
      sources: combinedSources,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'LLM mismatch extraction unavailable';
    return {
      ok: true,
      homeTeam: cleanHome,
      awayTeam: cleanAway,
      competition: activeStructured?.competition || cleanComp || 'Unspecified Competition',
      mismatchSummary: {
        homeStrong: detHome.strong,
        homeWeak: detHome.weak,
        awayStrong: detAway.strong,
        awayWeak: detAway.weak,
      },
      dimensions: deterministicDimensionSummary,
      sources: combinedSources,
      limitations: [errMsg],
    };
  }
}

/**
 * Gathers a complete pre-match intelligence packet in parallel:
 * 1. Last 5 matches form, home/away splits, clean-sheet & half-time rates
 * 2. Head-to-Head (H2H) history & League table standings
 * 3. 3 parallel targeted deep searches: Stats/xG/Corners/Cards + Market Odds/Lines + Injuries/Lineups
 * 4. Deterministic 6-dimension Strong vs. Weak mismatch profile
 *
 * @param {object} [params]
 * @param {string} [params.homeTeam]
 * @param {string} [params.awayTeam]
 * @param {string} [params.competition]
 * @param {string} [params.date]
 * @param {boolean} [params.bypassCache=false]
 */
export async function getMatchPredictionContext({
  homeTeam,
  awayTeam,
  competition = '',
  date = '',
  bypassCache = false,
  skipWebSearch = false,
} = {}) {
  const cleanHome = typeof homeTeam === 'string' ? homeTeam.trim() : '';
  const cleanAway = typeof awayTeam === 'string' ? awayTeam.trim() : '';
  const cleanComp = typeof competition === 'string' ? competition.trim() : '';

  if (!cleanHome || !cleanAway) {
    return getFixturesAndLiveScores({ date, league: cleanComp, team: cleanHome || cleanAway, bypassCache });
  }

  const structuredKey = `match-ctx-v2:${cleanHome.toLowerCase()}:${cleanAway.toLowerCase()}:${cleanComp.toLowerCase()}`;

  // Fetch 6-hour cached structured data (Football-Data -> API-Football -> ESPN Soccer API) AND optional 3 parallel multi-market deep searches
  const [structuredRes, multiMarket] = await Promise.all([
    standingsH2HCache.getOrCompute(
      structuredKey,
      CACHE_TTLS.STANDINGS_H2H,
      async () => {
        if (process.env.FOOTBALL_DATA_API_KEY?.trim()) {
          const fd = await fetchFootballDataTeamMatchesAndStandings({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            competition: cleanComp,
          }).catch(() => null);
          if (fd) return fd;
        }
        if (process.env.API_FOOTBALL_KEY?.trim()) {
          const af = await fetchApiFootballMatchContext({
            homeTeam: cleanHome,
            awayTeam: cleanAway,
            competition: cleanComp,
          }).catch(() => null);
          if (af) return af;
        }
        const espn = await fetchEspnMatchContext({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
        }).catch(() => null);
        if (espn) return espn;
        return null;
      },
      { bypassCache },
    ),
    skipWebSearch
      ? Promise.resolve({ statsSearch: null, oddsSearch: null, injurySearch: null })
      : runMultiMarketMatchSearch({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          bypassCache,
        }),
  ]);

  const structured = structuredRes.value;
  const { statsSearch, oddsSearch, injurySearch } = multiMarket;
  const mismatchAnalysis = await analyzeTeamStrengthsAndWeaknesses({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition: cleanComp,
    structured,
    statsSearch,
    oddsSearch,
    injurySearch,
    useLlmExtraction: false,
    bypassCache,
  });

  const combinedSources = [];
  const seenUrls = new Set();
  const contextBlocks = [];
  let citationIdx = 1;

  if (structured) {
    const sUrl =
      structured.provider === 'api-football'
        ? 'https://www.api-football.com/'
        : structured.provider === 'espn-soccer-api'
          ? 'https://www.espn.com/soccer/'
          : 'https://www.football-data.org/';

    const summaryLines = [
      `[${citationIdx}] Structured Match Intelligence (${structured.provider} — ${structured.competition})`,
      structured.kickoffUtc
        ? `Scheduled Kickoff (CAT / Africa/Lusaka): ${formatZambiaDateTimeCAT(structured.kickoffUtc)} (ISO: ${structured.kickoffUtc})`
        : null,
      structured.standings?.home || structured.standings?.away
        ? `Standings: ${cleanHome} Pos ${structured.standings.home?.position ?? '?'} (${structured.standings.home?.points ?? '?'} pts, GD ${structured.standings.home?.goalDifference ?? '?'}) vs ${cleanAway} Pos ${structured.standings.away?.position ?? '?'} (${structured.standings.away?.points ?? '?'} pts, GD ${structured.standings.away?.goalDifference ?? '?'})${structured.standings.pointsGap !== null ? ` | Points gap: ${structured.standings.pointsGap}` : ''}`
        : null,
      structured.homeForm
        ? `${cleanHome} Last 5: ${structured.homeForm.overallLast5.form || 'N/A'} (${structured.homeForm.overallLast5.goalsScored} GF / ${structured.homeForm.overallLast5.goalsConceded} GA, CS ${structured.homeForm.overallLast5.cleanSheetRate ?? '?'}%, BTTS ${structured.homeForm.overallLast5.bttsRate ?? '?'}%, O2.5 ${structured.homeForm.overallLast5.over25Rate ?? '?'}%) | Home split: ${structured.homeForm.homeSplit.form || 'N/A'} (${structured.homeForm.homeSplit.goalsScored} GF / ${structured.homeForm.homeSplit.goalsConceded} GA)`
        : null,
      structured.awayForm
        ? `${cleanAway} Last 5: ${structured.awayForm.overallLast5.form || 'N/A'} (${structured.awayForm.overallLast5.goalsScored} GF / ${structured.awayForm.overallLast5.goalsConceded} GA, CS ${structured.awayForm.overallLast5.cleanSheetRate ?? '?'}%, BTTS ${structured.awayForm.overallLast5.bttsRate ?? '?'}%, O2.5 ${structured.awayForm.overallLast5.over25Rate ?? '?'}%) | Away split: ${structured.awayForm.awaySplit.form || 'N/A'} (${structured.awayForm.awaySplit.goalsScored} GF / ${structured.awayForm.awaySplit.goalsConceded} GA)`
        : null,
      structured.h2h?.recentMeetings?.length
        ? `H2H Recent: ${structured.h2h.recentMeetings.map((m) => `${m.date} ${m.home} ${m.score} ${m.away}`).join(' | ')}`
        : null,
    ].filter(Boolean);

    contextBlocks.push(summaryLines.join('\n'));
    combinedSources.push({
      title: `${cleanHome} vs ${cleanAway} — ${structured.provider} Standings, Form & H2H`,
      url: sUrl,
      snippet: summaryLines.slice(1).join(' · ').slice(0, 220),
      favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(new URL(sUrl).hostname)}&sz=64`,
      provider: structured.provider,
    });
    seenUrls.add(sUrl);
    citationIdx += 1;
  }

  // Merge categorized web results: Stats/xG/Corners/Cards, Market Odds/Lines, Injuries/Lineups
  const taggedGroups = [
    { label: 'Stats, Splits, Corners & Cards', res: statsSearch, maxTake: 4 },
    { label: 'Market Lines & Odds Movement', res: oddsSearch, maxTake: 3 },
    { label: 'Injuries, Suspensions & Lineups', res: injurySearch, maxTake: 4 },
  ];

  for (const group of taggedGroups) {
    const res = group.res;
    if (!res?.sources?.length) continue;

    // Extract verified full content blocks from search llmContext when available
    const contentByUrl = new Map();
    if (typeof res.llmContext === 'string') {
      const blocks = res.llmContext.split(/\n{2,}(?=\[\d+\]\s)/);
      for (const b of blocks) {
        const u = b.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
        const c = b.match(/^Content:\s*([\s\S]+)$/m)?.[1]?.trim();
        if (u && c) contentByUrl.set(u, c);
      }
    }

    for (const src of res.sources.slice(0, group.maxTake)) {
      if (!src?.url || seenUrls.has(src.url)) continue;
      seenUrls.add(src.url);
      combinedSources.push(src);
      const body = contentByUrl.get(src.url) || src.snippet;
      const verifyTag = src.verified ? ' | Verified Full Article' : '';
      contextBlocks.push(
        `[${citationIdx}] [${group.label}] ${src.title}\nSource: ${src.provider}${verifyTag} | URL: ${src.url}\nContent: ${body}`,
      );
      citationIdx += 1;
    }
  }

  const packet = {
    ok: combinedSources.length > 0,
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition: structured?.competition || cleanComp || 'Unspecified Competition',
    structuredProvider: structured?.provider || null,
    cached:
      structuredRes.cached &&
      Boolean(statsSearch?.cached) &&
      Boolean(oddsSearch?.cached) &&
      Boolean(injurySearch?.cached),
    standings: structured?.standings || null,
    homeForm: structured?.homeForm || null,
    awayForm: structured?.awayForm || null,
    h2h: structured?.h2h || null,
    kickoffUtc: structured?.kickoffUtc || null,
    mismatchAnalysis,
    llmContext:
      contextBlocks.length > 0
        ? contextBlocks.join('\n\n')
        : `No pre-match intelligence could be retrieved for ${cleanHome} vs ${cleanAway}.`,
    sources: combinedSources,
    limitations: structured
      ? []
      : ['Structured football API keys not configured or competition outside free tier; 6-dimension stats, odds lines, and injury intel gathered via multi-market deep search.'],
  };

  ingestStructuredMatchContext(packet);
  return packet;
}

function formatStructuredPacketFromApi({ structured, cleanHome, cleanAway, cleanComp }) {
  const sUrl =
    structured.provider === 'api-football'
      ? 'https://www.api-football.com/'
      : structured.provider === 'espn-soccer-api'
        ? 'https://www.espn.com/soccer/'
        : 'https://www.football-data.org/';

  const summaryLines = [
    `[1] Structured Match Intelligence (${structured.provider} — ${structured.competition})`,
    structured.kickoffUtc
      ? `Scheduled Kickoff (CAT / Africa/Lusaka): ${formatZambiaDateTimeCAT(structured.kickoffUtc)} (ISO: ${structured.kickoffUtc})`
      : null,
    structured.standings?.home || structured.standings?.away
      ? `Standings: ${cleanHome} Pos ${structured.standings.home?.position ?? '?'} (${structured.standings.home?.points ?? '?'} pts, GD ${structured.standings.home?.goalDifference ?? '?'}) vs ${cleanAway} Pos ${structured.standings.away?.position ?? '?'} (${structured.standings.away?.points ?? '?'} pts, GD ${structured.standings.away?.goalDifference ?? '?'})${structured.standings.pointsGap !== null ? ` | Points gap: ${structured.standings.pointsGap}` : ''}`
      : null,
    structured.homeForm
      ? `${cleanHome} Last 5: ${structured.homeForm.overallLast5.form || 'N/A'} (${structured.homeForm.overallLast5.goalsScored} GF / ${structured.homeForm.overallLast5.goalsConceded} GA)`
      : null,
    structured.awayForm
      ? `${cleanAway} Last 5: ${structured.awayForm.overallLast5.form || 'N/A'} (${structured.awayForm.overallLast5.goalsScored} GF / ${structured.awayForm.overallLast5.goalsConceded} GA)`
      : null,
    structured.h2h?.recentMeetings?.length
      ? `H2H Recent: ${structured.h2h.recentMeetings.map((m) => `${m.date} ${m.home} ${m.score} ${m.away}`).join(' | ')}`
      : null,
  ].filter(Boolean);

  return {
    ok: true,
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition: structured.competition || cleanComp || 'Global Football',
    structuredProvider: structured.provider,
    cached: false,
    standings: structured.standings || null,
    homeForm: structured.homeForm || null,
    awayForm: structured.awayForm || null,
    h2h: structured.h2h || null,
    kickoffUtc: structured.kickoffUtc || null,
    llmContext: summaryLines.join('\n'),
    sources: [
      {
        title: `${cleanHome} vs ${cleanAway} — ${structured.provider} Standings, Form & H2H`,
        url: sUrl,
        snippet: summaryLines.slice(1).join(' · ').slice(0, 220),
        favicon: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(new URL(sUrl).hostname)}&sz=64`,
        provider: structured.provider,
      },
    ],
    limitations: [],
  };
}

const FOOTBALL_API_LIVE_TTL_MS = 30 * 60 * 1000; // 30 minutes for live fixtures
const FOOTBALL_API_STATIC_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours for upcoming / finished fixtures

function inferLiveMatchFromStructured(structured) {
  if (!structured || typeof structured !== 'object') return false;
  const statusStr = String(structured.status || structured.matchStatus || '').toUpperCase();
  if (/^(LIVE|1H|HT|2H|ET|BT|P|PEN|IN_PLAY|PAUSED)$/.test(statusStr)) {
    return true;
  }
  if (structured.kickoffUtc) {
    const kMs = Date.parse(structured.kickoffUtc);
    const nowMs = Date.now();
    if (!Number.isNaN(kMs) && kMs <= nowMs && nowMs - kMs <= 135 * 60 * 1000) {
      return true;
    }
  }
  return false;
}

/**
 * Resilient Check 3 (Football API): Queries official Football APIs (`API_FOOTBALL_KEY`,
 * `FOOTBALL_DATA_API_KEY`) using Africa/Lusaka (`CAT`) date boundaries and canonicalized
 * team names, checks persistent SQLite `provider_lookup_cache` (`30m` live / `6h` upcoming-finished),
 * honors shared `provider_cooldowns`, and cleanly fails over to live `pulselive-pl-api` / `espn-soccer-api`.
 */
export async function fetchStrictFootballApiMatchContext({
  homeTeam,
  awayTeam,
  competition = '',
  date = '',
  timeoutMs = API_TIMEOUT_MS,
  bypassCache = false,
} = {}) {
  const startedAt = Date.now();
  const cleanHome = resolveCanonicalTeamDisplayName(homeTeam);
  const cleanAway = resolveCanonicalTeamDisplayName(awayTeam);
  const cleanComp = typeof competition === 'string' ? competition.trim() : '';
  const rawDatePart = String(date || '').slice(0, 10);
  const targetDateCat = isValidIsoDateString(rawDatePart) ? rawDatePart : getTodayIsoDate();

  if (!cleanHome || !cleanAway) {
    return {
      ok: false,
      status: 'failed',
      provider: 'none',
      matchContext: null,
      completedMatches: [],
      cached: false,
      cacheHit: false,
      latencyMs: 0,
      reason: 'Missing homeTeam or awayTeam for Football API lookup',
    };
  }

  const afToken = sanitizeApiToken(process.env.API_FOOTBALL_KEY, 'API_FOOTBALL_KEY');
  const fdToken = sanitizeApiToken(process.env.FOOTBALL_DATA_API_KEY, 'FOOTBALL_DATA_API_KEY');
  const hasApiFootballRaw = Boolean(process.env.API_FOOTBALL_KEY?.trim());
  const hasFootballDataRaw = Boolean(process.env.FOOTBALL_DATA_API_KEY?.trim());

  const fixtureKey = normalizeFixtureLookupKey({
    homeTeam: cleanHome,
    awayTeam: cleanAway,
    competition: cleanComp,
  });
  const cacheKey = `strict-fapi-v3:${fixtureKey}:${targetDateCat}`;

  if (!bypassCache) {
    const sqliteHit = fixtureKey
      ? getProviderLookupCache({
          sourceType: 'footballApi',
          fixtureKey,
          matchDateCat: targetDateCat,
        })
      : null;

    if (sqliteHit?.hit && sqliteHit.payload?.ok && sqliteHit.payload?.matchContext) {
      return {
        ...sqliteHit.payload,
        cached: true,
        cacheHit: true,
        cachedAtCat: sqliteHit.cachedAtCat,
        latencyMs: 0,
      };
    }

    const cachedHit = standingsH2HCache.get(cacheKey);
    if (cachedHit && cachedHit.ok && cachedHit.matchContext) {
      return {
        ...cachedHit,
        cached: true,
        cacheHit: true,
        latencyMs: 0,
      };
    }
  }

  const errors = [];
  const providerNotes = [];
  let anyTimeout = false;

  const tryApi = async (name, fn) => {
    if (isProviderCoolingDown(name)) {
      const cdInfo = getProviderCooldownInfo(name);
      const remSec = Math.max(1, Math.ceil((cdInfo?.remainingMs || 0) / 1000));
      const skipMsg = `${name} skipped (cooldown ${remSec}s${cdInfo?.httpStatus ? `, HTTP ${cdInfo.httpStatus}` : ''})`;
      providerNotes.push(skipMsg);
      errors.push(skipMsg);
      return null;
    }

    try {
      await paceProviderCall(`fapi:${name}`, 200);
      const structured = await fn();
      if (!structured) {
        errors.push(`${name}: No fixture/form data returned for ${cleanHome} vs ${cleanAway}`);
        return null;
      }
      const hasUsefulData = Boolean(
        structured.homeForm?.overallLast5?.matchesCounted > 0 ||
          structured.awayForm?.overallLast5?.matchesCounted > 0 ||
          structured.standings?.home ||
          structured.standings?.away ||
          structured.kickoffUtc,
      );
      if (!hasUsefulData) {
        errors.push(`${name}: Returned empty fixture/form/standings data for ${cleanHome} vs ${cleanAway}`);
        return null;
      }
      clearProviderCooldown(name);
      return structured;
    } catch (err) {
      const isTimeout = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
      if (isTimeout) anyTimeout = true;
      const rawMsg = isTimeout
        ? `Timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : 'Football API error';
      const isSuspended =
        err?.code === 'ACCOUNT_SUSPENDED' ||
        err?.httpStatus === 403 ||
        /account is suspended/i.test(rawMsg);
      const isQuotaOrBlock =
        isSuspended ||
        err?.httpStatus === 429 ||
        err?.httpStatus === 432 ||
        err?.httpStatus === 401 ||
        err?.httpStatus === 402 ||
        err?.httpStatus === 400 ||
        /resource_exhausted|quota|rate limit|invalid.*token/i.test(rawMsg);

      if (isQuotaOrBlock && !err?.isLocalBudgetGuard) {
        const inferredStatus =
          err?.httpStatus ??
          (isSuspended ? 403 : /invalid.*token/i.test(rawMsg) ? 401 : null);
        recordProviderCooldown(name, {
          httpStatus: inferredStatus,
          reason: rawMsg,
          cooldownMs:
            typeof err?.retryAfterMs === 'number' && err.retryAfterMs > 0
              ? err.retryAfterMs
              : null,
        });
      }

      if (isSuspended && name === 'api-football') {
        const note = 'API-Football account suspended (403/access); cooled down & failing over to secondary football data provider';
        providerNotes.push(note);
        logger.info(`Football API provider status: ${note}`);
      } else if (err?.httpStatus === 400 || err?.httpStatus === 401 || err?.httpStatus === 429 || err?.httpStatus === 432) {
        providerNotes.push(`${name} returned HTTP ${err.httpStatus}; cooled down & failing over`);
      }
      errors.push(`${name}: ${rawMsg}`);
      return null;
    }
  };

  let structured = null;
  const failedProviders = [];
  if (hasApiFootballRaw) {
    if (!afToken.valid) {
      errors.push(`api-football: ${afToken.reason}`);
      providerNotes.push(`api-football: ${afToken.reason}`);
      failedProviders.push('api-football');
    } else {
      structured = await tryApi('api-football', () =>
        fetchApiFootballMatchContext({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          date: targetDateCat,
          timeoutMs,
          strictErrors: true,
        }),
      );
      if (!structured) failedProviders.push('api-football');
    }
  }

  if (!structured && hasFootballDataRaw) {
    if (!fdToken.valid) {
      errors.push(`football-data.org: ${fdToken.reason}`);
      providerNotes.push(`football-data.org: ${fdToken.reason}`);
      failedProviders.push('football-data.org');
    } else {
      structured = await tryApi('football-data.org', () =>
        fetchFootballDataTeamMatchesAndStandings({
          homeTeam: cleanHome,
          awayTeam: cleanAway,
          competition: cleanComp,
          date: targetDateCat,
          timeoutMs,
          strictErrors: true,
        }),
      );
      if (!structured) failedProviders.push('football-data.org');
    }
  }

  // Live public structured failover: Pulselive PL/PL2/EFL API + ESPN Soccer API
  const isYouthQuery =
    isYouthOrAcademyHint(cleanHome) ||
    isYouthOrAcademyHint(cleanAway) ||
    isYouthOrAcademyHint(cleanComp);

  if (!structured && isYouthQuery) {
    structured = await tryApi('pulselive-pl-api', () =>
      fetchPulseliveMatchContext({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        competition: cleanComp,
      }),
    );
  }

  if (!structured) {
    structured = await tryApi('espn-soccer-api', () =>
      fetchEspnMatchContext({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        competition: cleanComp,
      }),
    );
  }

  if (!structured && !isYouthQuery) {
    structured = await tryApi('pulselive-pl-api', () =>
      fetchPulseliveMatchContext({
        homeTeam: cleanHome,
        awayTeam: cleanAway,
        competition: cleanComp,
      }),
    );
  }

  if (!structured) {
    return {
      ok: false,
      status: anyTimeout ? 'timeout' : 'failed',
      provider: [
        hasApiFootballRaw ? 'api-football' : null,
        hasFootballDataRaw ? 'football-data.org' : null,
        'espn-soccer-api',
        'pulselive-pl-api',
      ]
        .filter(Boolean)
        .join('+'),
      providerNotes,
      matchContext: null,
      completedMatches: [],
      cached: false,
      cacheHit: false,
      matchDateCat: targetDateCat,
      latencyMs: Date.now() - startedAt,
      reason: errors.join('; ') || `No fixture/form data returned for ${cleanHome} vs ${cleanAway}`,
    };
  }

  const completedMatches = Array.isArray(structured.rawCompletedMatches)
    ? structured.rawCompletedMatches
    : [];
  const packet = formatStructuredPacketFromApi({
    structured,
    cleanHome,
    cleanAway,
    cleanComp,
  });

  if (failedProviders.length > 0) {
    logger.info(
      `Football API resolved via failover "${structured.provider}" (switched from ${failedProviders.join(', ')})`,
      providerNotes.join('; ') || `${failedProviders.join(', ')} unavailable`,
    );
  }

  const isLiveFixture = inferLiveMatchFromStructured(structured);
  const ttlMs = isLiveFixture ? FOOTBALL_API_LIVE_TTL_MS : FOOTBALL_API_STATIC_TTL_MS;

  const payload = {
    ok: true,
    status: 'ok',
    provider: structured.provider,
    fallbackFrom: failedProviders.length > 0 ? failedProviders.join('+') : null,
    providerNotes,
    matchContext: packet,
    completedMatches,
    isLiveFixture,
    matchDateCat: targetDateCat,
    cached: false,
    cacheHit: false,
    latencyMs: Date.now() - startedAt,
    reason: null,
  };

  standingsH2HCache.set(cacheKey, payload, ttlMs);
  if (fixtureKey) {
    setProviderLookupCache({
      sourceType: 'footballApi',
      fixtureKey,
      matchDateCat: targetDateCat,
      provider: structured.provider,
      statusTag: isLiveFixture ? 'live' : 'upcoming_or_finished',
      payload,
      ttlMs,
    });
  }
  return payload;
}

/**
 * Health check helper for `GET /api/health/checks` verifying API_FOOTBALL_KEY,
 * FOOTBALL_DATA_API_KEY, and live ESPN Soccer API failover connectivity.
 */
export async function checkFootballApiHealth({ probe = true, timeoutMs = 4500 } = {}) {
  const startedAt = Date.now();
  const afToken = sanitizeApiToken(process.env.API_FOOTBALL_KEY, 'API_FOOTBALL_KEY');
  const fdToken = sanitizeApiToken(process.env.FOOTBALL_DATA_API_KEY, 'FOOTBALL_DATA_API_KEY');
  const hasAfRaw = Boolean(process.env.API_FOOTBALL_KEY?.trim());
  const hasFdRaw = Boolean(process.env.FOOTBALL_DATA_API_KEY?.trim());

  if (!probe) {
    const names = [
      afToken.valid ? 'api-football' : null,
      fdToken.valid ? 'football-data.org' : null,
      'espn-soccer-api',
    ].filter(Boolean);
    return {
      ok: true,
      status: 'configured',
      symbol: '✅',
      apiFootballConfigured: afToken.valid,
      footballDataConfigured: fdToken.valid,
      providers: names,
      catDate: getTodayIsoDate(),
      latencyMs: Date.now() - startedAt,
      reason: `Configured Football API sources: ${names.join(', ')}`,
    };
  }

  const probeDetails = [];
  let anyOk = false;
  let activeProvider = null;

  if (hasAfRaw) {
    if (!afToken.valid) {
      probeDetails.push(`api-football: ${afToken.reason}`);
    } else if (isProviderCoolingDown('api-football')) {
      const cdInfo = getProviderCooldownInfo('api-football');
      probeDetails.push(`api-football: skipped (${cdInfo?.reason || 'cooldown active'})`);
    } else {
      try {
        const statusJson = await fetchJsonWithTimeout(
          'https://v3.football.api-sports.io/status',
          { 'x-apisports-key': afToken.token },
          Math.min(timeoutMs, 3000),
        );
        if (statusJson?.errors && Object.keys(statusJson.errors).length > 0) {
          const errStr = JSON.stringify(statusJson.errors).slice(0, 120);
          if (/suspend/i.test(errStr)) {
            logger.info('Health check notice: API-Football account suspended; checking secondary Football feeds');
            recordProviderCooldown('api-football', {
              httpStatus: 403,
              reason: 'API-Football account suspended; using backup football feed',
              cooldownMs: 6 * 60 * 60 * 1000,
            });
          }
          probeDetails.push(`api-football: ${errStr}`);
        } else {
          clearProviderCooldown('api-football');
          anyOk = true;
          activeProvider = 'api-football';
          const reqs = statusJson?.response?.requests;
          probeDetails.push(
            reqs
              ? `api-football live (${reqs.current}/${reqs.limit_day} daily calls)`
              : 'api-football live (HTTP 200)',
          );
        }
      } catch (err) {
        probeDetails.push(`api-football: ${err instanceof Error ? err.message : 'Connection failed'}`);
      }
    }
  }

  if (hasFdRaw) {
    if (!fdToken.valid) {
      probeDetails.push(`football-data.org: ${fdToken.reason}`);
    } else if (isProviderCoolingDown('football-data.org')) {
      const cdInfo = getProviderCooldownInfo('football-data.org');
      probeDetails.push(`football-data.org: skipped (${cdInfo?.reason || 'rate-limit cooldown active'})`);
    } else {
      try {
        const compJson = await fetchJsonWithTimeout(
          buildFootballDataUrl('/v4/competitions/PL'),
          { 'X-Auth-Token': fdToken.token },
          timeoutMs,
        );
        if (compJson?.id) {
          anyOk = true;
          activeProvider = activeProvider || 'football-data.org';
          probeDetails.push('football-data.org live (HTTP 200)');
        } else {
          probeDetails.push('football-data.org returned unexpected payload');
        }
      } catch (err) {
        probeDetails.push(`football-data.org: ${err instanceof Error ? err.message : 'Connection failed'}`);
      }
    }
  }

  if (!anyOk) {
    try {
      const espnJson = await fetchJsonWithTimeout(
        'https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard',
        {},
        timeoutMs,
      );
      if (espnJson?.leagues?.length || Array.isArray(espnJson?.events)) {
        anyOk = true;
        activeProvider = 'espn-soccer-api';
        probeDetails.push('espn-soccer-api live failover (HTTP 200)');
      } else {
        probeDetails.push('espn-soccer-api returned unexpected payload');
      }
    } catch (err) {
      probeDetails.push(`espn-soccer-api: ${err instanceof Error ? err.message : 'Connection failed'}`);
    }
  }

  return {
    ok: anyOk,
    status: anyOk ? 'ok' : 'failed',
    symbol: anyOk ? '✅' : '❌',
    activeProvider,
    apiFootballConfigured: afToken.valid,
    footballDataConfigured: fdToken.valid,
    catDate: getTodayIsoDate(),
    latencyMs: Date.now() - startedAt,
    reason: probeDetails.join('; '),
  };
}

export function getFootballFeedStatus() {
  return {
    feeds: [
      {
        name: 'football-data.org',
        configured: Boolean(process.env.FOOTBALL_DATA_API_KEY?.trim()),
        tier: 'Free Tier (Top European & International)',
      },
      {
        name: 'api-football',
        configured: Boolean(process.env.API_FOOTBALL_KEY?.trim()),
        tier: 'Free Tier (Global, CAF, K League & Lower Divisions)',
      },
      {
        name: 'espn-soccer-api',
        configured: true,
        tier: 'Zero-Key Public Live Feed (Standings, Schedules, Form & Scores)',
      },
      {
        name: 'pulselive-pl-api',
        configured: true,
        tier: 'Zero-Key Official Premier League / PL2 (U21) / EFL Feed',
      },
    ],
    caches: {
      fixturesLive: { ...fixturesCache.getStats(), ttlLabel: '2 min' },
      standingsH2H: { ...standingsH2HCache.getStats(), ttlLabel: '6 hours (30m live)' },
      sqliteLookupCache: getProviderLookupCacheStats(),
    },
    activeCooldowns: listProviderCooldowns(),
  };
}

export function clearFootballCaches() {
  fixturesCache.clear();
  standingsH2HCache.clear();
}
