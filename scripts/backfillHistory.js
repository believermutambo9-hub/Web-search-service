#!/usr/bin/env node
/**
 * Apex 90 Quota-Safe Historical Backfill CLI (`scripts/backfillHistory.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Examples:
 *   npm run backfill:history
 *   npm run backfill:history -- --league=PL --season=2026 --limit=50
 *   npm run backfill:history -- --league=MX1 --season=2026 --limit=30 --with-stats
 */

import 'dotenv/config';
import { getTrackedLeagues } from '../config/leagues.js';
import { backfillLeaguesFromApis, getLeagueHistoryCoverage } from '../services/historicalIngestor.js';
import { logger } from '../services/logger.js';
import { closeMemoryDb } from '../services/memoryService.js';

function parseCliArgs(argv = []) {
  const opts = {
    league: '',
    season: '2026',
    limit: 50,
    withStats: false,
    pacingDelayMs: 750,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--with-stats') {
      opts.withStats = true;
    } else if (arg.startsWith('--league=')) {
      opts.league = arg.slice('--league='.length).trim();
    } else if (arg.startsWith('--season=')) {
      opts.season = arg.slice('--season='.length).trim() || '2026';
    } else if (arg.startsWith('--limit=')) {
      const n = Number(arg.slice('--limit='.length).trim());
      if (Number.isFinite(n) && n > 0) opts.limit = Math.round(n);
    } else if (arg.startsWith('--delay=')) {
      const d = Number(arg.slice('--delay='.length).trim());
      if (Number.isFinite(d) && d >= 500 && d <= 1000) opts.pacingDelayMs = Math.round(d);
    }
  }
  return opts;
}

function printHelp() {
  const tracked = getTrackedLeagues()
    .map((l) => `  - ${l.leagueKey.padEnd(4)} (${l.leagueName})`)
    .join('\n');
  console.log(`
Apex 90 Historical Football Backfill CLI
Usage:
  npm run backfill:history -- [options]

Options:
  --league=CODE     League key (${getTrackedLeagues().map((l) => l.leagueKey).join(', ')} or ALL)
  --season=YEAR     Season key (default: 2026)
  --limit=N         Max fixtures inspected per league (default: 50)
  --with-stats      Fetch corners, cards, shots, fouls & offsides via API-Football when quota allows
  --delay=MS        Request pacing delay in ms between 500 and 1000 (default: 750)
  --help            Show this help message

Tracked Leagues:
${tracked}
`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  logger.ingest(
    'CLI_START',
    `league=${opts.league || 'ALL'} season=${opts.season} limit=${opts.limit} withStats=${opts.withStats}`,
  );

  const result = await backfillLeaguesFromApis({
    leagueKey: opts.league,
    season: opts.season,
    limit: opts.limit,
    withStats: opts.withStats,
    pacingDelayMs: opts.pacingDelayMs,
  });

  const coverage = getLeagueHistoryCoverage();

  console.log(
    JSON.stringify(
      {
        backfill: result,
        coverageSummary: coverage.totals,
      },
      null,
      2,
    ),
  );

  closeMemoryDb();
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  logger.error('Historical CLI backfill failed', err instanceof Error ? err.message : String(err));
  closeMemoryDb();
  process.exit(1);
});
