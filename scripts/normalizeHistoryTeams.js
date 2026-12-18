#!/usr/bin/env node
/**
 * Apex 90 Dry-Run-First SQLite Team Normalization Migration (`scripts/normalizeHistoryTeams.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Safely canonicalizes historical team names and `fixture_key` values across
 * `historical_matches` and `historical_match_stats` on `FOOTBALL_DB_PATH` using
 * `resolveCanonicalTeamName` & `buildHistoricalFixtureKey`.
 *
 * Safety guarantees:
 *   - Dry-run is the DEFAULT (0 SQLite writes unless `--apply` is explicitly passed).
 *   - When `--apply` runs: creates a timestamped SQLite backup file first (`*.bak.<CAT>`),
 *     wraps all renames/rekeys/collision merges inside `BEGIN IMMEDIATE` ... `COMMIT`
 *     (`ROLLBACK` on any error), and merges stat collisions via `COALESCE(target, source)`
 *     so non-null stats are NEVER overwritten with `NULL` or `0`.
 *
 * Flags:
 *   --apply          Persist changes to SQLite (omit for dry-run preview)
 *   --league=PL      Filter rows to one `league_key` (e.g. PL, ELC, PD, SA, BL1, FL1, MX1, KR1)
 *   --limit=500      Max rows to inspect (default: all)
 *   --help           Show CLI usage
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildHistoricalFixtureKey, computeBookingPoints } from '../services/historicalIngestor.js';
import { logger } from '../services/logger.js';
import { formatZambiaTimeCAT } from '../services/zambiaTime.js';
import { resolveCanonicalTeamName } from '../utils/teamAliases.js';

function getDbPath() {
  return process.env.FOOTBALL_DB_PATH?.trim() || './data/football_memory.db';
}

function parseArgs(argv = []) {
  const opts = {
    apply: false,
    league: null,
    limit: null,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg.startsWith('--league=')) {
      const val = arg.slice('--league='.length).trim().toUpperCase();
      opts.league = val && val !== 'ALL' ? val : null;
    } else if (arg.startsWith('--limit=')) {
      const n = Number.parseInt(arg.slice('--limit='.length).trim(), 10);
      if (Number.isInteger(n) && n > 0) opts.limit = n;
    }
  }
  return opts;
}

function printUsage() {
  console.log(`
Apex 90 SQLite Team Normalization Migration (Dry-Run First)

Usage:
  npm run normalize:history-teams [-- --league=PL --limit=500 --apply]

Options:
  --apply           Execute migration (default is dry-run with 0 database writes)
  --league=<code>   Restrict migration to one league_key
  --limit=<n>       Maximum number of historical_matches rows to inspect
  --help, -h        Show help
`);
}

function createTimestampedBackup(resolvedPath) {
  const stamp = formatZambiaTimeCAT(new Date())
    .replace(/[^0-9A-Za-z_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const backupPath = `${resolvedPath}.bak.${stamp || Date.now()}`;

  // Flush WAL into main database file if WAL mode is active before copying
  const walDb = new DatabaseSync(resolvedPath);
  try {
    walDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // Non-WAL databases ignore checkpoint errors cleanly
  } finally {
    walDb.close();
  }

  fs.copyFileSync(resolvedPath, backupPath);
  return backupPath;
}

function countDistinctVariants(db, leagueFilter) {
  const sql = leagueFilter
    ? `SELECT league_key, home_team, away_team FROM historical_matches WHERE UPPER(league_key) = UPPER(?)`
    : `SELECT league_key, home_team, away_team FROM historical_matches`;
  const rows = leagueFilter ? db.prepare(sql).all(leagueFilter) : db.prepare(sql).all();
  const seen = new Set();
  for (const r of rows) {
    const lg = String(r.league_key || '').toUpperCase();
    if (r.home_team) seen.add(`${lg}::${String(r.home_team).trim()}`);
    if (r.away_team) seen.add(`${lg}::${String(r.away_team).trim()}`);
  }
  return { totalMatches: rows.length, distinctTeamStrings: seen.size };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const dbPath = getDbPath();
  const resolvedPath = path.resolve(dbPath);
  const catNow = formatZambiaTimeCAT(new Date());

  if (!fs.existsSync(resolvedPath)) {
    logger.migrate('NO_DB', `SQLite database not found at ${resolvedPath}`, { catNow });
    console.log(`\n[🛠️ APEX90:MIGRATE] ${catNow} — Database not found at ${resolvedPath}. Nothing to do.\n`);
    process.exit(0);
  }

  // Always inspect read-only first so dry-run cannot write anything
  let roDb = new DatabaseSync(resolvedPath, { readOnly: true });
  let plan = [];
  let beforeMetrics = { totalMatches: 0, distinctTeamStrings: 0 };
  let existingKeys = new Set();

  try {
    const tableExists = roDb
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'historical_matches'`)
      .get();
    if (!tableExists) {
      logger.migrate('NO_TABLE', 'historical_matches table not initialized yet', { resolvedPath });
      console.log(`\n[🛠️ APEX90:MIGRATE] historical_matches table not found in ${resolvedPath}.\n`);
      process.exit(0);
    }

    beforeMetrics = countDistinctVariants(roDb, opts.league);

    const allKeyRows = roDb.prepare(`SELECT fixture_key FROM historical_matches`).all();
    existingKeys = new Set(allKeyRows.map((r) => String(r.fixture_key)));

    const clauses = [];
    const params = [];
    if (opts.league) {
      clauses.push(`UPPER(m.league_key) = UPPER(?)`);
      params.push(opts.league);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = opts.limit ? `LIMIT ${opts.limit}` : '';

    const rows = roDb
      .prepare(
        `SELECT m.*,
                (SELECT COUNT(*) FROM historical_match_stats s
                 WHERE s.fixture_key = m.fixture_key
                   AND ((s.team_side = 'home' AND s.team_name != m.home_team)
                     OR (s.team_side = 'away' AND s.team_name != m.away_team))) AS stat_mismatch_count
         FROM historical_matches m
         ${whereSql}
         ORDER BY m.id ASC
         ${limitSql}`,
      )
      .all(...params);

    const statSyncStmt = roDb.prepare(
      `SELECT team_side, team_name FROM historical_match_stats WHERE fixture_key = ?`,
    );

    const simulatedKeys = new Set(existingKeys);

    for (const row of rows) {
      const homeRes = resolveCanonicalTeamName(row.home_team, row.league_key);
      const awayRes = resolveCanonicalTeamName(row.away_team, row.league_key);
      const canonicalHome = homeRes.canonical || row.home_team;
      const canonicalAway = awayRes.canonical || row.away_team;
      const canonicalFixtureKey = buildHistoricalFixtureKey({
        homeTeam: canonicalHome,
        awayTeam: canonicalAway,
        matchDateCat: row.match_date_cat,
        leagueHint: row.league_key,
      });

      const statRows = statSyncStmt.all(row.fixture_key);
      const statsNeedTeamUpdate = statRows.some(
        (s) =>
          (s.team_side === 'home' && s.team_name !== canonicalHome) ||
          (s.team_side === 'away' && s.team_name !== canonicalAway),
      );

      const matchNeedsNameUpdate =
        canonicalHome !== row.home_team || canonicalAway !== row.away_team;
      const needsRekey = canonicalFixtureKey !== row.fixture_key;

      if (!matchNeedsNameUpdate && !needsRekey && !statsNeedTeamUpdate) {
        continue;
      }

      if (!needsRekey) {
        plan.push({
          action: 'update_in_place',
          row,
          canonicalHome,
          canonicalAway,
          canonicalFixtureKey,
        });
      } else if (!simulatedKeys.has(canonicalFixtureKey)) {
        simulatedKeys.delete(row.fixture_key);
        simulatedKeys.add(canonicalFixtureKey);
        plan.push({
          action: 'rekey_no_collision',
          row,
          canonicalHome,
          canonicalAway,
          canonicalFixtureKey,
        });
      } else {
        simulatedKeys.delete(row.fixture_key);
        plan.push({
          action: 'merge_collision',
          row,
          canonicalHome,
          canonicalAway,
          canonicalFixtureKey,
        });
      }
    }
  } finally {
    roDb.close();
  }

  const updateInPlaceCount = plan.filter((p) => p.action === 'update_in_place').length;
  const rekeyCount = plan.filter((p) => p.action === 'rekey_no_collision').length;
  const mergeCount = plan.filter((p) => p.action === 'merge_collision').length;

  logger.migrate(
    opts.apply ? 'PLAN_APPLY' : 'DRY_RUN',
    `${plan.length} match row(s) queued (${updateInPlaceCount} in-place, ${rekeyCount} rekey, ${mergeCount} collision merge)`,
    { league: opts.league || 'ALL', limit: opts.limit || 'ALL', catNow },
  );

  console.log(`\n====================================================================`);
  console.log(`APEX 90 — Historical Team Normalization (${opts.apply ? 'APPLY MODE' : 'DRY-RUN MODE'})`);
  console.log(`Time (CAT)            : ${catNow}`);
  console.log(`DB Path               : ${resolvedPath}`);
  console.log(`Filters               : league=${opts.league || 'ALL'}, limit=${opts.limit || 'ALL'}`);
  console.log(`--------------------------------------------------------------------`);
  console.log(`Before Distinct Teams : ${beforeMetrics.distinctTeamStrings} across ${beforeMetrics.totalMatches} match(es)`);
  console.log(`Planned Changes       : ${plan.length}`);
  console.log(`  - In-place renames  : ${updateInPlaceCount}`);
  console.log(`  - Safe key re-keys  : ${rekeyCount}`);
  console.log(`  - Collision merges  : ${mergeCount}`);
  console.log(`====================================================================`);

  if (plan.length > 0) {
    console.log(`\nSample Planned Transitions (showing up to 25):`);
    for (const item of plan.slice(0, 25)) {
      console.log(
        `  [${item.action}] [${item.row.league_key}] ${item.row.match_date_cat}: ` +
          `"${item.row.home_team} vs ${item.row.away_team}" (${item.row.fixture_key}) -> ` +
          `"${item.canonicalHome} vs ${item.canonicalAway}" (${item.canonicalFixtureKey})`,
      );
    }
    if (plan.length > 25) {
      console.log(`  ... and ${plan.length - 25} more`);
    }
  }

  if (!opts.apply) {
    console.log(
      `\n[🛠️ APEX90:MIGRATE] Dry-run complete (0 rows modified). Re-run with --apply to persist changes.\n`,
    );
    process.exit(0);
  }

  if (plan.length === 0) {
    console.log(`\n[🛠️ APEX90:MIGRATE] Everything already canonical. 0 writes needed.\n`);
    process.exit(0);
  }

  const backupPath = createTimestampedBackup(resolvedPath);
  logger.migrate('BACKUP', `Created pre-migration backup at ${backupPath}`);
  console.log(`\nBackup created: ${backupPath}`);

  const rwDb = new DatabaseSync(resolvedPath);
  rwDb.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON;');

  let appliedUpdates = 0;
  let appliedRekeys = 0;
  let appliedMerges = 0;

  try {
    rwDb.exec('BEGIN IMMEDIATE;');

    const updateMatchNamesStmt = rwDb.prepare(
      `UPDATE historical_matches
       SET home_team = ?, away_team = ?
       WHERE fixture_key = ?`,
    );
    const updateStatNameStmt = rwDb.prepare(
      `UPDATE historical_match_stats
       SET team_name = ?
       WHERE fixture_key = ? AND team_side = ?`,
    );
    const getMatchByKeyStmt = rwDb.prepare(`SELECT * FROM historical_matches WHERE fixture_key = ?`);
    const insertMatchStmt = rwDb.prepare(
      `INSERT INTO historical_matches (
         fixture_key, league_key, league_name, season, match_date_cat,
         home_team, away_team, ft_home_goals, ft_away_goals,
         ht_home_goals, ht_away_goals, status, source_provider, ingested_at_cat
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const mergeTargetMatchStmt = rwDb.prepare(
      `UPDATE historical_matches
       SET home_team = ?,
           away_team = ?,
           ht_home_goals = COALESCE(ht_home_goals, ?),
           ht_away_goals = COALESCE(ht_away_goals, ?)
       WHERE fixture_key = ?`,
    );
    const getStatsForFixtureStmt = rwDb.prepare(
      `SELECT * FROM historical_match_stats WHERE fixture_key = ?`,
    );
    const getStatSideStmt = rwDb.prepare(
      `SELECT * FROM historical_match_stats WHERE fixture_key = ? AND team_side = ?`,
    );
    const insertStatStmt = rwDb.prepare(
      `INSERT INTO historical_match_stats (
         fixture_key, team_side, team_name,
         yellow_cards, red_cards, booking_points,
         corners, shots_total, shots_on_target, fouls, offsides, possession_pct
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const mergeStatSideStmt = rwDb.prepare(
      `UPDATE historical_match_stats
       SET team_name = ?,
           yellow_cards = ?,
           red_cards = ?,
           booking_points = ?,
           corners = COALESCE(corners, ?),
           shots_total = COALESCE(shots_total, ?),
           shots_on_target = COALESCE(shots_on_target, ?),
           fouls = COALESCE(fouls, ?),
           offsides = COALESCE(offsides, ?),
           possession_pct = COALESCE(possession_pct, ?)
       WHERE fixture_key = ? AND team_side = ?`,
    );
    const deleteMatchByKeyStmt = rwDb.prepare(`DELETE FROM historical_matches WHERE fixture_key = ?`);

    for (const item of plan) {
      const { action, row, canonicalHome, canonicalAway, canonicalFixtureKey } = item;
      const oldKey = row.fixture_key;

      if (action === 'update_in_place') {
        updateMatchNamesStmt.run(canonicalHome, canonicalAway, oldKey);
        updateStatNameStmt.run(canonicalHome, oldKey, 'home');
        updateStatNameStmt.run(canonicalAway, oldKey, 'away');
        appliedUpdates += 1;
        continue;
      }

      if (action === 'rekey_no_collision') {
        // Double-check live transaction state in case another batch entry already claimed it
        const existingTarget = getMatchByKeyStmt.get(canonicalFixtureKey);
        if (!existingTarget) {
          insertMatchStmt.run(
            canonicalFixtureKey,
            row.league_key,
            row.league_name,
            row.season,
            row.match_date_cat,
            canonicalHome,
            canonicalAway,
            row.ft_home_goals,
            row.ft_away_goals,
            row.ht_home_goals ?? null,
            row.ht_away_goals ?? null,
            row.status || 'FT',
            row.source_provider,
            row.ingested_at_cat,
          );
          const oldStats = getStatsForFixtureStmt.all(oldKey);
          for (const st of oldStats) {
            const sideTeam = st.team_side === 'home' ? canonicalHome : canonicalAway;
            insertStatStmt.run(
              canonicalFixtureKey,
              st.team_side,
              sideTeam,
              st.yellow_cards ?? null,
              st.red_cards ?? null,
              st.booking_points ?? null,
              st.corners ?? null,
              st.shots_total ?? null,
              st.shots_on_target ?? null,
              st.fouls ?? null,
              st.offsides ?? null,
              st.possession_pct ?? null,
            );
          }
          deleteMatchByKeyStmt.run(oldKey);
          appliedRekeys += 1;
          continue;
        }
      }

      // Collision merge: target row exists at canonicalFixtureKey
      mergeTargetMatchStmt.run(
        canonicalHome,
        canonicalAway,
        row.ht_home_goals ?? null,
        row.ht_away_goals ?? null,
        canonicalFixtureKey,
      );

      const oldStats = getStatsForFixtureStmt.all(oldKey);
      for (const src of oldStats) {
        const side = src.team_side;
        const sideTeam = side === 'home' ? canonicalHome : canonicalAway;
        const dst = getStatSideStmt.get(canonicalFixtureKey, side);

        if (!dst) {
          insertStatStmt.run(
            canonicalFixtureKey,
            side,
            sideTeam,
            src.yellow_cards ?? null,
            src.red_cards ?? null,
            src.booking_points ?? null,
            src.corners ?? null,
            src.shots_total ?? null,
            src.shots_on_target ?? null,
            src.fouls ?? null,
            src.offsides ?? null,
            src.possession_pct ?? null,
          );
        } else {
          // Strict COALESCE merge: keep existing non-null values, upgrade NULLs from source
          const mergedYellow = dst.yellow_cards ?? src.yellow_cards ?? null;
          const mergedRed = dst.red_cards ?? src.red_cards ?? null;
          const mergedBooking =
            dst.booking_points ??
            src.booking_points ??
            computeBookingPoints(mergedYellow, mergedRed);

          mergeStatSideStmt.run(
            sideTeam,
            mergedYellow,
            mergedRed,
            mergedBooking,
            src.corners ?? null,
            src.shots_total ?? null,
            src.shots_on_target ?? null,
            src.fouls ?? null,
            src.offsides ?? null,
            src.possession_pct ?? null,
            canonicalFixtureKey,
            side,
          );
        }
      }

      // Ensure remaining home/away team_name on target stats match canonical display names
      updateStatNameStmt.run(canonicalHome, canonicalFixtureKey, 'home');
      updateStatNameStmt.run(canonicalAway, canonicalFixtureKey, 'away');

      deleteMatchByKeyStmt.run(oldKey);
      appliedMerges += 1;
    }

    rwDb.exec('COMMIT;');
  } catch (txErr) {
    try {
      rwDb.exec('ROLLBACK;');
    } catch {
      // ignore rollback failure
    }
    logger.error(
      'Migration failed & rolled back cleanly',
      txErr instanceof Error ? txErr.message : String(txErr),
    );
    console.error(`\n[🛠️ APEX90:MIGRATE] ERROR — Rolled back cleanly. Backup intact at: ${backupPath}\n`);
    rwDb.close();
    process.exit(1);
  }

  const afterMetrics = countDistinctVariants(rwDb, opts.league);
  rwDb.close();

  logger.migrate(
    'COMMIT',
    `Completed migration: ${appliedUpdates} renamed, ${appliedRekeys} re-keyed, ${appliedMerges} merged`,
    {
      beforeDistinct: beforeMetrics.distinctTeamStrings,
      afterDistinct: afterMetrics.distinctTeamStrings,
      beforeMatches: beforeMetrics.totalMatches,
      afterMatches: afterMetrics.totalMatches,
    },
  );

  console.log(`\n--------------------------------------------------------------------`);
  console.log(`Migration Committed Successfully:`);
  console.log(`  In-place renames   : ${appliedUpdates}`);
  console.log(`  Safe key re-keys   : ${appliedRekeys}`);
  console.log(`  Collision merges   : ${appliedMerges}`);
  console.log(`  After Distinct     : ${afterMetrics.distinctTeamStrings} across ${afterMetrics.totalMatches} match(es)`);
  console.log(`  Backup             : ${backupPath}`);
  console.log(`--------------------------------------------------------------------\n`);
  process.exit(0);
}

main();
