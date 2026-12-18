#!/usr/bin/env node
/**
 * Apex 90 Historical Memory Seeder CLI
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Initializes the shared SQLite connection and schema via `services/memoryService.js`
 * (zero duplicate DDL) and imports either a supplied JSON/CSV file or a curated
 * historical baseline dataset using `importMatchRecords`.
 *
 * Usage:
 *   node scripts/seedMemory.js
 *   node scripts/seedMemory.js ./path/to/matches.csv
 *   node scripts/seedMemory.js ./path/to/matches.json
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../services/logger.js';
import {
  ensureMemoryReady,
  getMemoryStats,
  importMatchRecords,
} from '../services/memoryService.js';

const DEFAULT_SEED_MATCHES = [
  {
    date: '2026-11-29',
    competition: 'Premier League',
    home_team: 'Arsenal',
    away_team: 'Chelsea',
    home_score: 2,
    away_score: 1,
    ht_score: '1-0',
    xg_home: 2.15,
    xg_away: 1.04,
    corners_total: 11,
    cards_total: 4,
  },
  {
    date: '2026-11-22',
    competition: 'Premier League',
    home_team: 'Liverpool',
    away_team: 'Arsenal',
    home_score: 2,
    away_score: 2,
    ht_score: '1-1',
    xg_home: 1.88,
    xg_away: 1.62,
    corners_total: 12,
    cards_total: 5,
  },
  {
    date: '2026-11-15',
    competition: 'Premier League',
    home_team: 'Chelsea',
    away_team: 'Manchester City',
    home_score: 1,
    away_score: 2,
    ht_score: '0-1',
    xg_home: 1.12,
    xg_away: 1.94,
    corners_total: 9,
    cards_total: 4,
  },
  {
    date: '2026-11-28',
    competition: 'La Liga',
    home_team: 'Real Madrid',
    away_team: 'Barcelona',
    home_score: 3,
    away_score: 2,
    ht_score: '1-1',
    xg_home: 2.41,
    xg_away: 1.85,
    corners_total: 10,
    cards_total: 6,
  },
  {
    date: '2026-11-23',
    competition: 'Bundesliga',
    home_team: 'Bayern Munich',
    away_team: 'Borussia Dortmund',
    home_score: 3,
    away_score: 1,
    ht_score: '2-0',
    xg_home: 2.68,
    xg_away: 0.92,
    corners_total: 11,
    cards_total: 3,
  },
  {
    date: '2026-11-24',
    competition: 'Serie A',
    home_team: 'Inter Milan',
    away_team: 'AC Milan',
    home_score: 2,
    away_score: 0,
    ht_score: '1-0',
    xg_home: 1.95,
    xg_away: 0.78,
    corners_total: 9,
    cards_total: 5,
  },
];

function main() {
  const ready = ensureMemoryReady();
  logger.memory('SEED_INIT', ready.mode.toUpperCase(), ready.dbPath);

  const fileArg = process.argv[2];
  let payload = DEFAULT_SEED_MATCHES;

  if (fileArg) {
    const resolved = path.resolve(process.cwd(), fileArg);
    if (!fs.existsSync(resolved)) {
      logger.error(`Seed file not found: ${resolved}`);
      process.exitCode = 1;
      return;
    }
    const rawContent = fs.readFileSync(resolved, 'utf8');
    if (resolved.toLowerCase().endsWith('.json')) {
      payload = JSON.parse(rawContent);
    } else {
      payload = rawContent;
    }
    logger.info(`Importing records from ${resolved}`);
  } else {
    logger.info(`Importing ${DEFAULT_SEED_MATCHES.length} baseline historical matches`);
  }

  const summary = importMatchRecords(payload, {
    sourceUrl: 'cli://scripts/seedMemory.js',
  });
  const stats = getMemoryStats();

  logger.success('Apex 90 seed import completed', summary);
  logger.memory('STATS', stats.totalStoredMatches, stats);
}

main();
