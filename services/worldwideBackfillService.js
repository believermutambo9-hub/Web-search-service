/**
 * Apex 90 — Worldwide Historical Football Backfill Engine
 *
 * Pulls historical matches across global confederations, international tournaments,
 * and domestic divisions worldwide (1871–2027) from open public archives + optional
 * authenticated providers, normalizes them into `match_history`, and checkpoints
 * every completed source in `backfill_progress` so runs are fast, resumable, and zero-duplicate.
 */

import { logger } from './logger.js';
import { parseCsvRecords } from './memoryImporter.js';
import {
  ensureMemoryReady,
  getBackfillCheckpoint,
  getMemoryStats,
  importMatchRecords,
  listBackfillProgress,
  upsertBackfillCheckpoint,
} from './memoryService.js';

const DEFAULT_FETCH_TIMEOUT_MS = 25000;

const GLOBAL_NEW_LEAGUES = [
  { code: 'ARG', label: 'Argentina' },
  { code: 'AUT', label: 'Austria' },
  { code: 'BRA', label: 'Brazil' },
  { code: 'CHL', label: 'Chile' },
  { code: 'CHN', label: 'China' },
  { code: 'COL', label: 'Colombia' },
  { code: 'DNK', label: 'Denmark' },
  { code: 'FIN', label: 'Finland' },
  { code: 'IRL', label: 'Ireland' },
  { code: 'JPN', label: 'Japan' },
  { code: 'KOR', label: 'South Korea' },
  { code: 'MEX', label: 'Mexico' },
  { code: 'NOR', label: 'Norway' },
  { code: 'POL', label: 'Poland' },
  { code: 'ROU', label: 'Romania' },
  { code: 'RUS', label: 'Russia' },
  { code: 'SWE', label: 'Sweden' },
  { code: 'SWZ', label: 'Switzerland' },
  { code: 'USA', label: 'USA' },
];

const EUROPEAN_DIVISIONS = [
  { code: 'E0', label: 'Premier League' },
  { code: 'E1', label: 'EFL Championship' },
  { code: 'E2', label: 'EFL League One' },
  { code: 'E3', label: 'EFL League Two' },
  { code: 'EC', label: 'National League (England)' },
  { code: 'SC0', label: 'Scottish Premiership' },
  { code: 'SC1', label: 'Scottish Championship' },
  { code: 'SC2', label: 'Scottish League One' },
  { code: 'SC3', label: 'Scottish League Two' },
  { code: 'D1', label: 'Bundesliga' },
  { code: 'D2', label: '2. Bundesliga' },
  { code: 'I1', label: 'Serie A' },
  { code: 'I2', label: 'Serie B' },
  { code: 'SP1', label: 'La Liga' },
  { code: 'SP2', label: 'La Liga 2' },
  { code: 'F1', label: 'Ligue 1' },
  { code: 'F2', label: 'Ligue 2' },
  { code: 'N1', label: 'Eredivisie' },
  { code: 'B1', label: 'Belgian Pro League' },
  { code: 'P1', label: 'Primeira Liga' },
  { code: 'T1', label: 'Turkish Super Lig' },
  { code: 'G1', label: 'Greek Super League' },
];

const EUROPEAN_SEASONS_ALL = [
  '2627',
  '2526',
  '2425',
  '2324',
  '2223',
  '2122',
  '2021',
  '1920',
  '1819',
  '1718',
  '1617',
  '1516',
  '1415',
  '1314',
  '1213',
  '1112',
  '1011',
  '0910',
  '0809',
  '0708',
  '0607',
  '0506',
  '0405',
  '0304',
  '0203',
  '0102',
  '0001',
  '9900',
  '9899',
  '9798',
  '9697',
  '9596',
  '9495',
  '9394',
];

const EUROPEAN_SEASONS_CORE = ['2627', '2526', '2425', '2324', '2223'];

const ENGSOC_BASE = 'https://raw.githubusercontent.com/jalapic/engsoccerdata/master/data-raw';

const ENGSOC_DATASETS = [
  {
    file: 'england.csv',
    label: 'England League Football (1888–Present)',
    tierMap: {
      1: 'Premier League',
      2: 'EFL Championship',
      3: 'EFL League One',
      4: 'EFL League Two',
    },
  },
  { file: 'england5.csv', label: 'National League (England)' },
  { file: 'englandplayoffs.csv', label: 'EFL Playoffs' },
  { file: 'facup.csv', label: 'English FA Cup' },
  { file: 'leaguecup.csv', label: 'EFL Cup' },
  { file: 'champs.csv', label: 'UEFA Champions League' },
  {
    file: 'spain.csv',
    label: 'La Liga',
    tierMap: { 1: 'La Liga', 2: 'La Liga 2' },
  },
  {
    file: 'italy.csv',
    label: 'Serie A',
    tierMap: { 1: 'Serie A', 2: 'Serie B' },
  },
  { file: 'germany.csv', label: 'Bundesliga' },
  { file: 'germany2.csv', label: '2. Bundesliga' },
  { file: 'dfbpokal.csv', label: 'DFB Pokal' },
  { file: 'france.csv', label: 'Ligue 1' },
  { file: 'holland.csv', label: 'Eredivisie' },
  { file: 'portugal.csv', label: 'Primeira Liga' },
  {
    file: 'scotland.csv',
    label: 'Scottish Football League',
    tierMap: {
      1: 'Scottish Premiership',
      2: 'Scottish Championship',
      3: 'Scottish League One',
      4: 'Scottish League Two',
    },
  },
  { file: 'turkey.csv', label: 'Turkish Super Lig' },
  { file: 'belgium.csv', label: 'Belgian Pro League' },
  { file: 'belgium_current_2023_raw.csv', label: 'Belgian Pro League' },
  { file: 'belgium_current_2024_raw.csv', label: 'Belgian Pro League' },
  { file: 'greece.csv', label: 'Greek Super League' },
  { file: 'mls.csv', label: 'USA - MLS' },
  { file: 'safrica.csv', label: 'South Africa - Premier Soccer League' },
];

