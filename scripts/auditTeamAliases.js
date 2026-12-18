#!/usr/bin/env node
/**
 * Apex 90 Read-Only SQLite Team Alias Audit CLI (`scripts/auditTeamAliases.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Strictly read-only audit of `historical_matches` on `FOOTBALL_DB_PATH` that:
 *   1. Detects duplicate raw club names sharing the same `normalizeTeamKey`.
 *   2. Detects non-canonical or suspiciously truncated raw names (`isSuspiciousAliasCandidate`).
 *   3. Detects same-league near-duplicate typos (`levenshteinDistance <= 2`).
 *   4. Prints summary totals, top offending clusters, and a copy-ready `utils/teamAliases.js` snippet.
 *
 * Flags:
 *   --league=PL      Filter audit to a single `league_key` (e.g. PL, ELC, PD, SA, BL1, FL1, MX1, KR1)
 *   --fix-preview    Print exact raw -> canonical normalization previews for every non-canonical team
 *   --strict         Exit with status 1 if any duplicate variant group is found (for CI/checks)
 *   --help           Show CLI usage
 */

import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { logger } from '../services/logger.js';
import { formatZambiaTimeCAT } from '../services/zambiaTime.js';
import {
  CANONICAL_DISPLAY_NAMES,
  TEAM_ALIASES,
  isSuspiciousAliasCandidate,
  levenshteinDistance,
  normalizeTeamKey,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';

function getDbPath() {
  return process.env.FOOTBALL_DB_PATH?.trim() || './data/football_memory.db';
}

function parseArgs(argv = []) {
  const opts = {
    league: null,
    fixPreview: false,
    strict: false,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--fix-preview') {
      opts.fixPreview = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg.startsWith('--league=')) {
      const val = arg.slice('--league='.length).trim().toUpperCase();
      opts.league = val && val !== 'ALL' ? val : null;
    }
  }
  return opts;
}

