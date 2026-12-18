#!/usr/bin/env node
/**
 * Apex 90 Free Zero-API-Quota Historical CSV Fetcher (`scripts/fetchFreeCsvHistory.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Downloads verified historical match CSVs across tracked leagues from public
 * zero-quota sources:
 *   1. `oladeeayo/open-matchday` (GitHub raw `results_2627.csv` across all 8 leagues)
 *   2. `football-data.co.uk` (`2526`, `2627`, and `new/MEX.csv`)
 *
 * Imports directly into SQLite (`FOOTBALL_DB_PATH`) via `services/historicalIngestor.js`
 * preserving strict SQL NULLs for missing optional stats and normalizing dates to
 * `Africa/Lusaka` (`CAT`, `UTC+2`, `en-ZM`).
 *
 * Examples:
 *   npm run fetch:history
 *   npm run fetch:history -- --league=PL --source=open-matchday
 *   npm run fetch:history -- --league=MX1,KR1 --delay=500
 */

import 'dotenv/config';
import { getTrackedLeagues, resolveLeagueFromInput } from '../config/leagues.js';
import {
  getLeagueHistoryCoverage,
  importHistoricalRecordsFromText,
} from '../services/historicalIngestor.js';
import { logger } from '../services/logger.js';
import { closeMemoryDb, ensureMemoryReady } from '../services/memoryService.js';
import { DEFAULT_LOCALE, TIMEZONE } from '../services/zambiaTime.js';

const OPEN_MATCHDAY_RAW_BASE =
  'https://raw.githubusercontent.com/oladeeayo/open-matchday/master/data';
const FOOTBALL_DATA_CO_UK_BASE = 'https://www.football-data.co.uk';
const DEFAULT_DELAY_MS = 500;
const FETCH_TIMEOUT_MS = 15_000;