const OPENFOOTBALL_FEEDS = [
  { slug: 'uefa.cl', label: 'UEFA Champions League' },
  { slug: 'en.1', label: 'Premier League' },
  { slug: 'en.2', label: 'EFL Championship' },
  { slug: 'en.3', label: 'EFL League One' },
  { slug: 'en.4', label: 'EFL League Two' },
  { slug: 'es.1', label: 'La Liga' },
  { slug: 'es.2', label: 'La Liga 2' },
  { slug: 'de.1', label: 'Bundesliga' },
  { slug: 'de.2', label: '2. Bundesliga' },
  { slug: 'it.1', label: 'Serie A' },
  { slug: 'it.2', label: 'Serie B' },
  { slug: 'fr.1', label: 'Ligue 1' },
  { slug: 'fr.2', label: 'Ligue 2' },
  { slug: 'nl.1', label: 'Eredivisie' },
  { slug: 'pt.1', label: 'Primeira Liga' },
  { slug: 'be.1', label: 'Belgian Pro League' },
  { slug: 'sco.1', label: 'Scottish Premiership' },
  { slug: 'tr.1', label: 'Turkish Super Lig' },
  { slug: 'gr.1', label: 'Greek Super League' },
  { slug: 'at.1', label: 'Austrian Bundesliga' },
  { slug: 'au.1', label: 'Australia - A-League' },
  { slug: 'mx.1', label: 'Mexico - Liga MX' },
  { slug: 'eg.1', label: 'Egypt - Premier League' },
  { slug: 'ma.1', label: 'Morocco - Botola Pro' },
  { slug: 'dz.1', label: 'Algeria - Ligue 1' },
];

const OPENFOOTBALL_TOURNAMENTS = [
  { path: '2024/euro.json', label: 'UEFA Euro 2024', season: '2024' },
  { path: '2020/euro.json', label: 'UEFA Euro 2020', season: '2020' },
  { path: '2022/worldcup.json', label: 'FIFA World Cup 2022', season: '2022' },
  { path: '2018/worldcup.json', label: 'FIFA World Cup 2018', season: '2018' },
];

const OPENFOOTBALL_SEASONS_ALL = [
  '2026-27',
  '2025-26',
  '2024-25',
  '2023-24',
  '2022-23',
  '2021-22',
  '2020-21',
  '2019-20',
  '2018-19',
  '2017-18',
  '2016-17',
  '2015-16',
  '2014-15',
  '2013-14',
  '2012-13',
  '2011-12',
  '2010-11',
];

const OPENFOOTBALL_SEASONS_CORE = ['2026-27', '2025-26', '2024-25', '2023-24'];

const ESPN_GLOBAL_LEAGUES = [
  { slug: 'uefa.champions', label: 'UEFA Champions League' },
  { slug: 'uefa.europa', label: 'UEFA Europa League' },
  { slug: 'uefa.europa.conf', label: 'UEFA Conference League' },
  { slug: 'uefa.nations', label: 'UEFA Nations League' },
  { slug: 'uefa.euro', label: 'UEFA European Championship' },
  { slug: 'uefa.wchampions', label: 'UEFA Women Champions League' },
  { slug: 'conmebol.libertadores', label: 'Copa Libertadores' },
  { slug: 'conmebol.sudamericana', label: 'Copa Sudamericana' },
  { slug: 'conmebol.america', label: 'Copa America' },
  { slug: 'concacaf.champions', label: 'CONCACAF Champions Cup' },
  { slug: 'concacaf.gold', label: 'CONCACAF Gold Cup' },
  { slug: 'concacaf.nations.league', label: 'CONCACAF Nations League' },
  { slug: 'concacaf.leagues.cup', label: 'Leagues Cup' },
  { slug: 'caf.nations', label: 'Africa Cup of Nations' },
  { slug: 'caf.champions', label: 'CAF Champions League' },
  { slug: 'afc.cup', label: 'AFC Asian Cup' },
  { slug: 'afc.champions', label: 'AFC Champions League' },
  { slug: 'fifa.world', label: 'FIFA World Cup' },
  { slug: 'fifa.wwc', label: "FIFA Women's World Cup" },
  { slug: 'fifa.intercontinental_cup', label: 'FIFA Intercontinental Cup' },
  { slug: 'fifa.friendly', label: 'International Friendly' },
  { slug: 'eng.1', label: 'Premier League' },
  { slug: 'eng.2', label: 'EFL Championship' },
  { slug: 'eng.3', label: 'EFL League One' },
  { slug: 'eng.4', label: 'EFL League Two' },
  { slug: 'eng.5', label: 'National League (England)' },
  { slug: 'eng.fa', label: 'English FA Cup' },
  { slug: 'eng.league_cup', label: 'EFL Cup' },
  { slug: 'eng.trophy', label: 'EFL Trophy' },
  { slug: 'eng.premier_league_2', label: 'Premier League 2' },
  { slug: 'esp.1', label: 'La Liga' },
  { slug: 'esp.2', label: 'La Liga 2' },
  { slug: 'esp.copa_del_rey', label: 'Copa del Rey' },
  { slug: 'ger.1', label: 'Bundesliga' },
  { slug: 'ger.2', label: '2. Bundesliga' },
  { slug: 'ger.dfb_pokal', label: 'DFB Pokal' },
  { slug: 'ita.1', label: 'Serie A' },
  { slug: 'ita.2', label: 'Serie B' },
  { slug: 'ita.coppa_italia', label: 'Coppa Italia' },
  { slug: 'fra.1', label: 'Ligue 1' },
  { slug: 'fra.2', label: 'Ligue 2' },
  { slug: 'fra.coupe_de_france', label: 'Coupe de France' },
  { slug: 'ned.1', label: 'Eredivisie' },
  { slug: 'por.1', label: 'Primeira Liga' },
  { slug: 'tur.1', label: 'Turkish Super Lig' },
  { slug: 'bel.1', label: 'Belgian Pro League' },
  { slug: 'sco.1', label: 'Scottish Premiership' },
  { slug: 'bra.1', label: 'Brazil - Serie A' },
  { slug: 'arg.1', label: 'Argentina - Liga Profesional' },
  { slug: 'col.1', label: 'Colombia - Primera A' },
  { slug: 'chi.1', label: 'Chile - Primera Division' },
  { slug: 'mex.1', label: 'Mexico - Liga MX' },
  { slug: 'usa.1', label: 'USA - MLS' },
  { slug: 'ksa.1', label: 'Saudi Pro League' },
  { slug: 'aus.1', label: 'Australia - A-League' },
  { slug: 'rsa.1', label: 'South Africa - Premier Soccer League' },
  { slug: 'jpn.1', label: 'Japan - J1 League' },
  { slug: 'kor.1', label: 'South Korea - K League 1' },
  { slug: 'chn.1', label: 'Chinese Super League' },
  { slug: 'ind.1', label: 'Indian Super League' },
  { slug: 'eng.w.1', label: 'WSL (England Women)' },
  { slug: 'usa.nwsl', label: 'NWSL (USA Women)' },
];

