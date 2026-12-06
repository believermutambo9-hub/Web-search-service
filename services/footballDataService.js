/**
 * Global Football Intelligence Data Service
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
import {
  getVerifiedArticle,
  runMultiMarketMatchSearch,
  searchWeb,
} from './webSearchService.js';

const API_TIMEOUT_MS = 8000;

const fixturesCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.LIVE_SCORES,
  maxEntries: 200,
});
const standingsH2HCache = new InMemoryTTLCache({
  defaultTtlMs: CACHE_TTLS.STANDINGS_H2H,
  maxEntries: 250,
});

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

function resolveFootballDataCode(league) {
  if (!league || typeof league !== 'string') return null;
  const key = league.trim().toLowerCase();
  return FOOTBALL_DATA_COMPETITIONS[key] || (/^[A-Z0-9]{2,4}$/.test(league.trim()) ? league.trim() : null);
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
  return new Date().toISOString().slice(0, 10);
}

function getCurrentFootballSeasonYear() {
  const now = new Date();
  const month = now.getUTCMonth() + 1;
  const year = now.getUTCFullYear();
  return month >= 7 ? year : year - 1;
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* Football-Data.org v4 Helpers                                               */
/* -------------------------------------------------------------------------- */

async function fetchFootballDataMatches({ date, league, team }) {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (!apiKey) return null;

  const targetDate = date || getTodayIsoDate();
  const code = resolveFootballDataCode(league);
  const url = code
    ? new URL(`https://api.football-data.org/v4/competitions/${encodeURIComponent(code)}/matches`)
    : new URL('https://api.football-data.org/v4/matches');

  url.searchParams.set('dateFrom', targetDate);
  url.searchParams.set('dateTo', targetDate);

  const data = await fetchJsonWithTimeout(url.toString(), { 'X-Auth-Token': apiKey });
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

  return matches.slice(0, 25).map((m) => ({
    id: m.id,
    competition: m.competition?.name || code || 'Football',
    utcDate: m.utcDate,
    status: m.status,
    matchday: m.matchday ?? null,
    homeTeam: m.homeTeam?.shortName || m.homeTeam?.name || 'Home',
    awayTeam: m.awayTeam?.shortName || m.awayTeam?.name || 'Away',
    score:
      m.score?.fullTime?.home !== null && m.score?.fullTime?.home !== undefined
        ? `${m.score.fullTime.home} - ${m.score.fullTime.away}`
        : null,
    provider: 'football-data.org',
  }));
}