export const FREE_CSV_SOURCES = Object.freeze([
  {
    leagueKey: 'PL',
    leagueName: 'English Premier League',
    openMatchdayFolder: 'ENG_1_premier-league',
    footballDataCoUkDiv: 'E0',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'ELC',
    leagueName: 'English Championship',
    openMatchdayFolder: 'ENG_2_championship',
    footballDataCoUkDiv: 'E1',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'PD',
    leagueName: 'Spanish La Liga',
    openMatchdayFolder: 'ESP_1_la-liga',
    footballDataCoUkDiv: 'SP1',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'SA',
    leagueName: 'Italian Serie A',
    openMatchdayFolder: 'ITA_1_serie-a',
    footballDataCoUkDiv: 'I1',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'BL1',
    leagueName: 'German Bundesliga',
    openMatchdayFolder: 'GER_1_bundesliga',
    footballDataCoUkDiv: 'D1',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'FL1',
    leagueName: 'French Ligue 1',
    openMatchdayFolder: 'FRA_1_ligue-1',
    footballDataCoUkDiv: 'F1',
    footballDataSeasons: ['2526', '2627'],
    extraFootballDataPath: null,
  },
  {
    leagueKey: 'MX1',
    leagueName: 'Mexican Liga BBVA MX',
    openMatchdayFolder: 'MEX_1_liga-mx',
    footballDataCoUkDiv: null,
    footballDataSeasons: [],
    extraFootballDataPath: 'new/MEX.csv',
  },
  {
    leagueKey: 'KR1',
    leagueName: 'South Korean K League 1',
    openMatchdayFolder: 'KOR_1_k-league-1',
    footballDataCoUkDiv: null,
    footballDataSeasons: [],
    extraFootballDataPath: null,
  },
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCliArgs(argv = []) {
  const opts = {
    league: 'ALL',
    source: 'all', // all | open-matchday | football-data
    season: 'ALL', // ALL | 2627 | 2526
    delayMs: DEFAULT_DELAY_MS,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg.startsWith('--league=')) {
      opts.league = arg.slice('--league='.length).trim() || 'ALL';
    } else if (arg.startsWith('--source=')) {
      const s = arg.slice('--source='.length).trim().toLowerCase();
      if (['all', 'open-matchday', 'football-data'].includes(s)) {
        opts.source = s;
      }
    } else if (arg.startsWith('--season=')) {
      opts.season = arg.slice('--season='.length).trim() || 'ALL';
    } else if (arg.startsWith('--delay=')) {
      const n = Number(arg.slice('--delay='.length).trim());
      if (Number.isFinite(n) && n >= 250 && n <= 3000) {
        opts.delayMs = Math.round(n);
      }
    }
  }
  return opts;
}

function printHelp() {
  const list = getTrackedLeagues()
    .map((l) => `  - ${l.leagueKey.padEnd(4)} (${l.leagueName})`)
    .join('\n');
  console.log(`
Apex 90 Free Zero-API-Quota CSV History Fetcher
Usage:
  npm run fetch:history -- [options]

Options:
  --league=CODES    Comma-separated league keys (e.g. PL,ELC,MX1) or ALL (default: ALL)
  --source=SRC      all | open-matchday | football-data (default: all)
  --season=CODE     ALL | 2627 | 2526 (default: ALL)
  --delay=MS        Pacing delay in ms between CSV downloads (default: 500)
  --help            Show this help message

Supported Leagues:
${list}
`);
}

function mapSeasonCodeToLabel(seasonCode) {
  const s = String(seasonCode || '').trim();
  if (s === '2627') return '2026-27';
  if (s === '2526') return '2025-26';
  return s || '2026';
}

function buildDownloadTargets(leagueFilter, sourceFilter, seasonFilter) {
  const rawTokens = String(leagueFilter || 'ALL')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const selectAll = rawTokens.length === 0 || rawTokens.some((t) => t.toUpperCase() === 'ALL');

  const selectedKeys = new Set();
  if (!selectAll) {
    for (const tok of rawTokens) {
      const resolved = resolveLeagueFromInput(tok);
      selectedKeys.add(resolved ? resolved.leagueKey : tok.toUpperCase());
    }
  }

  const targetConfigs = selectAll
    ? FREE_CSV_SOURCES
    : FREE_CSV_SOURCES.filter((cfg) => selectedKeys.has(cfg.leagueKey));

  const seasonUpper = String(seasonFilter || 'ALL').toUpperCase();
  const jobs = [];

  for (const cfg of targetConfigs) {
    if (
      (sourceFilter === 'all' || sourceFilter === 'open-matchday') &&
      cfg.openMatchdayFolder &&
      (seasonUpper === 'ALL' || seasonUpper === '2627' || seasonUpper === '2026')
    ) {
      jobs.push({
        leagueKey: cfg.leagueKey,
        leagueName: cfg.leagueName,
        sourceName: 'open-matchday',
        seasonCode: '2627',
        seasonLabel: mapSeasonCodeToLabel('2627'),
        filename: `${cfg.leagueKey}_open_matchday_2627.csv`,
        url: `${OPEN_MATCHDAY_RAW_BASE}/${encodeURIComponent(cfg.openMatchdayFolder)}/results_2627.csv`,
      });
    }

    if (sourceFilter === 'all' || sourceFilter === 'football-data') {
      if (cfg.footballDataCoUkDiv) {
        for (const sCode of cfg.footballDataSeasons) {
          if (seasonUpper !== 'ALL' && seasonUpper !== sCode) continue;
          jobs.push({
            leagueKey: cfg.leagueKey,
            leagueName: cfg.leagueName,
            sourceName: 'football-data.co.uk',
            seasonCode: sCode,
            seasonLabel: mapSeasonCodeToLabel(sCode),
            filename: `${cfg.leagueKey}_fdcouk_${sCode}_${cfg.footballDataCoUkDiv}.csv`,
            url: `${FOOTBALL_DATA_CO_UK_BASE}/mmz4281/${sCode}/${cfg.footballDataCoUkDiv}.csv`,
          });
        }
      }

      if (cfg.extraFootballDataPath && seasonUpper === 'ALL') {
        jobs.push({
          leagueKey: cfg.leagueKey,
          leagueName: cfg.leagueName,
          sourceName: 'football-data.co.uk',
          seasonCode: 'multi',
          seasonLabel: '',
          filename: `${cfg.leagueKey}_fdcouk_new.csv`,
          url: `${FOOTBALL_DATA_CO_UK_BASE}/${cfg.extraFootballDataPath}`,
        });
      }
    }
  }

  return jobs;
}

async function fetchCsvTextSafe(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Apex90-Historical-Sync/1.0 (+https://apex90.local)',
        Accept: 'text/csv,text/plain;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });

    if (res.status === 404) {
      return { ok: false, status: 404, skipped404: true, text: '' };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, skipped404: false, text: '' };
    }

    const text = await res.text();
    if (!text || !text.trim() || /^\s*<!doctype\s+html/i.test(text)) {
      return { ok: false, status: res.status, skipped404: true, text: '' };
    }

    return { ok: true, status: res.status, skipped404: false, text };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      skipped404: false,
      error: err instanceof Error ? err.message : String(err),
      text: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runFreeCsvHistoryFetch(options = {}) {
  ensureMemoryReady();

  const opts = {
    league: options.league ?? 'ALL',
    source: options.source ?? 'all',
    season: options.season ?? 'ALL',
    delayMs: Number.isFinite(Number(options.delayMs)) ? Number(options.delayMs) : DEFAULT_DELAY_MS,
  };

  const jobs = buildDownloadTargets(opts.league, opts.source, opts.season);
  logger.ingest(
    'FREE_CSV_START',
    `targets=${jobs.length} tz=${TIMEZONE} locale=${DEFAULT_LOCALE} delayMs=${opts.delayMs}`,
    { apiQuotaUsed: 0 },
  );

  let filesDownloaded = 0;
  let skipped404 = 0;
  let failedFetches = 0;
  let totalRowsParsed = 0;
  let totalImportedNew = 0;
  let totalSkippedDuplicates = 0;
  let totalStatsUpgraded = 0;
  let totalCardRows = 0;
  let totalCornerRows = 0;

  const perLeagueStats = new Map();

  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (i > 0 && opts.delayMs > 0) {
      await sleep(opts.delayMs);
    }

    const fetched = await fetchCsvTextSafe(job.url);
    if (!fetched.ok) {
      if (fetched.skipped404) {
        skipped404 += 1;
        logger.ingest(
          'SKIP_404',
          `${job.leagueName} (${job.sourceName} ${job.seasonCode}) — HTTP ${fetched.status} skipped`,
        );
      } else {
        failedFetches += 1;
        logger.warn(
          `Free CSV fetch skipped for ${job.leagueName} (${job.sourceName})`,
          fetched.error || `HTTP ${fetched.status}`,
        );
      }
      continue;
    }

    filesDownloaded += 1;
    const importRes = importHistoricalRecordsFromText({
      filename: job.filename,
      content: fetched.text,
      leagueKeyOverride: job.leagueKey,
      seasonOverride: job.seasonLabel,
      sourceProviderOverride: job.sourceName,
      silent: true,
    });

    if (!importRes.ok) {
      logger.warn(
        `CSV import warning for ${job.leagueName} (${job.filename})`,
        importRes.error || 'Rejected CSV',
      );
      continue;
    }

    totalRowsParsed += importRes.totalRows;
    totalImportedNew += importRes.importedNew;
    totalSkippedDuplicates += importRes.skippedDuplicates;
    totalStatsUpgraded += importRes.statsUpgraded;
    totalCardRows += importRes.withCardStats;
    totalCornerRows += importRes.withCornerStats;

    const bucket = perLeagueStats.get(job.leagueKey) || {
      leagueKey: job.leagueKey,
      leagueName: job.leagueName,
      files: 0,
      rowsParsed: 0,
      importedNew: 0,
      skippedDuplicates: 0,
      statsUpgraded: 0,
      cardsNonNull: 0,
      cornersNonNull: 0,
    };
    bucket.files += 1;
    bucket.rowsParsed += importRes.totalRows;
    bucket.importedNew += importRes.importedNew;
    bucket.skippedDuplicates += importRes.skippedDuplicates;
    bucket.statsUpgraded += importRes.statsUpgraded;
    bucket.cardsNonNull += importRes.withCardStats;
    bucket.cornersNonNull += importRes.withCornerStats;
    perLeagueStats.set(job.leagueKey, bucket);

    logger.ingest(
      job.leagueKey,
      `${job.leagueName} [${job.sourceName} ${job.seasonCode}] — parsed=${importRes.totalRows} inserted=${importRes.importedNew} skipped=${importRes.skippedDuplicates} upgraded=${importRes.statsUpgraded} cards=${importRes.withCardStats} corners=${importRes.withCornerStats}`,
    );
  }

  for (const agg of perLeagueStats.values()) {
    logger.ingest(
      'LEAGUE_TOTAL',
      `${agg.leagueName} (${agg.leagueKey}) — parsed=${agg.rowsParsed} inserted=${agg.importedNew} duplicatesSkipped=${agg.skippedDuplicates} cards=${agg.cardsNonNull} corners=${agg.cornersNonNull}`,
    );
  }

  const coverage = getLeagueHistoryCoverage();

  logger.ingest(
    'FREE_CSV_DONE',
    `files=${filesDownloaded}/${jobs.length} skipped404=${skipped404} parsed=${totalRowsParsed} inserted=${totalImportedNew} skippedDup=${totalSkippedDuplicates} upgraded=${totalStatsUpgraded} cards=${totalCardRows} corners=${totalCornerRows}`,
    { apiQuotaUsed: 0 },
  );

  return {
    ok: true,
    apiQuotaUsed: 0,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    targetsAttempted: jobs.length,
    filesDownloaded,
    skipped404,
    failedFetches,
    totalRowsParsed,
    totalImportedNew,
    totalSkippedDuplicates,
    totalStatsUpgraded,
    totalCardRows,
    totalCornerRows,
    perLeague: [...perLeagueStats.values()],
    coverageTotals: coverage.totals,
  };
}

const isCliEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isCliEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  runFreeCsvHistoryFetch(opts)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      closeMemoryDb();
      process.exit(summary.ok ? 0 : 1);
    })
    .catch((err) => {
      logger.error(
        'Free CSV history fetcher failed',
        err instanceof Error ? err.message : String(err),
      );
      closeMemoryDb();
      process.exit(1);
    });
}