const ESPN_DEEP_HISTORY_SLUGS = new Set(ESPN_GLOBAL_LEAGUES.map((l) => l.slug));

const jobState = {
  running: false,
  scope: null,
  startedAt: null,
  finishedAt: null,
  totalSources: 0,
  completedSources: 0,
  skippedSources: 0,
  failedSources: 0,
  importedThisRun: 0,
  currentSource: null,
  lastError: null,
  lastSummary: null,
};

let activeJobPromise = null;

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': 'Apex90-Historical-Memory/2.0',
        ...(options.headers || {}),
      },
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = [];
  let idx = 0;

  async function next() {
    while (idx < items.length) {
      const currentIdx = idx;
      idx += 1;
      const item = items[currentIdx];
      const res = await worker(item, currentIdx);
      results[currentIdx] = res;
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () =>
    next(),
  );
  await Promise.all(workers);
  return results;
}

function shouldSkipCheckpoint(sourceKey, forceRefresh, ttlHours = 24 * 30) {
  if (forceRefresh) return false;
  const cp = getBackfillCheckpoint(sourceKey);
  if (!cp || cp.status !== 'completed') return false;
  if (Number(cp.records_imported) <= 0) return false;
  const updatedMs = Date.parse(cp.updated_at);
  if (Number.isNaN(updatedMs)) return true;
  const ageHours = (Date.now() - updatedMs) / (1000 * 60 * 60);
  return ageHours < ttlHours;
}