function stripTrailingReserveToken(key) {
  return String(key || '')
    .replace(/\b(ii|iii|iv|b|u23|u21|u19|u18|reserves)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyLegitReservePair(keyA, keyB) {
  const hasNumA = /\b(ii|iii|iv|2|b|u23|u21|u19|u18|reserves)\b/.test(keyA);
  const hasNumB = /\b(ii|iii|iv|2|b|u23|u21|u19|u18|reserves)\b/.test(keyB);
  if (hasNumA !== hasNumB && stripTrailingReserveToken(keyA) === stripTrailingReserveToken(keyB)) {
    return true;
  }
  if (hasNumA && hasNumB && stripTrailingReserveToken(keyA) === stripTrailingReserveToken(keyB)) {
    return true;
  }
  return false;
}

function printUsage() {
  console.log(`
Apex 90 Team Alias Audit CLI (read-only)

Usage:
  npm run audit:aliases [-- --league=PL --fix-preview --strict]

Options:
  --league=<code>   Restrict audit to one league_key (e.g., PL, ELC, PD, SA, BL1, FL1, MX1, KR1)
  --fix-preview     Show detailed raw -> canonical replacement preview
  --strict          Exit with code 1 if duplicate variant groups sharing normalizeTeamKey exist
  --help, -h        Show help
`);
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
    logger.audit('NO_DB', `SQLite database not found at ${resolvedPath}`, { catNow });
    console.log(`\n[🏷️ APEX90:AUDIT] No SQLite database found at ${resolvedPath}. Nothing to audit.\n`);
    process.exit(0);
  }

  let db;
  try {
    db = new DatabaseSync(resolvedPath, { readOnly: true });
    const tableExists = db
      .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'historical_matches'`)
      .get();

    if (!tableExists) {
      logger.audit('NO_TABLE', 'historical_matches table does not exist yet', { resolvedPath });
      console.log(`\n[🏷️ APEX90:AUDIT] historical_matches table not initialized in ${resolvedPath}.\n`);
      process.exit(0);
    }

    const sql = opts.league
      ? `SELECT league_key, league_name, home_team, away_team FROM historical_matches WHERE UPPER(league_key) = UPPER(?)`
      : `SELECT league_key, league_name, home_team, away_team FROM historical_matches`;
    const rows = opts.league ? db.prepare(sql).all(opts.league) : db.prepare(sql).all();

    if (rows.length === 0) {
      logger.audit('EMPTY', `0 historical_matches rows found${opts.league ? ` for ${opts.league}` : ''}`, {
        catNow,
      });
      console.log(
        `\n[🏷️ APEX90:AUDIT] ${catNow} — 0 rows in historical_matches${opts.league ? ` (${opts.league})` : ''}.\n`,
      );
      process.exit(0);
    }

    /** @type {Map<string, { leagueKey: string; leagueName: string; raw: string; count: number; lookupKey: string; canonical: string; matchedByAlias: boolean; suspicious: boolean }>} */
    const rawStats = new Map();

    const recordAppearance = (leagueKey, leagueName, rawTeam) => {
      const raw = String(rawTeam || '').trim();
      const lg = String(leagueKey || 'UNKNOWN').trim().toUpperCase();
      if (!raw) return;
      const mapKey = `${lg}::${raw}`;
      let entry = rawStats.get(mapKey);
      if (!entry) {
        const res = resolveCanonicalTeamName(raw, lg);
        const alreadyKnownCanonical = Boolean(CANONICAL_DISPLAY_NAMES[res.lookupKey]);
        const knownAlias = Boolean(TEAM_ALIASES[raw.toLowerCase()]);
        const suspicious =
          isSuspiciousAliasCandidate(raw) && !alreadyKnownCanonical && !knownAlias;
        entry = {
          leagueKey: lg,
          leagueName: String(leagueName || lg).trim(),
          raw,
          count: 0,
          lookupKey: res.lookupKey,
          canonical: res.canonical,
          matchedByAlias: res.matchedByAlias || raw !== res.canonical,
          suspicious,
        };
        rawStats.set(mapKey, entry);
      }
      entry.count += 1;
    };

    for (const row of rows) {
      recordAppearance(row.league_key, row.league_name, row.home_team);
      recordAppearance(row.league_key, row.league_name, row.away_team);
    }

    // Group by (leagueKey, lookupKey) to find duplicate raw variants representing the same team
    const keyGroups = new Map();
    const leagueKeysMap = new Map();

    for (const item of rawStats.values()) {
      const gk = `${item.leagueKey}::${item.lookupKey}`;
      if (!keyGroups.has(gk)) {
        keyGroups.set(gk, {
          leagueKey: item.leagueKey,
          leagueName: item.leagueName,
          lookupKey: item.lookupKey,
          canonical: item.canonical,
          totalCount: 0,
          variants: [],
        });
      }
      const g = keyGroups.get(gk);
      g.totalCount += item.count;
      g.variants.push(item);

      if (!leagueKeysMap.has(item.leagueKey)) {
        leagueKeysMap.set(item.leagueKey, new Map());
      }
      const lMap = leagueKeysMap.get(item.leagueKey);
      if (!lMap.has(item.lookupKey)) {
        lMap.set(item.lookupKey, {
          lookupKey: item.lookupKey,
          canonical: item.canonical,
          rawSamples: new Set(),
          totalCount: 0,
        });
      }
      const lkEntry = lMap.get(item.lookupKey);
      lkEntry.rawSamples.add(item.raw);
      lkEntry.totalCount += item.count;
    }

    const duplicateGroups = [...keyGroups.values()]
      .filter((g) => g.variants.length > 1)
      .sort((a, b) => b.totalCount - a.totalCount);

    const nonCanonicalEntries = [...rawStats.values()]
      .filter((e) => e.raw !== e.canonical)
      .sort((a, b) => b.count - a.count);

    const suspiciousUnmapped = [...rawStats.values()]
      .filter((e) => e.suspicious)
      .sort((a, b) => b.count - a.count);

    // Same-league near-duplicate typo scan via Levenshtein <= 2 on distinct lookupKeys
    const nearDuplicatePairs = [];
    for (const [leagueKey, lkMap] of leagueKeysMap.entries()) {
      const entries = [...lkMap.values()];
      for (let i = 0; i < entries.length; i += 1) {
        const a = entries[i];
        if (!a.lookupKey || a.lookupKey.length < 5) continue;
        for (let j = i + 1; j < entries.length; j += 1) {
          const b = entries[j];
          if (!b.lookupKey || b.lookupKey.length < 5) continue;
          if (Math.abs(a.lookupKey.length - b.lookupKey.length) > 2) continue;
          if (isLikelyLegitReservePair(a.lookupKey, b.lookupKey)) continue;
          const dist = levenshteinDistance(a.lookupKey, b.lookupKey);
          if (dist > 0 && dist <= 2) {
            nearDuplicatePairs.push({
              leagueKey,
              distance: dist,
              a,
              b,
              combinedCount: a.totalCount + b.totalCount,
            });
          }
        }
      }
    }
    nearDuplicatePairs.sort((x, y) => x.distance - y.distance || y.combinedCount - x.combinedCount);

    logger.audit('SCAN_COMPLETE', `${rows.length} matches scanned (${rawStats.size} distinct team strings)`, {
      league: opts.league || 'ALL',
      duplicateGroups: duplicateGroups.length,
      nonCanonical: nonCanonicalEntries.length,
      suspicious: suspiciousUnmapped.length,
      nearDuplicates: nearDuplicatePairs.length,
    });

    console.log(`\n====================================================================`);
    console.log(`APEX 90 — Read-Only Team Alias Audit Report (${catNow})`);
    console.log(`DB Path: ${resolvedPath}${opts.league ? ` · League Filter: ${opts.league}` : ''}`);
    console.log(`--------------------------------------------------------------------`);
    console.log(`Matches scanned             : ${rows.length}`);
    console.log(`Distinct (league, raw) names: ${rawStats.size}`);
    console.log(`Duplicate variant groups    : ${duplicateGroups.length}`);
    console.log(`Non-canonical raw strings   : ${nonCanonicalEntries.length}`);
    console.log(`Suspicious unmapped names   : ${suspiciousUnmapped.length}`);
    console.log(`Same-league typo candidates : ${nearDuplicatePairs.length}`);
    console.log(`====================================================================`);

    if (duplicateGroups.length > 0) {
      console.log(`\n1) Top Duplicate Raw Variants Sharing normalizeTeamKey:`);
      for (const g of duplicateGroups.slice(0, 20)) {
        const variantStr = g.variants
          .sort((x, y) => y.count - x.count)
          .map((v) => `"${v.raw}" (×${v.count})`)
          .join(' | ');
        console.log(
          `   - [${g.leagueKey}] key="${g.lookupKey}" -> "${g.canonical}" [total ×${g.totalCount}]: ${variantStr}`,
        );
      }
    } else {
      console.log(`\n1) Duplicate Variant Groups: None detected.`);
    }

    if (suspiciousUnmapped.length > 0) {
      console.log(`\n2) Suspicious Unmapped Raw Club Names:`);
      for (const item of suspiciousUnmapped.slice(0, 20)) {
        console.log(
          `   - [${item.leagueKey}] "${item.raw}" (×${item.count}) -> key="${item.lookupKey}"`,
        );
      }
    } else {
      console.log(`\n2) Suspicious Unmapped Raw Names: None detected.`);
    }

    if (nearDuplicatePairs.length > 0) {
      console.log(`\n3) Same-League Near-Duplicate Typos (Levenshtein <= 2):`);
      for (const pair of nearDuplicatePairs.slice(0, 15)) {
        const aRaw = [...pair.a.rawSamples].join('/');
        const bRaw = [...pair.b.rawSamples].join('/');
        console.log(
          `   - [${pair.leagueKey}] dist=${pair.distance}: "${aRaw}" (×${pair.a.totalCount}) <-> "${bRaw}" (×${pair.b.totalCount})`,
        );
      }
    } else {
      console.log(`\n3) Same-League Near-Duplicate Typos: None detected.`);
    }

    if (opts.fixPreview) {
      console.log(`\n4) Fix Preview (--fix-preview): ${nonCanonicalEntries.length} raw name(s) would normalize:`);
      for (const item of nonCanonicalEntries.slice(0, 40)) {
        console.log(`   - [${item.leagueKey}] "${item.raw}" -> "${item.canonical}" (×${item.count})`);
      }
      if (nonCanonicalEntries.length > 40) {
        console.log(`   ... and ${nonCanonicalEntries.length - 40} more`);
      }
    }

    // Build suggested utils/teamAliases.js snippet for suspicious or uncanonical duplicate variants
    const aliasSuggestions = new Map();
    for (const g of duplicateGroups) {
      const targetKey = normalizeTeamKey(g.canonical, g.leagueKey) || g.lookupKey;
      for (const v of g.variants) {
        const rawLower = v.raw.toLowerCase().trim();
        if (rawLower && rawLower !== targetKey && !TEAM_ALIASES[rawLower]) {
          aliasSuggestions.set(rawLower, targetKey);
        }
      }
    }
    for (const item of suspiciousUnmapped) {
      const rawLower = item.raw.toLowerCase().trim();
      if (rawLower && !TEAM_ALIASES[rawLower]) {
        aliasSuggestions.set(rawLower, item.lookupKey || rawLower);
      }
    }

    console.log(`\n5) Suggested utils/teamAliases.js Snippet:`);
    if (aliasSuggestions.size === 0 && nearDuplicatePairs.length === 0) {
      console.log(`   // All audited teams already resolve cleanly with zero missing aliases.`);
    } else {
      console.log(`   // Candidate entries to review and add to TEAM_ALIASES in utils/teamAliases.js:`);
      let shown = 0;
      for (const [aliasKey, target] of aliasSuggestions.entries()) {
        if (shown >= 20) break;
        console.log(`   ${JSON.stringify(aliasKey)}: ${JSON.stringify(target)},`);
        shown += 1;
      }
      for (const pair of nearDuplicatePairs.slice(0, 8)) {
        const primary = pair.a.totalCount >= pair.b.totalCount ? pair.a : pair.b;
        const secondary = pair.a.totalCount >= pair.b.totalCount ? pair.b : pair.a;
        const rawSec = [...secondary.rawSamples][0] || secondary.lookupKey;
        console.log(
          `   // Near-duplicate [${pair.leagueKey}] (dist=${pair.distance}): "${rawSec}" -> "${primary.canonical}"`,
        );
      }
    }
    console.log('');

    if (opts.strict && duplicateGroups.length > 0) {
      logger.audit('STRICT_FAIL', `${duplicateGroups.length} duplicate group(s) detected in --strict mode`);
      process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    logger.error('Alias audit failed', err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

main();