async function fetchFootballDataTeamMatchesAndStandings({ homeTeam, awayTeam, competition }) {
  const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  if (!apiKey) return null;

  const code = resolveFootballDataCode(competition);
  if (!code) return null;

  const standingsData = await fetchJsonWithTimeout(
    `https://api.football-data.org/v4/competitions/${encodeURIComponent(code)}/standings`,
    { 'X-Auth-Token': apiKey },
  );

  const table = standingsData?.standings?.[0]?.table || [];
  const findTeamRow = (name) => {
    const n = name.trim().toLowerCase();
    return table.find(
      (r) =>
        r.team?.name?.toLowerCase().includes(n) ||
        r.team?.shortName?.toLowerCase().includes(n) ||
        r.team?.tla?.toLowerCase() === n,
    );
  };

  const homeRow = findTeamRow(homeTeam);
  const awayRow = findTeamRow(awayTeam);

  const fetchLast5 = async (teamId, teamName) => {
    if (!teamId) return null;
    const res = await fetchJsonWithTimeout(
      `https://api.football-data.org/v4/teams/${teamId}/matches?status=FINISHED&limit=10`,
      { 'X-Auth-Token': apiKey },
    );
    const finished = (res?.matches || []).slice(-10);
    return summarizeTeamFormFromFootballData(finished, teamId, teamName);
  };

  const [homeForm, awayForm, upcomingMatch] = await Promise.all([
    fetchLast5(homeRow?.team?.id, homeTeam),
    fetchLast5(awayRow?.team?.id, awayTeam),
    homeRow?.team?.id
      ? fetchJsonWithTimeout(
          `https://api.football-data.org/v4/teams/${homeRow.team.id}/matches?status=SCHEDULED,TIMED,IN_PLAY&limit=5`,
          { 'X-Auth-Token': apiKey },
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  let h2h = null;
  const targetFixture = (upcomingMatch?.matches || []).find(
    (m) =>
      m.homeTeam?.id === awayRow?.team?.id ||
      m.awayTeam?.id === awayRow?.team?.id ||
      m.homeTeam?.name?.toLowerCase().includes(awayTeam.toLowerCase()) ||
      m.awayTeam?.name?.toLowerCase().includes(awayTeam.toLowerCase()),
  );

  if (targetFixture?.id) {
    const h2hData = await fetchJsonWithTimeout(
      `https://api.football-data.org/v4/matches/${targetFixture.id}/head2head?limit=6`,
      { 'X-Auth-Token': apiKey },
    ).catch(() => null);

    if (h2hData?.matches) {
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

  return {
    provider: 'football-data.org',
    competition: standingsData?.competition?.name || code,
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

      // 3. Graceful fallback: web search + SSRF-safe page verification + structured Gemini extraction
      const seasonStart = getCurrentFootballSeasonYear();
      const targetSubject = cleanLeague || `${cleanHome} ${cleanAway}`.trim();
      const standingsQuery = `${targetSubject} table standings ${seasonStart}-${String(seasonStart + 1).slice(-2)} (site:bbc.com/sport/football OR site:espn.com/soccer/standings OR site:skysports.com OR site:sofascore.com)`;

      const searchRes = await searchWeb(standingsQuery, {
        footballEnrich: false,
        deepAnalysis: true,
        maxResults: 5,
        bypassCache,
      });

      const candidates = (searchRes.sources || []).slice(0, 3);
      const fetchedPages = await Promise.all(
        candidates.map((c) => getVerifiedArticle(c.url, c.title, bypassCache).catch(() => null)),
      );

      const pageBlocks = candidates.map((c, idx) => {
        const page = fetchedPages[idx];
        const bodyText = page?.articleTextRetrieved
          ? page.articleExcerpt
          : c.snippet || 'No table text retrieved.';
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

        const extractRes = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Target competition/match: ${cleanLeague || `${cleanHome} vs ${cleanAway}`}\n\nRetrieved standings sources:\n${pageBlocks.join('\n\n---\n\n')}`,
          config: {
            systemInstruction:
              'Extract the current top 10 football league standings rows ONLY from the retrieved source text. ' +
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
        });

        const parsed = JSON.parse((extractRes.text || '{}').trim());
        const extractedRows = Array.isArray(parsed.rows)
          ? parsed.rows
              .slice(0, 10)
              .sort((a, b) => (a.position || 0) - (b.position || 0))
              .map((r) => ({
                position: r.position,
                team: r.team,
                played: r.played ?? null,
                won: r.won ?? null,
                draw: r.draw ?? null,
                lost: r.lost ?? null,
                goalDifference: r.goalDifference ?? null,
                points: r.points,
                isAnalyzedTeam: matchesAnalyzed(r.team || ''),
              }))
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
      } catch {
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
        sequence.push(scored > conceded ? 'W' : scored === conceded ? 'D' : 'L');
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

  return list.slice(0, 25).map((f) => ({
    id: f.fixture?.id,
    competition: `${f.league?.country ? `${f.league.country} · ` : ''}${f.league?.name || 'Football'}`,
    utcDate: f.fixture?.date,
    status: f.fixture?.status?.short || f.fixture?.status?.long || 'SCHEDULED',
    elapsed: f.fixture?.status?.elapsed ?? null,
    homeTeam: f.teams?.home?.name || 'Home',
    awayTeam: f.teams?.away?.name || 'Away',
    score:
      f.goals?.home !== null && f.goals?.home !== undefined
        ? `${f.goals.home} - ${f.goals.away}`
        : null,
    provider: 'api-football',
  }));
}

async function fetchApiFootballMatchContext({ homeTeam, awayTeam, competition }) {
  const apiKey = process.env.API_FOOTBALL_KEY?.trim();
  if (!apiKey) return null;

  const headers = { 'x-apisports-key': apiKey };
  const season = getCurrentFootballSeasonYear();

  const searchTeamId = async (name) => {
    const res = await fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/teams?search=${encodeURIComponent(name)}`,
      headers,
    );
    return res?.response?.[0]?.team || null;
  };

  const [homeInfo, awayInfo] = await Promise.all([
    searchTeamId(homeTeam),
    searchTeamId(awayTeam),
  ]);

  if (!homeInfo?.id || !awayInfo?.id) return null;

  const leagueId = resolveApiFootballLeagueId(competition);

  const [homeLastRes, awayLastRes, h2hRes, standingsRes] = await Promise.all([
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures?team=${homeInfo.id}&last=10`,
      headers,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures?team=${awayInfo.id}&last=10`,
      headers,
    ).catch(() => null),
    fetchJsonWithTimeout(
      `https://v3.football.api-sports.io/fixtures/headtohead?h2h=${homeInfo.id}-${awayInfo.id}&last=6`,
      headers,
    ).catch(() => null),
    leagueId
      ? fetchJsonWithTimeout(
          `https://v3.football.api-sports.io/standings?league=${leagueId}&season=${season}`,
          headers,
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  const summarizeApiFootballForm = (fixtures, teamId, teamName) => {
    const finished = (fixtures || []).filter((f) => ['FT', 'AET', 'PEN'].includes(f.fixture?.status?.short));
    const calc = (arr) => {
      const last = arr.slice(0, 5);
      const seq = [];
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
          seq.push(s > c ? 'W' : s === c ? 'D' : 'L');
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

  const table = standingsRes?.response?.[0]?.league?.standings?.[0] || [];
  const findRow = (id) => table.find((r) => r.team?.id === id) || null;
  const hRow = findRow(homeInfo.id);
  const aRow = findRow(awayInfo.id);

  return {
    provider: 'api-football',
    competition: standingsRes?.response?.[0]?.league?.name || competition || 'Global Football',
    kickoffUtc: null,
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
  };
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
            return buildStructuredFixturesOutput(matches, 'football-data.org', cleanDate, cleanLeague);
          }
        } catch (err) {
          apiErrors.push(`football-data.org: ${err?.message}`);
        }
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
    provider === 'api-football' ? 'https://www.api-football.com/' : 'https://www.football-data.org/';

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
          model: 'gemini-3.1-flash-lite',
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
} = {}) {
  const cleanHome = typeof homeTeam === 'string' ? homeTeam.trim() : '';
  const cleanAway = typeof awayTeam === 'string' ? awayTeam.trim() : '';
  const cleanComp = typeof competition === 'string' ? competition.trim() : '';

  if (!cleanHome || !cleanAway) {
    return getFixturesAndLiveScores({ date, league: cleanComp, team: cleanHome || cleanAway, bypassCache });
  }

  const structuredKey = `match-ctx:${cleanHome.toLowerCase()}:${cleanAway.toLowerCase()}:${cleanComp.toLowerCase()}`;

  // Fetch 6-hour cached structured data AND 3 parallel multi-market deep searches simultaneously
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
        return null;
      },
      { bypassCache },
    ),
    runMultiMarketMatchSearch({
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
        : 'https://www.football-data.org/';

    const summaryLines = [
      `[${citationIdx}] Structured Match Intelligence (${structured.provider} — ${structured.competition})`,
      structured.kickoffUtc ? `Scheduled Kickoff (UTC): ${structured.kickoffUtc}` : null,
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

  return {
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
    ],
    caches: {
      fixturesLive: { ...fixturesCache.getStats(), ttlLabel: '2 min' },
      standingsH2H: { ...standingsH2HCache.getStats(), ttlLabel: '6 hours' },
    },
  };
}

export function clearFootballCaches() {
  fixturesCache.clear();
  standingsH2HCache.clear();
}