function formatEspnDateWindow(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function buildEspnDateWindows(monthsBack = 6) {
  const windows = [];
  const now = new Date();
  const stepDays = 45;
  const totalDays = monthsBack * 30;

  for (let offset = 0; offset < totalDays; offset += stepDays) {
    const end = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    const start = new Date(
      now.getTime() - Math.min(totalDays, offset + stepDays - 1) * 24 * 60 * 60 * 1000,
    );
    windows.push(`${formatEspnDateWindow(start)}-${formatEspnDateWindow(end)}`);
  }
  return windows;
}

function isWomensCompetition(slugOrName = '') {
  return /(\.w\.|nwsl|wwc|wchampions|shebelieves|women|ladies|feminin)/i.test(String(slugOrName || ''));
}

function tagWomensTeamIfNeeded(teamName, isWomens) {
  const clean = String(teamName || '').trim();
  if (!isWomens || !clean) return clean;
  if (/\b(women|woman|ladies|fem|feminine|femenino|frauen|donne|w)\b/i.test(clean)) {
    return clean;
  }
  return `${clean} Women`;
}

function extractEspnEventsToRecords(events, defaultCompetition, sourceUrl, leagueSlug = '') {
  if (!Array.isArray(events) || events.length === 0) return [];
  const records = [];
  const isWomens = isWomensCompetition(leagueSlug) || isWomensCompetition(defaultCompetition);

  for (const ev of events) {
    const comp = ev?.competitions?.[0];
    const competitors = comp?.competitors;
    if (!Array.isArray(competitors) || competitors.length < 2) continue;

    const home = competitors.find((c) => c?.homeAway === 'home') || competitors[0];
    const away = competitors.find((c) => c?.homeAway === 'away') || competitors[1];
    const rawHomeTeam = home?.team?.displayName || home?.team?.name;
    const rawAwayTeam = away?.team?.displayName || away?.team?.name;
    if (!rawHomeTeam || !rawAwayTeam) continue;

    const homeTeam = tagWomensTeamIfNeeded(rawHomeTeam, isWomens);
    const awayTeam = tagWomensTeamIfNeeded(rawAwayTeam, isWomens);

    const dateStr = ev?.date || comp?.date;
    if (!dateStr) continue;

    const completed = Boolean(comp?.status?.type?.completed || ev?.status?.type?.completed);
    const homeScoreNum =
      completed && home?.score !== undefined && home?.score !== ''
        ? Number.parseInt(String(home.score), 10)
        : null;
    const awayScoreNum =
      completed && away?.score !== undefined && away?.score !== ''
        ? Number.parseInt(String(away.score), 10)
        : null;

    const leagueName =
      ev?.season?.displayName && defaultCompetition
        ? defaultCompetition
        : defaultCompetition || 'Global Football';

    records.push({
      date: dateStr,
      competition: leagueName,
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: Number.isInteger(homeScoreNum) ? homeScoreNum : undefined,
      away_score: Number.isInteger(awayScoreNum) ? awayScoreNum : undefined,
      source_url: sourceUrl,
    });
  }

  return records;
}

async function processGlobalNewLeague(entry, forceRefresh) {
  const sourceKey = `fd_new:${entry.code}`;
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, 24)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const url = `https://www.football-data.co.uk/new/${entry.code}.csv`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'fd_new_csv',
      competition: entry.label,
      season: 'multi',
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const csvText = await res.text();
  const parsedRows = parseCsvRecords(csvText);
  const enriched = parsedRows.map((row) => {
    const country = String(row.Country || entry.label || '').trim();
    const league = String(row.League || '').trim();
    const competition =
      country && league
        ? league.toLowerCase().includes(country.toLowerCase())
          ? league
          : `${country} - ${league}`
        : league || country || entry.label;
    return {
      ...row,
      competition,
    };
  });

  const summary = importMatchRecords(enriched, {
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'fd_new_csv',
    competition: entry.label,
    season: 'multi',
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function processEuropeanDivisionSeason(divEntry, season, forceRefresh) {
  const sourceKey = `fd_mmz:${season}:${divEntry.code}`;
  const isCurrentSeason = season === '2627' || season === '2526';
  const ttlHours = isCurrentSeason ? 24 : 24 * 365;
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, ttlHours)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const url = `https://www.football-data.co.uk/mmz4281/${season}/${divEntry.code}.csv`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'fd_mmz_csv',
      competition: divEntry.label,
      season,
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const csvText = await res.text();
  const summary = importMatchRecords(csvText, {
    competition: divEntry.label,
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'fd_mmz_csv',
    competition: divEntry.label,
    season,
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

function normalizeInternationalTournamentName(rawTournament, isWomens) {
  const clean = String(rawTournament || '').trim();
  if (!clean || /^friendly$/i.test(clean)) {
    return isWomens ? "Women's International Friendly" : 'International Friendly';
  }
  const lower = clean.toLowerCase();
  let mapped = clean;
  if (lower === 'african cup of nations') mapped = 'Africa Cup of Nations';
  else if (lower === 'african cup of nations qualification') mapped = 'AFCON Qualification';
  else if (lower === 'uefa euro') mapped = 'UEFA European Championship';
  else if (lower === 'copa américa' || lower === 'copa america') mapped = 'Copa America';

  if (isWomens && !/women/i.test(mapped)) {
    return `Women's ${mapped}`;
  }
  return mapped;
}

async function processInternationalResultsCsv({ sourceKey, url, label, isWomens, forceRefresh }) {
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, 24 * 7)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const res = await fetchWithTimeout(url, {}, 35000);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'international_csv',
      competition: label,
      season: '1872-2026',
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const csvText = await res.text();
  const rows = parseCsvRecords(csvText);
  const records = [];

  for (const row of rows) {
    const date = String(row.date || '').trim();
    const rawHome = String(row.home_team || '').trim();
    const rawAway = String(row.away_team || '').trim();
    const hs = Number.parseInt(String(row.home_score ?? ''), 10);
    const as = Number.parseInt(String(row.away_score ?? ''), 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !rawHome || !rawAway) continue;
    if (!Number.isInteger(hs) || !Number.isInteger(as) || hs < 0 || as < 0) continue;

    const homeTeam = isWomens ? tagWomensTeamIfNeeded(rawHome, true) : rawHome;
    const awayTeam = isWomens ? tagWomensTeamIfNeeded(rawAway, true) : rawAway;
    if (homeTeam.toLowerCase() === awayTeam.toLowerCase()) continue;

    records.push({
      date,
      competition: normalizeInternationalTournamentName(row.tournament, isWomens),
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: hs,
      away_score: as,
      source_url: url,
    });
  }

  const summary = importMatchRecords(records, {
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'international_csv',
    competition: label,
    season: '1872-2026',
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function processWorldCupArchiveCsv(forceRefresh) {
  const sourceKey = 'jfjelstul:worldcup_matches';
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, 24 * 365)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const url = 'https://raw.githubusercontent.com/jfjelstul/worldcup/master/data-csv/matches.csv';
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'worldcup_csv',
      competition: 'FIFA World Cup (1930–2022)',
      season: '1930-2022',
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const csvText = await res.text();
  const rows = parseCsvRecords(csvText);
  const records = [];

  for (const row of rows) {
    const date = String(row.match_date || '').trim();
    const tournament = String(row.tournament_name || 'FIFA World Cup').trim();
    const isWomens = /women/i.test(tournament);
    const rawHome = String(row.home_team_name || '').trim();
    const rawAway = String(row.away_team_name || '').trim();
    const hs = Number.parseInt(String(row.home_team_score ?? ''), 10);
    const as = Number.parseInt(String(row.away_team_score ?? ''), 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !rawHome || !rawAway) continue;
    if (!Number.isInteger(hs) || !Number.isInteger(as)) continue;

    records.push({
      date,
      competition: isWomens ? "FIFA Women's World Cup" : 'FIFA World Cup',
      home_team: tagWomensTeamIfNeeded(rawHome, isWomens),
      away_team: tagWomensTeamIfNeeded(rawAway, isWomens),
      home_score: hs,
      away_score: as,
      source_url: url,
    });
  }

  const summary = importMatchRecords(records, {
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'worldcup_csv',
    competition: 'FIFA World Cup (1930–2022)',
    season: '1930-2022',
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function processEngsoccerDataset(entry, forceRefresh) {
  const sourceKey = `engsoccerdata:${entry.file}`;
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, 24 * 365)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const url = `${ENGSOC_BASE}/${entry.file}`;
  const res = await fetchWithTimeout(url, {}, 40000);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'engsoccerdata_csv',
      competition: entry.label,
      season: 'historical',
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const csvText = await res.text();
  const rows = parseCsvRecords(csvText);
  const records = [];

  for (const row of rows) {
    const rawDate = String(row.Date ?? row.date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;

    const homeTeam = String(row.home ?? '').trim();
    const awayTeam = String(row.visitor ?? '').trim();
    if (!homeTeam || !awayTeam || homeTeam.toLowerCase() === awayTeam.toLowerCase()) continue;

    const hs = Number.parseInt(String(row.hgoal ?? ''), 10);
    const as = Number.parseInt(String(row.vgoal ?? ''), 10);
    if (!Number.isInteger(hs) || !Number.isInteger(as) || hs < 0 || as < 0 || hs > 50 || as > 50) {
      continue;
    }

    const tierNum = Number.parseInt(String(row.tier ?? ''), 10);
    const competition =
      (entry.tierMap && Number.isInteger(tierNum) && entry.tierMap[tierNum]) || entry.label;

    const rawHt = String(row.HT ?? row.ht ?? '').trim();
    const htScore = /^\d+-\d+$/.test(rawHt) ? rawHt : null;

    records.push({
      date: rawDate,
      competition,
      home_team: homeTeam,
      away_team: awayTeam,
      home_score: hs,
      away_score: as,
      ht_score: htScore,
      source_url: url,
    });
  }

  const summary = importMatchRecords(records, {
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'engsoccerdata_csv',
    competition: entry.label,
    season: 'historical',
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function discoverOpenFootballPaths(scope) {
  if (scope !== 'all') {
    const paths = [];
    for (const season of OPENFOOTBALL_SEASONS_CORE) {
      for (const feed of OPENFOOTBALL_FEEDS) {
        paths.push({
          urlPath: `${season}/${feed.slug}.json`,
          label: feed.label,
          season,
        });
      }
    }
    return paths;
  }

  try {
    const res = await fetchWithTimeout(
      'https://api.github.com/repos/openfootball/football.json/git/trees/master?recursive=1',
      {},
      12000,
    );
    if (res.ok) {
      const treeJson = await res.json();
      const files = Array.isArray(treeJson?.tree) ? treeJson.tree : [];
      const discovered = files
        .filter(
          (item) =>
            item?.type === 'blob' &&
            typeof item.path === 'string' &&
            item.path.endsWith('.json') &&
            !item.path.endsWith('-full.json') &&
            item.path.includes('/'),
        )
        .map((item) => {
          const [season, file] = item.path.split('/');
          const slug = file.replace(/\.json$/i, '');
          const matchedFeed = OPENFOOTBALL_FEEDS.find((f) => f.slug === slug);
          return {
            urlPath: item.path,
            label: matchedFeed?.label || slug.toUpperCase(),
            season: season || 'multi',
          };
        });
      if (discovered.length > 0) {
        return discovered;
      }
    }
  } catch {
    // Fall back to curated matrix below
  }

  const fallback = [];
  for (const season of OPENFOOTBALL_SEASONS_ALL) {
    for (const feed of OPENFOOTBALL_FEEDS) {
      fallback.push({
        urlPath: `${season}/${feed.slug}.json`,
        label: feed.label,
        season,
      });
    }
  }
  for (const tourney of OPENFOOTBALL_TOURNAMENTS) {
    fallback.push({
      urlPath: tourney.path,
      label: tourney.label,
      season: tourney.season,
    });
  }
  return fallback;
}

async function processOpenFootballFeed(urlPath, competitionLabel, season, forceRefresh) {
  const sourceKey = `openfootball:${urlPath}`;
  const isCurrent =
    season === '2026-27' || season === '2025-26' || season === '2026' || season === '2025';
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, isCurrent ? 24 : 24 * 365)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const url = `https://raw.githubusercontent.com/openfootball/football.json/master/${urlPath}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'openfootball_json',
      competition: competitionLabel,
      season,
      recordsImported: 0,
      status: res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const payload = await res.json();
  const rawMatches = Array.isArray(payload?.matches) ? payload.matches : [];
  const normalized = [];
  const compName = payload?.name || competitionLabel;
  const isWomens = isWomensCompetition(compName) || isWomensCompetition(urlPath);

  for (const m of rawMatches) {
    if (!m?.team1 || !m?.team2 || !m?.date) continue;
    const ft = Array.isArray(m?.score?.ft) ? m.score.ft : null;
    const ht = Array.isArray(m?.score?.ht) ? m.score.ht : null;
    normalized.push({
      date: m.date,
      competition: compName,
      home_team: tagWomensTeamIfNeeded(m.team1, isWomens),
      away_team: tagWomensTeamIfNeeded(m.team2, isWomens),
      home_score: ft && Number.isInteger(ft[0]) ? ft[0] : undefined,
      away_score: ft && Number.isInteger(ft[1]) ? ft[1] : undefined,
      ht_score: ht && Number.isInteger(ht[0]) && Number.isInteger(ht[1]) ? `${ht[0]}-${ht[1]}` : null,
      source_url: url,
    });
  }

  const summary = importMatchRecords(normalized, {
    competition: compName,
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'openfootball_json',
    competition: compName,
    season,
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function discoverEspnLeagues() {
  const map = new Map();
  for (const l of ESPN_GLOBAL_LEAGUES) {
    map.set(l.slug, { ...l, deepHistory: true });
  }

  try {
    const res = await fetchWithTimeout(
      'https://sports.core.api.espn.com/v2/sports/soccer/leagues?limit=300',
      {},
      12000,
    );
    if (res.ok) {
      const json = await res.json();
      const items = Array.isArray(json?.items) ? json.items : [];
      for (const item of items) {
        const ref = String(item?.$ref || '');
        const match = ref.match(/\/leagues\/([^/?]+)/);
        const slug = match?.[1];
        if (!slug) continue;
        if (!map.has(slug)) {
          map.set(slug, {
            slug,
            label: slug.toUpperCase(),
            deepHistory: ESPN_DEEP_HISTORY_SLUGS.has(slug),
          });
        }
      }
    }
  } catch {
    // Keep curated global league list on discovery timeout
  }

  return [...map.values()];
}

async function processEspnLeagueWindow(leagueEntry, dateWindow, forceRefresh) {
  const windowSuffix = dateWindow ? `:${dateWindow}` : ':latest';
  const sourceKey = `espn:${leagueEntry.slug}${windowSuffix}`;
  const ttlHours = dateWindow ? 24 * 30 : 12;
  if (shouldSkipCheckpoint(sourceKey, forceRefresh, ttlHours)) {
    return { sourceKey, status: 'cached', imported: 0 };
  }

  const qs = dateWindow ? `?dates=${encodeURIComponent(dateWindow)}&limit=500` : '?limit=500';
  const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${leagueEntry.slug}/scoreboard${qs}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) {
    upsertBackfillCheckpoint({
      sourceKey,
      sourceType: 'espn_scoreboard',
      competition: leagueEntry.label,
      season: dateWindow || 'current',
      recordsImported: 0,
      status: res.status === 400 || res.status === 404 ? 'unavailable' : 'failed',
      lastError: `HTTP ${res.status}`,
    });
    return { sourceKey, status: 'unavailable', imported: 0 };
  }

  const data = await res.json();
  const compTitle = data?.leagues?.[0]?.name || leagueEntry.label;
  const records = extractEspnEventsToRecords(data?.events, compTitle, url, leagueEntry.slug);
  const summary = importMatchRecords(records, {
    competition: compTitle,
    skipAutoSettle: true,
    sourceUrl: url,
  });

  upsertBackfillCheckpoint({
    sourceKey,
    sourceType: 'espn_scoreboard',
    competition: compTitle,
    season: dateWindow || 'current',
    recordsImported: summary.imported,
    status: 'completed',
  });

  return { sourceKey, status: 'completed', imported: summary.imported };
}

async function runApiFootballGlobalBackfill({ scope, forceRefresh }) {
  const apiKey = String(process.env.API_FOOTBALL_KEY || '').trim();
  if (!apiKey) return { enabled: false, imported: 0, sources: 0 };

  let totalImported = 0;
  let sourcesDone = 0;

  try {
    const leaguesRes = await fetchWithTimeout('https://v3.football.api-sports.io/leagues', {
      headers: { 'x-apisports-key': apiKey },
    });
    if (!leaguesRes.ok) {
      logger.warn('API-Football global league discovery failed', `HTTP ${leaguesRes.status}`);
      return { enabled: true, imported: 0, sources: 0 };
    }
    const leaguesJson = await leaguesRes.json();
    const leagues = Array.isArray(leaguesJson?.response) ? leaguesJson.response : [];

    const maxLeagues = scope === 'all' ? 80 : 30;
    const seasonYear = new Date().getUTCFullYear();
    const targetSeasons = scope === 'all' ? [seasonYear, seasonYear - 1, seasonYear - 2] : [seasonYear];

    for (const item of leagues.slice(0, maxLeagues)) {
      const leagueId = item?.league?.id;
      const leagueName = item?.league?.name;
      const countryName = item?.country?.name;
      if (!leagueId || !leagueName) continue;

      const compLabel =
        countryName && countryName !== 'World' ? `${countryName} - ${leagueName}` : leagueName;

      for (const yr of targetSeasons) {
        const sourceKey = `apifootball:${leagueId}:${yr}`;
        if (shouldSkipCheckpoint(sourceKey, forceRefresh, yr === seasonYear ? 24 : 24 * 365)) {
          continue;
        }

        const fxUrl = `https://v3.football.api-sports.io/fixtures?league=${leagueId}&season=${yr}`;
        const fxRes = await fetchWithTimeout(fxUrl, {
          headers: { 'x-apisports-key': apiKey },
        });
        if (!fxRes.ok) {
          if (fxRes.status === 429) {
            logger.warn('API-Football rate limit reached, pausing API-Football backfill cleanly');
            return { enabled: true, imported: totalImported, sources: sourcesDone };
          }
          continue;
        }

        const remainingHeader = fxRes.headers.get('x-ratelimit-requests-remaining');
        const fxJson = await fxRes.json();
        const fixtures = Array.isArray(fxJson?.response) ? fxJson.response : [];

        const records = fixtures
          .filter((f) => f?.teams?.home?.name && f?.teams?.away?.name && f?.fixture?.date)
          .map((f) => ({
            date: f.fixture.date,
            competition: compLabel,
            home_team: f.teams.home.name,
            away_team: f.teams.away.name,
            home_score: Number.isInteger(f?.goals?.home) ? f.goals.home : undefined,
            away_score: Number.isInteger(f?.goals?.away) ? f.goals.away : undefined,
            ht_score:
              Number.isInteger(f?.score?.halftime?.home) &&
              Number.isInteger(f?.score?.halftime?.away)
                ? `${f.score.halftime.home}-${f.score.halftime.away}`
                : null,
            source_url: 'https://v3.football.api-sports.io',
          }));

        const summary = importMatchRecords(records, {
          competition: compLabel,
          skipAutoSettle: true,
        });
        totalImported += summary.imported;
        sourcesDone += 1;

        upsertBackfillCheckpoint({
          sourceKey,
          sourceType: 'api_football',
          competition: compLabel,
          season: String(yr),
          recordsImported: summary.imported,
          status: 'completed',
        });

        if (remainingHeader !== null && Number(remainingHeader) <= 5) {
          logger.warn('API-Football daily quota nearly exhausted, saving checkpoint and stopping early');
          return { enabled: true, imported: totalImported, sources: sourcesDone };
        }
      }
    }
  } catch (err) {
    logger.warn('API-Football backfill error', err instanceof Error ? err.message : String(err));
  }

  return { enabled: true, imported: totalImported, sources: sourcesDone };
}

async function runFootballDataOrgBackfill({ scope, forceRefresh }) {
  const apiKey = String(process.env.FOOTBALL_DATA_API_KEY || '').trim();
  if (!apiKey) return { enabled: false, imported: 0, sources: 0 };

  let totalImported = 0;
  let sourcesDone = 0;

  try {
    const compRes = await fetchWithTimeout('https://api.football-data.org/v4/competitions', {
      headers: { 'X-Auth-Token': apiKey },
    });
    if (!compRes.ok) return { enabled: true, imported: 0, sources: 0 };

    const compJson = await compRes.json();
    const competitions = Array.isArray(compJson?.competitions) ? compJson.competitions : [];

    for (const c of competitions) {
      const code = c?.code || c?.id;
      const name = c?.name || String(code);
      if (!code) continue;

      const sourceKey = `fdorg:${code}`;
      if (shouldSkipCheckpoint(sourceKey, forceRefresh, 24)) continue;

      const matchRes = await fetchWithTimeout(
        `https://api.football-data.org/v4/competitions/${code}/matches`,
        { headers: { 'X-Auth-Token': apiKey } },
      );
      if (!matchRes.ok) {
        if (matchRes.status === 429) {
          logger.warn('Football-Data.org rate limit hit, saving progress');
          break;
        }
        continue;
      }

      const matchJson = await matchRes.json();
      const rawMatches = Array.isArray(matchJson?.matches) ? matchJson.matches : [];
      const records = rawMatches
        .filter((m) => m?.homeTeam?.name && m?.awayTeam?.name && m?.utcDate)
        .map((m) => {
          const ftH = m?.score?.fullTime?.home;
          const ftA = m?.score?.fullTime?.away;
          const htH = m?.score?.halfTime?.home;
          const htA = m?.score?.halfTime?.away;
          return {
            date: m.utcDate,
            competition: name,
            home_team: m.homeTeam.name,
            away_team: m.awayTeam.name,
            home_score: Number.isInteger(ftH) ? ftH : undefined,
            away_score: Number.isInteger(ftA) ? ftA : undefined,
            ht_score: Number.isInteger(htH) && Number.isInteger(htA) ? `${htH}-${htA}` : null,
            source_url: 'https://api.football-data.org',
          };
        });

      const summary = importMatchRecords(records, {
        competition: name,
        skipAutoSettle: true,
      });
      totalImported += summary.imported;
      sourcesDone += 1;

      upsertBackfillCheckpoint({
        sourceKey,
        sourceType: 'football_data_org',
        competition: name,
        season: scope,
        recordsImported: summary.imported,
        status: 'completed',
      });
    }
  } catch (err) {
    logger.warn('Football-Data.org backfill error', err instanceof Error ? err.message : String(err));
  }

  return { enabled: true, imported: totalImported, sources: sourcesDone };
}

export async function runWorldwideBackfill({
  scope = 'global_core',
  forceRefresh = false,
  concurrency = 6,
  maxSources = null,
} = {}) {
  ensureMemoryReady();

  const normalizedScope = scope === 'all' ? 'all' : 'global_core';
  const tasks = [];

  // 1. All-time Men's & Women's International Results (1872–2026) + FIFA World Cup (1930–2022)
  tasks.push({
    label: 'International Archive: Men (1872–Present)',
    run: () =>
      processInternationalResultsCsv({
        sourceKey: 'martj42:international_results',
        url: 'https://raw.githubusercontent.com/martj42/international_results/master/results.csv',
        label: 'International Football (1872–Present)',
        isWomens: false,
        forceRefresh,
      }),
  });
  tasks.push({
    label: 'International Archive: Women (1969–Present)',
    run: () =>
      processInternationalResultsCsv({
        sourceKey: 'martj42:womens_international_results',
        url: 'https://raw.githubusercontent.com/martj42/womens-international-results/master/results.csv',
        label: "Women's International Football (1969–Present)",
        isWomens: true,
        forceRefresh,
      }),
  });
  tasks.push({
    label: 'FIFA World Cup Archive (1930–2022)',
    run: () => processWorldCupArchiveCsv(forceRefresh),
  });

  // 2. Multi-century Domestic & Continental Archives (engsoccerdata: 1871–Present)
  if (normalizedScope === 'all') {
    for (const ds of ENGSOC_DATASETS) {
      tasks.push({
        label: `Historic Archive: ${ds.label}`,
        run: () => processEngsoccerDataset(ds, forceRefresh),
      });
    }
  }

  // 3. Multi-season non-European & secondary global leagues (Argentina, Brazil, Chile, Colombia, South Korea, USA, Japan, China, Mexico, Nordic, etc.)
  for (const entry of GLOBAL_NEW_LEAGUES) {
    tasks.push({
      label: `Global Archive: ${entry.label} (${entry.code})`,
      run: () => processGlobalNewLeague(entry, forceRefresh),
    });
  }

  // 4. European 22-division archives across historical seasons (1993-94 through 2026-27)
  const euSeasons =
    normalizedScope === 'all' ? EUROPEAN_SEASONS_ALL : EUROPEAN_SEASONS_CORE;
  for (const season of euSeasons) {
    for (const divEntry of EUROPEAN_DIVISIONS) {
      tasks.push({
        label: `Europe ${season}: ${divEntry.label} (${divEntry.code})`,
        run: () => processEuropeanDivisionSeason(divEntry, season, forceRefresh),
      });
    }
  }

  // 5. OpenFootball Global JSON Archives (2010-11 through 2026-27, ~288 league/season feeds)
  const ofFeeds = await discoverOpenFootballPaths(normalizedScope);
  for (const feed of ofFeeds) {
    tasks.push({
      label: `OpenFootball ${feed.season}: ${feed.label}`,
      run: () =>
        processOpenFootballFeed(feed.urlPath, feed.label, feed.season, forceRefresh),
    });
  }

  // 6. ESPN Dynamic Worldwide Confederations & Domestic Leagues (200+ leagues + deep date windows)
  const espnLeagues =
    normalizedScope === 'all' ? await discoverEspnLeagues() : ESPN_GLOBAL_LEAGUES;
  const deepWindows = normalizedScope === 'all' ? [null, ...buildEspnDateWindows(18)] : [null];
  for (const league of espnLeagues) {
    const windows = league.deepHistory ? deepWindows : [null];
    for (const win of windows) {
      tasks.push({
        label: `ESPN Global: ${league.label}${win ? ` (${win})` : ''}`,
        run: () => processEspnLeagueWindow(league, win, forceRefresh),
      });
    }
  }

  const finalTasks =
    typeof maxSources === 'number' && maxSources > 0 ? tasks.slice(0, maxSources) : tasks;

  jobState.running = true;
  jobState.scope = normalizedScope;
  jobState.startedAt = new Date().toISOString();
  jobState.finishedAt = null;
  jobState.totalSources = finalTasks.length;
  jobState.completedSources = 0;
  jobState.skippedSources = 0;
  jobState.failedSources = 0;
  jobState.importedThisRun = 0;
  jobState.lastError = null;

  logger.memory(
    'BACKFILL_START',
    finalTasks.length,
    `Starting worldwide historical ingestion (scope=${normalizedScope}, force=${Boolean(forceRefresh)})`,
  );

  await runWithConcurrency(finalTasks, Math.max(1, Math.min(8, concurrency)), async (task) => {
    jobState.currentSource = task.label;
    try {
      const res = await task.run();
      if (res.status === 'completed') {
        jobState.completedSources += 1;
        jobState.importedThisRun += Number(res.imported) || 0;
      } else {
        jobState.skippedSources += 1;
      }
      return res;
    } catch (err) {
      jobState.failedSources += 1;
      jobState.lastError = err instanceof Error ? err.message : String(err);
      return { status: 'failed', imported: 0 };
    }
  });

  // 7. Optional Authenticated Global API Providers (API-Football v3 & Football-Data.org v4)
  const apiFootballRes = await runApiFootballGlobalBackfill({
    scope: normalizedScope,
    forceRefresh,
  });
  jobState.importedThisRun += apiFootballRes.imported;
  jobState.completedSources += apiFootballRes.sources;

  const fdOrgRes = await runFootballDataOrgBackfill({
    scope: normalizedScope,
    forceRefresh,
  });
  jobState.importedThisRun += fdOrgRes.imported;
  jobState.completedSources += fdOrgRes.sources;

  jobState.running = false;
  jobState.currentSource = null;
  jobState.finishedAt = new Date().toISOString();

  const stats = getMemoryStats();
  const summary = {
    scope: normalizedScope,
    totalSourcesAttempted: finalTasks.length,
    completedSources: jobState.completedSources,
    skippedOrCachedSources: jobState.skippedSources,
    failedSources: jobState.failedSources,
    importedThisRun: jobState.importedThisRun,
    apiFootballUsed: apiFootballRes.enabled,
    footballDataOrgUsed: fdOrgRes.enabled,
    memory: stats,
  };
  jobState.lastSummary = summary;

  logger.memory(
    'BACKFILL_DONE',
    stats.totalStoredMatches,
    `+${jobState.importedThisRun} processed this run across ${stats.totalCompetitions} competitions (${stats.earliestMatchDate}..${stats.latestMatchDate})`,
  );

  return summary;
}

export function startWorldwideBackfillJob(options = {}) {
  if (activeJobPromise && jobState.running) {
    return {
      started: false,
      alreadyRunning: true,
      status: getWorldwideBackfillStatus(),
      promise: activeJobPromise,
    };
  }

  activeJobPromise = runWorldwideBackfill(options)
    .catch((err) => {
      jobState.running = false;
      jobState.finishedAt = new Date().toISOString();
      jobState.lastError = err instanceof Error ? err.message : String(err);
      logger.error('Worldwide backfill job failed', jobState.lastError);
      return null;
    })
    .finally(() => {
      activeJobPromise = null;
    });

  return {
    started: true,
    alreadyRunning: false,
    status: getWorldwideBackfillStatus(),
    promise: activeJobPromise,
  };
}

export function getWorldwideBackfillStatus() {
  return {
    job: { ...jobState },
    memory: getMemoryStats(),
    recentCheckpoints: listBackfillProgress(25),
  };
}
