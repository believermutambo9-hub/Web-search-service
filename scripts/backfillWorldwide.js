#!/usr/bin/env node
/**
 * Apex 90 — Worldwide Historical Football Backfill CLI
 *
 * Usage:
 *   node scripts/backfillWorldwide.js [--scope=global_core|all] [--force]
 */

import 'dotenv/config';
import { logger } from '../services/logger.js';
import { syncEloRatings } from '../services/eloRatingService.js';
import { runWorldwideBackfill } from '../services/worldwideBackfillService.js';

function parseArgs(argv) {
  let scope = 'all';
  let forceRefresh = false;

  for (const arg of argv) {
    if (arg.startsWith('--scope=')) {
      const val = arg.split('=')[1]?.trim();
      if (val === 'global_core' || val === 'all') {
        scope = val;
      }
    } else if (arg === '--force' || arg === '-f') {
      forceRefresh = true;
    }
  }
  return { scope, forceRefresh };
}

async function main() {
  const { scope, forceRefresh } = parseArgs(process.argv.slice(2));
  logger.info(`Apex 90 Worldwide Historical Backfill CLI started (scope=${scope}, force=${forceRefresh})`);

  const summary = await runWorldwideBackfill({ scope, forceRefresh });
  logger.success(
    `Worldwide backfill complete: ${summary.memory.totalStoredMatches} matches stored across ${summary.memory.totalCompetitions} competitions (${summary.memory.earliestMatchDate} to ${summary.memory.latestMatchDate})`,
  );

  const eloRes = syncEloRatings({ force: summary.importedThisRun > 5000 });
  logger.success(
    `Elo ratings synchronized (${eloRes.mode}): ${eloRes.teamCount} teams in ${eloRes.latencyMs}ms`,
  );
}

main().catch((err) => {
  logger.error('Worldwide backfill CLI failed', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
