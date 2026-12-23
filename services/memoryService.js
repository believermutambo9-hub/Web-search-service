/**
 * Persistent Historical Memory & Context Injection Service
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) stored at `./data/football_memory.db`
 * with an automatic JSON-file persistence fallback if SQLite is unavailable.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { logger } from './logger.js';
import { ingestMatchRecords } from './memoryImporter.js';
import {
  CANONICAL_DISPLAY_NAMES,
  TEAM_ALIASES,
  buildTeamMatchClause,
  normalizeTeamKey as normalizeTeamKeyCanonical,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';
import {
  TIMEZONE,
  addZambiaDays,
  formatZambiaDate,
  formatZambiaIsoNow,
  formatZambiaTimeCAT,
} from './zambiaTime.js';
import {
  evaluateDataStatus,
  resolveTeamCrest,
  sanitizeRemoteCrestUrl,
} from './crestResolver.js';

const require = createRequire(import.meta.url);

function resolveDbPath() {
  const configured = String(process.env.FOOTBALL_DB_PATH || '').trim();
  const target = configured || './data/football_memory.db';
  return path.isAbsolute(target) ? target : path.resolve(process.cwd(), target);
}

const DB_PATH = resolveDbPath();
const DATA_DIR = path.dirname(DB_PATH);
const JSON_FALLBACK_PATH = path.join(DATA_DIR, 'football_memory_fallback.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

const SHARED_CITY_ROOTS = new Set([
  'manchester',
  'sheffield',
  'bristol',
  'birmingham',
  'coventry',
  'oxford',
  'cambridge',
  'york',
  'leicester',
  'lincoln',
  'cardiff',
  'swansea',
  'hull',
  'stoke',
  'belfast',
  'dublin',
  'dundee',
  'milan',
  'madrid',
  'rome',
  'london',
]);

export function normalizeTeamName(name, leagueHint = null) {
  return normalizeTeamKeyCanonical(name, leagueHint);
}

function extractSquadTier(normName) {
  const s = String(normName || '').trim();
  if (!s) return 'senior';
  const ageMatch = s.match(/\b(u(?:23|21|19|18|17))\b/);
  if (ageMatch) return ageMatch[1];
  if (/\b(women|ladies|femenino|feminine|frauen|wfc)\b/.test(s)) return 'women';
  if (/\breserves\b|\bii\b$|\bb\b$/.test(s)) return 'reserves';
  if (/\bu$/.test(s)) return 'youth_truncated';
  return 'senior';
}

function stripSquadTier(normName) {
  return String(normName || '')
    .replace(/\b(u(?:23|21|19|18|17)|women|ladies|femenino|feminine|frauen|wfc|reserves)\b/g, ' ')
    .replace(/\s+(?:ii|b|u)$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function squadTiersCompatible(tierA, tierB) {
  if (tierA === tierB) return true;
  if (
    (tierA === 'youth_truncated' && /^u(?:23|21|19|18|17)$/.test(tierB)) ||
    (tierB === 'youth_truncated' && /^u(?:23|21|19|18|17)$/.test(tierA))
  ) {
    return true;
  }
  return false;
}

export function resolveCanonicalTeamDisplayName(name, leagueHint = null) {
  return resolveCanonicalTeamName(name, leagueHint).canonical;
}

export function normalizeTeamKey(name, leagueHint = null) {
  return normalizeTeamKeyCanonical(name, leagueHint);
}

export { buildTeamMatchClause, resolveCanonicalTeamName };

function stripSafeCityUnitedSuffix(normName) {
  const parts = String(normName || '').split(' ').filter(Boolean);
  if (parts.length < 2) return normName;
  const last = parts[parts.length - 1];
  if (last !== 'united' && last !== 'city') return normName;
  const root = parts.slice(0, -1).join(' ');
  if (!root || SHARED_CITY_ROOTS.has(root)) return normName;
  return root;
}

export function teamsMatch(a, b) {
  const na = normalizeTeamName(a);
  const nb = normalizeTeamName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const tierA = extractSquadTier(na);
  const tierB = extractSquadTier(nb);
  if (!squadTiersCompatible(tierA, tierB)) return false;

  const baseA = TEAM_ALIASES[stripSquadTier(na)] || stripSquadTier(na);
  const baseB = TEAM_ALIASES[stripSquadTier(nb)] || stripSquadTier(nb);
  if (!baseA || !baseB) return false;
  if (baseA === baseB) return true;

  const sa = stripSafeCityUnitedSuffix(baseA);
  const sb = stripSafeCityUnitedSuffix(baseB);
  if (sa && sb && sa === sb) return true;

  if (
    sa.length >= 5 &&
    sb.length >= 5 &&
    !SHARED_CITY_ROOTS.has(sa) &&
    !SHARED_CITY_ROOTS.has(sb)
  ) {
    const escapedA = sa.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedB = sb.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (
      new RegExp(`(?:^|\\s)${escapedB}(?:\\s|$)`).test(sa) ||
      new RegExp(`(?:^|\\s)${escapedA}(?:\\s|$)`).test(sb)
    ) {
      return true;
    }
  }
  return false;
}

export function buildCanonicalMatchId({ date, homeTeam, awayTeam }) {
  const datePart = String(date || 'tbc').slice(0, 10);
  const h = normalizeTeamName(homeTeam).replace(/\s+/g, '-') || 'home';
  const a = normalizeTeamName(awayTeam).replace(/\s+/g, '-') || 'away';
  return `${datePart}__${h}__vs__${a}`;
}

export function toIsoDate(raw) {
  if (!raw) return formatZambiaDate(new Date());
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? formatZambiaDate(new Date()) : formatZambiaDate(raw);
  }
  const str = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  if (/^\d{4}-\d{2}-\d{2}[T\s]/.test(str)) {
    const parsedTs = Date.parse(str);
    if (!Number.isNaN(parsedTs)) return formatZambiaDate(new Date(parsedTs));
    return str.slice(0, 10);
  }
  const parsed = Date.parse(str);
  if (!Number.isNaN(parsed)) return formatZambiaDate(new Date(parsed));
  return str.slice(0, 20);
}

/* -------------------------------------------------------------------------- */
/* Storage Adapter (node:sqlite primary, JSON file fallback)                  */
/* -------------------------------------------------------------------------- */

class MemoryDatabaseAdapter {
  constructor() {
    this.initialized = false;
    this.mode = 'json';
    this.db = null;
    this.teamDirectory = null;
    this.statsCache = null;
    this.statsCacheAt = 0;
    this.jsonStore = {
      match_history: [],
      historical_matches: [],
      historical_match_stats: [],
      search_intel_archive: [],
      prediction_ledger: [],
      live_matches_state: [],
      chat_sessions: [],
      team_elo_ratings: [],
      provider_lookup_cache: [],
      provider_cooldowns: [],
      market_odds_snapshots: [],
    };
    this.init();
  }

  invalidateStatsCache() {
    this.statsCache = null;
    this.statsCacheAt = 0;
  }

  invalidateCompletedCache() {
    this.teamDirectory = null;
    this.invalidateStatsCache();
  }

  ensureTeamDirectory() {
    if (this.mode !== 'sqlite' || !this.db) return null;
    if (this.teamDirectory) return this.teamDirectory;

    const startedMs = Date.now();
    const byTeamKey = new Map();
    const tokenToKeys = new Map();

    const registerRawName = (rawName) => {
      const cleanRaw = String(rawName || '').trim();
      if (!cleanRaw) return;
      const key = normalizeTeamKey(cleanRaw);
      if (!key) return;
      let rawSet = byTeamKey.get(key);
      if (!rawSet) {
        rawSet = new Set();
        byTeamKey.set(key, rawSet);
        const words = key.split(' ').filter((w) => w.length >= 3);
        for (const w of words) {
          let set = tokenToKeys.get(w);
          if (!set) {
            set = new Set();
            tokenToKeys.set(w, set);
          }
          set.add(key);
        }
      }
      rawSet.add(cleanRaw);
    };

    const homeNames = this.db
      .prepare(`SELECT DISTINCT home_team AS team_name FROM match_history`)
      .all();
    const awayNames = this.db
      .prepare(`SELECT DISTINCT away_team AS team_name FROM match_history`)
      .all();
    const histHomeNames = this.db
      .prepare(`SELECT DISTINCT home_team AS team_name FROM historical_matches`)
      .all();
    const histAwayNames = this.db
      .prepare(`SELECT DISTINCT away_team AS team_name FROM historical_matches`)
      .all();

    for (const r of homeNames) registerRawName(r.team_name);
    for (const r of awayNames) registerRawName(r.team_name);
    for (const r of histHomeNames) registerRawName(r.team_name);
    for (const r of histAwayNames) registerRawName(r.team_name);

    this.teamDirectory = {
      byTeamKey,
      tokenToKeys,
      registerRawName,
    };

    logger.memory(
      'INDEX',
      byTeamKey.size,
      `Indexed ${byTeamKey.size} normalized team directory keys in ${Date.now() - startedMs}ms`,
    );
    return this.teamDirectory;
  }

  updateCompletedIndexRow(record) {
    this.invalidateStatsCache();
    if (!this.teamDirectory || !record) return;
    if (
      !Number.isInteger(record.home_score) ||
      !Number.isInteger(record.away_score) ||
      record.competition === 'Web Search Archive'
    ) {
      return;
    }
    this.teamDirectory.registerRawName(record.home_team);
    this.teamDirectory.registerRawName(record.away_team);
  }

  ensureMatchHistoryColumns() {
    if (!this.db) return;
    const cols = this.db.prepare(`PRAGMA table_info(match_history)`).all();
    const existing = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
    const additions = [
      ['possession_home', 'REAL'],
      ['possession_away', 'REAL'],
      ['shots_home', 'INTEGER'],
      ['shots_away', 'INTEGER'],
      ['shots_on_target_home', 'INTEGER'],
      ['shots_on_target_away', 'INTEGER'],
      ['corners_home', 'INTEGER'],
      ['corners_away', 'INTEGER'],
      ['cards_home', 'INTEGER'],
      ['cards_away', 'INTEGER'],
      ['goal_minutes_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['events_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['is_final_locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['verification_source', "TEXT NOT NULL DEFAULT ''"],
      ['final_status', "TEXT NOT NULL DEFAULT ''"],
      ['home_team_id', 'TEXT'],
      ['away_team_id', 'TEXT'],
      ['home_crest_url', 'TEXT'],
      ['away_crest_url', 'TEXT'],
      ['data_source', "TEXT NOT NULL DEFAULT ''"],
      ['fetched_at', 'TEXT'],
    ];
    for (const [colName, colDef] of additions) {
      if (!existing.has(colName.toLowerCase())) {
        this.db.exec(`ALTER TABLE match_history ADD COLUMN ${colName} ${colDef};`);
      }
    }
  }

  ensurePredictionLedgerColumns() {
    if (!this.db) return;
    const cols = this.db.prepare(`PRAGMA table_info(prediction_ledger)`).all();
    const existing = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
    const additions = [
      ['league', "TEXT NOT NULL DEFAULT ''"],
      ['slip_id', "TEXT NOT NULL DEFAULT ''"],
      ['slip_size', 'INTEGER'],
      ['status', "TEXT NOT NULL DEFAULT 'PENDING'"],
      ['settled_at', 'TEXT'],
    ];
    for (const [colName, colDef] of additions) {
      if (!existing.has(colName.toLowerCase())) {
        this.db.exec(`ALTER TABLE prediction_ledger ADD COLUMN ${colName} ${colDef};`);
      }
    }
    this.db.exec(`
      UPDATE prediction_ledger SET status = 'WON' WHERE was_correct = 1 AND (status IS NULL OR status = 'PENDING');
      UPDATE prediction_ledger SET status = 'LOST' WHERE was_correct = 0 AND (status IS NULL OR status = 'PENDING');
      CREATE INDEX IF NOT EXISTS idx_prediction_ledger_slip ON prediction_ledger (slip_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_prediction_ledger_status ON prediction_ledger (status, match_date);
    `);
  }

  ensureLiveMatchesStateColumns() {
    if (!this.db) return;
    const cols = this.db.prepare(`PRAGMA table_info(live_matches_state)`).all();
    const existing = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
    const additions = [
      ['kickoff_utc', 'TEXT'],
      ['retry_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['next_retry_at', 'TEXT'],
      ['pending_since', 'TEXT'],
      ['resolution_tier', 'TEXT'],
      ['resolution_provider', 'TEXT'],
      ['settled_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['status_reason', 'TEXT'],
      ['home_team_id', 'TEXT'],
      ['away_team_id', 'TEXT'],
      ['home_crest_url', 'TEXT'],
      ['away_crest_url', 'TEXT'],
      ['data_source', "TEXT NOT NULL DEFAULT ''"],
      ['fetched_at', 'TEXT'],
    ];
    for (const [colName, colDef] of additions) {
      if (!existing.has(colName.toLowerCase())) {
        this.db.exec(`ALTER TABLE live_matches_state ADD COLUMN ${colName} ${colDef};`);
      }
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_live_matches_status_retry ON live_matches_state (status, next_retry_at);`,
    );
  }

  ensureVerifiedArchiveColumns() {
    if (!this.db) return;
    const cols = this.db.prepare(`PRAGMA table_info(verified_prediction_archive)`).all();
    const existing = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
    const additions = [
      ['settlement_status', "TEXT NOT NULL DEFAULT 'PENDING'"],
      ['actual_ft_score', 'TEXT'],
      ['actual_ht_score', 'TEXT'],
      ['actual_stats_json', 'TEXT'],
      ['settled_at_cat', 'TEXT'],
      ['settlement_source', 'TEXT'],
      ['settlement_note', 'TEXT'],
    ];
    for (const [colName, colDef] of additions) {
      if (!existing.has(colName.toLowerCase())) {
        this.db.exec(`ALTER TABLE verified_prediction_archive ADD COLUMN ${colName} ${colDef};`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_verified_archive_status
        ON verified_prediction_archive (settlement_status, match_date_cat);
      CREATE INDEX IF NOT EXISTS idx_verified_archive_run
        ON verified_prediction_archive (run_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_verified_archive_saved_at
        ON verified_prediction_archive (id DESC);
    `);
  }

  createSchemaAndIndexes() {
    this.db.exec(`
      PRAGMA busy_timeout = 10000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS match_history (
        match_id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        competition TEXT NOT NULL DEFAULT 'Global Football',
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        home_score INTEGER,
        away_score INTEGER,
        ht_score TEXT,
        xg_home REAL,
        xg_away REAL,
        possession_home REAL,
        possession_away REAL,
        shots_home INTEGER,
        shots_away INTEGER,
        shots_on_target_home INTEGER,
        shots_on_target_away INTEGER,
        corners_home INTEGER,
        corners_away INTEGER,
        corners_total INTEGER,
        cards_home INTEGER,
        cards_away INTEGER,
        cards_total INTEGER,
        goal_minutes_json TEXT NOT NULL DEFAULT '[]',
        events_json TEXT NOT NULL DEFAULT '[]',
        raw_summary TEXT NOT NULL DEFAULT '',
        source_url TEXT NOT NULL DEFAULT '',
        is_final_locked INTEGER NOT NULL DEFAULT 0,
        verification_source TEXT NOT NULL DEFAULT '',
        final_status TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_match_history_home_away_date
        ON match_history (home_team, away_team, date);

      CREATE INDEX IF NOT EXISTS idx_match_history_date
        ON match_history (date DESC);

      CREATE INDEX IF NOT EXISTS idx_match_history_comp_date
        ON match_history (competition, date DESC);

      CREATE INDEX IF NOT EXISTS idx_match_history_away_date
        ON match_history (away_team, date DESC);

      CREATE TABLE IF NOT EXISTS live_matches_state (
        match_id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        competition TEXT NOT NULL DEFAULT 'Global Football',
        country TEXT NOT NULL DEFAULT '',
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'NS',
        elapsed_minute INTEGER,
        home_score INTEGER,
        away_score INTEGER,
        ht_score TEXT,
        stats_json TEXT NOT NULL DEFAULT '{}',
        events_json TEXT NOT NULL DEFAULT '[]',
        last_updated TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_live_matches_status_updated
        ON live_matches_state (status, last_updated);

      CREATE TABLE IF NOT EXISTS search_intel_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        team_name TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'tactical',
        fact_summary TEXT NOT NULL,
        source_url TEXT NOT NULL DEFAULT '',
        event_date TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_search_intel_dedup
        ON search_intel_archive (team_name, category, fact_summary);

      CREATE INDEX IF NOT EXISTS idx_search_intel_team_created
        ON search_intel_archive (team_name, created_at);

      CREATE TABLE IF NOT EXISTS prediction_ledger (
        prediction_id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        match_date TEXT NOT NULL,
        predicted_market TEXT NOT NULL,
        predicted_selection TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 50,
        slip_id TEXT NOT NULL DEFAULT '',
        slip_size INTEGER,
        actual_result TEXT,
        was_correct INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prediction_ledger_unsettled
        ON prediction_ledger (was_correct, home_team, away_team);

      CREATE TABLE IF NOT EXISTS backfill_progress (
        source_key TEXT PRIMARY KEY,
        source_type TEXT NOT NULL DEFAULT 'archive',
        competition TEXT NOT NULL DEFAULT 'Global Football',
        season TEXT NOT NULL DEFAULT '',
        records_imported INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'completed',
        last_error TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        intent TEXT NOT NULL DEFAULT 'CASUAL_CHAT',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_sessions_sid_id
        ON chat_sessions (session_id, id DESC);

      CREATE TABLE IF NOT EXISTS team_elo_ratings (
        team_key TEXT PRIMARY KEY,
        team_name TEXT NOT NULL,
        elo REAL NOT NULL DEFAULT 1500,
        matches_played INTEGER NOT NULL DEFAULT 0,
        last_match_date TEXT,
        elo_delta_5 REAL NOT NULL DEFAULT 0,
        recent_deltas_json TEXT NOT NULL DEFAULT '[]',
        competition TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_elo_rating_desc
        ON team_elo_ratings (elo DESC);

      CREATE TABLE IF NOT EXISTS provider_lookup_cache (
        source_type TEXT NOT NULL,
        normalized_fixture_key TEXT NOT NULL,
        match_date_cat TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        status_tag TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        cached_at_utc TEXT NOT NULL,
        cached_at_cat TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (source_type, normalized_fixture_key, match_date_cat)
      );

      CREATE INDEX IF NOT EXISTS idx_provider_lookup_cache_expires
        ON provider_lookup_cache (expires_at_ms);

      CREATE TABLE IF NOT EXISTS provider_cooldowns (
        provider_name TEXT PRIMARY KEY,
        cooldown_until_ms INTEGER NOT NULL,
        http_status INTEGER,
        reason TEXT NOT NULL DEFAULT '',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        updated_at_cat TEXT NOT NULL,
        updated_at_utc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prediction_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_uuid TEXT UNIQUE NOT NULL,
        screenshot_type TEXT NOT NULL DEFAULT 'single_match',
        total_detected INTEGER NOT NULL DEFAULT 0,
        verified_count INTEGER NOT NULL DEFAULT 0,
        blocked_count INTEGER NOT NULL DEFAULT 0,
        created_at_cat TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_prediction_runs_created
        ON prediction_runs (id DESC);

      CREATE TABLE IF NOT EXISTS verified_prediction_archive (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER REFERENCES prediction_runs(id),
        fixture_key TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        competition TEXT NOT NULL,
        match_date_cat TEXT NOT NULL,
        target_market_category TEXT NOT NULL,
        selected_market TEXT NOT NULL,
        single_outcome TEXT NOT NULL,
        certainty_score REAL NOT NULL,
        completeness_score INTEGER NOT NULL,
        check_historical_json TEXT NOT NULL,
        check_web_news_json TEXT NOT NULL,
        check_football_api_json TEXT NOT NULL,
        check_ai_reasoning_json TEXT NOT NULL,
        saved_at_cat TEXT NOT NULL,
        settlement_status TEXT NOT NULL DEFAULT 'PENDING',
        actual_ft_score TEXT,
        actual_ht_score TEXT,
        actual_stats_json TEXT,
        settled_at_cat TEXT,
        settlement_source TEXT,
        settlement_note TEXT,
        UNIQUE(fixture_key, selected_market, match_date_cat)
      );

      CREATE TABLE IF NOT EXISTS historical_matches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_key TEXT UNIQUE NOT NULL,
        league_key TEXT NOT NULL,
        league_name TEXT NOT NULL,
        season TEXT NOT NULL,
        match_date_cat TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        ft_home_goals INTEGER,
        ft_away_goals INTEGER,
        ht_home_goals INTEGER,
        ht_away_goals INTEGER,
        status TEXT NOT NULL,
        source_provider TEXT NOT NULL,
        ingested_at_cat TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_hist_matches_league_season
        ON historical_matches (league_key, season, match_date_cat DESC);

      CREATE INDEX IF NOT EXISTS idx_hist_matches_teams
        ON historical_matches (home_team, away_team, match_date_cat DESC);

      CREATE INDEX IF NOT EXISTS idx_hist_matches_date
        ON historical_matches (match_date_cat DESC);

      CREATE TABLE IF NOT EXISTS historical_match_stats (
        fixture_key TEXT NOT NULL REFERENCES historical_matches(fixture_key) ON DELETE CASCADE,
        team_side TEXT NOT NULL,
        team_name TEXT NOT NULL,
        yellow_cards INTEGER,
        red_cards INTEGER,
        booking_points INTEGER,
        corners INTEGER,
        shots_total INTEGER,
        shots_on_target INTEGER,
        fouls INTEGER,
        offsides INTEGER,
        possession_pct REAL,
        PRIMARY KEY (fixture_key, team_side)
      );

      CREATE INDEX IF NOT EXISTS idx_hist_stats_team
        ON historical_match_stats (team_name, fixture_key);

      CREATE TABLE IF NOT EXISTS zmw_slips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slip_uuid TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        slip_type TEXT NOT NULL DEFAULT 'multi',
        stake_zmw REAL NOT NULL,
        combined_odds REAL NOT NULL,
        potential_return_zmw REAL NOT NULL,
        payout_zmw REAL NOT NULL DEFAULT 0,
        net_profit_zmw REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'PENDING',
        source_type TEXT NOT NULL DEFAULT 'screenshot_queue',
        created_at_cat TEXT NOT NULL,
        settled_at_cat TEXT
      );

      CREATE TABLE IF NOT EXISTS zmw_slip_legs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slip_id INTEGER NOT NULL REFERENCES zmw_slips(id) ON DELETE CASCADE,
        fixture_key TEXT NOT NULL,
        home_team TEXT NOT NULL,
        away_team TEXT NOT NULL,
        competition TEXT NOT NULL,
        match_date_cat TEXT NOT NULL,
        market TEXT NOT NULL,
        selection TEXT NOT NULL,
        certainty_score REAL NOT NULL,
        odds REAL NOT NULL,
        leg_stake_zmw REAL NOT NULL DEFAULT 0,
        leg_status TEXT NOT NULL DEFAULT 'PENDING',
        actual_ft_score TEXT,
        settled_at_cat TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_zmw_slip_legs_slip
        ON zmw_slip_legs (slip_id, id);

      CREATE TABLE IF NOT EXISTS team_crests (
        team_id TEXT PRIMARY KEY,
        team_key TEXT NOT NULL,
        team_name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        crest_url TEXT,
        data_source TEXT NOT NULL DEFAULT 'missing',
        fetched_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_team_crests_key
        ON team_crests (team_key);

      CREATE INDEX IF NOT EXISTS idx_team_crests_provider
        ON team_crests (provider, team_key);

      CREATE TABLE IF NOT EXISTS market_odds_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fixture_id TEXT NOT NULL,
        market_key TEXT NOT NULL,
        market_group TEXT NOT NULL DEFAULT 'TEAMS_PROPS',
        line_value REAL,
        line_key TEXT NOT NULL DEFAULT 'null',
        over_odds REAL,
        under_odds REAL,
        is_locked INTEGER NOT NULL DEFAULT 1,
        provider_source TEXT NOT NULL DEFAULT 'unavailable',
        fetched_at_cat TEXT NOT NULL,
        provenance TEXT NOT NULL DEFAULT 'no_live_feed_line',
        raw_payload_json TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(fixture_id, market_key, line_key)
      );

      CREATE INDEX IF NOT EXISTS idx_market_odds_fixture_group
        ON market_odds_snapshots (fixture_id, market_group, market_key);

      CREATE INDEX IF NOT EXISTS idx_market_odds_updated
        ON market_odds_snapshots (updated_at DESC);
    `);
  }

  pruneStaleCorruptFiles() {
    try {
      const baseName = path.basename(DB_PATH);
      const entries = fs.readdirSync(DATA_DIR);
      for (const name of entries) {
        if (name.startsWith(`${baseName}.corrupt.`) || name.startsWith(`${baseName}-wal.corrupt.`) || name.startsWith(`${baseName}-shm.corrupt.`)) {
          try {
            fs.unlinkSync(path.join(DATA_DIR, name));
          } catch {
            // Ignore stale corrupt cleanup failures
          }
        }
      }
    } catch {
      // Ignore directory scan failure
    }
  }

  quarantineCorruptDbFiles() {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const target = `${DB_PATH}${suffix}`;
      try {
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    this.pruneStaleCorruptFiles();
  }

  checkpointAndClose() {
    if (this.mode !== 'sqlite' || !this.db) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Non-fatal during shutdown
    }
    try {
      this.db.close();
    } catch {
      // Non-fatal during shutdown
    }
    this.db = null;
    this.initialized = false;
  }

  init() {
    if (this.initialized) return;
    ensureDataDir();
    this.pruneStaleCorruptFiles();
    try {
      const sqlite = require('node:sqlite');
      if (sqlite?.DatabaseSync) {
        let candidateDb = new sqlite.DatabaseSync(DB_PATH);
        try {
          candidateDb.exec('PRAGMA busy_timeout = 10000;');
        } catch {
          // Non-fatal
        }

        const runQuickCheck = (dbHandle) => {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const qc = dbHandle.prepare(`PRAGMA quick_check`).get();
              const checkVal = qc ? String(Object.values(qc)[0] || '').toLowerCase() : '';
              return { healthy: checkVal === 'ok', busy: false };
            } catch (err) {
              const msg = String(err?.message || '').toLowerCase();
              const isBusy =
                err?.code === 'ERR_SQLITE_ERROR' &&
                (msg.includes('locked') || msg.includes('busy'));
              if (isBusy && attempt === 0) {
                continue;
              }
              if (isBusy) {
                return { healthy: true, busy: true };
              }
              return { healthy: false, busy: false, error: msg };
            }
          }
          return { healthy: false, busy: false };
        };

        const checkRes = runQuickCheck(candidateDb);
        if (!checkRes.healthy && !checkRes.busy) {
          logger.info(
            'SQLite integrity recovery: rebuilding clean store',
            checkRes.error || DB_PATH,
          );
          try {
            candidateDb.close();
          } catch {
            // Ignore close failure
          }
          this.quarantineCorruptDbFiles();
          candidateDb = new sqlite.DatabaseSync(DB_PATH);
          try {
            candidateDb.exec('PRAGMA busy_timeout = 10000;');
          } catch {
            // Non-fatal
          }
        }

        this.db = candidateDb;
        this.createSchemaAndIndexes();
        this.ensureMatchHistoryColumns();
        this.ensurePredictionLedgerColumns();
        this.ensureLiveMatchesStateColumns();
        this.ensureVerifiedArchiveColumns();
        this.mode = 'sqlite';
        this.initialized = true;
        if (!this._shutdownHookRegistered) {
          this._shutdownHookRegistered = true;
          process.once('SIGTERM', () => this.checkpointAndClose());
          process.once('SIGINT', () => this.checkpointAndClose());
        }
        logger.memory('INIT', 'SQLite', `Tables ready (WAL) at ${DB_PATH}`);
        return;
      }
    } catch (err) {
      logger.warn('node:sqlite unavailable, falling back to JSON store', err?.message || err);
    }

    // Load or initialize JSON fallback store
    try {
      if (fs.existsSync(JSON_FALLBACK_PATH)) {
        const raw = fs.readFileSync(JSON_FALLBACK_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.jsonStore = {
            match_history: Array.isArray(parsed.match_history) ? parsed.match_history : [],
            search_intel_archive: Array.isArray(parsed.search_intel_archive) ? parsed.search_intel_archive : [],
            prediction_ledger: Array.isArray(parsed.prediction_ledger) ? parsed.prediction_ledger : [],
            live_matches_state: Array.isArray(parsed.live_matches_state) ? parsed.live_matches_state : [],
            chat_sessions: Array.isArray(parsed.chat_sessions) ? parsed.chat_sessions : [],
            team_elo_ratings: Array.isArray(parsed.team_elo_ratings) ? parsed.team_elo_ratings : [],
            provider_lookup_cache: Array.isArray(parsed.provider_lookup_cache) ? parsed.provider_lookup_cache : [],
            provider_cooldowns: Array.isArray(parsed.provider_cooldowns) ? parsed.provider_cooldowns : [],
          };
        }
      }
    } catch {
      this.jsonStore = {
        match_history: [],
        search_intel_archive: [],
        prediction_ledger: [],
        live_matches_state: [],
        chat_sessions: [],
        team_elo_ratings: [],
        provider_lookup_cache: [],
        provider_cooldowns: [],
      };
    }
    this.initialized = true;
    logger.memory('INIT', 'JSON-FALLBACK', `Store ready at ${JSON_FALLBACK_PATH}`);
  }

  flushJson() {
    if (this.mode !== 'json') return;
    try {
      ensureDataDir();
      fs.writeFileSync(JSON_FALLBACK_PATH, JSON.stringify(this.jsonStore, null, 2), 'utf8');
    } catch (err) {
      logger.warn('JSON memory fallback flush warning', err?.message || err);
    }
  }

  upsertMatch(row) {
    const nowIso = new Date().toISOString();
    const toNumOrNull = (val) => (typeof val === 'number' && Number.isFinite(val) ? val : null);
    const toIntOrNull = (val) => (Number.isInteger(val) ? val : null);
    const normalizeJsonText = (val, fallback) => {
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (val && typeof val === 'object') {
        try {
          return JSON.stringify(val);
        } catch {
          return fallback;
        }
      }
      return fallback;
    };

    const cornersHome = toIntOrNull(row.corners_home);
    const cornersAway = toIntOrNull(row.corners_away);
    const derivedCornersTotal =
      toIntOrNull(row.corners_total) ??
      (cornersHome !== null && cornersAway !== null ? cornersHome + cornersAway : null);

    const cardsHome = toIntOrNull(row.cards_home);
    const cardsAway = toIntOrNull(row.cards_away);
    const derivedCardsTotal =
      toIntOrNull(row.cards_total) ??
      (cardsHome !== null && cardsAway !== null ? cardsHome + cardsAway : null);

    const lockFlag =
      (row.is_final_locked === true || row.is_final_locked === 1) &&
      toIntOrNull(row.home_score) !== null &&
      toIntOrNull(row.away_score) !== null
        ? 1
        : 0;
    const verificationSource = String(row.verification_source || '').trim().slice(0, 120);
    const finalStatus = String(row.final_status || (lockFlag ? 'FT' : '')).trim().toUpperCase().slice(0, 24);
    const allowOfficialCorrection = Boolean(row.officialCorrection === true && row.isAuthoritativeApi === true);

    const record = {
      match_id: row.match_id,
      date: toIsoDate(row.date),
      competition: String(row.competition || 'Global Football').trim() || 'Global Football',
      home_team: String(row.home_team || '').trim(),
      away_team: String(row.away_team || '').trim(),
      home_score: toIntOrNull(row.home_score),
      away_score: toIntOrNull(row.away_score),
      ht_score: row.ht_score ? String(row.ht_score).trim() : null,
      xg_home: toNumOrNull(row.xg_home),
      xg_away: toNumOrNull(row.xg_away),
      possession_home: toNumOrNull(row.possession_home),
      possession_away: toNumOrNull(row.possession_away),
      shots_home: toIntOrNull(row.shots_home),
      shots_away: toIntOrNull(row.shots_away),
      shots_on_target_home: toIntOrNull(row.shots_on_target_home),
      shots_on_target_away: toIntOrNull(row.shots_on_target_away),
      corners_home: cornersHome,
      corners_away: cornersAway,
      corners_total: derivedCornersTotal,
      cards_home: cardsHome,
      cards_away: cardsAway,
      cards_total: derivedCardsTotal,
      goal_minutes_json: normalizeJsonText(row.goal_minutes_json ?? row.goalMinutes, '[]'),
      events_json: normalizeJsonText(row.events_json ?? row.events, '[]'),
      raw_summary: String(row.raw_summary || '').slice(0, 600),
      source_url: String(row.source_url || '').slice(0, 400),
      is_final_locked: lockFlag,
      verification_source: verificationSource,
      final_status: finalStatus,
      home_team_id:
        row.home_team_id !== undefined && row.home_team_id !== null
          ? String(row.home_team_id).trim()
          : null,
      away_team_id:
        row.away_team_id !== undefined && row.away_team_id !== null
          ? String(row.away_team_id).trim()
          : null,
      home_crest_url:
        sanitizeRemoteCrestUrl(row.home_crest_url) ||
        (typeof row.home_crest_url === 'string' && row.home_crest_url.startsWith('/assets/crests/')
          ? row.home_crest_url
          : null),
      away_crest_url:
        sanitizeRemoteCrestUrl(row.away_crest_url) ||
        (typeof row.away_crest_url === 'string' && row.away_crest_url.startsWith('/assets/crests/')
          ? row.away_crest_url
          : null),
      data_source: String(row.data_source || verificationSource || '').trim().slice(0, 80),
      fetched_at: row.fetched_at ? String(row.fetched_at).trim() : nowIso,
      updated_at: nowIso,
    };

    if (!record.home_team || !record.away_team) return null;

    if (this.mode === 'sqlite' && this.db) {
      // Idempotent fuzzy dedup within +-1 day so aliases or UTC/CAT boundaries never create duplicates
      const minD = addZambiaDays(record.date, -1);
      const maxD = addZambiaDays(record.date, 1);
      const existingCandidates = this.db
        .prepare(
          `SELECT *
           FROM match_history
           WHERE match_id = ? OR (date >= ? AND date <= ?)`,
        )
        .all(record.match_id, minD, maxD);
      const fuzzyExisting = existingCandidates.find(
        (m) =>
          m.match_id === record.match_id ||
          (teamsMatch(m.home_team, record.home_team) && teamsMatch(m.away_team, record.away_team)),
      );
      let appliedOfficialCorrection = false;
      if (fuzzyExisting) {
        record.match_id = fuzzyExisting.match_id;
        if (fuzzyExisting.competition !== 'Web Search Archive' && record.competition === 'Web Search Archive') {
          record.competition = fuzzyExisting.competition;
        }

        const isLocked = Number(fuzzyExisting.is_final_locked) === 1;
        const incomingHasScore =
          Number.isInteger(record.home_score) && Number.isInteger(record.away_score);
        const existingHasScore =
          Number.isInteger(fuzzyExisting.home_score) && Number.isInteger(fuzzyExisting.away_score);
        const scoreDiffers =
          incomingHasScore &&
          existingHasScore &&
          (record.home_score !== fuzzyExisting.home_score ||
            record.away_score !== fuzzyExisting.away_score);

        if (isLocked && existingHasScore) {
          if (scoreDiffers && !allowOfficialCorrection) {
            logger.warn(
              `[TruthGate] Blocked overwrite of locked FINAL match ${fuzzyExisting.home_team} ${fuzzyExisting.home_score}-${fuzzyExisting.away_score} ${fuzzyExisting.away_team}`,
              `Rejected incoming ${record.home_score}-${record.away_score} from ${verificationSource || 'unverified-write'}`,
            );
            return fuzzyExisting;
          }
          if (scoreDiffers && allowOfficialCorrection) {
            appliedOfficialCorrection = true;
            logger.warn(
              `[TruthGate] Applying official governing-body correction for ${fuzzyExisting.home_team} vs ${fuzzyExisting.away_team}`,
              `${fuzzyExisting.home_score}-${fuzzyExisting.away_score} -> ${record.home_score}-${record.away_score} via ${verificationSource}`,
            );
            logger.memory(
              'CORRECTION',
              `${fuzzyExisting.home_team} vs ${fuzzyExisting.away_team}`,
              `Official score updated ${fuzzyExisting.home_score}-${fuzzyExisting.away_score} -> ${record.home_score}-${record.away_score}`,
            );
          } else {
            // Preserve locked scoreline, HT score, status & verification source
            record.home_score = fuzzyExisting.home_score;
            record.away_score = fuzzyExisting.away_score;
            record.ht_score = fuzzyExisting.ht_score ?? record.ht_score;
            record.is_final_locked = 1;
            record.verification_source = fuzzyExisting.verification_source || record.verification_source;
            record.final_status = fuzzyExisting.final_status || record.final_status;
          }
        }
      }

      const stmt = this.db.prepare(`
        INSERT INTO match_history (
          match_id, date, competition, home_team, away_team,
          home_score, away_score, ht_score, xg_home, xg_away,
          possession_home, possession_away,
          shots_home, shots_away, shots_on_target_home, shots_on_target_away,
          corners_home, corners_away, corners_total,
          cards_home, cards_away, cards_total,
          goal_minutes_json, events_json,
          raw_summary, source_url,
          is_final_locked, verification_source, final_status,
          home_team_id, away_team_id, home_crest_url, away_crest_url,
          data_source, fetched_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(match_id) DO UPDATE SET
          competition = CASE
            WHEN excluded.competition != 'Global Football' AND excluded.competition != 'Web Search Archive' THEN excluded.competition
            ELSE match_history.competition
          END,
          home_score = CASE
            WHEN COALESCE(match_history.is_final_locked, 0) = 1 AND ? = 0 THEN match_history.home_score
            ELSE COALESCE(excluded.home_score, match_history.home_score)
          END,
          away_score = CASE
            WHEN COALESCE(match_history.is_final_locked, 0) = 1 AND ? = 0 THEN match_history.away_score
            ELSE COALESCE(excluded.away_score, match_history.away_score)
          END,
          ht_score = CASE
            WHEN COALESCE(match_history.is_final_locked, 0) = 1 AND match_history.ht_score IS NOT NULL AND ? = 0 THEN match_history.ht_score
            ELSE COALESCE(excluded.ht_score, match_history.ht_score)
          END,
          xg_home = COALESCE(excluded.xg_home, match_history.xg_home),
          xg_away = COALESCE(excluded.xg_away, match_history.xg_away),
          possession_home = COALESCE(excluded.possession_home, match_history.possession_home),
          possession_away = COALESCE(excluded.possession_away, match_history.possession_away),
          shots_home = COALESCE(excluded.shots_home, match_history.shots_home),
          shots_away = COALESCE(excluded.shots_away, match_history.shots_away),
          shots_on_target_home = COALESCE(excluded.shots_on_target_home, match_history.shots_on_target_home),
          shots_on_target_away = COALESCE(excluded.shots_on_target_away, match_history.shots_on_target_away),
          corners_home = COALESCE(excluded.corners_home, match_history.corners_home),
          corners_away = COALESCE(excluded.corners_away, match_history.corners_away),
          corners_total = COALESCE(excluded.corners_total, match_history.corners_total),
          cards_home = COALESCE(excluded.cards_home, match_history.cards_home),
          cards_away = COALESCE(excluded.cards_away, match_history.cards_away),
          cards_total = COALESCE(excluded.cards_total, match_history.cards_total),
          goal_minutes_json = CASE
            WHEN length(excluded.goal_minutes_json) > 2 AND length(excluded.goal_minutes_json) >= length(match_history.goal_minutes_json)
              THEN excluded.goal_minutes_json
            ELSE match_history.goal_minutes_json
          END,
          events_json = CASE
            WHEN length(excluded.events_json) > 2 AND length(excluded.events_json) >= length(match_history.events_json)
              THEN excluded.events_json
            ELSE match_history.events_json
          END,
          raw_summary = CASE
            WHEN COALESCE(match_history.is_final_locked, 0) = 1 AND ? = 0 THEN match_history.raw_summary
            WHEN length(excluded.raw_summary) > length(match_history.raw_summary) THEN excluded.raw_summary
            ELSE match_history.raw_summary
          END,
          source_url = CASE
            WHEN excluded.source_url != '' THEN excluded.source_url
            ELSE match_history.source_url
          END,
          is_final_locked = CASE
            WHEN excluded.is_final_locked = 1 THEN 1
            ELSE COALESCE(match_history.is_final_locked, 0)
          END,
          verification_source = CASE
            WHEN COALESCE(match_history.verification_source, '') = '' OR ? = 1 THEN excluded.verification_source
            ELSE match_history.verification_source
          END,
          final_status = CASE
            WHEN COALESCE(match_history.final_status, '') = '' OR ? = 1 THEN excluded.final_status
            ELSE match_history.final_status
          END,
          home_team_id = COALESCE(excluded.home_team_id, match_history.home_team_id),
          away_team_id = COALESCE(excluded.away_team_id, match_history.away_team_id),
          home_crest_url = COALESCE(excluded.home_crest_url, match_history.home_crest_url),
          away_crest_url = COALESCE(excluded.away_crest_url, match_history.away_crest_url),
          data_source = CASE
            WHEN excluded.data_source != '' THEN excluded.data_source
            ELSE match_history.data_source
          END,
          fetched_at = COALESCE(excluded.fetched_at, match_history.fetched_at),
          updated_at = excluded.updated_at
      `);
      const corrBit = appliedOfficialCorrection ? 1 : 0;
      stmt.run(
        record.match_id,
        record.date,
        record.competition,
        record.home_team,
        record.away_team,
        record.home_score,
        record.away_score,
        record.ht_score,
        record.xg_home,
        record.xg_away,
        record.possession_home,
        record.possession_away,
        record.shots_home,
        record.shots_away,
        record.shots_on_target_home,
        record.shots_on_target_away,
        record.corners_home,
        record.corners_away,
        record.corners_total,
        record.cards_home,
        record.cards_away,
        record.cards_total,
        record.goal_minutes_json,
        record.events_json,
        record.raw_summary,
        record.source_url,
        record.is_final_locked,
        record.verification_source,
        record.final_status,
        record.home_team_id,
        record.away_team_id,
        record.home_crest_url,
        record.away_crest_url,
        record.data_source,
        record.fetched_at,
        record.updated_at,
        corrBit,
        corrBit,
        corrBit,
        corrBit,
        corrBit,
        corrBit,
      );
      this.updateCompletedIndexRow(record);
      if (appliedOfficialCorrection) {
        regradePredictionsForMatchCorrection(record);
      }
      return { ...record, appliedOfficialCorrection };
    }

    const idx = this.jsonStore.match_history.findIndex(
      (m) =>
        m.match_id === record.match_id ||
        (Math.abs(Date.parse(m.date) - Date.parse(record.date)) <= 86_400_000 &&
          teamsMatch(m.home_team, record.home_team) &&
          teamsMatch(m.away_team, record.away_team)),
    );
    if (idx >= 0) {
      const prev = this.jsonStore.match_history[idx];
      const isLocked = Number(prev.is_final_locked) === 1;
      const incomingHasScore =
        Number.isInteger(record.home_score) && Number.isInteger(record.away_score);
      const existingHasScore =
        Number.isInteger(prev.home_score) && Number.isInteger(prev.away_score);
      const scoreDiffers =
        incomingHasScore &&
        existingHasScore &&
        (record.home_score !== prev.home_score || record.away_score !== prev.away_score);

      if (isLocked && existingHasScore && scoreDiffers && !allowOfficialCorrection) {
        logger.warn(
          `[TruthGate] Blocked overwrite of locked FINAL match ${prev.home_team} ${prev.home_score}-${prev.away_score} ${prev.away_team}`,
        );
        return prev;
      }

      const appliedCorr = Boolean(isLocked && scoreDiffers && allowOfficialCorrection);
      this.jsonStore.match_history[idx] = {
        ...prev,
        ...record,
        match_id: prev.match_id,
        home_score: isLocked && !appliedCorr ? prev.home_score : (record.home_score ?? prev.home_score),
        away_score: isLocked && !appliedCorr ? prev.away_score : (record.away_score ?? prev.away_score),
        ht_score: isLocked && prev.ht_score && !appliedCorr ? prev.ht_score : (record.ht_score ?? prev.ht_score),
        is_final_locked: isLocked || record.is_final_locked ? 1 : 0,
        verification_source: prev.verification_source && !appliedCorr ? prev.verification_source : record.verification_source,
        final_status: prev.final_status && !appliedCorr ? prev.final_status : record.final_status,
        xg_home: record.xg_home ?? prev.xg_home,
        xg_away: record.xg_away ?? prev.xg_away,
        possession_home: record.possession_home ?? prev.possession_home,
        possession_away: record.possession_away ?? prev.possession_away,
        shots_home: record.shots_home ?? prev.shots_home,
        shots_away: record.shots_away ?? prev.shots_away,
        shots_on_target_home: record.shots_on_target_home ?? prev.shots_on_target_home,
        shots_on_target_away: record.shots_on_target_away ?? prev.shots_on_target_away,
        corners_home: record.corners_home ?? prev.corners_home,
        corners_away: record.corners_away ?? prev.corners_away,
        corners_total: record.corners_total ?? prev.corners_total,
        cards_home: record.cards_home ?? prev.cards_home,
        cards_away: record.cards_away ?? prev.cards_away,
        cards_total: record.cards_total ?? prev.cards_total,
        goal_minutes_json:
          record.goal_minutes_json.length > 2 ? record.goal_minutes_json : prev.goal_minutes_json,
        events_json: record.events_json.length > 2 ? record.events_json : prev.events_json,
      };
      if (appliedCorr) {
        regradePredictionsForMatchCorrection(this.jsonStore.match_history[idx]);
      }
    } else {
      this.jsonStore.match_history.push(record);
    }
    this.flushJson();
    return record;
  }

  upsertLiveMatch(row) {
    const nowIso = new Date().toISOString();
    const cleanStats =
      typeof row.stats_json === 'string'
        ? row.stats_json
        : JSON.stringify(row.stats && typeof row.stats === 'object' ? row.stats : {});
    const cleanEvents =
      typeof row.events_json === 'string'
        ? row.events_json
        : JSON.stringify(Array.isArray(row.events) ? row.events : []);

    const record = {
      match_id: String(row.match_id || '').trim(),
      date: toIsoDate(row.date),
      competition: String(row.competition || 'Global Football').trim() || 'Global Football',
      country: String(row.country || '').trim(),
      home_team: String(row.home_team || '').trim(),
      away_team: String(row.away_team || '').trim(),
      status: String(row.status || 'NS').trim().toUpperCase(),
      elapsed_minute: Number.isInteger(row.elapsed_minute) ? row.elapsed_minute : null,
      home_score: Number.isInteger(row.home_score) ? row.home_score : null,
      away_score: Number.isInteger(row.away_score) ? row.away_score : null,
      ht_score: row.ht_score ? String(row.ht_score).trim() : null,
      stats_json: cleanStats || '{}',
      events_json: cleanEvents || '[]',
      last_updated: String(row.last_updated || nowIso),
      kickoff_utc: row.kickoff_utc ? String(row.kickoff_utc).trim() : null,
      retry_count: Number.isInteger(row.retry_count) ? Math.max(0, row.retry_count) : null,
      next_retry_at: row.next_retry_at === undefined ? undefined : row.next_retry_at,
      pending_since: row.pending_since ? String(row.pending_since).trim() : null,
      resolution_tier: row.resolution_tier ? String(row.resolution_tier).trim() : null,
      resolution_provider: row.resolution_provider ? String(row.resolution_provider).trim() : null,
      settled_count: Number.isInteger(row.settled_count) ? Math.max(0, row.settled_count) : null,
      status_reason: row.status_reason ? String(row.status_reason).trim().slice(0, 180) : null,
      home_team_id: row.home_team_id !== undefined && row.home_team_id !== null ? String(row.home_team_id).trim() : null,
      away_team_id: row.away_team_id !== undefined && row.away_team_id !== null ? String(row.away_team_id).trim() : null,
      home_crest_url: sanitizeRemoteCrestUrl(row.home_crest_url) || (typeof row.home_crest_url === 'string' && row.home_crest_url.startsWith('/assets/crests/') ? row.home_crest_url : null),
      away_crest_url: sanitizeRemoteCrestUrl(row.away_crest_url) || (typeof row.away_crest_url === 'string' && row.away_crest_url.startsWith('/assets/crests/') ? row.away_crest_url : null),
      data_source: String(row.data_source || row.resolution_provider || '').trim().slice(0, 80),
      fetched_at: row.fetched_at ? String(row.fetched_at).trim() : nowIso,
    };

    if (!record.match_id || !record.home_team || !record.away_team) return null;

    if (this.mode === 'sqlite' && this.db) {
      const existing = this.db
        .prepare(`SELECT * FROM live_matches_state WHERE match_id = ?`)
        .get(record.match_id);
      const nextRetryVal =
        record.next_retry_at === undefined
          ? existing?.next_retry_at ?? null
          : record.next_retry_at;

      this.db
        .prepare(`
          INSERT INTO live_matches_state (
            match_id, date, competition, country, home_team, away_team,
            status, elapsed_minute, home_score, away_score, ht_score,
            stats_json, events_json, last_updated,
            kickoff_utc, retry_count, next_retry_at, pending_since,
            resolution_tier, resolution_provider, settled_count, status_reason,
            home_team_id, away_team_id, home_crest_url, away_crest_url,
            data_source, fetched_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(match_id) DO UPDATE SET
            competition = CASE
              WHEN excluded.competition != 'Global Football' THEN excluded.competition
              ELSE live_matches_state.competition
            END,
            country = CASE
              WHEN excluded.country != '' THEN excluded.country
              ELSE live_matches_state.country
            END,
            status = excluded.status,
            elapsed_minute = COALESCE(excluded.elapsed_minute, live_matches_state.elapsed_minute),
            home_score = COALESCE(excluded.home_score, live_matches_state.home_score),
            away_score = COALESCE(excluded.away_score, live_matches_state.away_score),
            ht_score = COALESCE(excluded.ht_score, live_matches_state.ht_score),
            stats_json = CASE
              WHEN length(excluded.stats_json) > 2 THEN excluded.stats_json
              ELSE live_matches_state.stats_json
            END,
            events_json = CASE
              WHEN length(excluded.events_json) > 2 THEN excluded.events_json
              ELSE live_matches_state.events_json
            END,
            last_updated = excluded.last_updated,
            kickoff_utc = COALESCE(excluded.kickoff_utc, live_matches_state.kickoff_utc),
            retry_count = COALESCE(excluded.retry_count, live_matches_state.retry_count),
            next_retry_at = ?,
            pending_since = COALESCE(excluded.pending_since, live_matches_state.pending_since),
            resolution_tier = COALESCE(excluded.resolution_tier, live_matches_state.resolution_tier),
            resolution_provider = COALESCE(excluded.resolution_provider, live_matches_state.resolution_provider),
            settled_count = COALESCE(excluded.settled_count, live_matches_state.settled_count),
            status_reason = COALESCE(excluded.status_reason, live_matches_state.status_reason),
            home_team_id = COALESCE(excluded.home_team_id, live_matches_state.home_team_id),
            away_team_id = COALESCE(excluded.away_team_id, live_matches_state.away_team_id),
            home_crest_url = COALESCE(excluded.home_crest_url, live_matches_state.home_crest_url),
            away_crest_url = COALESCE(excluded.away_crest_url, live_matches_state.away_crest_url),
            data_source = CASE
              WHEN excluded.data_source != '' THEN excluded.data_source
              ELSE live_matches_state.data_source
            END,
            fetched_at = COALESCE(excluded.fetched_at, live_matches_state.fetched_at)
        `)
        .run(
          record.match_id,
          record.date,
          record.competition,
          record.country,
          record.home_team,
          record.away_team,
          record.status,
          record.elapsed_minute,
          record.home_score,
          record.away_score,
          record.ht_score,
          record.stats_json,
          record.events_json,
          record.last_updated,
          record.kickoff_utc,
          record.retry_count ?? 0,
          nextRetryVal,
          record.pending_since,
          record.resolution_tier,
          record.resolution_provider,
          record.settled_count ?? 0,
          record.status_reason,
          record.home_team_id,
          record.away_team_id,
          record.home_crest_url,
          record.away_crest_url,
          record.data_source,
          record.fetched_at,
          nextRetryVal,
        );
      return record;
    }

    const idx = this.jsonStore.live_matches_state.findIndex((m) => m.match_id === record.match_id);
    if (idx >= 0) {
      const prev = this.jsonStore.live_matches_state[idx];
      this.jsonStore.live_matches_state[idx] = {
        ...prev,
        ...record,
        elapsed_minute: record.elapsed_minute ?? prev.elapsed_minute,
        home_score: record.home_score ?? prev.home_score,
        away_score: record.away_score ?? prev.away_score,
        ht_score: record.ht_score ?? prev.ht_score,
        stats_json: record.stats_json.length > 2 ? record.stats_json : prev.stats_json,
        events_json: record.events_json.length > 2 ? record.events_json : prev.events_json,
        kickoff_utc: record.kickoff_utc ?? prev.kickoff_utc ?? null,
        retry_count: record.retry_count ?? prev.retry_count ?? 0,
        next_retry_at:
          record.next_retry_at === undefined ? prev.next_retry_at ?? null : record.next_retry_at,
        pending_since: record.pending_since ?? prev.pending_since ?? null,
        resolution_tier: record.resolution_tier ?? prev.resolution_tier ?? null,
        resolution_provider: record.resolution_provider ?? prev.resolution_provider ?? null,
        settled_count: record.settled_count ?? prev.settled_count ?? 0,
        status_reason: record.status_reason ?? prev.status_reason ?? null,
      };
    } else {
      this.jsonStore.live_matches_state.push({
        ...record,
        retry_count: record.retry_count ?? 0,
        next_retry_at: record.next_retry_at ?? null,
        settled_count: record.settled_count ?? 0,
      });
    }
    this.flushJson();
    return record;
  }

  getAllLiveMatchesState() {
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(`SELECT * FROM live_matches_state ORDER BY last_updated DESC`)
        .all();
    }
    return [...this.jsonStore.live_matches_state].sort((a, b) =>
      String(b.last_updated).localeCompare(String(a.last_updated)),
    );
  }

  insertIntel({ teamName, category, factSummary, sourceUrl = '', eventDate = '' }) {
    const cleanTeam = String(teamName || '').trim();
    const cleanCat = ['injury', 'form', 'tactical', 'h2h'].includes(String(category))
      ? String(category)
      : 'tactical';
    const cleanFact = String(factSummary || '').replace(/\s+/g, ' ').trim().slice(0, 360);
    if (!cleanTeam || !cleanFact) return false;
    const nowIso = new Date().toISOString();

    if (this.mode === 'sqlite' && this.db) {
      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO search_intel_archive (
          team_name, category, fact_summary, source_url, event_date, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      const res = stmt.run(
        cleanTeam,
        cleanCat,
        cleanFact,
        String(sourceUrl || '').slice(0, 400),
        String(eventDate || nowIso.slice(0, 10)).slice(0, 32),
        nowIso,
      );
      if ((res?.changes ?? 0) > 0) this.invalidateStatsCache();
      return (res?.changes ?? 0) > 0;
    }

    const exists = this.jsonStore.search_intel_archive.some(
      (i) =>
        i.team_name === cleanTeam &&
        i.category === cleanCat &&
        i.fact_summary === cleanFact,
    );
    if (exists) return false;
    this.jsonStore.search_intel_archive.push({
      id: this.jsonStore.search_intel_archive.length + 1,
      team_name: cleanTeam,
      category: cleanCat,
      fact_summary: cleanFact,
      source_url: String(sourceUrl || '').slice(0, 400),
      event_date: String(eventDate || nowIso.slice(0, 10)).slice(0, 32),
      created_at: nowIso,
    });
    this.flushJson();
    return true;
  }

  getAllMatches(limit = 5000) {
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(`SELECT * FROM match_history ORDER BY date DESC, updated_at DESC LIMIT ?`)
        .all(Math.max(1, Number(limit) || 5000));
    }
    return [...this.jsonStore.match_history]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, Math.max(1, Number(limit) || 5000));
  }

  resolveMatchingRawTeamNames(teamName) {
    const dir = this.ensureTeamDirectory();
    if (!dir) return [];
    const clean = String(teamName || '').trim();
    const targetKey = normalizeTeamKey(clean);
    if (!targetKey) return [];

    const matchedKeys = new Set();
    if (dir.byTeamKey.has(targetKey)) {
      matchedKeys.add(targetKey);
    }

    const words = targetKey.split(' ').filter((w) => w.length >= 3);
    for (const w of words) {
      const candidateSet = dir.tokenToKeys.get(w);
      if (!candidateSet) continue;
      for (const ck of candidateSet) {
        if (!matchedKeys.has(ck) && teamsMatch(ck, targetKey)) {
          matchedKeys.add(ck);
        }
      }
    }

    const rawNames = new Set();
    for (const mk of matchedKeys) {
      const rawSet = dir.byTeamKey.get(mk);
      if (!rawSet) continue;
      for (const rn of rawSet) {
        rawNames.add(rn);
      }
    }
    if (rawNames.size === 0 && clean) {
      rawNames.add(clean);
    }
    return [...rawNames];
  }

  findIndexedMatchesForTeam(teamName, limit = 120) {
    if (this.mode !== 'sqlite' || !this.db) return [];
    const rawNames = this.resolveMatchingRawTeamNames(teamName);
    if (rawNames.length === 0) return [];

    const cap = Math.max(20, Math.min(240, Number(limit) || 120));
    const placeholders = rawNames.map(() => '?').join(', ');
    const cols = `match_id, date, competition, home_team, away_team,
                home_score, away_score, ht_score, xg_home, xg_away,
                shots_on_target_home, shots_on_target_away,
                corners_total, cards_total,
                is_final_locked, verification_source, final_status`;

    const homeRows = this.db
      .prepare(
        `SELECT ${cols}
         FROM match_history
         WHERE home_team IN (${placeholders})
           AND home_score IS NOT NULL AND away_score IS NOT NULL
           AND competition != 'Web Search Archive'
         ORDER BY date DESC
         LIMIT ?`,
      )
      .all(...rawNames, cap);

    const awayRows = this.db
      .prepare(
        `SELECT ${cols}
         FROM match_history
         WHERE away_team IN (${placeholders})
           AND home_score IS NOT NULL AND away_score IS NOT NULL
           AND competition != 'Web Search Archive'
         ORDER BY date DESC
         LIMIT ?`,
      )
      .all(...rawNames, cap);

    const dedup = new Map();
    for (const r of [...homeRows, ...awayRows]) {
      if (!dedup.has(r.match_id)) {
        dedup.set(r.match_id, {
          ...r,
          ht_score: r.ht_score ?? null,
          is_final_locked: Number(r.is_final_locked) === 1 ? 1 : 0,
          verification_source: r.verification_source || '',
          final_status: r.final_status || 'FT',
        });
      }
    }
    return [...dedup.values()]
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, cap);
  }

  queryHistoricalMatchesJoinedForTeam(teamName, limit = 60) {
    const clean = String(teamName || '').trim();
    const key = normalizeTeamKey(clean);
    if (!key) return [];
    const cap = Math.max(20, Math.min(240, Number(limit) || 60));

    if (this.mode === 'sqlite' && this.db) {
      const rawNames = this.resolveMatchingRawTeamNames(clean);
      if (rawNames.length === 0) return [];
      const placeholders = rawNames.map(() => '?').join(', ');

      const selectSql = (whereCol) => `
        SELECT
          hm.fixture_key,
          hm.match_date_cat AS date,
          hm.league_key,
          hm.league_name AS competition,
          hm.season,
          hm.home_team,
          hm.away_team,
          hm.ft_home_goals AS home_score,
          hm.ft_away_goals AS away_score,
          hm.ht_home_goals,
          hm.ht_away_goals,
          hm.status AS final_status,
          hm.source_provider AS verification_source,
          hs.yellow_cards AS home_yellow_cards,
          hs.red_cards AS home_red_cards,
          hs.booking_points AS home_booking_points,
          hs.corners AS corners_home,
          hs.shots_total AS shots_home,
          hs.shots_on_target AS shots_on_target_home,
          hs.fouls AS fouls_home,
          hs.offsides AS offsides_home,
          hs.possession_pct AS possession_home,
          as_t.yellow_cards AS away_yellow_cards,
          as_t.red_cards AS away_red_cards,
          as_t.booking_points AS away_booking_points,
          as_t.corners AS corners_away,
          as_t.shots_total AS shots_away,
          as_t.shots_on_target AS shots_on_target_away,
          as_t.fouls AS fouls_away,
          as_t.offsides AS offsides_away,
          as_t.possession_pct AS possession_away
        FROM historical_matches hm
        LEFT JOIN historical_match_stats hs
          ON hs.fixture_key = hm.fixture_key AND hs.team_side = 'home'
        LEFT JOIN historical_match_stats as_t
          ON as_t.fixture_key = hm.fixture_key AND as_t.team_side = 'away'
        WHERE hm.${whereCol} IN (${placeholders})
          AND hm.ft_home_goals IS NOT NULL
          AND hm.ft_away_goals IS NOT NULL
          AND hm.status IN ('FINISHED', 'FT', 'AET', 'PEN')
        ORDER BY hm.match_date_cat DESC
        LIMIT ?
      `;

      const homeRows = this.db.prepare(selectSql('home_team')).all(...rawNames, cap);
      const awayRows = this.db.prepare(selectSql('away_team')).all(...rawNames, cap);
      const dedup = new Map();
      for (const r of [...homeRows, ...awayRows]) {
        if (!dedup.has(r.fixture_key)) {
          dedup.set(r.fixture_key, r);
        }
      }
      return [...dedup.values()]
        .sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .slice(0, cap);
    }

    const histRows = Array.isArray(this.jsonStore.historical_matches)
      ? this.jsonStore.historical_matches
      : [];
    const statRows = Array.isArray(this.jsonStore.historical_match_stats)
      ? this.jsonStore.historical_match_stats
      : [];
    const statsMap = new Map();
    for (const s of statRows) {
      statsMap.set(`${s.fixture_key}::${s.team_side}`, s);
    }

    return histRows
      .filter(
        (m) =>
          Number.isInteger(m.ft_home_goals) &&
          Number.isInteger(m.ft_away_goals) &&
          ['FINISHED', 'FT', 'AET', 'PEN'].includes(String(m.status || '').toUpperCase()) &&
          (teamsMatch(m.home_team, clean) || teamsMatch(m.away_team, clean)),
      )
      .sort((a, b) => String(b.match_date_cat).localeCompare(String(a.match_date_cat)))
      .slice(0, cap)
      .map((m) => {
        const hs = statsMap.get(`${m.fixture_key}::home`) || {};
        const asT = statsMap.get(`${m.fixture_key}::away`) || {};
        return {
          fixture_key: m.fixture_key,
          date: m.match_date_cat,
          league_key: m.league_key,
          competition: m.league_name,
          season: m.season,
          home_team: m.home_team,
          away_team: m.away_team,
          home_score: m.ft_home_goals,
          away_score: m.ft_away_goals,
          ht_home_goals: m.ht_home_goals ?? null,
          ht_away_goals: m.ht_away_goals ?? null,
          final_status: m.status,
          verification_source: m.source_provider,
          home_yellow_cards: hs.yellow_cards ?? null,
          home_red_cards: hs.red_cards ?? null,
          home_booking_points: hs.booking_points ?? null,
          corners_home: hs.corners ?? null,
          shots_home: hs.shots_total ?? null,
          shots_on_target_home: hs.shots_on_target ?? null,
          fouls_home: hs.fouls ?? null,
          offsides_home: hs.offsides ?? null,
          possession_home: hs.possession_pct ?? null,
          away_yellow_cards: asT.yellow_cards ?? null,
          away_red_cards: asT.red_cards ?? null,
          away_booking_points: asT.booking_points ?? null,
          corners_away: asT.corners ?? null,
          shots_away: asT.shots_total ?? null,
          shots_on_target_away: asT.shots_on_target ?? null,
          fouls_away: asT.fouls ?? null,
          offsides_away: asT.offsides ?? null,
          possession_away: asT.possession_pct ?? null,
        };
      });
  }

  queryCompletedMatchesForTeam(teamName, limit = 60) {
    const key = normalizeTeamKey(teamName);
    if (!key) return [];

    if (this.mode === 'sqlite' && this.db) {
      return this.findIndexedMatchesForTeam(teamName, Math.max(limit, 60)).slice(0, limit);
    }

    return this.jsonStore.match_history
      .filter(
        (m) =>
          Number.isInteger(m.home_score) &&
          Number.isInteger(m.away_score) &&
          m.competition !== 'Web Search Archive' &&
          (teamsMatch(m.home_team, teamName) || teamsMatch(m.away_team, teamName)),
      )
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, limit);
  }

  queryCompletedH2H(teamA, teamB, limit = 12) {
    const ka = normalizeTeamKey(teamA);
    const kb = normalizeTeamKey(teamB);
    if (!ka || !kb) return [];

    if (this.mode === 'sqlite' && this.db) {
      const namesA = this.resolveMatchingRawTeamNames(teamA);
      const namesB = this.resolveMatchingRawTeamNames(teamB);
      if (namesA.length === 0 || namesB.length === 0) return [];

      const phA = namesA.map(() => '?').join(', ');
      const phB = namesB.map(() => '?').join(', ');
      const cap = Math.max(1, Number(limit) || 12);
      const cols = `match_id, date, competition, home_team, away_team,
                  home_score, away_score, ht_score, xg_home, xg_away,
                  shots_on_target_home, shots_on_target_away,
                  corners_total, cards_total,
                  is_final_locked, verification_source, final_status`;

      const leg1 = this.db
        .prepare(
          `SELECT ${cols}
           FROM match_history
           WHERE home_team IN (${phA}) AND away_team IN (${phB})
             AND home_score IS NOT NULL AND away_score IS NOT NULL
             AND competition != 'Web Search Archive'
           ORDER BY date DESC
           LIMIT ?`,
        )
        .all(...namesA, ...namesB, cap);

      const leg2 = this.db
        .prepare(
          `SELECT ${cols}
           FROM match_history
           WHERE home_team IN (${phB}) AND away_team IN (${phA})
             AND home_score IS NOT NULL AND away_score IS NOT NULL
             AND competition != 'Web Search Archive'
           ORDER BY date DESC
           LIMIT ?`,
        )
        .all(...namesB, ...namesA, cap);

      const dedup = new Map();
      for (const r of [...leg1, ...leg2]) {
        if (!dedup.has(r.match_id)) {
          dedup.set(r.match_id, {
            ...r,
            ht_score: r.ht_score ?? null,
            is_final_locked: Number(r.is_final_locked) === 1 ? 1 : 0,
            verification_source: r.verification_source || '',
            final_status: r.final_status || 'FT',
          });
        }
      }
      return [...dedup.values()]
        .sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .slice(0, cap);
    }

    return this.jsonStore.match_history
      .filter(
        (m) =>
          Number.isInteger(m.home_score) &&
          Number.isInteger(m.away_score) &&
          m.competition !== 'Web Search Archive' &&
          ((teamsMatch(m.home_team, teamA) && teamsMatch(m.away_team, teamB)) ||
            (teamsMatch(m.home_team, teamB) && teamsMatch(m.away_team, teamA))),
      )
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, limit);
  }

  queryRecentIntel(days = 14, limit = 200) {
    const cutoffIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(
          `SELECT team_name, category, fact_summary, created_at
           FROM search_intel_archive
           WHERE team_name NOT LIKE 'stream:%'
             AND created_at >= ?
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(cutoffIso, limit);
    }
    return this.jsonStore.search_intel_archive
      .filter((i) => !String(i.team_name || '').startsWith('stream:') && String(i.created_at || '') >= cutoffIso)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, limit);
  }

  querySettledPredictions(limit = 250) {
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(
          `SELECT home_team, away_team, was_correct
           FROM prediction_ledger
           WHERE was_correct IS NOT NULL
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(limit);
    }
    return this.jsonStore.prediction_ledger
      .filter((p) => p.was_correct !== null)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, limit);
  }

  getAllIntel() {
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(`SELECT * FROM search_intel_archive ORDER BY created_at DESC`)
        .all();
    }
    return [...this.jsonStore.search_intel_archive].sort((a, b) =>
      String(b.created_at).localeCompare(String(a.created_at)),
    );
  }

  insertPrediction(entry) {
    const nowIso = new Date().toISOString();
    const rawSlipSize = Number(entry.slip_size);
    const record = {
      prediction_id: String(entry.prediction_id),
      match_id: String(entry.match_id),
      home_team: String(entry.home_team || '').trim(),
      away_team: String(entry.away_team || '').trim(),
      match_date: toIsoDate(entry.match_date),
      league: String(entry.league || entry.competition || '').trim(),
      predicted_market: String(entry.predicted_market || 'Best Pick').trim(),
      predicted_selection: String(entry.predicted_selection || '').trim(),
      confidence: Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : 50,
      slip_id: String(entry.slip_id || '').trim(),
      slip_size: Number.isInteger(rawSlipSize) && rawSlipSize > 0 ? rawSlipSize : null,
      actual_result: entry.actual_result ?? null,
      was_correct: entry.was_correct ?? null,
      status: entry.was_correct === 1 ? 'WON' : entry.was_correct === 0 ? 'LOST' : String(entry.status || 'PENDING'),
      settled_at: entry.settled_at ?? null,
      created_at: nowIso,
    };
    if (!record.home_team || !record.away_team || !record.predicted_selection) return null;

    if (this.mode === 'sqlite' && this.db) {
      this.db
        .prepare(`
          INSERT OR IGNORE INTO prediction_ledger (
            prediction_id, match_id, home_team, away_team, match_date, league,
            predicted_market, predicted_selection, confidence,
            slip_id, slip_size,
            actual_result, was_correct, status, settled_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          record.prediction_id,
          record.match_id,
          record.home_team,
          record.away_team,
          record.match_date,
          record.league,
          record.predicted_market,
          record.predicted_selection,
          record.confidence,
          record.slip_id,
          record.slip_size,
          record.actual_result,
          record.was_correct,
          record.status,
          record.settled_at,
          record.created_at,
        );
      this.invalidateStatsCache();
      return record;
    }

    if (!this.jsonStore.prediction_ledger.some((p) => p.prediction_id === record.prediction_id)) {
      this.jsonStore.prediction_ledger.push(record);
      this.flushJson();
    }
    return record;
  }

  getAllPredictions() {
    if (this.mode === 'sqlite' && this.db) {
      return this.db
        .prepare(`SELECT * FROM prediction_ledger ORDER BY created_at DESC`)
        .all();
    }
    return [...this.jsonStore.prediction_ledger].sort((a, b) =>
      String(b.created_at).localeCompare(String(a.created_at)),
    );
  }

  settlePrediction(
    predictionId,
    actualResult,
    outcomeOrStatus,
    settledAtCat = formatZambiaIsoNow(),
    { forceRegrade = false } = {},
  ) {
    const resolvedStatus =
      outcomeOrStatus === 'VOID'
        ? 'VOID'
        : outcomeOrStatus === true || outcomeOrStatus === 'WON'
          ? 'WON'
          : 'LOST';
    const wasCorrectVal = resolvedStatus === 'VOID' ? null : resolvedStatus === 'WON' ? 1 : 0;

    if (this.mode === 'sqlite' && this.db) {
      if (forceRegrade) {
        this.db
          .prepare(`
            UPDATE prediction_ledger
            SET actual_result = ?, was_correct = ?, status = ?, settled_at = ?
            WHERE prediction_id = ?
          `)
          .run(actualResult, wasCorrectVal, resolvedStatus, settledAtCat, predictionId);
      } else {
        this.db
          .prepare(`
            UPDATE prediction_ledger
            SET actual_result = ?, was_correct = ?, status = ?, settled_at = ?
            WHERE prediction_id = ? AND (status IS NULL OR status = 'PENDING')
          `)
          .run(actualResult, wasCorrectVal, resolvedStatus, settledAtCat, predictionId);
      }
      this.invalidateStatsCache();
      return;
    }
    const row = this.jsonStore.prediction_ledger.find(
      (p) =>
        p.prediction_id === predictionId &&
        (forceRegrade || ((!p.status || p.status === 'PENDING') && p.was_correct === null)),
    );
    if (row) {
      row.actual_result = actualResult;
      row.was_correct = wasCorrectVal;
      row.status = resolvedStatus;
      row.settled_at = settledAtCat;
      this.flushJson();
    }
  }

  getStats() {
    if (this.mode === 'sqlite' && this.db) {
      if (this.statsCache && Date.now() - this.statsCacheAt < 60_000) {
        return this.statsCache;
      }

      const matchCount = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM match_history`).get()?.cnt ?? 0,
      );

      const agg = this.db
        .prepare(
          `SELECT COUNT(*) AS completed_cnt,
                  COUNT(DISTINCT competition) AS comp_cnt,
                  MIN(date) AS min_date,
                  MAX(date) AS max_date
           FROM match_history
           WHERE home_score IS NOT NULL AND away_score IS NOT NULL
             AND competition != 'Web Search Archive'`,
        )
        .get();
      const completedCount = Number(agg?.completed_cnt ?? matchCount);
      const compCount = Number(agg?.comp_cnt ?? 0);
      const minDate = agg?.min_date || null;
      const maxDate = agg?.max_date || null;
      const topLeagues = this.db
        .prepare(
          `SELECT competition, COUNT(*) AS matches, MIN(date) AS earliest, MAX(date) AS latest
           FROM match_history
           WHERE home_score IS NOT NULL AND away_score IS NOT NULL
             AND competition != 'Web Search Archive'
           GROUP BY competition
           ORDER BY matches DESC
           LIMIT 25`,
        )
        .all();

      const liveActiveCount = Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM live_matches_state WHERE status IN ('1H','HT','2H','ET','PEN','BT','INT','LIVE')`,
          )
          .get()?.cnt ?? 0,
      );
      const liveTrackedTotal = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM live_matches_state`).get()?.cnt ?? 0,
      );
      const intelCount = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM search_intel_archive`).get()?.cnt ?? 0,
      );
      const totalPreds = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM prediction_ledger`).get()?.cnt ?? 0,
      );
      const settledPreds = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM prediction_ledger WHERE was_correct IS NOT NULL`).get()?.cnt ?? 0,
      );
      const correctPreds = Number(
        this.db.prepare(`SELECT COUNT(*) AS cnt FROM prediction_ledger WHERE was_correct = 1`).get()?.cnt ?? 0,
      );
      const backfillSourcesCompleted = Number(
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM backfill_progress WHERE status = 'completed'`)
          .get()?.cnt ?? 0,
      );

      const snapshot = {
        storageEngine: `sqlite (${DB_PATH})`,
        totalStoredMatches: matchCount,
        completedStoredMatches: completedCount,
        totalCompetitions: compCount,
        earliestMatchDate: minDate,
        latestMatchDate: maxDate,
        topLeagues,
        backfillSourcesCompleted,
        activeLiveMatches: liveActiveCount,
        trackedLiveSnapshots: liveTrackedTotal,
        totalStoredIntelFacts: intelCount,
        totalPredictionsLogged: totalPreds,
        settledPredictions: settledPreds,
        correctPredictions: correctPreds,
        winRatePct: settledPreds > 0 ? Number(((correctPreds / settledPreds) * 100).toFixed(1)) : null,
      };
      this.statsCache = snapshot;
      this.statsCacheAt = Date.now();
      return snapshot;
    }

    const totalStoredMatches = this.jsonStore.match_history.length;
    const completedStoredMatches = this.jsonStore.match_history.filter(
      (m) => m.home_score !== null && m.away_score !== null,
    ).length;
    const activeLiveMatches = this.jsonStore.live_matches_state.filter((m) =>
      ['1H', 'HT', '2H', 'ET', 'PEN', 'BT', 'INT', 'LIVE'].includes(String(m.status).toUpperCase()),
    ).length;
    const trackedLiveSnapshots = this.jsonStore.live_matches_state.length;
    const totalStoredIntelFacts = this.jsonStore.search_intel_archive.length;
    const totalPredictionsLogged = this.jsonStore.prediction_ledger.length;
    const settled = this.jsonStore.prediction_ledger.filter((p) => p.was_correct !== null);
    const correctPredictions = settled.filter((p) => p.was_correct === 1).length;
    return {
      storageEngine: `json-fallback (${JSON_FALLBACK_PATH})`,
      totalStoredMatches,
      completedStoredMatches,
      totalCompetitions: new Set(this.jsonStore.match_history.map((m) => m.competition)).size,
      earliestMatchDate: null,
      latestMatchDate: null,
      topLeagues: [],
      backfillSourcesCompleted: 0,
      activeLiveMatches,
      trackedLiveSnapshots,
      totalStoredIntelFacts,
      totalPredictionsLogged,
      settledPredictions: settled.length,
      correctPredictions,
      winRatePct:
        settled.length > 0 ? Number(((correctPredictions / settled.length) * 100).toFixed(1)) : null,
    };
  }
}

const adapter = new MemoryDatabaseAdapter();

/**
 * Returns the single shared SQLite DatabaseSync connection (after ensuring
 * idempotent schema creation), or null if running in JSON fallback mode.
 */
export function getDb() {
  adapter.init();
  return adapter.db;
}

export function ensureMemoryReady() {
  adapter.init();
  return {
    ready: adapter.initialized,
    mode: adapter.mode,
    dbPath: adapter.mode === 'sqlite' ? DB_PATH : JSON_FALLBACK_PATH,
  };
}

export function getDbPath() {
  return adapter.mode === 'sqlite' ? DB_PATH : JSON_FALLBACK_PATH;
}

export function upsertMatchRecord(row) {
  return adapter.upsertMatch(row);
}

const LIVE_ACTIVE_STATUSES = new Set(['1H', 'HT', '2H', 'ET', 'PEN_LIVE', 'BT', 'INT', 'LIVE']);
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN', 'PEN_FT', 'FINISHED', 'AWARDED', 'AWD', 'WO']);
const VOID_STATUSES = new Set(['PST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'POSTPONED_OR_VOID']);

function normalizeLiveRowStatus(rawStatus, hasScores = false) {
  const upper = String(rawStatus || 'NS').trim().toUpperCase();
  if (upper === 'PEN' && hasScores) return 'PEN_FT';
  if (upper === 'FINISHED') return 'FT';
  if (upper === 'AWARDED') return 'AWD';
  if (upper === 'PST') return 'POSTPONED';
  if (upper === 'CANC') return 'CANCELLED';
  return upper;
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function hydrateLiveMatchRow(row) {
  if (!row) return null;
  const stats = safeJsonParse(row.stats_json, {});
  const events = Array.isArray(safeJsonParse(row.events_json, []))
    ? safeJsonParse(row.events_json, [])
    : [];
  const hasScores = Number.isInteger(row.home_score) && Number.isInteger(row.away_score);
  const rawUpper = String(row.status || 'NS').trim().toUpperCase();
  const status = normalizeLiveRowStatus(rawUpper, hasScores && (row.elapsed_minute === null || Number(row.elapsed_minute) >= 90));
  const isFinished = FINISHED_STATUSES.has(status) || FINISHED_STATUSES.has(rawUpper);
  const isLive = !isFinished && (LIVE_ACTIVE_STATUSES.has(status) || (rawUpper === 'PEN' && !isFinished));

  return {
    matchId: row.match_id,
    date: row.date,
    competition: row.competition,
    country: row.country || '',
    homeTeam: row.home_team,
    awayTeam: row.away_team,
    status,
    isLive,
    isFinished,
    elapsedMinute: row.elapsed_minute ?? null,
    score: {
      home: row.home_score ?? 0,
      away: row.away_score ?? 0,
      halftime: row.ht_score || null,
    },
    stats: {
      possession: stats.possession ?? { home: null, away: null },
      shots: stats.shots ?? { home: null, away: null },
      shotsOnTarget: stats.shotsOnTarget ?? { home: null, away: null },
      corners: stats.corners ?? { home: null, away: null },
      cards: stats.cards ?? { home: null, away: null },
      xg: stats.xg ?? { home: null, away: null },
    },
    events,
    kickoffUtc: row.kickoff_utc || null,
    retryCount: Number.isInteger(row.retry_count) ? row.retry_count : 0,
    nextRetryAt: row.next_retry_at || null,
    pendingSince: row.pending_since || null,
    resolutionTier: row.resolution_tier || null,
    resolutionProvider: row.resolution_provider || null,
    settledCount: Number.isInteger(row.settled_count) ? row.settled_count : 0,
    statusReason: row.status_reason || null,
    homeTeamId: row.home_team_id || null,
    awayTeamId: row.away_team_id || null,
    homeCrestUrl: resolveTeamCrest({
      teamId: row.home_team_id || null,
      provider: row.data_source || row.resolution_provider || '',
      apiCrestUrl: row.home_crest_url || null,
    }).url,
    awayCrestUrl: resolveTeamCrest({
      teamId: row.away_team_id || null,
      provider: row.data_source || row.resolution_provider || '',
      apiCrestUrl: row.away_crest_url || null,
    }).url,
    data_source: row.data_source || row.resolution_provider || 'unverified',
    fetched_at: row.fetched_at || row.last_updated || null,
    lastUpdated: row.last_updated,
  };
}

export function upsertLiveMatchState(row) {
  return adapter.upsertLiveMatch(row);
}

export function listLiveMatchesState({
  includeFinishedMinutes = 120,
  league = '',
  team = '',
} = {}) {
  const rows = adapter.getAllLiveMatchesState();
  const cutoffMs = Date.now() - Math.max(0, Number(includeFinishedMinutes) || 0) * 60 * 1000;
  const leagueNeedle = String(league || '').trim().toLowerCase();
  const teamNeedle = String(team || '').trim().toLowerCase();

  const filtered = [];
  for (const row of rows) {
    const hydrated = hydrateLiveMatchRow(row);
    if (!hydrated) continue;

    const updatedMs = Date.parse(hydrated.lastUpdated);
    if (!hydrated.isLive) {
      if (!hydrated.isFinished) continue;
      if (Number.isNaN(updatedMs) || updatedMs < cutoffMs) continue;
    } else if (!Number.isNaN(updatedMs) && Date.now() - updatedMs > 3 * 60 * 60 * 1000) {
      // Drop stale live snapshots older than 3 hours without updates
      continue;
    }

    if (leagueNeedle) {
      const compMatch =
        hydrated.competition.toLowerCase().includes(leagueNeedle) ||
        hydrated.country.toLowerCase().includes(leagueNeedle);
      if (!compMatch) continue;
    }

    if (teamNeedle) {
      const hasTeam =
        teamsMatch(hydrated.homeTeam, teamNeedle) ||
        teamsMatch(hydrated.awayTeam, teamNeedle) ||
        hydrated.homeTeam.toLowerCase().includes(teamNeedle) ||
        hydrated.awayTeam.toLowerCase().includes(teamNeedle);
      if (!hasTeam) continue;
    }

    filtered.push(hydrated);
  }

  return filtered.sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
    return String(b.lastUpdated).localeCompare(String(a.lastUpdated));
  });
}

export function getLiveMatchStateById(matchId) {
  const cleanId = String(matchId || '').trim();
  if (!cleanId) return null;
  const rows = adapter.getAllLiveMatchesState();
  const exact = rows.find((r) => String(r.match_id) === cleanId);
  return exact ? hydrateLiveMatchRow(exact) : null;
}

export function findLiveMatchForTeams({ homeTeam = '', awayTeam = '', query = '' } = {}) {
  const rows = listLiveMatchesState({ includeFinishedMinutes: 120 });
  if (rows.length === 0) return null;

  const h = String(homeTeam || '').trim();
  const a = String(awayTeam || '').trim();
  if (h && a) {
    const match = rows.find(
      (m) =>
        (teamsMatch(m.homeTeam, h) && teamsMatch(m.awayTeam, a)) ||
        (teamsMatch(m.homeTeam, a) && teamsMatch(m.awayTeam, h)),
    );
    if (match) return match;
  }

  const single = h || a;
  if (single) {
    const bySingle = rows.find(
      (m) => teamsMatch(m.homeTeam, single) || teamsMatch(m.awayTeam, single),
    );
    if (bySingle) return bySingle;
  }

  const cleanQ = String(query || '').toLowerCase();
  if (cleanQ) {
    const byBothInQuery = rows.find((m) => {
      const hk = normalizeTeamKey(m.homeTeam);
      const ak = normalizeTeamKey(m.awayTeam);
      return hk.length >= 3 && ak.length >= 3 && cleanQ.includes(hk) && cleanQ.includes(ak);
    });
    if (byBothInQuery) return byBothInQuery;

    if (/\b(live|in[- ]play|score|minute|halftime|half[- ]time|right now|playing)\b/i.test(cleanQ)) {
      const byOneInQuery = rows.find((m) => {
        const hk = normalizeTeamKey(m.homeTeam);
        const ak = normalizeTeamKey(m.awayTeam);
        return (hk.length >= 4 && cleanQ.includes(hk)) || (ak.length >= 4 && cleanQ.includes(ak));
      });
      if (byOneInQuery) return byOneInQuery;
    }
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Prediction Settlement Evaluator                                            */
/* -------------------------------------------------------------------------- */

export function evaluateSelectionOutcome({
  market = '',
  selection = '',
  homeTeam,
  awayTeam,
  homeScore,
  awayScore,
  htScore = null,
  cornersTotal = null,
  cardsTotal = null,
}) {
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore)) return null;
  const sel = String(selection || '').toLowerCase();
  const mkt = String(market || '').toLowerCase();
  const totalGoals = homeScore + awayScore;
  const btts = homeScore > 0 && awayScore > 0;
  const homeWon = homeScore > awayScore;
  const awayWon = awayScore > homeScore;
  const drew = homeScore === awayScore;

  if (sel.includes('pass') || sel.includes('no pick') || sel.includes('skip')) {
    return null;
  }

  // Corners Over / Under (requires settled cornersTotal)
  if (sel.includes('corner') || mkt.includes('corner')) {
    if (!Number.isInteger(cornersTotal)) return null;
    const cm = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (cm) {
      const line = Number.parseFloat(cm[2]);
      if (Number.isFinite(line)) {
        return cm[1] === 'over' ? cornersTotal > line : cornersTotal < line;
      }
    }
    return null;
  }

  // Cards Over / Under (requires settled cardsTotal)
  if (sel.includes('card') || mkt.includes('card')) {
    if (!Number.isInteger(cardsTotal)) return null;
    const km = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (km) {
      const line = Number.parseFloat(km[2]);
      if (Number.isFinite(line)) {
        return km[1] === 'over' ? cardsTotal > line : cardsTotal < line;
      }
    }
    return null;
  }

  // 1st Half Markets (requires parsed htScore)
  if (
    sel.includes('1st half') ||
    sel.includes('first half') ||
    sel.includes('1h ') ||
    mkt.includes('1st half') ||
    mkt.includes('first half')
  ) {
    const htParts = String(htScore || '')
      .split(/[-–:]/)
      .map((s) => Number.parseInt(s.trim(), 10));
    if (!Number.isInteger(htParts[0]) || !Number.isInteger(htParts[1])) return null;
    const htH = htParts[0];
    const htA = htParts[1];
    const htTotal = htH + htA;
    const hm = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (hm) {
      const line = Number.parseFloat(hm[2]);
      if (Number.isFinite(line)) {
        return hm[1] === 'over' ? htTotal > line : htTotal < line;
      }
    }
    if (sel.includes('btts')) {
      return sel.includes('no') ? !(htH > 0 && htA > 0) : htH > 0 && htA > 0;
    }
    if (sel.includes('draw')) return htH === htA;
    if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) return htH > htA;
    if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) return htA > htH;
    return null;
  }

  // 2nd Half Markets (requires parsed htScore + FT score)
  if (
    sel.includes('2nd half') ||
    sel.includes('second half') ||
    sel.includes('2h ') ||
    mkt.includes('2nd half') ||
    mkt.includes('second half')
  ) {
    const htParts = String(htScore || '')
      .split(/[-–:]/)
      .map((s) => Number.parseInt(s.trim(), 10));
    if (!Number.isInteger(htParts[0]) || !Number.isInteger(htParts[1])) return null;
    const shHome = homeScore - htParts[0];
    const shAway = awayScore - htParts[1];
    if (shHome < 0 || shAway < 0) return null;
    const shTotal = shHome + shAway;
    const shm = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (shm) {
      const line = Number.parseFloat(shm[2]);
      if (Number.isFinite(line)) {
        return shm[1] === 'over' ? shTotal > line : shTotal < line;
      }
    }
    if (sel.includes('btts')) {
      return sel.includes('no') ? !(shHome > 0 && shAway > 0) : shHome > 0 && shAway > 0;
    }
    if (sel.includes('draw')) return shHome === shAway;
    if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) return shHome > shAway;
    if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) return shAway > shHome;
    return null;
  }

  // Asian Handicap (+X.5)
  if (sel.includes('handicap') || mkt.includes('handicap')) {
    const ahMatch = sel.match(/([+-]\d+(?:\.\d+)?)/);
    if (ahMatch) {
      const spread = Number.parseFloat(ahMatch[1]);
      if (Number.isFinite(spread)) {
        if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) {
          return homeScore + spread > awayScore;
        }
        if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) {
          return awayScore + spread > homeScore;
        }
      }
    }
    return null;
  }

  // Team Goals Over / Under
  if (mkt.includes('team goal')) {
    const tm = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
    if (tm) {
      const line = Number.parseFloat(tm[2]);
      const homeKey = homeTeam ? normalizeTeamKey(homeTeam) : '';
      const awayKey = awayTeam ? normalizeTeamKey(awayTeam) : '';
      const teamScore =
        homeKey && sel.includes(homeKey)
          ? homeScore
          : awayKey && sel.includes(awayKey)
            ? awayScore
            : null;
      if (teamScore !== null && Number.isFinite(line)) {
        return tm[1] === 'over' ? teamScore > line : teamScore < line;
      }
    }
    return null;
  }

  // Full-Time Total Goals Over / Under X.5
  const ouMatch = sel.match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/);
  if (ouMatch) {
    const dir = ouMatch[1];
    const line = Number.parseFloat(ouMatch[2]);
    if (Number.isFinite(line)) {
      return dir === 'over' ? totalGoals > line : totalGoals < line;
    }
  }

  // BTTS
  if (sel.includes('btts') || mkt.includes('btts') || sel.includes('both teams')) {
    if (sel.includes('no')) return !btts;
    if (sel.includes('yes')) return btts;
  }

  // Draw No Bet
  if (sel.includes('dnb') || sel.includes('draw no bet')) {
    if (drew) return null; // push
    if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) return homeWon;
    if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) return awayWon;
  }

  // Double Chance (1X, X2, 12)
  if (
    mkt.includes('double chance') ||
    sel.includes('(1x)') ||
    sel.includes('(x2)') ||
    sel.includes('(12)') ||
    /\b(1x|x2|12)\b/.test(sel) ||
    sel.includes('or draw')
  ) {
    if (sel.includes('1x')) return homeWon || drew;
    if (sel.includes('x2')) return awayWon || drew;
    if (/\b12\b/.test(sel)) return homeWon || awayWon;
    if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) return homeWon || drew;
    if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) return awayWon || drew;
  }

  // 1X2 / Match Winner
  if (sel.includes('draw') && !sel.includes('no bet') && !sel.includes('or draw')) {
    return drew;
  }
  if (homeTeam && sel.includes(normalizeTeamKey(homeTeam))) {
    return homeWon;
  }
  if (awayTeam && sel.includes(normalizeTeamKey(awayTeam))) {
    return awayWon;
  }
  if (sel === '1' || sel.includes('home win')) return homeWon;
  if (sel === '2' || sel.includes('away win')) return awayWon;

  return null;
}

function formatPredictionLedgerRow(p) {
  const st = String(
    p.status || (p.was_correct === 1 ? 'WON' : p.was_correct === 0 ? 'LOST' : 'PENDING'),
  ).toUpperCase();
  const badge =
    st === 'WON' ? '✅ WON' : st === 'LOST' ? '❌ LOST' : st === 'VOID' ? '⚪ VOID' : '⏳ PENDING';
  return {
    predictionId: p.prediction_id,
    slipId: String(p.slip_id || '').trim() || null,
    matchId: p.match_id,
    homeTeam: p.home_team,
    awayTeam: p.away_team,
    matchDate: p.match_date,
    league: p.league || '',
    market: p.predicted_market,
    selection: p.predicted_selection,
    confidence: Number(p.confidence) || 50,
    actualResult: p.actual_result || null,
    status: st,
    badge,
    won: st === 'WON',
    settledAt: p.settled_at || null,
  };
}

export function findPredictionsForMatch({
  matchId = '',
  homeTeam = '',
  awayTeam = '',
  date = '',
} = {}) {
  adapter.init();
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const cleanMatchId = String(matchId || '').trim();
  if (!cleanMatchId && (!cleanHome || !cleanAway)) return [];

  const allPreds = adapter.getAllPredictions();
  const targetMs = date ? Date.parse(toIsoDate(date)) : NaN;

  const matched = [];
  for (const p of allPreds) {
    if (cleanMatchId && p.match_id === cleanMatchId) {
      matched.push(formatPredictionLedgerRow(p));
      continue;
    }
    if (!cleanHome || !cleanAway) continue;
    const sameOrder = teamsMatch(p.home_team, cleanHome) && teamsMatch(p.away_team, cleanAway);
    const reverseOrder = teamsMatch(p.home_team, cleanAway) && teamsMatch(p.away_team, cleanHome);
    if (!sameOrder && !reverseOrder) continue;

    if (!Number.isNaN(targetMs)) {
      const predMs = Date.parse(String(p.match_date || '').slice(0, 10));
      if (!Number.isNaN(predMs) && Math.abs(predMs - targetMs) > 3 * 24 * 60 * 60 * 1000) {
        continue;
      }
    }
    matched.push(formatPredictionLedgerRow(p));
  }
  return matched;
}

function autoSettleForMatchDetailed(matchRecord) {
  if (!Number.isInteger(matchRecord?.home_score) || !Number.isInteger(matchRecord?.away_score)) {
    return { settledCount: 0, newlySettled: [], allMatchingPredictions: [] };
  }

  const allPreds = adapter.getAllPredictions();
  const unsettled = allPreds.filter((p) => !p.status || p.status === 'PENDING' || p.was_correct === null);
  let settledCount = 0;
  const newlySettled = [];
  const settledAtCat = formatZambiaIsoNow();

  for (const pred of unsettled) {
    if (pred.status && pred.status !== 'PENDING') continue;
    const sameTeams =
      teamsMatch(pred.home_team, matchRecord.home_team) &&
      teamsMatch(pred.away_team, matchRecord.away_team);
    if (!sameTeams) continue;

    // Check date proximity within +/- 3 days (or match_id exact match)
    const predMs = Date.parse(pred.match_date);
    const matchMs = Date.parse(matchRecord.date);
    const withinWindow =
      pred.match_id === matchRecord.match_id ||
      (!Number.isNaN(predMs) &&
        !Number.isNaN(matchMs) &&
        Math.abs(predMs - matchMs) <= 3 * 24 * 60 * 60 * 1000);

    if (!withinWindow) continue;

    // Standard markets always evaluate strictly against 90-minute regular-time scores
    const outcomeBool = evaluateSelectionOutcome({
      market: pred.predicted_market,
      selection: pred.predicted_selection,
      homeTeam: matchRecord.home_team,
      awayTeam: matchRecord.away_team,
      homeScore: matchRecord.home_score,
      awayScore: matchRecord.away_score,
      htScore: matchRecord.ht_score ?? null,
      cornersTotal: Number.isInteger(matchRecord.corners_total) ? matchRecord.corners_total : null,
      cardsTotal: Number.isInteger(matchRecord.cards_total) ? matchRecord.cards_total : null,
    });

    if (outcomeBool === null) continue;

    const status = outcomeBool ? 'WON' : 'LOST';
    const scoreline = `${matchRecord.home_team} ${matchRecord.home_score}-${matchRecord.away_score} ${matchRecord.away_team}`;
    adapter.settlePrediction(pred.prediction_id, scoreline, status, settledAtCat);
    settledCount += 1;
    newlySettled.push(
      formatPredictionLedgerRow({
        ...pred,
        actual_result: scoreline,
        status,
        was_correct: outcomeBool ? 1 : 0,
        settled_at: settledAtCat,
      }),
    );
  }

  const allMatchingPredictions = findPredictionsForMatch({
    matchId: matchRecord.match_id,
    homeTeam: matchRecord.home_team,
    awayTeam: matchRecord.away_team,
    date: matchRecord.date,
  });

  return { settledCount, newlySettled, allMatchingPredictions };
}

function autoSettleForMatch(matchRecord) {
  return autoSettleForMatchDetailed(matchRecord).settledCount;
}

export function regradePredictionsForMatchCorrection(matchRecord) {
  if (!Number.isInteger(matchRecord?.home_score) || !Number.isInteger(matchRecord?.away_score)) {
    return 0;
  }
  const allPreds = adapter.getAllPredictions();
  const settledAtCat = formatZambiaIsoNow();
  let regraded = 0;

  for (const pred of allPreds) {
    const sameTeams =
      teamsMatch(pred.home_team, matchRecord.home_team) &&
      teamsMatch(pred.away_team, matchRecord.away_team);
    if (!sameTeams) continue;

    const predMs = Date.parse(pred.match_date);
    const matchMs = Date.parse(matchRecord.date);
    const withinWindow =
      pred.match_id === matchRecord.match_id ||
      (!Number.isNaN(predMs) &&
        !Number.isNaN(matchMs) &&
        Math.abs(predMs - matchMs) <= 3 * 24 * 60 * 60 * 1000);
    if (!withinWindow) continue;

    const outcomeBool = evaluateSelectionOutcome({
      market: pred.predicted_market,
      selection: pred.predicted_selection,
      homeTeam: matchRecord.home_team,
      awayTeam: matchRecord.away_team,
      homeScore: matchRecord.home_score,
      awayScore: matchRecord.away_score,
      htScore: matchRecord.ht_score ?? null,
      cornersTotal: Number.isInteger(matchRecord.corners_total) ? matchRecord.corners_total : null,
      cardsTotal: Number.isInteger(matchRecord.cards_total) ? matchRecord.cards_total : null,
    });
    if (outcomeBool === null) continue;

    const status = outcomeBool ? 'WON' : 'LOST';
    const scoreline = `${matchRecord.home_team} ${matchRecord.home_score}-${matchRecord.away_score} ${matchRecord.away_team}`;
    adapter.settlePrediction(pred.prediction_id, scoreline, status, settledAtCat, {
      forceRegrade: true,
    });
    regraded += 1;
  }
  return regraded;
}

export function settlePendingPredictionsForMatch(matchRecord) {
  return autoSettleForMatchDetailed(matchRecord).settledCount;
}

export function settlePendingPredictionsWithDetails(matchRecord) {
  return autoSettleForMatchDetailed(matchRecord);
}

export function voidPredictionsForMatch({
  matchId = '',
  homeTeam,
  awayTeam,
  date = '',
  statusLabel = 'POSTPONED',
  statusReason = null,
} = {}) {
  if (!homeTeam || !awayTeam) return 0;
  const allPreds = adapter.getAllPredictions();
  const unsettled = allPreds.filter((p) => !p.status || p.status === 'PENDING');
  const settledAtCat = formatZambiaIsoNow();
  let voidCount = 0;

  const reasonSuffix = statusReason ? `: ${String(statusReason).trim().slice(0, 80)}` : '';
  const actualLabel = `VOID (${String(statusLabel || 'POSTPONED').toUpperCase()}${reasonSuffix})`;

  for (const pred of unsettled) {
    const sameTeams =
      teamsMatch(pred.home_team, homeTeam) && teamsMatch(pred.away_team, awayTeam);
    if (!sameTeams) continue;
    const predMs = Date.parse(pred.match_date);
    const matchMs = Date.parse(date);
    const withinWindow =
      (matchId && pred.match_id === matchId) ||
      !date ||
      (!Number.isNaN(predMs) && !Number.isNaN(matchMs) && Math.abs(predMs - matchMs) <= 3 * 24 * 60 * 60 * 1000);
    if (!withinWindow) continue;

    adapter.settlePrediction(pred.prediction_id, actualLabel, 'VOID', settledAtCat);
    voidCount += 1;
  }
  return voidCount;
}

export function findCompletedMatchInHistory({ homeTeam, awayTeam, date = '' } = {}) {
  if (!homeTeam || !awayTeam) return null;
  const matches = adapter.queryCompletedH2H(homeTeam, awayTeam, 10);
  if (!matches.length) return null;

  const targetDate = date ? toIsoDate(date) : '';
  const exactOrder = matches.filter(
    (m) => teamsMatch(m.home_team, homeTeam) && teamsMatch(m.away_team, awayTeam),
  );
  if (targetDate) {
    const dateHit = exactOrder.find((m) => {
      const d = String(m.date || '').slice(0, 10);
      return d === targetDate || d === addZambiaDays(targetDate, -1) || d === addZambiaDays(targetDate, 1);
    });
    if (dateHit) return dateHit;
  }
  return null;
}

export function findLiveOrFinishedMatchInState({ homeTeam, awayTeam, date = '' } = {}) {
  if (!homeTeam || !awayTeam) return null;
  const rows = adapter
    .getAllLiveMatchesState()
    .map((r) => hydrateLiveMatchRow(r))
    .filter(
      (m) =>
        m &&
        ((teamsMatch(m.homeTeam, homeTeam) && teamsMatch(m.awayTeam, awayTeam)) ||
          (teamsMatch(m.homeTeam, awayTeam) && teamsMatch(m.awayTeam, homeTeam))),
    );
  if (rows.length === 0) return null;

  const targetDate = date ? toIsoDate(date) : '';
  const inDateWindow = (m) => {
    if (!targetDate) return true;
    const d = String(m.date || '').slice(0, 10);
    return d === targetDate || d === addZambiaDays(targetDate, -1) || d === addZambiaDays(targetDate, 1);
  };

  return (
    rows.find((m) => inDateWindow(m) && (m.isFinished || VOID_STATUSES.has(m.status))) ||
    rows.find((m) => m.isFinished || VOID_STATUSES.has(m.status)) ||
    null
  );
}

/**
 * Finds the most recent completed, pending, or void match for a single club across
 * `live_matches_state` and `match_history` (prioritizing `dateHint` when provided).
 */
export function findLatestMatchForTeam(teamName, dateHint = '') {
  adapter.init();
  const cleanTeam = String(teamName || '').trim();
  if (!cleanTeam) return null;
  const targetDate = dateHint ? toIsoDate(dateHint) : '';

  const liveRows = adapter
    .getAllLiveMatchesState()
    .map((r) => hydrateLiveMatchRow(r))
    .filter((m) => m && (teamsMatch(m.homeTeam, cleanTeam) || teamsMatch(m.awayTeam, cleanTeam)));

  if (targetDate) {
    const exactLive = liveRows.find((m) => {
      const d = String(m.date || '').slice(0, 10);
      return (
        (d === targetDate || d === addZambiaDays(targetDate, -1) || d === addZambiaDays(targetDate, 1)) &&
        (m.isFinished || VOID_STATUSES.has(m.status) || m.status === 'PENDING_OUTCOME' || m.status === 'PENDING_RESULT')
      );
    });
    if (exactLive) {
      return { source: 'live_matches_state', live: exactLive, history: null };
    }
  }

  const completedHistory = adapter
    .queryCompletedMatchesForTeam(cleanTeam, 20)
    .filter((m) => Number.isInteger(m.home_score) && Number.isInteger(m.away_score));

  if (targetDate) {
    const historyDateHit = completedHistory.find((m) => {
      const d = String(m.date || '').slice(0, 10);
      return d === targetDate || d === addZambiaDays(targetDate, -1) || d === addZambiaDays(targetDate, 1);
    });
    if (historyDateHit) {
      return { source: 'match_history', live: null, history: historyDateHit };
    }
  }

  const latestLive = liveRows.find((m) => m.isFinished || VOID_STATUSES.has(m.status));
  const latestHist = completedHistory[0] || null;
  if (latestLive && latestHist) {
    return String(latestLive.date || '').slice(0, 10) >= String(latestHist.date || '').slice(0, 10)
      ? { source: 'live_matches_state', live: latestLive, history: null }
      : { source: 'match_history', live: null, history: latestHist };
  }
  if (latestLive) return { source: 'live_matches_state', live: latestLive, history: null };
  if (latestHist) return { source: 'match_history', live: null, history: latestHist };

  const pendingLive = liveRows.find((m) => m.status === 'PENDING_OUTCOME' || m.status === 'PENDING_RESULT');
  if (pendingLive) return { source: 'live_matches_state', live: pendingLive, history: null };

  return null;
}

export function listPendingRetryMatches() {
  const rows = adapter.getAllLiveMatchesState();
  const nowMs = Date.now();
  const maxGraceMs = 48 * 60 * 60 * 1000;
  const minAfterKickoffMs = 105 * 60 * 1000;
  const results = [];

  for (const row of rows) {
    const status = String(row.status || '').toUpperCase();
    if (FINISHED_STATUSES.has(status) || VOID_STATUSES.has(status)) {
      continue;
    }

    const kickoffMs = row.kickoff_utc ? Date.parse(row.kickoff_utc) : Date.parse(row.last_updated);
    const pendingSinceMs = row.pending_since ? Date.parse(row.pending_since) : kickoffMs;
    if (!Number.isNaN(pendingSinceMs) && nowMs - pendingSinceMs > maxGraceMs) {
      continue;
    }

    if (status === 'PENDING_OUTCOME' || status === 'PENDING_RESULT') {
      const nextRetryMs = row.next_retry_at ? Date.parse(row.next_retry_at) : 0;
      if (!row.next_retry_at || Number.isNaN(nextRetryMs) || nextRetryMs <= nowMs) {
        results.push(hydrateLiveMatchRow(row));
      }
      continue;
    }

    // Stalled live or scheduled match past kickoff + 105 mins without recent update
    const updatedMs = Date.parse(row.last_updated);
    const pastFullTimeWindow = !Number.isNaN(kickoffMs) && nowMs - kickoffMs >= minAfterKickoffMs;
    const staleLive =
      LIVE_ACTIVE_STATUSES.has(status) && !Number.isNaN(updatedMs) && nowMs - updatedMs >= 15 * 60 * 1000;
    if (pastFullTimeWindow || staleLive) {
      results.push(hydrateLiveMatchRow(row));
    }
  }

  return results;
}

export function listUnsettledPredictions({ withinHours = 96 } = {}) {
  const all = adapter.getAllPredictions();
  const cutoffMs = Date.now() - withinHours * 60 * 60 * 1000;
  return all.filter((p) => {
    const st = String(p.status || 'PENDING').toUpperCase();
    if (st !== 'PENDING') return false;
    const createdMs = Date.parse(p.created_at);
    const matchMs = Date.parse(`${String(p.match_date || '').slice(0, 10)}T23:59:59+02:00`);
    if (!Number.isNaN(createdMs) && createdMs < cutoffMs && !Number.isNaN(matchMs) && matchMs < cutoffMs) {
      return false;
    }
    return true;
  });
}

function buildCompactOutcomeSummary({
  homeTeam,
  awayTeam,
  homeScore,
  awayScore,
  htScore = null,
  status = 'FT',
  statusReason = null,
  lastKnownStatus = null,
  settledPredictions = [],
}) {
  const up = String(status || 'FT').toUpperCase();
  if (['PST', 'POST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED', 'POSTPONED_OR_VOID'].includes(up)) {
    const exactKind = up.startsWith('ABD') || up.startsWith('ABAND')
      ? 'ABANDONED'
      : up.startsWith('CANC')
        ? 'CANCELLED'
        : 'POSTPONED';
    const reasonText = statusReason ? ` (${statusReason})` : '';
    return {
      statusLabel: `${exactKind} / VOID`,
      normalizedStatus: 'POSTPONED_OR_VOID',
      isFinished: false,
      isPostponedOrVoid: true,
      finalScore: null,
      htScore: null,
      winner: `${exactKind} / Void`,
      winnerCallout: `${exactKind}${reasonText} — open picks settled as VOID`,
      summaryText: `⚠️ ${exactKind} / VOID: ${homeTeam} vs ${awayTeam}${reasonText} — affected picks settled as ⚪ VOID.`,
      statusReason: statusReason || null,
      settledPredictions,
    };
  }
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore) || up === 'PENDING_OUTCOME' || up === 'PENDING_RESULT') {
    const lkText = lastKnownStatus ? ` Last known: ${lastKnownStatus}.` : '';
    return {
      statusLabel: '⏳ AWAITING VERIFIED FINAL SCORE',
      normalizedStatus: 'PENDING_OUTCOME',
      isFinished: false,
      isPostponedOrVoid: false,
      finalScore: null,
      htScore: htScore || null,
      winner: 'Awaiting Verified Final Score',
      winnerCallout: `⏳ AWAITING VERIFIED FINAL SCORE${lastKnownStatus ? ` (${lastKnownStatus})` : ''}`,
      summaryText: `⏳ AWAITING VERIFIED FINAL SCORE: ${homeTeam} vs ${awayTeam}.${lkText}`,
      lastKnownStatus: lastKnownStatus || null,
      settledPredictions,
    };
  }

  const statusLabel =
    up === 'AET'
      ? 'FINAL AFTER EXTRA TIME (AET)'
      : up === 'PEN' || up === 'PEN_FT'
        ? 'FINAL ON PENALTIES (PEN)'
        : up === 'AWD' || up === 'AWARDED'
          ? 'FINAL (AWARDED)'
          : up === 'WO'
            ? 'FINAL (WALKOVER)'
            : 'FINAL (FT)';
  const finalScore = `${homeScore} - ${awayScore}`;
  const diff = Math.abs(homeScore - awayScore);
  const winner = homeScore > awayScore ? 'Home Win' : awayScore > homeScore ? 'Away Win' : 'Draw';
  const winnerCallout =
    winner === 'Home Win'
      ? `${homeTeam} won by ${diff} goal${diff === 1 ? '' : 's'}`
      : winner === 'Away Win'
        ? `${awayTeam} won by ${diff} goal${diff === 1 ? '' : 's'}`
        : 'Match ended in a draw';
  const htPart = htScore ? ` (HT: ${htScore})` : '';
  return {
    statusLabel,
    normalizedStatus: up === 'PEN_FT' ? 'PEN' : up,
    isFinished: true,
    isPostponedOrVoid: false,
    finalScore,
    htScore: htScore || null,
    winner,
    winnerCallout,
    summaryText: `🏁 ${statusLabel}: ${homeTeam} ${finalScore} ${awayTeam} (FT: ${finalScore}) — ${winnerCallout}${htPart}.`,
    settledPredictions,
  };
}

export function getResultsSummaryByDate(dateIso = formatZambiaDate()) {
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateIso || '').trim())
    ? String(dateIso).trim()
    : formatZambiaDate();

  const allLiveRows = adapter.getAllLiveMatchesState();
  const allPreds = adapter.getAllPredictions();
  const historyRows = adapter.getAllMatches(600);

  const liveByKey = new Map();
  const pendingMatches = [];
  const voidMatches = [];
  const finishedMap = new Map();

  for (const row of allLiveRows) {
    const rowDate = String(row.date || '').slice(0, 10);
    if (rowDate !== targetDate) continue;
    const hydrated = hydrateLiveMatchRow(row);
    const key = `${normalizeTeamName(hydrated.homeTeam)}__${normalizeTeamName(hydrated.awayTeam)}`;
    liveByKey.set(key, hydrated);

    if (hydrated.status === 'PENDING_OUTCOME' || hydrated.status === 'PENDING_RESULT') {
      const preds = findPredictionsForMatch({
        matchId: hydrated.matchId,
        homeTeam: hydrated.homeTeam,
        awayTeam: hydrated.awayTeam,
        date: rowDate,
      });
      const lastKnownStatus =
        hydrated.elapsedMinute !== null
          ? `${hydrated.elapsedMinute}' (${hydrated.score.home}-${hydrated.score.away})`
          : Number.isInteger(row.home_score) && Number.isInteger(row.away_score)
            ? `Last score ${row.home_score}-${row.away_score}`
            : null;
      pendingMatches.push({
        ...hydrated,
        outcomeReport: buildCompactOutcomeSummary({
          homeTeam: hydrated.homeTeam,
          awayTeam: hydrated.awayTeam,
          homeScore: null,
          awayScore: null,
          status: 'PENDING_OUTCOME',
          lastKnownStatus,
          settledPredictions: preds,
        }),
      });
    } else if (VOID_STATUSES.has(hydrated.status)) {
      const preds = findPredictionsForMatch({
        matchId: hydrated.matchId,
        homeTeam: hydrated.homeTeam,
        awayTeam: hydrated.awayTeam,
        date: rowDate,
      });
      voidMatches.push({
        ...hydrated,
        outcomeReport: buildCompactOutcomeSummary({
          homeTeam: hydrated.homeTeam,
          awayTeam: hydrated.awayTeam,
          homeScore: null,
          awayScore: null,
          status: hydrated.status,
          statusReason: hydrated.statusReason || null,
          settledPredictions: preds,
        }),
      });
    } else if (hydrated.isFinished && Number.isInteger(row.home_score) && Number.isInteger(row.away_score)) {
      const preds = findPredictionsForMatch({
        matchId: hydrated.matchId,
        homeTeam: hydrated.homeTeam,
        awayTeam: hydrated.awayTeam,
        date: rowDate,
      });
      finishedMap.set(key, {
        matchId: hydrated.matchId,
        date: rowDate,
        competition: hydrated.competition,
        homeTeam: hydrated.homeTeam,
        awayTeam: hydrated.awayTeam,
        homeScore: row.home_score,
        awayScore: row.away_score,
        htScore: row.ht_score || null,
        status: hydrated.status,
        resolutionTier: hydrated.resolutionTier,
        resolutionProvider: hydrated.resolutionProvider,
        settledCount: hydrated.settledCount,
        stats: hydrated.stats,
        settledPredictions: preds,
        outcomeReport: buildCompactOutcomeSummary({
          homeTeam: hydrated.homeTeam,
          awayTeam: hydrated.awayTeam,
          homeScore: row.home_score,
          awayScore: row.away_score,
          htScore: row.ht_score || null,
          status: hydrated.status,
          settledPredictions: preds,
        }),
      });
    }
  }

  for (const h of historyRows) {
    if (String(h.date || '').slice(0, 10) !== targetDate) continue;
    if (!Number.isInteger(h.home_score) || !Number.isInteger(h.away_score)) continue;
    const key = `${normalizeTeamName(h.home_team)}__${normalizeTeamName(h.away_team)}`;
    if (!finishedMap.has(key)) {
      const preds = findPredictionsForMatch({
        matchId: h.match_id,
        homeTeam: h.home_team,
        awayTeam: h.away_team,
        date: targetDate,
      });
      finishedMap.set(key, {
        matchId: h.match_id,
        date: targetDate,
        competition: h.competition,
        homeTeam: h.home_team,
        awayTeam: h.away_team,
        homeScore: h.home_score,
        awayScore: h.away_score,
        htScore: h.ht_score || null,
        status: h.final_status || 'FT',
        resolutionTier: h.verification_source ? 'verified-memory' : 'memory',
        resolutionProvider: h.verification_source || 'match_history',
        isFinalLocked: Number(h.is_final_locked) === 1,
        settledCount: preds.filter((x) => x.status === 'WON' || x.status === 'LOST').length,
        stats: {
          corners: { home: h.corners_home ?? null, away: h.corners_away ?? null },
          cards: { home: h.cards_home ?? null, away: h.cards_away ?? null },
        },
        settledPredictions: preds,
        outcomeReport: buildCompactOutcomeSummary({
          homeTeam: h.home_team,
          awayTeam: h.away_team,
          homeScore: h.home_score,
          awayScore: h.away_score,
          htScore: h.ht_score || null,
          status: h.final_status || 'FT',
          settledPredictions: preds,
        }),
      });
    }
  }

  // Group predictions & slips for this date (or settled on this date)
  const datePreds = allPreds.filter(
    (p) =>
      String(p.match_date || '').slice(0, 10) === targetDate ||
      String(p.settled_at || '').slice(0, 10) === targetDate,
  );

  const slipGroups = new Map();
  let wonCount = 0;
  let lostCount = 0;
  let voidCount = 0;
  let pendingCount = 0;

  for (const p of datePreds) {
    const formatted = formatPredictionLedgerRow(p);
    const st = formatted.status;
    if (st === 'WON') wonCount += 1;
    else if (st === 'LOST') lostCount += 1;
    else if (st === 'VOID') voidCount += 1;
    else pendingCount += 1;

    const slipKey = p.slip_id ? String(p.slip_id) : 'SINGLE_PREDICTIONS';
    if (!slipGroups.has(slipKey)) {
      slipGroups.set(slipKey, {
        slipId: slipKey,
        slipSize: p.slip_size || null,
        legs: [],
        won: 0,
        lost: 0,
        void: 0,
        pending: 0,
        status: 'PENDING',
      });
    }
    const grp = slipGroups.get(slipKey);
    const matchKey = `${normalizeTeamName(p.home_team)}__${normalizeTeamName(p.away_team)}`;
    const finishedInfo = finishedMap.get(matchKey) || null;
    grp.legs.push({
      ...formatted,
      kickoffCat: p.match_date ? formatZambiaDateDateCatFallback(p.match_date) : null,
      outcomeReport: finishedInfo?.outcomeReport || null,
    });
    if (st === 'WON') grp.won += 1;
    else if (st === 'LOST') grp.lost += 1;
    else if (st === 'VOID') grp.void += 1;
    else grp.pending += 1;
  }

  for (const grp of slipGroups.values()) {
    if (grp.slipId === 'SINGLE_PREDICTIONS') {
      grp.status = grp.pending > 0 ? 'MIXED_PENDING' : 'SETTLED';
    } else if (grp.lost > 0) {
      grp.status = 'LOST';
    } else if (grp.pending > 0) {
      grp.status = 'PENDING';
    } else if (grp.won > 0) {
      grp.status = 'WON';
    } else {
      grp.status = 'VOID';
    }
  }

  const gradedTotal = wonCount + lostCount;
  const stats = adapter.getStats();

  return {
    date: targetDate,
    timezone: TIMEZONE,
    finishedMatches: [...finishedMap.values()],
    pendingMatches,
    voidMatches,
    settledSlips: [...slipGroups.values()],
    overallStats: {
      dateWon: wonCount,
      dateLost: lostCount,
      dateVoid: voidCount,
      datePending: pendingCount,
      dateAccuracyPct: gradedTotal > 0 ? Number(((wonCount / gradedTotal) * 100).toFixed(1)) : null,
      allTimeTotalPredictions: stats.totalPredictionsLogged,
      allTimeSettled: stats.settledPredictions,
      allTimeWon: stats.correctPredictions,
      allTimeAccuracyPct: stats.winRatePct,
    },
  };
}

function formatZambiaDateDateCatFallback(dateStr) {
  const clean = String(dateStr || '').trim();
  if (!clean) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return `${clean} CAT`;
  return formatZambiaDate(clean) + ' CAT';
}

export function getLatestSlipsStatus({ limit = 5 } = {}) {
  const allPreds = adapter.getAllPredictions();
  const bySlip = new Map();

  for (const p of allPreds) {
    const sid = String(p.slip_id || '').trim();
    if (!sid) continue;
    if (!bySlip.has(sid)) {
      bySlip.set(sid, {
        slipId: sid,
        slipSize: p.slip_size || null,
        createdAt: p.created_at,
        legs: [],
        won: 0,
        lost: 0,
        void: 0,
        pending: 0,
        status: 'PENDING',
      });
    }
    const grp = bySlip.get(sid);
    const formatted = formatPredictionLedgerRow(p);
    const st = formatted.status;
    const completed = findCompletedMatchInHistory({
      homeTeam: p.home_team,
      awayTeam: p.away_team,
      date: p.match_date,
    });
    const liveFinished =
      !completed
        ? findLiveOrFinishedMatchInState({
            homeTeam: p.home_team,
            awayTeam: p.away_team,
            date: p.match_date,
          })
        : null;
    const outcomeReport =
      completed && Number.isInteger(completed.home_score) && Number.isInteger(completed.away_score)
        ? buildCompactOutcomeSummary({
            homeTeam: completed.home_team,
            awayTeam: completed.away_team,
            homeScore: completed.home_score,
            awayScore: completed.away_score,
            htScore: completed.ht_score || null,
            status: completed.final_status || 'FT',
            settledPredictions: [formatted],
          })
        : liveFinished && VOID_STATUSES.has(liveFinished.status)
          ? buildCompactOutcomeSummary({
              homeTeam: liveFinished.homeTeam,
              awayTeam: liveFinished.awayTeam,
              homeScore: null,
              awayScore: null,
              status: liveFinished.status,
              statusReason: liveFinished.statusReason || null,
              settledPredictions: [formatted],
            })
          : liveFinished &&
              liveFinished.isFinished &&
              Number.isInteger(liveFinished.score?.home) &&
              Number.isInteger(liveFinished.score?.away)
            ? buildCompactOutcomeSummary({
                homeTeam: liveFinished.homeTeam,
                awayTeam: liveFinished.awayTeam,
                homeScore: liveFinished.score.home,
                awayScore: liveFinished.score.away,
                htScore: liveFinished.score.halftime || null,
                status: liveFinished.status || 'FT',
                settledPredictions: [formatted],
              })
            : null;

    grp.legs.push({
      ...formatted,
      kickoffCat: p.match_date ? formatZambiaDateDateCatFallback(p.match_date) : null,
      outcomeReport,
    });
    if (st === 'WON') grp.won += 1;
    else if (st === 'LOST') grp.lost += 1;
    else if (st === 'VOID') grp.void += 1;
    else grp.pending += 1;
  }

  const list = [...bySlip.values()];
  for (const grp of list) {
    if (grp.lost > 0) grp.status = 'LOST';
    else if (grp.pending > 0) grp.status = 'PENDING';
    else if (grp.won > 0) grp.status = 'WON';
    else grp.status = 'VOID';
  }
  return list.slice(0, Math.max(1, limit));
}

/* -------------------------------------------------------------------------- */
/* Public Ingestion & Write-Through Hooks                                     */
/* -------------------------------------------------------------------------- */

/**
 * Clean unified match importer delegating to `ingestMatchRecords` in
 * `services/memoryImporter.js` using the shared SQLite connection and
 * prediction auto-settlement pipeline.
 */
export function importMatchRecords(rawRecords, options = {}) {
  adapter.init();
  const res = ingestMatchRecords(rawRecords, {
    ...options,
    db: adapter.db,
  });
  if ((res?.imported ?? 0) > 0 || (res?.updated ?? 0) > 0) {
    if (adapter.teamDirectory && Array.isArray(rawRecords)) {
      for (const r of rawRecords) {
        if (!r) continue;
        adapter.teamDirectory.registerRawName(r.home_team || r.homeTeam);
        adapter.teamDirectory.registerRawName(r.away_team || r.awayTeam);
      }
    }
    adapter.invalidateStatsCache();
  }
  return res;
}

/**
 * Bulk-import past or upcoming match logs into persistent SQLite memory.
 */
export function ingestHistoricalMatches(recordsArray = []) {
  if (!Array.isArray(recordsArray) || recordsArray.length === 0) {
    return { upserted: 0, settledPredictions: 0 };
  }
  const res = importMatchRecords(recordsArray);
  return {
    upserted: res.imported,
    settledPredictions: res.settledPredictions,
  };
}

/**
 * Extracts scorelines and injury/form/tactical facts from webSearchService results
 * and writes them into persistent memory without blocking search latency.
 */
export function extractAndIngestFromSearchResults({
  query = '',
  sources = [],
  llmContext = '',
} = {}) {
  try {
    let matchesSaved = 0;
    let intelSaved = 0;
    let settled = 0;

    const cleanQuery = String(query || '').trim();
    const vsQueryMatch = cleanQuery.match(/^([A-Za-z0-9\s.'-]{2,35}?)\s+(?:vs\.?|versus)\s+([A-Za-z0-9\s.'-]{2,35})/i);
    const queryHome = vsQueryMatch?.[1]?.trim() || '';
    const queryAway = vsQueryMatch?.[2]?.split(/\b(?:stats|odds|injuries|lineup|form|premier|la liga|serie|bundesliga|ligue|champions)\b/i)[0]?.trim() || '';

    const textPool = [
      ...(Array.isArray(sources)
        ? sources.map((s) => ({
            text: `${s.title || ''}. ${s.snippet || ''}`,
            url: s.url || '',
            date: s.publishedAt || '',
          }))
        : []),
      ...(llmContext ? [{ text: llmContext.slice(0, 2500), url: sources?.[0]?.url || '', date: '' }] : []),
    ];

    // Strict Truth-First Outcome Gate: never write FINAL match scores or settle predictions
    // from single-source unverified web search snippets. Only qualitative intel (injuries, form,
    // tactics, H2H notes) is archived here; match results must pass finalOutcomeEngine/resultResolver.
    for (const item of textPool) {
      const txt = String(item.text || '');

      // Archive concise injury / tactical / form / H2H nuggets for mentioned teams
      const sentences = txt.split(/(?<=[.!?])\s+/).slice(0, 8);
      for (const sentence of sentences) {
        const cleanSent = sentence.trim();
        if (cleanSent.length < 28 || cleanSent.length > 260) continue;

        let category = null;
        if (/\b(injur|ruled out|doubtful|suspend|hamstring|ankle|knee|miss(?:es|ing)|lineup|xi)\b/i.test(cleanSent)) {
          category = 'injury';
        } else if (/\b(h2h|head[- ]to[- ]head|last \d+ meetings|unbeaten against)\b/i.test(cleanSent)) {
          category = 'h2h';
        } else if (/\b(xg|clean sheet|conceded|unbeaten|streak|winless|goals per game|btts)\b/i.test(cleanSent)) {
          category = 'form';
        } else if (/\b(press|tactic|formation|counter|set[- ]piece|corners)\b/i.test(cleanSent)) {
          category = 'tactical';
        }
        if (!category) continue;

        const targetTeam =
          (queryHome && cleanSent.toLowerCase().includes(queryHome.toLowerCase()) && queryHome) ||
          (queryAway && cleanSent.toLowerCase().includes(queryAway.toLowerCase()) && queryAway) ||
          queryHome ||
          '';

        if (targetTeam) {
          const inserted = adapter.insertIntel({
            teamName: targetTeam,
            category,
            factSummary: cleanSent,
            sourceUrl: item.url,
            eventDate: item.date ? toIsoDate(item.date) : new Date().toISOString().slice(0, 10),
          });
          if (inserted) intelSaved += 1;
        }
      }
    }

    return { matchesSaved, intelSaved, settled };
  } catch {
    return { matchesSaved: 0, intelSaved: 0, settled: 0 };
  }
}

/**
 * Write-through hook called by footballDataService when structured form, H2H,
 * or fixture scorelines arrive.
 */
export function ingestStructuredMatchContext(contextData) {
  if (!contextData || typeof contextData !== 'object') return;
  try {
    const comp = contextData.competition || 'Global Football';
    const records = [];

    const absorbForm = (formSplit, defaultTeamName) => {
      const teamName = formSplit?.team || defaultTeamName;
      const hist = formSplit?.overallLast5?.matchHistory;
      if (!teamName || !Array.isArray(hist)) return;
      for (const item of hist) {
        if (
          typeof item?.goalsFor !== 'number' ||
          typeof item?.goalsAgainst !== 'number' ||
          !item?.opponent
        ) {
          continue;
        }
        const isHome = item.isHome !== false;
        records.push({
          date: item.date || new Date().toISOString().slice(0, 10),
          competition: comp,
          homeTeam: isHome ? teamName : item.opponent,
          awayTeam: isHome ? item.opponent : teamName,
          homeGoals: isHome ? item.goalsFor : item.goalsAgainst,
          awayGoals: isHome ? item.goalsAgainst : item.goalsFor,
          raw_summary: `${teamName} form (${item.result || '?'})`,
        });
      }
    };

    absorbForm(contextData.homeForm, contextData.homeTeam);
    absorbForm(contextData.awayForm, contextData.awayTeam);

    const h2hList = contextData.h2h?.recentMeetings;
    if (Array.isArray(h2hList)) {
      for (const m of h2hList) {
        const parts = String(m?.score || '').split(/[-–:]/).map((s) => Number.parseInt(s.trim(), 10));
        if (m?.home && m?.away && Number.isInteger(parts[0]) && Number.isInteger(parts[1])) {
          records.push({
            date: m.date || new Date().toISOString().slice(0, 10),
            competition: m.competition || comp,
            homeTeam: m.home,
            awayTeam: m.away,
            homeGoals: parts[0],
            awayGoals: parts[1],
            raw_summary: `H2H ${m.home} ${parts[0]}-${parts[1]} ${m.away}`,
          });
        }
      }
    }

    if (records.length > 0) {
      ingestHistoricalMatches(records);
    }

    if (contextData.homeTeam && contextData.awayTeam && contextData.kickoffUtc) {
      adapter.upsertMatch({
        match_id: buildCanonicalMatchId({
          date: contextData.kickoffUtc,
          homeTeam: contextData.homeTeam,
          awayTeam: contextData.awayTeam,
        }),
        date: contextData.kickoffUtc,
        competition: comp,
        home_team: contextData.homeTeam,
        away_team: contextData.awayTeam,
        raw_summary: `Upcoming fixture ${contextData.homeTeam} vs ${contextData.awayTeam}`,
      });
    }
  } catch {
    // Non-fatal write-through
  }
}

export function logPredictionToMemory({
  matchId,
  homeTeam,
  awayTeam,
  matchDate,
  league = '',
  competition = '',
  predictedMarket,
  predictedSelection,
  confidence,
  slipId = '',
  slipSize = null,
}) {
  if (!homeTeam || !awayTeam || !predictedSelection) return null;
  const dateIso = toIsoDate(matchDate);
  const canonicalMatchId =
    matchId || buildCanonicalMatchId({ date: dateIso, homeTeam, awayTeam });
  const cleanSlipId = String(slipId || '').trim();
  const marketSlug = normalizeTeamKey(predictedMarket || 'pick').replace(/\s+/g, '-');
  const predictionId = cleanSlipId
    ? `${cleanSlipId}__${canonicalMatchId}__${marketSlug}`
    : `${canonicalMatchId}__${marketSlug}_${Date.now()}`;

  const existingMatches = adapter.queryCompletedH2H(homeTeam, awayTeam, 5);
  const matched = existingMatches.find(
    (m) =>
      Number.isInteger(m.home_score) &&
      Number.isInteger(m.away_score) &&
      teamsMatch(m.home_team, homeTeam) &&
      teamsMatch(m.away_team, awayTeam),
  );
  const resolvedLeague =
    String(league || competition || '').trim() ||
    matched?.competition ||
    '';

  const saved = adapter.insertPrediction({
    prediction_id: predictionId,
    match_id: canonicalMatchId,
    home_team: homeTeam,
    away_team: awayTeam,
    match_date: dateIso,
    league: resolvedLeague,
    predicted_market: predictedMarket || 'Best Pick',
    predicted_selection: predictedSelection,
    confidence: Number(confidence) || 50,
    slip_id: cleanSlipId,
    slip_size: Number.isInteger(Number(slipSize)) && Number(slipSize) > 0 ? Number(slipSize) : null,
  });

  if (matched) {
    autoSettleForMatch(matched);
  }

  return saved;
}

export function getSettledPredictionsForCalibration() {
  adapter.init();
  const all = adapter.getAllPredictions();
  const settled = all.filter(
    (p) => p.was_correct === 1 || p.was_correct === 0 || p.status === 'WON' || p.status === 'LOST',
  );
  if (settled.length === 0) return [];

  const liveRows = adapter.getAllLiveMatchesState();
  const liveLeagueByPair = new Map();
  for (const lr of liveRows) {
    if (lr.competition && lr.competition !== 'Global Football') {
      liveLeagueByPair.set(`${normalizeTeamKey(lr.home_team)}::${normalizeTeamKey(lr.away_team)}`, lr.competition);
    }
  }

  return settled.map((row) => {
    let resolvedLeague = String(row.league || '').trim();
    if (!resolvedLeague || resolvedLeague === 'Global Football') {
      const idxHit =
        adapter.mode === 'sqlite' && adapter.db && row.match_id
          ? adapter.db.prepare(`SELECT competition FROM match_history WHERE match_id = ? LIMIT 1`).get(row.match_id)
          : null;
      if (idxHit?.competition && idxHit.competition !== 'Global Football') {
        resolvedLeague = idxHit.competition;
      } else {
        const pairKey = `${normalizeTeamKey(row.home_team)}::${normalizeTeamKey(row.away_team)}`;
        if (liveLeagueByPair.has(pairKey)) {
          resolvedLeague = liveLeagueByPair.get(pairKey);
        } else {
          const h2h = adapter.queryCompletedH2H(row.home_team, row.away_team, 2);
          const compHit = h2h.find((m) => m.competition && m.competition !== 'Global Football' && m.competition !== 'Web Search Archive');
          if (compHit) {
            resolvedLeague = compHit.competition;
          } else {
            const teamGames = adapter.queryCompletedMatchesForTeam(row.home_team, 3);
            const fallbackComp = teamGames.find((m) => m.competition && m.competition !== 'Global Football' && m.competition !== 'Web Search Archive');
            if (fallbackComp) resolvedLeague = fallbackComp.competition;
          }
        }
      }
    }

    return {
      predictionId: row.prediction_id,
      matchId: row.match_id,
      homeTeam: row.home_team,
      awayTeam: row.away_team,
      matchDate: row.match_date,
      league: resolvedLeague || 'Global Football',
      market: row.predicted_market,
      selection: row.predicted_selection,
      confidence: Number(row.confidence) || 50,
      actualResult: row.actual_result || null,
      won: row.was_correct === 1 || row.status === 'WON',
      status: row.was_correct === 1 || row.status === 'WON' ? 'WON' : 'LOST',
      settledAt: row.settled_at || row.created_at || null,
    };
  });
}

export function listPredictionsBySlipId(slipId) {
  const clean = String(slipId || '').trim();
  if (!clean) return [];
  return adapter.getAllPredictions().filter((p) => String(p.slip_id || '') === clean);
}

/* -------------------------------------------------------------------------- */
/* Historical Context Builder for System Prompt Injection                     */
/* -------------------------------------------------------------------------- */

function summarizeStoredTeamForm(allCompleted, teamName, venueFilter = 'all') {
  const relevant = allCompleted
    .filter((m) => {
      if (venueFilter === 'home') return teamsMatch(m.home_team, teamName);
      if (venueFilter === 'away') return teamsMatch(m.away_team, teamName);
      return teamsMatch(m.home_team, teamName) || teamsMatch(m.away_team, teamName);
    })
    .slice(0, 10);

  if (relevant.length === 0) return null;

  let wins = 0;
  let draws = 0;
  let losses = 0;
  let gf = 0;
  let ga = 0;
  let cleanSheets = 0;
  let over15 = 0;
  let over25 = 0;
  let xgForSum = 0;
  let xgAgainstSum = 0;
  let xgCount = 0;
  let cornersSum = 0;
  let cornersCount = 0;
  const letters = [];

  for (const m of relevant) {
    const isHome = teamsMatch(m.home_team, teamName);
    const scored = isHome ? m.home_score : m.away_score;
    const conceded = isHome ? m.away_score : m.home_score;
    if (!Number.isInteger(scored) || !Number.isInteger(conceded)) continue;

    gf += scored;
    ga += conceded;
    if (conceded === 0) cleanSheets += 1;
    if (scored + conceded >= 2) over15 += 1;
    if (scored + conceded >= 3) over25 += 1;
    if (typeof m.xg_home === 'number' && typeof m.xg_away === 'number') {
      xgForSum += isHome ? m.xg_home : m.xg_away;
      xgAgainstSum += isHome ? m.xg_away : m.xg_home;
      xgCount += 1;
    }
    if (Number.isInteger(m.corners_total)) {
      cornersSum += m.corners_total;
      cornersCount += 1;
    }
    if (scored > conceded) {
      wins += 1;
      letters.push('W');
    } else if (scored === conceded) {
      draws += 1;
      letters.push('D');
    } else {
      losses += 1;
      letters.push('L');
    }
  }

  const n = letters.length;
  if (n === 0) return null;

  return {
    n,
    record: `${wins}W-${draws}D-${losses}L`,
    form: letters.slice(0, 5).reverse().join(''),
    avgGf: (gf / n).toFixed(2),
    avgGa: (ga / n).toFixed(2),
    avgXgFor: xgCount > 0 ? (xgForSum / xgCount).toFixed(2) : null,
    avgXgAgainst: xgCount > 0 ? (xgAgainstSum / xgCount).toFixed(2) : null,
    avgCorners: cornersCount > 0 ? (cornersSum / cornersCount).toFixed(1) : null,
    cleanSheets,
    over15Pct: Math.round((over15 / n) * 100),
    over25Pct: Math.round((over25 / n) * 100),
    latestScoreline: `${relevant[0].date}: ${relevant[0].home_team} ${relevant[0].home_score}-${relevant[0].away_score} ${relevant[0].away_team}`,
  };
}

export function buildHistoricalContext({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  includeBlock = true,
} = {}) {
  const cleanHome = String(homeTeam || '').trim();
  const cleanAway = String(awayTeam || '').trim();
  const cleanComp = String(competition || '').trim();

  if (!cleanHome && !cleanAway) {
    return { block: '', hasHistory: false, h2hCount: 0, h2hMeetings: [] };
  }

  // 1. Stored H2H Meetings (fast indexed query — called once)
  const h2hMeetings =
    cleanHome && cleanAway ? adapter.queryCompletedH2H(cleanHome, cleanAway, 10) : [];

  if (!includeBlock) {
    return {
      hasHistory: h2hMeetings.length > 0,
      block: '',
      h2hCount: h2hMeetings.length,
      h2hMeetings,
    };
  }

  const lines = [];

  if (cleanHome && cleanAway) {
    if (h2hMeetings.length > 0) {
      let bttsHits = 0;
      let over25Hits = 0;
      const samples = [];
      for (const m of h2hMeetings) {
        if (m.home_score > 0 && m.away_score > 0) bttsHits += 1;
        if (m.home_score + m.away_score >= 3) over25Hits += 1;
        if (samples.length < 5) {
          samples.push(`${m.date}: ${m.home_team} ${m.home_score}-${m.away_score} ${m.away_team}`);
        }
      }
      lines.push(
        `Stored H2H (${h2hMeetings.length} meetings): BTTS ${bttsHits}/${h2hMeetings.length}, Over 2.5 ${over25Hits}/${h2hMeetings.length} | Recent: ${samples.join(' ; ')}`,
      );
    } else {
      lines.push(`Stored H2H: 0 past completed meetings stored between ${cleanHome} and ${cleanAway}.`);
    }
  }

  // 2. Home Team Form & Home Split (fast indexed query)
  if (cleanHome) {
    const homeCompleted = adapter.queryCompletedMatchesForTeam(cleanHome, 40);
    const homeAll = summarizeStoredTeamForm(homeCompleted, cleanHome, 'all');
    const homeOnly = summarizeStoredTeamForm(homeCompleted, cleanHome, 'home');
    if (homeAll) {
      const xgPart = homeAll.avgXgFor ? `, avg xG ${homeAll.avgXgFor}-${homeAll.avgXgAgainst}` : '';
      const cornersPart = homeAll.avgCorners ? `, ${homeAll.avgCorners} corners/g` : '';
      lines.push(
        `${cleanHome} Stored Form (last ${homeAll.n}): ${homeAll.record} (${homeAll.form}), ${homeAll.avgGf} GF/g, ${homeAll.avgGa} GA/g${xgPart}${cornersPart}, CS ${homeAll.cleanSheets}/${homeAll.n}, O1.5 ${homeAll.over15Pct}%, O2.5 ${homeAll.over25Pct}%` +
          (homeOnly
            ? ` | Home-only (${homeOnly.n}): ${homeOnly.record}, ${homeOnly.avgGf} GF/g, ${homeOnly.avgGa} GA/g`
            : ''),
      );
    }
  }

  // 3. Away Team Form & Away Split (fast indexed query)
  if (cleanAway) {
    const awayCompleted = adapter.queryCompletedMatchesForTeam(cleanAway, 40);
    const awayAll = summarizeStoredTeamForm(awayCompleted, cleanAway, 'all');
    const awayOnly = summarizeStoredTeamForm(awayCompleted, cleanAway, 'away');
    if (awayAll) {
      const xgPart = awayAll.avgXgFor ? `, avg xG ${awayAll.avgXgFor}-${awayAll.avgXgAgainst}` : '';
      const cornersPart = awayAll.avgCorners ? `, ${awayAll.avgCorners} corners/g` : '';
      lines.push(
        `${cleanAway} Stored Form (last ${awayAll.n}): ${awayAll.record} (${awayAll.form}), ${awayAll.avgGf} GF/g, ${awayAll.avgGa} GA/g${xgPart}${cornersPart}, CS ${awayAll.cleanSheets}/${awayAll.n}, O1.5 ${awayAll.over15Pct}%, O2.5 ${awayAll.over25Pct}%` +
          (awayOnly
            ? ` | Away-only (${awayOnly.n}): ${awayOnly.record}, ${awayOnly.avgGf} GF/g, ${awayOnly.avgGa} GA/g`
            : ''),
      );
    }
  }

  // 4. Archived Team Notes & Trends (last 14 days — targeted bounded query)
  const recentIntel = adapter
    .queryRecentIntel(14, 200)
    .filter(
      (i) =>
        (cleanHome && teamsMatch(i.team_name, cleanHome)) ||
        (cleanAway && teamsMatch(i.team_name, cleanAway)),
    )
    .slice(0, 6);

  if (recentIntel.length > 0) {
    lines.push(
      `Archived Notes (last 14d): ${recentIntel.map((i) => `[${i.team_name}/${i.category}] ${i.fact_summary}`).join(' | ')}`,
    );
  }

  // 5. AI Track Record Calibration (targeted bounded query)
  const settledPreds = adapter.querySettledPredictions(250);
  if (settledPreds.length > 0) {
    const teamPreds = settledPreds.filter(
      (p) =>
        (cleanHome && (teamsMatch(p.home_team, cleanHome) || teamsMatch(p.away_team, cleanHome))) ||
        (cleanAway && (teamsMatch(p.home_team, cleanAway) || teamsMatch(p.away_team, cleanAway))),
    );
    const targetPreds = teamPreds.length >= 2 ? teamPreds : settledPreds;
    const hits = targetPreds.filter((p) => p.was_correct === 1).length;
    const pct = Math.round((hits / targetPreds.length) * 100);
    const scopeLabel =
      teamPreds.length >= 2
        ? `${cleanHome}/${cleanAway} matches`
        : cleanComp
          ? `overall (${cleanComp} context)`
          : 'overall ledger';
    lines.push(`Past AI accuracy on ${scopeLabel}: ${hits}/${targetPreds.length} (${pct}%)`);
  }

  if (lines.length === 0) {
    return { block: '', hasHistory: false, h2hCount: 0, h2hMeetings: [] };
  }

  return {
    hasHistory: true,
    block: `<historical_memory>\n${lines.join('\n')}\n</historical_memory>`,
    h2hCount: h2hMeetings.length,
    h2hMeetings,
  };
}

export function getBackfillCheckpoint(sourceKey) {
  adapter.init();
  if (adapter.mode !== 'sqlite' || !adapter.db) return null;
  return (
    adapter.db
      .prepare(`SELECT * FROM backfill_progress WHERE source_key = ?`)
      .get(String(sourceKey || '')) || null
  );
}

export function upsertBackfillCheckpoint({
  sourceKey,
  sourceType = 'archive',
  competition = 'Global Football',
  season = '',
  recordsImported = 0,
  status = 'completed',
  lastError = '',
}) {
  adapter.init();
  if (adapter.mode !== 'sqlite' || !adapter.db) return;
  const nowIso = new Date().toISOString();
  adapter.db
    .prepare(
      `INSERT INTO backfill_progress (
        source_key, source_type, competition, season, records_imported, status, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        records_imported = excluded.records_imported,
        status = excluded.status,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at`,
    )
    .run(
      String(sourceKey),
      String(sourceType),
      String(competition),
      String(season || ''),
      Number(recordsImported) || 0,
      String(status),
      String(lastError || '').slice(0, 300),
      nowIso,
    );
}

export function listBackfillProgress(limit = 50) {
  adapter.init();
  if (adapter.mode !== 'sqlite' || !adapter.db) return [];
  return adapter.db
    .prepare(`SELECT * FROM backfill_progress ORDER BY updated_at DESC LIMIT ?`)
    .all(Math.max(1, Number(limit) || 50));
}

function nullableIntSum(a, b) {
  return Number.isInteger(a) && Number.isInteger(b) ? a + b : null;
}

export function invalidateHistoricalDirectoryCache() {
  adapter.invalidateCompletedCache();
}

export function getTeamHistoricalMatches(teamName, limit = 25, beforeIso = '') {
  const cleanName = String(teamName || '').trim();
  if (!cleanName) return [];
  const cap = Math.max(1, Math.min(120, Number(limit) || 25));
  const lookupCap = Math.max(cap * 3, 90);
  const rawNormalized = adapter.queryHistoricalMatchesJoinedForTeam(cleanName, lookupCap);
  const rawLegacy = adapter.queryCompletedMatchesForTeam(cleanName, lookupCap);
  const beforeDate = beforeIso ? String(beforeIso).slice(0, 10) : '';

  const buildRowStatsScore = (r) => {
    let score = 0;
    if (Number.isInteger(r.cornersTotal)) score += 2;
    if (Number.isInteger(r.cardsTotal)) score += 2;
    if (Number.isInteger(r.sotFor)) score += 2;
    if (Number.isInteger(r.shotsTotal)) score += 1;
    if (Number.isInteger(r.foulsTotal)) score += 1;
    if (Number.isInteger(r.offsidesTotal)) score += 1;
    if (Number.isInteger(r.htHomeGoals) && Number.isInteger(r.htAwayGoals)) score += 1;
    return score;
  };

  const toCanonicalEntry = (m, preferredSource) => {
    if (!Number.isInteger(m.home_score) || !Number.isInteger(m.away_score)) return null;
    if (beforeDate && String(m.date || '') >= beforeDate) return null;
    const isHome = teamsMatch(m.home_team, cleanName);
    const isAway = teamsMatch(m.away_team, cleanName);
    if (!isHome && !isAway) return null;

    const homeCardsSum = nullableIntSum(m.home_yellow_cards, m.home_red_cards);
    const awayCardsSum = nullableIntSum(m.away_yellow_cards, m.away_red_cards);
    const cardsFromNormalized = nullableIntSum(homeCardsSum, awayCardsSum);
    const cardsTotal = Number.isInteger(cardsFromNormalized)
      ? cardsFromNormalized
      : Number.isInteger(m.cards_total)
        ? m.cards_total
        : null;

    const cornersFromNormalized = nullableIntSum(m.corners_home, m.corners_away);
    const cornersTotal = Number.isInteger(cornersFromNormalized)
      ? cornersFromNormalized
      : Number.isInteger(m.corners_total)
        ? m.corners_total
        : null;

    const shotsTotal = nullableIntSum(m.shots_home, m.shots_away);
    const foulsTotal = nullableIntSum(m.fouls_home, m.fouls_away);
    const offsidesTotal = nullableIntSum(m.offsides_home, m.offsides_away);
    const bookingPointsTotal = nullableIntSum(m.home_booking_points, m.away_booking_points);

    let htHomeGoals = Number.isInteger(m.ht_home_goals) ? m.ht_home_goals : null;
    let htAwayGoals = Number.isInteger(m.ht_away_goals) ? m.ht_away_goals : null;
    if ((htHomeGoals === null || htAwayGoals === null) && typeof m.ht_score === 'string') {
      const htParts = m.ht_score.split(/[-–:]/).map((p) => Number.parseInt(p.trim(), 10));
      if (Number.isInteger(htParts[0]) && Number.isInteger(htParts[1])) {
        htHomeGoals = htParts[0];
        htAwayGoals = htParts[1];
      }
    }

    return {
      dedupKey: `${String(m.date || '').slice(0, 10)}::${normalizeTeamName(m.home_team)}::${normalizeTeamName(m.away_team)}`,
      sourceTable: preferredSource,
      date: m.date,
      competition: m.competition,
      isHome,
      goalsFor: isHome ? m.home_score : m.away_score,
      goalsAgainst: isHome ? m.away_score : m.home_score,
      htHomeGoals,
      htAwayGoals,
      xgFor:
        typeof m.xg_home === 'number' && typeof m.xg_away === 'number'
          ? isHome
            ? m.xg_home
            : m.xg_away
          : null,
      xgAgainst:
        typeof m.xg_home === 'number' && typeof m.xg_away === 'number'
          ? isHome
            ? m.xg_away
            : m.xg_home
          : null,
      sotFor:
        Number.isInteger(m.shots_on_target_home) && Number.isInteger(m.shots_on_target_away)
          ? isHome
            ? m.shots_on_target_home
            : m.shots_on_target_away
          : Number.isInteger(isHome ? m.shots_on_target_home : m.shots_on_target_away)
            ? isHome
              ? m.shots_on_target_home
              : m.shots_on_target_away
            : null,
      sotAgainst:
        Number.isInteger(m.shots_on_target_home) && Number.isInteger(m.shots_on_target_away)
          ? isHome
            ? m.shots_on_target_away
            : m.shots_on_target_home
          : null,
      shotsFor: Number.isInteger(isHome ? m.shots_home : m.shots_away)
        ? isHome
          ? m.shots_home
          : m.shots_away
        : null,
      shotsAgainst: Number.isInteger(isHome ? m.shots_away : m.shots_home)
        ? isHome
          ? m.shots_away
          : m.shots_home
        : null,
      shotsTotal,
      cornersFor:
        Number.isInteger(m.corners_home) && Number.isInteger(m.corners_away)
          ? isHome
            ? m.corners_home
            : m.corners_away
          : null,
      cornersAgainst:
        Number.isInteger(m.corners_home) && Number.isInteger(m.corners_away)
          ? isHome
            ? m.corners_away
            : m.corners_home
          : null,
      cornersTotal,
      cardsFor: Number.isInteger(isHome ? homeCardsSum : awayCardsSum)
        ? isHome
          ? homeCardsSum
          : awayCardsSum
        : null,
      cardsAgainst: Number.isInteger(isHome ? awayCardsSum : homeCardsSum)
        ? isHome
          ? awayCardsSum
          : homeCardsSum
        : null,
      cardsTotal,
      yellowCardsFor: Number.isInteger(isHome ? m.home_yellow_cards : m.away_yellow_cards)
        ? isHome
          ? m.home_yellow_cards
          : m.away_yellow_cards
        : null,
      redCardsFor: Number.isInteger(isHome ? m.home_red_cards : m.away_red_cards)
        ? isHome
          ? m.home_red_cards
          : m.away_red_cards
        : null,
      bookingPointsTotal,
      foulsFor: Number.isInteger(isHome ? m.fouls_home : m.fouls_away)
        ? isHome
          ? m.fouls_home
          : m.fouls_away
        : null,
      foulsAgainst: Number.isInteger(isHome ? m.fouls_away : m.fouls_home)
        ? isHome
          ? m.fouls_away
          : m.fouls_home
        : null,
      foulsTotal,
      offsidesFor: Number.isInteger(isHome ? m.offsides_home : m.offsides_away)
        ? isHome
          ? m.offsides_home
          : m.offsides_away
        : null,
      offsidesAgainst: Number.isInteger(isHome ? m.offsides_away : m.offsides_home)
        ? isHome
          ? m.offsides_away
          : m.offsides_home
        : null,
      offsidesTotal,
    };
  };

  const merged = new Map();
  const consider = (m, source) => {
    const entry = toCanonicalEntry(m, source);
    if (!entry) return;
    const prev = merged.get(entry.dedupKey);
    if (!prev) {
      merged.set(entry.dedupKey, entry);
      return;
    }
    const prevScore = buildRowStatsScore(prev);
    const nextScore = buildRowStatsScore(entry);
    if (nextScore > prevScore || (nextScore === prevScore && source === 'historical_matches')) {
      merged.set(entry.dedupKey, {
        ...prev,
        ...entry,
        cornersTotal: entry.cornersTotal ?? prev.cornersTotal,
        cardsTotal: entry.cardsTotal ?? prev.cardsTotal,
        sotFor: entry.sotFor ?? prev.sotFor,
        sotAgainst: entry.sotAgainst ?? prev.sotAgainst,
        shotsTotal: entry.shotsTotal ?? prev.shotsTotal,
        foulsTotal: entry.foulsTotal ?? prev.foulsTotal,
        offsidesTotal: entry.offsidesTotal ?? prev.offsidesTotal,
        xgFor: entry.xgFor ?? prev.xgFor,
        xgAgainst: entry.xgAgainst ?? prev.xgAgainst,
      });
    }
  };

  for (const m of rawNormalized) consider(m, 'historical_matches');
  for (const m of rawLegacy) consider(m, 'match_history');

  return [...merged.values()]
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, cap);
}

export function getScheduledUpcomingFromMemory({ fromDate = '', limit = 40 } = {}) {
  adapter.init();
  const minDate = fromDate || new Date().toISOString().slice(0, 10);
  const cap = Math.max(1, Math.min(100, Number(limit) || 40));

  if (adapter.mode === 'sqlite' && adapter.db) {
    return adapter.db
      .prepare(
        `SELECT match_id, date, competition, home_team, away_team, raw_summary
         FROM match_history
         WHERE home_score IS NULL
           AND away_score IS NULL
           AND competition != 'Web Search Archive'
           AND date >= ?
         ORDER BY date ASC
         LIMIT ?`,
      )
      .all(minDate, cap);
  }

  return adapter.jsonStore.match_history
    .filter(
      (m) =>
        m.home_score === null &&
        m.away_score === null &&
        m.competition !== 'Web Search Archive' &&
        String(m.date || '') >= minDate,
    )
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(0, cap);
}

export function archiveStreamIntel({
  matchId,
  streams = [],
  eventDate = '',
}) {
  adapter.init();
  const cleanId = String(matchId || '').trim();
  if (!cleanId) return false;
  const teamKey = `stream:${cleanId.slice(0, 90)}`;
  const compact = Array.isArray(streams)
    ? streams.slice(0, 3).map((s) => ({
        l: String(s.label || '').slice(0, 48),
        t: s.type === 'embed' ? 'embed' : 'link',
        u: String(s.url || '').slice(0, 180),
        n: String(s.note || '').slice(0, 60),
      }))
    : [];
  let payload = JSON.stringify(compact);
  if (payload.length > 360) {
    payload = JSON.stringify(compact.slice(0, 1));
  }
  if (payload.length > 360) return false;

  const firstUrl = compact[0]?.u || '';
  const nowIso = new Date().toISOString();

  if (adapter.mode === 'sqlite' && adapter.db) {
    adapter.db
      .prepare(`DELETE FROM search_intel_archive WHERE team_name = ?`)
      .run(teamKey);
  } else if (Array.isArray(adapter.jsonStore?.search_intel_archive)) {
    adapter.jsonStore.search_intel_archive = adapter.jsonStore.search_intel_archive.filter(
      (i) => i.team_name !== teamKey,
    );
  }

  return adapter.insertIntel({
    teamName: teamKey,
    category: 'tactical',
    factSummary: payload,
    sourceUrl: firstUrl,
    eventDate: eventDate || nowIso.slice(0, 10),
  });
}

export function getArchivedStreamIntel(matchId, maxAgeMs = 20 * 60 * 1000) {
  adapter.init();
  const cleanId = String(matchId || '').trim();
  if (!cleanId) return null;
  const teamKey = `stream:${cleanId.slice(0, 90)}`;

  let row = null;
  if (adapter.mode === 'sqlite' && adapter.db) {
    row = adapter.db
      .prepare(
        `SELECT fact_summary, created_at FROM search_intel_archive
         WHERE team_name = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(teamKey);
  } else if (Array.isArray(adapter.jsonStore?.search_intel_archive)) {
    row = adapter.jsonStore.search_intel_archive
      .filter((i) => i.team_name === teamKey)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null;
  }

  if (!row) return null;
  const createdMs = Date.parse(row.created_at);
  if (Number.isNaN(createdMs) || Date.now() - createdMs > maxAgeMs) {
    return null;
  }

  try {
    const parsed = JSON.parse(row.fact_summary);
    if (!Array.isArray(parsed)) return null;
    return {
      streams: parsed
        .map((item) => ({
          label: String(item.l || 'Official Broadcast'),
          type: item.t === 'embed' ? 'embed' : 'link',
          url: String(item.u || ''),
          note: String(item.n || ''),
        }))
        .filter((s) => s.url.startsWith('https://')),
      createdAtMs: createdMs,
    };
  } catch {
    return null;
  }
}

export function getMemoryStats() {
  return adapter.getStats();
}

export function getChatSessionHistory(sessionId, limit = 15) {
  adapter.init();
  const cleanSessionId = String(sessionId || '').trim().slice(0, 120);
  if (!cleanSessionId) return [];
  const cap = Math.max(1, Math.min(30, Number(limit) || 15));

  if (adapter.mode === 'sqlite' && adapter.db) {
    const rows = adapter.db
      .prepare(
        `SELECT role, content, intent, created_at
         FROM chat_sessions
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(cleanSessionId, cap);

    return rows.reverse().map((r) => ({
      role: r.role === 'model' ? 'model' : 'user',
      text: String(r.content || ''),
      intent: String(r.intent || 'CASUAL_CHAT'),
      createdAt: r.created_at || null,
    }));
  }

  const stored = Array.isArray(adapter.jsonStore?.chat_sessions) ? adapter.jsonStore.chat_sessions : [];
  return stored
    .filter((entry) => entry.session_id === cleanSessionId)
    .slice(-cap)
    .map((r) => ({
      role: r.role === 'model' ? 'model' : 'user',
      text: String(r.content || ''),
      intent: String(r.intent || 'CASUAL_CHAT'),
      createdAt: r.created_at || null,
    }));
}

export function appendChatSessionTurns(sessionId, turns = [], keepLast = 30) {
  adapter.init();
  const cleanSessionId = String(sessionId || '').trim().slice(0, 120);
  if (!cleanSessionId || !Array.isArray(turns) || turns.length === 0) return 0;

  const validTurns = turns
    .filter((t) => t && typeof t.text === 'string' && t.text.trim().length > 0)
    .map((t) => ({
      role: t.role === 'model' || t.role === 'assistant' ? 'model' : 'user',
      content: t.text.trim().slice(0, 4000),
      intent: String(t.intent || 'CASUAL_CHAT').slice(0, 40),
      createdAt: new Date().toISOString(),
    }));

  if (validTurns.length === 0) return 0;
  const maxKeep = Math.max(10, Math.min(60, Number(keepLast) || 30));

  if (adapter.mode === 'sqlite' && adapter.db) {
    const insertStmt = adapter.db.prepare(
      `INSERT INTO chat_sessions (session_id, role, content, intent, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const turn of validTurns) {
      insertStmt.run(cleanSessionId, turn.role, turn.content, turn.intent, turn.createdAt);
    }

    adapter.db
      .prepare(
        `DELETE FROM chat_sessions
         WHERE session_id = ?
           AND id NOT IN (
             SELECT id FROM chat_sessions WHERE session_id = ? ORDER BY id DESC LIMIT ?
           )`,
      )
      .run(cleanSessionId, cleanSessionId, maxKeep);

    return validTurns.length;
  }

  if (!Array.isArray(adapter.jsonStore.chat_sessions)) {
    adapter.jsonStore.chat_sessions = [];
  }
  for (const turn of validTurns) {
    adapter.jsonStore.chat_sessions.push({
      session_id: cleanSessionId,
      role: turn.role,
      content: turn.content,
      intent: turn.intent,
      created_at: turn.createdAt,
    });
  }

  // Keep only the last maxKeep entries for this sessionId
  const otherSessions = adapter.jsonStore.chat_sessions.filter((s) => s.session_id !== cleanSessionId);
  const currentSession = adapter.jsonStore.chat_sessions
    .filter((s) => s.session_id === cleanSessionId)
    .slice(-maxKeep);
  adapter.jsonStore.chat_sessions = [...otherSessions, ...currentSession];
  adapter.flushJson();
  return validTurns.length;
}

export function getCompletedMatchesChronological({ afterDate = '' } = {}) {
  adapter.init();
  const minDate = String(afterDate || '').trim().slice(0, 10);

  let legacyRows = [];
  let histRows = [];
  if (adapter.mode === 'sqlite' && adapter.db) {
    legacyRows = minDate
      ? adapter.db
          .prepare(
            `SELECT match_id, date, competition, home_team, away_team, home_score, away_score
             FROM match_history
             WHERE home_score IS NOT NULL AND away_score IS NOT NULL
               AND competition != 'Web Search Archive'
               AND date > ?
             ORDER BY date ASC, match_id ASC`,
          )
          .all(minDate)
      : adapter.db
          .prepare(
            `SELECT match_id, date, competition, home_team, away_team, home_score, away_score
             FROM match_history
             WHERE home_score IS NOT NULL AND away_score IS NOT NULL
               AND competition != 'Web Search Archive'
             ORDER BY date ASC, match_id ASC`,
          )
          .all();

    histRows = minDate
      ? adapter.db
          .prepare(
            `SELECT fixture_key AS match_id, match_date_cat AS date, league_name AS competition,
                    home_team, away_team, ft_home_goals AS home_score, ft_away_goals AS away_score
             FROM historical_matches
             WHERE ft_home_goals IS NOT NULL AND ft_away_goals IS NOT NULL
               AND status IN ('FINISHED', 'FT', 'AET', 'PEN')
               AND match_date_cat > ?
             ORDER BY match_date_cat ASC, id ASC`,
          )
          .all(minDate)
      : adapter.db
          .prepare(
            `SELECT fixture_key AS match_id, match_date_cat AS date, league_name AS competition,
                    home_team, away_team, ft_home_goals AS home_score, ft_away_goals AS away_score
             FROM historical_matches
             WHERE ft_home_goals IS NOT NULL AND ft_away_goals IS NOT NULL
               AND status IN ('FINISHED', 'FT', 'AET', 'PEN')
             ORDER BY match_date_cat ASC, id ASC`,
          )
          .all();
  } else {
    legacyRows = adapter.jsonStore.match_history.filter(
      (m) =>
        Number.isInteger(m.home_score) &&
        Number.isInteger(m.away_score) &&
        m.competition !== 'Web Search Archive' &&
        (!minDate || String(m.date || '') > minDate),
    );
    histRows = (adapter.jsonStore.historical_matches || [])
      .filter(
        (m) =>
          Number.isInteger(m.ft_home_goals) &&
          Number.isInteger(m.ft_away_goals) &&
          (!minDate || String(m.match_date_cat || '') > minDate),
      )
      .map((m) => ({
        match_id: m.fixture_key,
        date: m.match_date_cat,
        competition: m.league_name,
        home_team: m.home_team,
        away_team: m.away_team,
        home_score: m.ft_home_goals,
        away_score: m.ft_away_goals,
      }));
  }

  const dedup = new Map();
  for (const r of [...legacyRows, ...histRows]) {
    const key = `${String(r.date || '').slice(0, 10)}::${normalizeTeamName(r.home_team)}::${normalizeTeamName(r.away_team)}`;
    if (!dedup.has(key)) dedup.set(key, r);
  }
  return [...dedup.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export function upsertTeamEloBatch(records = [], { replaceAll = false } = {}) {
  adapter.init();
  const list = Array.isArray(records) ? records : [];
  const nowIso = new Date().toISOString();

  if (adapter.mode === 'sqlite' && adapter.db) {
    adapter.db.exec('BEGIN');
    try {
      if (replaceAll) {
        adapter.db.exec('DELETE FROM team_elo_ratings');
      }
      const stmt = adapter.db.prepare(
        `INSERT INTO team_elo_ratings (
          team_key, team_name, elo, matches_played, last_match_date,
          elo_delta_5, recent_deltas_json, competition, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(team_key) DO UPDATE SET
          team_name = excluded.team_name,
          elo = excluded.elo,
          matches_played = excluded.matches_played,
          last_match_date = excluded.last_match_date,
          elo_delta_5 = excluded.elo_delta_5,
          recent_deltas_json = excluded.recent_deltas_json,
          competition = CASE
            WHEN excluded.competition != '' THEN excluded.competition
            ELSE team_elo_ratings.competition
          END,
          updated_at = excluded.updated_at`,
      );
      for (const r of list) {
        if (!r?.teamKey) continue;
        stmt.run(
          String(r.teamKey),
          String(r.teamName || r.teamKey),
          Number(r.elo) || 1500,
          Number(r.matchesPlayed) || 0,
          r.lastMatchDate ? String(r.lastMatchDate).slice(0, 10) : null,
          Number(r.eloDelta5) || 0,
          JSON.stringify(Array.isArray(r.recentDeltas) ? r.recentDeltas.slice(-5) : []),
          String(r.competition || ''),
          nowIso,
        );
      }
      adapter.db.exec('COMMIT');
    } catch (err) {
      try {
        adapter.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
    return list.length;
  }

  if (!Array.isArray(adapter.jsonStore.team_elo_ratings)) {
    adapter.jsonStore.team_elo_ratings = [];
  }
  const map = new Map(
    replaceAll ? [] : adapter.jsonStore.team_elo_ratings.map((x) => [x.team_key, x]),
  );
  for (const r of list) {
    if (!r?.teamKey) continue;
    map.set(String(r.teamKey), {
      team_key: String(r.teamKey),
      team_name: String(r.teamName || r.teamKey),
      elo: Number(r.elo) || 1500,
      matches_played: Number(r.matchesPlayed) || 0,
      last_match_date: r.lastMatchDate ? String(r.lastMatchDate).slice(0, 10) : null,
      elo_delta_5: Number(r.eloDelta5) || 0,
      recent_deltas_json: JSON.stringify(Array.isArray(r.recentDeltas) ? r.recentDeltas.slice(-5) : []),
      competition: String(r.competition || ''),
      updated_at: nowIso,
    });
  }
  adapter.jsonStore.team_elo_ratings = [...map.values()];
  adapter.flushJson();
  return list.length;
}

export function getAllTeamEloRecords() {
  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    return adapter.db
      .prepare(`SELECT * FROM team_elo_ratings ORDER BY elo DESC`)
      .all();
  }
  return [...(adapter.jsonStore.team_elo_ratings || [])].sort(
    (a, b) => (Number(b.elo) || 1500) - (Number(a.elo) || 1500),
  );
}

export function getTeamEloRecord(teamKey) {
  adapter.init();
  const cleanKey = normalizeTeamKey(teamKey);
  if (!cleanKey) return null;
  if (adapter.mode === 'sqlite' && adapter.db) {
    return (
      adapter.db
        .prepare(`SELECT * FROM team_elo_ratings WHERE team_key = ?`)
        .get(cleanKey) || null
    );
  }
  return (
    (adapter.jsonStore.team_elo_ratings || []).find((r) => r.team_key === cleanKey) || null
  );
}

export function getTeamEloSummaryStats() {
  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    const row = adapter.db
      .prepare(
        `SELECT COUNT(*) AS teamCount, AVG(elo) AS avgElo, MAX(last_match_date) AS latestMatchDate, MAX(updated_at) AS updatedAt
         FROM team_elo_ratings`,
      )
      .get();
    return {
      teamCount: Number(row?.teamCount || 0),
      avgElo: row?.avgElo ? Number(Number(row.avgElo).toFixed(1)) : 1500,
      latestMatchDate: row?.latestMatchDate || null,
      updatedAt: row?.updatedAt || null,
    };
  }
  const rows = adapter.jsonStore.team_elo_ratings || [];
  const avg =
    rows.length > 0
      ? Number((rows.reduce((s, r) => s + (Number(r.elo) || 1500), 0) / rows.length).toFixed(1))
      : 1500;
  return {
    teamCount: rows.length,
    avgElo: avg,
    latestMatchDate: rows.reduce((max, r) => (r.last_match_date > max ? r.last_match_date : max), '') || null,
    updatedAt: rows[0]?.updated_at || null,
  };
}

export function checkHistoricalDatabaseHealth() {
  const startedAt = Date.now();
  try {
    adapter.init();
    if (adapter.mode === 'sqlite' && adapter.db) {
      const row = adapter.db
        .prepare(
          `SELECT COUNT(*) AS totalMatches,
                  SUM(CASE WHEN home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) AS completedMatches
           FROM match_history`,
        )
        .get();
      const histRow = adapter.db
        .prepare(
          `SELECT COUNT(*) AS totalHistMatches,
                  SUM(CASE WHEN ft_home_goals IS NOT NULL AND ft_away_goals IS NOT NULL THEN 1 ELSE 0 END) AS completedHistMatches
           FROM historical_matches`,
        )
        .get();
      const totalMatches = Number(row?.totalMatches || 0) + Number(histRow?.totalHistMatches || 0);
      const completedMatches =
        Number(row?.completedMatches || 0) + Number(histRow?.completedHistMatches || 0);
      return {
        ok: true,
        status: 'ok',
        symbol: '✅',
        mode: 'sqlite',
        dbPath: DB_PATH,
        totalMatches,
        completedMatches,
        historicalMatchesTableCount: Number(histRow?.totalHistMatches || 0),
        latencyMs: Date.now() - startedAt,
        reason: `SQLite match_history + historical_matches healthy (${completedMatches} completed / ${totalMatches} total matches)`,
      };
    }

    const list = adapter.jsonStore.match_history || [];
    const histList = adapter.jsonStore.historical_matches || [];
    const completedMatches =
      list.filter((m) => Number.isInteger(m.home_score) && Number.isInteger(m.away_score)).length +
      histList.filter((m) => Number.isInteger(m.ft_home_goals) && Number.isInteger(m.ft_away_goals)).length;
    return {
      ok: false,
      status: 'degraded',
      symbol: '❌',
      mode: adapter.mode,
      dbPath: DB_PATH,
      totalMatches: list.length + histList.length,
      completedMatches,
      historicalMatchesTableCount: histList.length,
      latencyMs: Date.now() - startedAt,
      reason: `SQLite unavailable (running in ${adapter.mode} fallback mode)`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      symbol: '❌',
      mode: adapter.mode,
      dbPath: DB_PATH,
      totalMatches: 0,
      completedMatches: 0,
      historicalMatchesTableCount: 0,
      latencyMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : 'SQLite match_history query failed',
    };
  }
}

export function closeMemoryDb() {
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint error during shutdown
    }
    try {
      adapter.db.close();
    } catch {
      // Ignore close error during shutdown
    }
    adapter.db = null;
    adapter.initialized = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Persistent SQLite Lookup Cache (`provider_lookup_cache`)                   */
/* -------------------------------------------------------------------------- */

export function normalizeFixtureLookupKey({
  homeTeam = '',
  awayTeam = '',
  competition = '',
  query = '',
} = {}) {
  const h = normalizeTeamKey(homeTeam);
  const a = normalizeTeamKey(awayTeam);
  if (h && a) {
    return `${h}::${a}`;
  }

  const rawQuery = String(query || '').trim();
  if (rawQuery) {
    const cleanedQuery = rawQuery
      .replace(/\b(team\s+news|injuries|lineups?|predicted\s+lineups?|suspensions?|press\s+conference|stats|xg|odds)\b/gi, ' ')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const vsMatch = cleanedQuery.match(/^(.+?)\s+(?:vs?\.?|-|@)\s+(.+?)$/i);
    if (vsMatch) {
      const qh = normalizeTeamKey(vsMatch[1]);
      const qa = normalizeTeamKey(vsMatch[2]);
      if (qh && qa) {
        return `${qh}::${qa}`;
      }
    }
    const normQuery = cleanedQuery
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    if (normQuery) return `query:${normQuery}`;
  }

  const compKey = normalizeTeamKey(competition);
  return compKey ? `comp:${compKey}` : '';
}

function resolveCatDateKey(dateInput) {
  const raw = String(dateInput || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return formatZambiaDate(`${raw}T12:00:00+02:00`);
  }
  return formatZambiaDate(dateInput || new Date());
}

export function getProviderLookupCache({
  sourceType,
  fixtureKey,
  matchDateCat,
} = {}) {
  const cleanSource = String(sourceType || '').trim();
  const cleanKey = String(fixtureKey || '').trim();
  if (!cleanSource || !cleanKey) return null;
  const dateKey = resolveCatDateKey(matchDateCat);
  const nowMs = Date.now();

  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      const row = adapter.db
        .prepare(
          `SELECT source_type, normalized_fixture_key, match_date_cat, provider, status_tag,
                  payload_json, cached_at_utc, cached_at_cat, expires_at_ms
           FROM provider_lookup_cache
           WHERE source_type = ? AND normalized_fixture_key = ? AND match_date_cat = ?`,
        )
        .get(cleanSource, cleanKey, dateKey);

      if (!row) return null;
      if (Number(row.expires_at_ms || 0) <= nowMs) {
        try {
          adapter.db
            .prepare(
              `DELETE FROM provider_lookup_cache
               WHERE source_type = ? AND normalized_fixture_key = ? AND match_date_cat = ?`,
            )
            .run(cleanSource, cleanKey, dateKey);
        } catch {
          // Non-fatal stale cleanup
        }
        return null;
      }

      const payload = JSON.parse(String(row.payload_json || '{}'));
      return {
        hit: true,
        cacheHit: true,
        sourceType: cleanSource,
        fixtureKey: cleanKey,
        matchDateCat: dateKey,
        provider: String(row.provider || ''),
        statusTag: String(row.status_tag || ''),
        cachedAtUtc: String(row.cached_at_utc || ''),
        cachedAtCat: String(row.cached_at_cat || ''),
        expiresAtMs: Number(row.expires_at_ms || 0),
        payload,
      };
    } catch (err) {
      logger.warn('SQLite lookup cache read warning', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  const list = Array.isArray(adapter.jsonStore.provider_lookup_cache)
    ? adapter.jsonStore.provider_lookup_cache
    : [];
  const idx = list.findIndex(
    (r) =>
      r.source_type === cleanSource &&
      r.normalized_fixture_key === cleanKey &&
      r.match_date_cat === dateKey,
  );
  if (idx < 0) return null;
  const entry = list[idx];
  if (Number(entry.expires_at_ms || 0) <= nowMs) {
    list.splice(idx, 1);
    adapter.flushJson();
    return null;
  }
  try {
    return {
      hit: true,
      cacheHit: true,
      sourceType: cleanSource,
      fixtureKey: cleanKey,
      matchDateCat: dateKey,
      provider: String(entry.provider || ''),
      statusTag: String(entry.status_tag || ''),
      cachedAtUtc: String(entry.cached_at_utc || ''),
      cachedAtCat: String(entry.cached_at_cat || ''),
      expiresAtMs: Number(entry.expires_at_ms || 0),
      payload: JSON.parse(String(entry.payload_json || '{}')),
    };
  } catch {
    return null;
  }
}

export function setProviderLookupCache({
  sourceType,
  fixtureKey,
  matchDateCat,
  provider = '',
  statusTag = '',
  payload,
  ttlMs,
} = {}) {
  const cleanSource = String(sourceType || '').trim();
  const cleanKey = String(fixtureKey || '').trim();
  if (!cleanSource || !cleanKey || !payload || typeof payload !== 'object') return false;
  const dateKey = resolveCatDateKey(matchDateCat);
  const now = new Date();
  const nowMs = now.getTime();
  const ttl = Math.max(1000, Number(ttlMs) || 3 * 60 * 60 * 1000);
  const expiresAtMs = nowMs + ttl;
  const cachedAtUtc = now.toISOString();
  const cachedAtCat = `${dateKey} ${formatZambiaTimeCAT(now)}`;

  let payloadJson = '';
  try {
    payloadJson = JSON.stringify(payload);
  } catch {
    return false;
  }

  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db
        .prepare(
          `INSERT INTO provider_lookup_cache (
            source_type, normalized_fixture_key, match_date_cat, provider, status_tag,
            payload_json, cached_at_utc, cached_at_cat, expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source_type, normalized_fixture_key, match_date_cat) DO UPDATE SET
            provider = excluded.provider,
            status_tag = excluded.status_tag,
            payload_json = excluded.payload_json,
            cached_at_utc = excluded.cached_at_utc,
            cached_at_cat = excluded.cached_at_cat,
            expires_at_ms = excluded.expires_at_ms`,
        )
        .run(
          cleanSource,
          cleanKey,
          dateKey,
          String(provider || ''),
          String(statusTag || ''),
          payloadJson,
          cachedAtUtc,
          cachedAtCat,
          expiresAtMs,
        );
      return true;
    } catch (err) {
      logger.warn('SQLite lookup cache write warning', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  if (!Array.isArray(adapter.jsonStore.provider_lookup_cache)) {
    adapter.jsonStore.provider_lookup_cache = [];
  }
  const list = adapter.jsonStore.provider_lookup_cache;
  const idx = list.findIndex(
    (r) =>
      r.source_type === cleanSource &&
      r.normalized_fixture_key === cleanKey &&
      r.match_date_cat === dateKey,
  );
  const row = {
    source_type: cleanSource,
    normalized_fixture_key: cleanKey,
    match_date_cat: dateKey,
    provider: String(provider || ''),
    status_tag: String(statusTag || ''),
    payload_json: payloadJson,
    cached_at_utc: cachedAtUtc,
    cached_at_cat: cachedAtCat,
    expires_at_ms: expiresAtMs,
  };
  if (idx >= 0) list[idx] = row;
  else list.push(row);
  adapter.flushJson();
  return true;
}

export function clearProviderLookupCache(sourceType = '') {
  adapter.init();
  const cleanSource = String(sourceType || '').trim();
  if (adapter.mode === 'sqlite' && adapter.db) {
    if (cleanSource) {
      adapter.db.prepare(`DELETE FROM provider_lookup_cache WHERE source_type = ?`).run(cleanSource);
    } else {
      adapter.db.exec(`DELETE FROM provider_lookup_cache`);
    }
    return true;
  }
  if (cleanSource) {
    adapter.jsonStore.provider_lookup_cache = (adapter.jsonStore.provider_lookup_cache || []).filter(
      (r) => r.source_type !== cleanSource,
    );
  } else {
    adapter.jsonStore.provider_lookup_cache = [];
  }
  adapter.flushJson();
  return true;
}

export function getProviderLookupCacheStats() {
  adapter.init();
  const nowMs = Date.now();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      const rows = adapter.db
        .prepare(
          `SELECT source_type, COUNT(*) AS active_count
           FROM provider_lookup_cache
           WHERE expires_at_ms > ?
           GROUP BY source_type`,
        )
        .all(nowMs);
      const bySource = {};
      let total = 0;
      for (const r of rows) {
        const cnt = Number(r.active_count || 0);
        bySource[String(r.source_type)] = cnt;
        total += cnt;
      }
      return { totalActive: total, bySource };
    } catch {
      return { totalActive: 0, bySource: {} };
    }
  }
  const active = (adapter.jsonStore.provider_lookup_cache || []).filter(
    (r) => Number(r.expires_at_ms || 0) > nowMs,
  );
  const bySource = {};
  for (const r of active) {
    bySource[r.source_type] = (bySource[r.source_type] || 0) + 1;
  }
  return { totalActive: active.length, bySource };
}

/* -------------------------------------------------------------------------- */
/* Shared In-Memory + SQLite Provider Cooldown Store (`provider_cooldowns`)   */
/* -------------------------------------------------------------------------- */

const PROVIDER_COOLDOWN_MEM = new Map();

function normalizeProviderKey(name) {
  return String(name || '').trim().toLowerCase();
}

function resolveDefaultCooldownMs(httpStatus, reason = '', consecutiveFailures = 1) {
  const lower = String(reason || '').toLowerCase();
  const code = Number(httpStatus || 0);

  if (
    code === 432 ||
    lower.includes('usage limit') ||
    lower.includes('not enough credits') ||
    lower.includes('account is suspended')
  ) {
    return 6 * 60 * 60 * 1000;
  }

  if (
    code === 401 ||
    code === 402 ||
    (code === 403 && !lower.includes('duckduckgo')) ||
    lower.includes('invalid token') ||
    lower.includes('api token is invalid') ||
    lower.includes('quota')
  ) {
    return 20 * 60 * 1000;
  }

  if (lower.includes('resource_exhausted')) {
    return 15 * 60 * 1000;
  }

  if (code === 429 || lower.includes('rate limit') || lower.includes('rate-limit')) {
    const waitMatch = lower.match(/wait\s+(\d+)\s*seconds?/);
    if (waitMatch) {
      const waitSec = Number(waitMatch[1]);
      if (Number.isFinite(waitSec) && waitSec > 0) {
        return Math.min(300000, Math.max(15000, (waitSec + 3) * 1000));
      }
    }
    const mult = Math.min(5, Math.max(1, Number(consecutiveFailures) || 1));
    return mult * 90 * 1000;
  }

  if (code === 403 || code === 202 || lower.includes('captcha') || lower.includes('anti-bot')) {
    return 3 * 60 * 1000;
  }

  if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    Number(consecutiveFailures) >= 2
  ) {
    const mult = Math.min(8, Math.max(1, Number(consecutiveFailures) || 1));
    return mult * 2 * 60 * 1000;
  }

  return 0;
}

export function getProviderCooldownInfo(providerName) {
  const key = normalizeProviderKey(providerName);
  if (!key) return null;
  const nowMs = Date.now();

  const mem = PROVIDER_COOLDOWN_MEM.get(key);
  if (mem) {
    if (mem.cooldownUntilMs > nowMs) {
      return {
        providerName: key,
        coolingDown: true,
        cooldownUntilMs: mem.cooldownUntilMs,
        remainingMs: mem.cooldownUntilMs - nowMs,
        httpStatus: mem.httpStatus ?? null,
        reason: mem.reason || '',
        consecutiveFailures: mem.consecutiveFailures || 0,
        updatedAtCat: mem.updatedAtCat || '',
      };
    }
    PROVIDER_COOLDOWN_MEM.delete(key);
  }

  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      const row = adapter.db
        .prepare(`SELECT * FROM provider_cooldowns WHERE provider_name = ?`)
        .get(key);
      if (!row) return null;
      const until = Number(row.cooldown_until_ms || 0);
      if (until <= nowMs) {
        try {
          adapter.db.prepare(`DELETE FROM provider_cooldowns WHERE provider_name = ?`).run(key);
        } catch {
          // Non-fatal cleanup
        }
        return null;
      }
      const hydrated = {
        providerName: key,
        coolingDown: true,
        cooldownUntilMs: until,
        remainingMs: until - nowMs,
        httpStatus: row.http_status ?? null,
        reason: String(row.reason || ''),
        consecutiveFailures: Number(row.consecutive_failures || 0),
        updatedAtCat: String(row.updated_at_cat || ''),
      };
      PROVIDER_COOLDOWN_MEM.set(key, hydrated);
      return hydrated;
    } catch {
      return null;
    }
  }

  const list = Array.isArray(adapter.jsonStore.provider_cooldowns)
    ? adapter.jsonStore.provider_cooldowns
    : [];
  const row = list.find((r) => r.provider_name === key);
  if (!row || Number(row.cooldown_until_ms || 0) <= nowMs) return null;
  const hydrated = {
    providerName: key,
    coolingDown: true,
    cooldownUntilMs: Number(row.cooldown_until_ms),
    remainingMs: Number(row.cooldown_until_ms) - nowMs,
    httpStatus: row.http_status ?? null,
    reason: String(row.reason || ''),
    consecutiveFailures: Number(row.consecutive_failures || 0),
    updatedAtCat: String(row.updated_at_cat || ''),
  };
  PROVIDER_COOLDOWN_MEM.set(key, hydrated);
  return hydrated;
}

export function isProviderCoolingDown(providerName) {
  const info = getProviderCooldownInfo(providerName);
  return Boolean(info && info.coolingDown && info.cooldownUntilMs > Date.now());
}

export function recordProviderCooldown(
  providerName,
  { httpStatus = null, reason = '', cooldownMs = null } = {},
) {
  const key = normalizeProviderKey(providerName);
  if (!key) return null;

  const existing = PROVIDER_COOLDOWN_MEM.get(key) || getProviderCooldownInfo(key);
  const consecutiveFailures = Number(existing?.consecutiveFailures || 0) + 1;
  const durationMs =
    Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) > 0
      ? Number(cooldownMs)
      : resolveDefaultCooldownMs(httpStatus, reason, consecutiveFailures);

  const now = new Date();
  const nowMs = now.getTime();
  const cooldownUntilMs = durationMs > 0 ? Math.max(nowMs + durationMs, Number(existing?.cooldownUntilMs || 0)) : 0;
  const rawReason = String(reason || '').slice(0, 220);
  const cleanReason =
    Number(httpStatus) === 432 || /usage limit|exceeded/i.test(rawReason)
      ? 'plan usage limit reached; failing over to backup providers'
      : rawReason.replace(/\{.*"error".*\}/i, 'provider limit reached');
  const updatedAtCat = `${formatZambiaDate(now)} ${formatZambiaTimeCAT(now)}`;
  const updatedAtUtc = now.toISOString();

  const normalizedStatus =
    httpStatus !== null &&
    httpStatus !== undefined &&
    httpStatus !== '' &&
    Number.isFinite(Number(httpStatus)) &&
    Number(httpStatus) > 0
      ? Number(httpStatus)
      : null;

  const record = {
    providerName: key,
    coolingDown: cooldownUntilMs > nowMs,
    cooldownUntilMs,
    remainingMs: Math.max(0, cooldownUntilMs - nowMs),
    httpStatus: normalizedStatus,
    reason: cleanReason,
    consecutiveFailures,
    updatedAtCat,
  };

  if (cooldownUntilMs > nowMs) {
    PROVIDER_COOLDOWN_MEM.set(key, record);
    logger.info(
      `Provider cooldown active for "${key}" (${Math.round(record.remainingMs / 1000)}s, status=${record.httpStatus ?? 'N/A'})`,
      cleanReason,
    );
  } else {
    PROVIDER_COOLDOWN_MEM.set(key, { ...record, coolingDown: false, cooldownUntilMs: 0 });
  }

  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db
        .prepare(
          `INSERT INTO provider_cooldowns (
            provider_name, cooldown_until_ms, http_status, reason,
            consecutive_failures, updated_at_cat, updated_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider_name) DO UPDATE SET
            cooldown_until_ms = excluded.cooldown_until_ms,
            http_status = excluded.http_status,
            reason = excluded.reason,
            consecutive_failures = excluded.consecutive_failures,
            updated_at_cat = excluded.updated_at_cat,
            updated_at_utc = excluded.updated_at_utc`,
        )
        .run(
          key,
          cooldownUntilMs,
          record.httpStatus,
          cleanReason,
          consecutiveFailures,
          updatedAtCat,
          updatedAtUtc,
        );
    } catch (err) {
      logger.warn('SQLite provider cooldown write warning', err instanceof Error ? err.message : String(err));
    }
  } else {
    if (!Array.isArray(adapter.jsonStore.provider_cooldowns)) {
      adapter.jsonStore.provider_cooldowns = [];
    }
    const list = adapter.jsonStore.provider_cooldowns;
    const idx = list.findIndex((r) => r.provider_name === key);
    const jsonRow = {
      provider_name: key,
      cooldown_until_ms: cooldownUntilMs,
      http_status: record.httpStatus,
      reason: cleanReason,
      consecutive_failures: consecutiveFailures,
      updated_at_cat: updatedAtCat,
      updated_at_utc: updatedAtUtc,
    };
    if (idx >= 0) list[idx] = jsonRow;
    else list.push(jsonRow);
    adapter.flushJson();
  }

  return record;
}

export function clearProviderCooldown(providerName) {
  const key = normalizeProviderKey(providerName);
  if (!key) return;
  PROVIDER_COOLDOWN_MEM.delete(key);

  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db.prepare(`DELETE FROM provider_cooldowns WHERE provider_name = ?`).run(key);
    } catch {
      // Non-fatal
    }
  } else if (Array.isArray(adapter.jsonStore.provider_cooldowns)) {
    adapter.jsonStore.provider_cooldowns = adapter.jsonStore.provider_cooldowns.filter(
      (r) => r.provider_name !== key,
    );
    adapter.flushJson();
  }
}

export function clearAllProviderCooldowns() {
  PROVIDER_COOLDOWN_MEM.clear();
  adapter.init();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db.exec(`DELETE FROM provider_cooldowns`);
    } catch {
      // Non-fatal
    }
  } else if (Array.isArray(adapter.jsonStore.provider_cooldowns)) {
    adapter.jsonStore.provider_cooldowns = [];
    adapter.flushJson();
  }
}

export function listProviderCooldowns() {
  adapter.init();
  const nowMs = Date.now();
  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      const rows = adapter.db
        .prepare(`SELECT * FROM provider_cooldowns WHERE cooldown_until_ms > ? ORDER BY cooldown_until_ms DESC`)
        .all(nowMs);
      return rows.map((r) => ({
        providerName: r.provider_name,
        coolingDown: true,
        cooldownUntilMs: Number(r.cooldown_until_ms),
        remainingMs: Math.max(0, Number(r.cooldown_until_ms) - nowMs),
        httpStatus: r.http_status ?? null,
        reason: r.reason || '',
        consecutiveFailures: Number(r.consecutive_failures || 0),
        updatedAtCat: r.updated_at_cat || '',
      }));
    } catch {
      return [];
    }
  }
  return (adapter.jsonStore.provider_cooldowns || [])
    .filter((r) => Number(r.cooldown_until_ms || 0) > nowMs)
    .map((r) => ({
      providerName: r.provider_name,
      coolingDown: true,
      cooldownUntilMs: Number(r.cooldown_until_ms),
      remainingMs: Math.max(0, Number(r.cooldown_until_ms) - nowMs),
      httpStatus: r.http_status ?? null,
      reason: r.reason || '',
      consecutiveFailures: Number(r.consecutive_failures || 0),
      updatedAtCat: r.updated_at_cat || '',
    }));
}

/* -------------------------------------------------------------------------- */
/* Team Crests & Real Fixture/Match Lookup Helpers                            */
/* -------------------------------------------------------------------------- */

export function upsertTeamCrest({
  teamId,
  teamName,
  provider = '',
  apiCrestUrl = null,
  cachedAssetPath = null,
  fetchedAt = null,
} = {}) {
  adapter.init();
  const cleanName = String(teamName || '').trim();
  const teamKey = normalizeTeamKey(cleanName);
  const rawId = teamId !== undefined && teamId !== null ? String(teamId).trim() : '';
  const canonicalId = rawId
    ? `${provider ? `${String(provider).toLowerCase().replace(/[^a-z0-9]/g, '')}:` : ''}${rawId}`
    : teamKey
      ? `name:${teamKey}`
      : '';
  if (!canonicalId || !teamKey) return null;

  const resolved = resolveTeamCrest({
    teamId: rawId || teamKey,
    provider,
    apiCrestUrl,
    cachedAssetPath,
  });
  const ts = fetchedAt || new Date().toISOString();

  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      adapter.db
        .prepare(
          `INSERT INTO team_crests (team_id, team_key, team_name, provider, crest_url, data_source, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(team_id) DO UPDATE SET
             team_name = excluded.team_name,
             provider = CASE WHEN excluded.provider != '' THEN excluded.provider ELSE team_crests.provider END,
             crest_url = CASE WHEN excluded.crest_url IS NOT NULL THEN excluded.crest_url ELSE team_crests.crest_url END,
             data_source = CASE WHEN excluded.crest_url IS NOT NULL THEN excluded.data_source ELSE team_crests.data_source END,
             fetched_at = excluded.fetched_at`,
        )
        .run(
          canonicalId,
          teamKey,
          cleanName || teamKey,
          String(provider || '').trim().slice(0, 60),
          resolved.url,
          resolved.source,
          ts,
        );
    } catch (err) {
      logger.warn('SQLite upsertTeamCrest warning', err instanceof Error ? err.message : String(err));
    }
  }

  return {
    team_id: canonicalId,
    team_key: teamKey,
    team_name: cleanName || teamKey,
    provider: String(provider || '').trim(),
    crest_url: resolved.url,
    data_source: resolved.source,
    verified: resolved.verified,
    fetched_at: ts,
  };
}

/**
 * @param {{ teamId?: string | number | null, teamName?: string, provider?: string }} [params]
 */
export function getTeamCrest({ teamId = null, teamName = '', provider = '' } = {}) {
  adapter.init();
  const rawId = teamId !== undefined && teamId !== null ? String(teamId).trim() : '';
  const teamKey = normalizeTeamKey(teamName);
  const provSlug = provider ? String(provider).toLowerCase().replace(/[^a-z0-9]/g, '') : '';

  // Check local cached asset first for immediate zero-latency resolution
  const localCheck = resolveTeamCrest({
    teamId: rawId || teamKey,
    provider,
  });
  if (localCheck.source === 'local_cache') {
    return {
      team_id: rawId || (teamKey ? `name:${teamKey}` : null),
      team_key: teamKey,
      crest_url: localCheck.url,
      data_source: localCheck.source,
      verified: true,
      fetched_at: null,
    };
  }

  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      let row = null;
      if (rawId && provSlug) {
        row = adapter.db
          .prepare(`SELECT * FROM team_crests WHERE team_id = ? LIMIT 1`)
          .get(`${provSlug}:${rawId}`);
      }
      if (!row && rawId) {
        row = adapter.db
          .prepare(`SELECT * FROM team_crests WHERE team_id = ? LIMIT 1`)
          .get(rawId);
      }
      if (!row && teamKey) {
        row = adapter.db
          .prepare(
            `SELECT * FROM team_crests
             WHERE team_key = ? AND crest_url IS NOT NULL
             ORDER BY fetched_at DESC
             LIMIT 1`,
          )
          .get(teamKey);
      }
      if (row) {
        const verified = resolveTeamCrest({
          teamId: rawId || row.team_id,
          provider: row.provider || provider,
          apiCrestUrl: row.crest_url,
        });
        return {
          team_id: row.team_id,
          team_key: row.team_key,
          team_name: row.team_name,
          provider: row.provider,
          crest_url: verified.url,
          data_source: verified.source,
          verified: verified.verified,
          fetched_at: row.fetched_at,
        };
      }
    } catch {
      // Fall through cleanly
    }
  }

  return {
    team_id: rawId || null,
    team_key: teamKey,
    team_name: String(teamName || '').trim(),
    provider: String(provider || '').trim(),
    crest_url: null,
    data_source: 'missing',
    verified: false,
    fetched_at: null,
  };
}

export function getFixturesFromSqlite({ date = '', league = '', team = '', limit = 40 } = {}) {
  adapter.init();
  if (adapter.mode !== 'sqlite' || !adapter.db) return [];
  const cap = Math.min(100, Math.max(1, Number(limit) || 40));
  const conditions = [];
  const params = [];

  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    conditions.push('date = ?');
    params.push(date.trim());
  }
  if (league && league.trim()) {
    conditions.push('LOWER(competition) LIKE ?');
    params.push(`%${league.trim().toLowerCase()}%`);
  }
  if (team && team.trim()) {
    const needle = `%${team.trim().toLowerCase()}%`;
    conditions.push('(LOWER(home_team) LIKE ? OR LOWER(away_team) LIKE ?)');
    params.push(needle, needle);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const sql = `SELECT * FROM live_matches_state ${whereSql} ORDER BY COALESCE(kickoff_utc, date) ASC, last_updated DESC LIMIT ?`;

  try {
    const rows = adapter.db.prepare(sql).all(...params, cap);
    return rows.map((r) => {
      const homeCrestObj = r.home_crest_url
        ? resolveTeamCrest({
            teamId: r.home_team_id,
            provider: r.data_source || r.resolution_provider || '',
            apiCrestUrl: r.home_crest_url,
          })
        : getTeamCrest({
            teamId: r.home_team_id,
            teamName: r.home_team,
            provider: r.data_source || r.resolution_provider || '',
          });
      const awayCrestObj = r.away_crest_url
        ? resolveTeamCrest({
            teamId: r.away_team_id,
            provider: r.data_source || r.resolution_provider || '',
            apiCrestUrl: r.away_crest_url,
          })
        : getTeamCrest({
            teamId: r.away_team_id,
            teamName: r.away_team,
            provider: r.data_source || r.resolution_provider || '',
          });
      const dataSource = r.data_source || r.resolution_provider || 'sqlite';
      const fetchedAt = r.fetched_at || r.last_updated || null;
      return {
        id: r.match_id,
        matchId: r.match_id,
        competition: r.competition,
        country: r.country || '',
        utcDate: r.kickoff_utc || r.date || '',
        status: r.status || 'SCHEDULED',
        elapsed: r.elapsed_minute ?? null,
        homeTeam: r.home_team,
        awayTeam: r.away_team,
        homeTeamId: r.home_team_id || homeCrestObj.team_id || null,
        awayTeamId: r.away_team_id || awayCrestObj.team_id || null,
        homeCrestUrl: homeCrestObj.url || homeCrestObj.crest_url || null,
        awayCrestUrl: awayCrestObj.url || awayCrestObj.crest_url || null,
        crest_url: {
          home: homeCrestObj.url || homeCrestObj.crest_url || null,
          away: awayCrestObj.url || awayCrestObj.crest_url || null,
        },
        score:
          Number.isInteger(r.home_score) && Number.isInteger(r.away_score)
            ? `${r.home_score} - ${r.away_score}`
            : null,
        provider: dataSource,
        data_source: dataSource,
        fetched_at: fetchedAt,
        dataStatus: evaluateDataStatus({
          hasData: true,
          dataSource,
          fetchedAt,
        }),
      };
    });
  } catch (err) {
    logger.warn('SQLite getFixturesFromSqlite warning', err instanceof Error ? err.message : String(err));
    return [];
  }
}

export function getMatchRecordById(matchId) {
  adapter.init();
  const cleanId = String(matchId || '').trim();
  if (!cleanId || cleanId.length > 180) return null;

  if (adapter.mode === 'sqlite' && adapter.db) {
    try {
      const liveRow = adapter.db
        .prepare(`SELECT * FROM live_matches_state WHERE match_id = ? LIMIT 1`)
        .get(cleanId);
      if (liveRow) {
        const hydrated = hydrateLiveMatchRow(liveRow);
        const homeCrest = hydrated.homeCrestUrl
          ? { url: hydrated.homeCrestUrl, source: 'provider_api', verified: true }
          : resolveTeamCrest({
              teamId: hydrated.homeTeamId,
              provider: hydrated.data_source,
              apiCrestUrl: getTeamCrest({
                teamId: hydrated.homeTeamId,
                teamName: hydrated.homeTeam,
                provider: hydrated.data_source,
              }).crest_url,
            });
        const awayCrest = hydrated.awayCrestUrl
          ? { url: hydrated.awayCrestUrl, source: 'provider_api', verified: true }
          : resolveTeamCrest({
              teamId: hydrated.awayTeamId,
              provider: hydrated.data_source,
              apiCrestUrl: getTeamCrest({
                teamId: hydrated.awayTeamId,
                teamName: hydrated.awayTeam,
                provider: hydrated.data_source,
              }).crest_url,
            });
        return {
          ...hydrated,
          homeCrestUrl: homeCrest.url,
          awayCrestUrl: awayCrest.url,
          crest_url: { home: homeCrest.url, away: awayCrest.url },
          dataStatus: evaluateDataStatus({
            hasData: true,
            dataSource: hydrated.data_source,
            fetchedAt: hydrated.fetched_at,
          }),
        };
      }

      const histRow = adapter.db
        .prepare(`SELECT * FROM match_history WHERE match_id = ? LIMIT 1`)
        .get(cleanId);
      if (histRow) {
        const dataSource = histRow.data_source || histRow.verification_source || 'match_history';
        const fetchedAt = histRow.fetched_at || histRow.updated_at || null;
        const homeCrest = getTeamCrest({
          teamId: histRow.home_team_id,
          teamName: histRow.home_team,
          provider: dataSource,
        });
        const awayCrest = getTeamCrest({
          teamId: histRow.away_team_id,
          teamName: histRow.away_team,
          provider: dataSource,
        });
        return {
          matchId: histRow.match_id,
          date: histRow.date,
          competition: histRow.competition,
          homeTeam: histRow.home_team,
          awayTeam: histRow.away_team,
          homeTeamId: histRow.home_team_id || homeCrest.team_id || null,
          awayTeamId: histRow.away_team_id || awayCrest.team_id || null,
          homeCrestUrl: histRow.home_crest_url || homeCrest.crest_url || null,
          awayCrestUrl: histRow.away_crest_url || awayCrest.crest_url || null,
          crest_url: {
            home: histRow.home_crest_url || homeCrest.crest_url || null,
            away: histRow.away_crest_url || awayCrest.crest_url || null,
          },
          status: histRow.final_status || (Number.isInteger(histRow.home_score) ? 'FT' : 'SCHEDULED'),
          isLive: false,
          isFinished: Number.isInteger(histRow.home_score) && Number.isInteger(histRow.away_score),
          score: {
            home: histRow.home_score ?? null,
            away: histRow.away_score ?? null,
            halftime: histRow.ht_score || null,
          },
          stats: {
            possession: { home: histRow.possession_home ?? null, away: histRow.possession_away ?? null },
            shots: { home: histRow.shots_home ?? null, away: histRow.shots_away ?? null },
            shotsOnTarget: {
              home: histRow.shots_on_target_home ?? null,
              away: histRow.shots_on_target_away ?? null,
            },
            corners: { home: histRow.corners_home ?? null, away: histRow.corners_away ?? null },
            cards: { home: histRow.cards_home ?? null, away: histRow.cards_away ?? null },
            xg: { home: histRow.xg_home ?? null, away: histRow.xg_away ?? null },
          },
          events: safeJsonParse(histRow.events_json, []),
          data_source: dataSource,
          fetched_at: fetchedAt,
          dataStatus: evaluateDataStatus({
            hasData: true,
            dataSource,
            fetchedAt,
            maxAgeMs: 365 * 24 * 60 * 60 * 1000,
          }),
          lastUpdated: histRow.updated_at || null,
        };
      }
    } catch (err) {
      logger.warn('SQLite getMatchRecordById warning', err instanceof Error ? err.message : String(err));
    }
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Team-Prop Odds Snapshots & Real Historical Baselines                       */
/* -------------------------------------------------------------------------- */

function toLineKey(lineValue) {
  if (lineValue === null || lineValue === undefined || lineValue === '') return 'null';
  const num = Number(lineValue);
  return Number.isFinite(num) ? String(Number(num.toFixed(2))) : 'null';
}

/**
 * Idempotently stores normalized `market_odds_snapshots` rows in SQLite.
 */
export function upsertMarketOddsSnapshots(snapshots = []) {
  adapter.init();
  if (!Array.isArray(snapshots) || snapshots.length === 0) return { saved: 0 };
  const nowIso = new Date().toISOString();
  const fallbackCat = `${formatZambiaDate(new Date())} ${formatZambiaTimeCAT(new Date())}`;

  if (adapter.mode === 'sqlite' && adapter.db) {
    const stmt = adapter.db.prepare(`
      INSERT INTO market_odds_snapshots (
        fixture_id, market_key, market_group, line_value, line_key,
        over_odds, under_odds, is_locked, provider_source, fetched_at_cat,
        provenance, raw_payload_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(fixture_id, market_key, line_key) DO UPDATE SET
        market_group = excluded.market_group,
        line_value = excluded.line_value,
        over_odds = excluded.over_odds,
        under_odds = excluded.under_odds,
        is_locked = excluded.is_locked,
        provider_source = excluded.provider_source,
        fetched_at_cat = excluded.fetched_at_cat,
        provenance = excluded.provenance,
        raw_payload_json = excluded.raw_payload_json,
        updated_at = excluded.updated_at
    `);
    let saved = 0;
    try {
      for (const s of snapshots) {
        if (!s || typeof s !== 'object') continue;
        const fixtureId = String(s.fixture_id || '').trim();
        const marketKey = String(s.market_key || '').trim().toLowerCase();
        if (!fixtureId || !marketKey) continue;
        const lineValue =
          s.line_value === null || s.line_value === undefined || !Number.isFinite(Number(s.line_value))
            ? null
            : Number(Number(s.line_value).toFixed(2));
        const lineKey = s.line_key || toLineKey(lineValue);
        const overOdds =
          s.over_odds === null || s.over_odds === undefined || !Number.isFinite(Number(s.over_odds))
            ? null
            : Number(Number(s.over_odds).toFixed(3));
        const underOdds =
          s.under_odds === null || s.under_odds === undefined || !Number.isFinite(Number(s.under_odds))
            ? null
            : Number(Number(s.under_odds).toFixed(3));
        const isLocked = s.is_locked ? 1 : 0;
        stmt.run(
          fixtureId,
          marketKey,
          String(s.market_group || 'TEAMS_PROPS').trim().toUpperCase(),
          lineValue,
          lineKey,
          overOdds,
          underOdds,
          isLocked,
          String(s.provider_source || 'unavailable').trim(),
          String(s.fetched_at_cat || fallbackCat).trim(),
          String(s.provenance || 'no_live_feed_line').trim(),
          typeof s.raw_payload_json === 'string' ? s.raw_payload_json.slice(0, 1200) : null,
          String(s.updated_at || nowIso),
        );
        saved += 1;
      }
      return { saved };
    } catch (err) {
      logger.warn('SQLite upsertMarketOddsSnapshots warning', err instanceof Error ? err.message : String(err));
      return { saved, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // JSON fallback
  let saved = 0;
  for (const s of snapshots) {
    if (!s || !s.fixture_id || !s.market_key) continue;
    const lineValue =
      s.line_value === null || s.line_value === undefined || !Number.isFinite(Number(s.line_value))
        ? null
        : Number(Number(s.line_value).toFixed(2));
    const lineKey = s.line_key || toLineKey(lineValue);
    const idx = adapter.jsonStore.market_odds_snapshots.findIndex(
      (r) =>
        r.fixture_id === s.fixture_id &&
        r.market_key === s.market_key &&
        r.line_key === lineKey,
    );
    const row = {
      fixture_id: String(s.fixture_id),
      market_key: String(s.market_key).toLowerCase(),
      market_group: String(s.market_group || 'TEAMS_PROPS').toUpperCase(),
      line_value: lineValue,
      line_key: lineKey,
      over_odds: Number.isFinite(Number(s.over_odds)) ? Number(Number(s.over_odds).toFixed(3)) : null,
      under_odds: Number.isFinite(Number(s.under_odds)) ? Number(Number(s.under_odds).toFixed(3)) : null,
      is_locked: Boolean(s.is_locked),
      provider_source: String(s.provider_source || 'unavailable'),
      fetched_at_cat: String(s.fetched_at_cat || fallbackCat),
      provenance: String(s.provenance || 'no_live_feed_line'),
      updated_at: nowIso,
    };
    if (idx >= 0) adapter.jsonStore.market_odds_snapshots[idx] = row;
    else adapter.jsonStore.market_odds_snapshots.push(row);
    saved += 1;
  }
  return { saved };
}

/**
 * Fetches persisted `market_odds_snapshots` for a fixture (optionally filtered
 * by `group` and/or `marketKey`).
 */
export function getMarketOddsSnapshots({ fixtureId = '', group = 'TEAMS_PROPS', marketKey = '' } = {}) {
  adapter.init();
  const cleanFixtureId = String(fixtureId || '').trim();
  if (!cleanFixtureId) return [];
  const cleanGroup = String(group || '').trim().toUpperCase();
  const cleanKey = String(marketKey || '').trim().toLowerCase();

  if (adapter.mode === 'sqlite' && adapter.db) {
    const conds = ['fixture_id = ?'];
    const params = [cleanFixtureId];
    if (cleanGroup && cleanGroup !== 'ALL') {
      conds.push('market_group = ?');
      params.push(cleanGroup);
    }
    if (cleanKey) {
      conds.push('market_key = ?');
      params.push(cleanKey);
    }
    try {
      const rows = adapter.db
        .prepare(
          `SELECT fixture_id, market_key, market_group, line_value, line_key,
                  over_odds, under_odds, is_locked, provider_source, fetched_at_cat,
                  provenance, updated_at
           FROM market_odds_snapshots
           WHERE ${conds.join(' AND ')}
           ORDER BY market_key ASC, COALESCE(line_value, 999999) ASC`,
        )
        .all(...params);
      return rows.map((r) => ({
        ...r,
        is_locked: Boolean(r.is_locked),
      }));
    } catch (err) {
      logger.warn('SQLite getMarketOddsSnapshots warning', err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  return (adapter.jsonStore.market_odds_snapshots || []).filter((r) => {
    if (r.fixture_id !== cleanFixtureId) return false;
    if (cleanGroup && cleanGroup !== 'ALL' && r.market_group !== cleanGroup) return false;
    if (cleanKey && r.market_key !== cleanKey) return false;
    return true;
  });
}

function aggregateSingleTeamPropBaselines(teamName, limit = 25) {
  const emptySide = {
    per90: {
      shots: null,
      shots_on_target: null,
      fouls: null,
      tackles: null,
      offsides: null,
      goal_kicks: null,
      throw_ins: null,
      woodwork: null,
      posts_crossbars: null,
      assists: null,
    },
    firstHalf: {
      shots: null,
      shots_on_target: null,
      fouls: null,
      tackles: null,
      offsides: null,
      goal_kicks: null,
      throw_ins: null,
      woodwork: null,
      posts_crossbars: null,
      assists: null,
    },
    sampleCounts: {},
    matchesAnalyzed: 0,
  };

  if (adapter.mode !== 'sqlite' || !adapter.db || !teamName) return emptySide;
  const display = resolveCanonicalTeamDisplayName(teamName) || String(teamName).trim();
  const teamKey = normalizeTeamKey(display);
  const candidates = new Set([String(teamName).trim(), display]);
  if (teamKey) {
    const dir = adapter.ensureTeamDirectory();
    const rawSet = dir?.byTeamKey?.get(teamKey);
    if (rawSet) {
      for (const r of rawSet) candidates.add(r);
    }
  }
  const names = [...candidates].filter(Boolean).slice(0, 12);
  if (names.length === 0) return emptySide;
  const placeholders = names.map(() => '?').join(', ');

  const buckets = {
    shots: [],
    shots_on_target: [],
    fouls: [],
    offsides: [],
  };
  let matchesAnalyzed = 0;

  try {
    // 1. Read verified team stat logs from `historical_match_stats`
    const statRows = adapter.db
      .prepare(
        `SELECT shots_total, shots_on_target, fouls, offsides
         FROM historical_match_stats
         WHERE team_name IN (${placeholders})
         LIMIT ?`,
      )
      .all(...names, Math.max(10, Math.min(80, Number(limit) || 25)));

    for (const r of statRows) {
      if (Number.isFinite(r.shots_total)) buckets.shots.push(Number(r.shots_total));
      if (Number.isFinite(r.shots_on_target)) buckets.shots_on_target.push(Number(r.shots_on_target));
      if (Number.isFinite(r.fouls)) buckets.fouls.push(Number(r.fouls));
      if (Number.isFinite(r.offsides)) buckets.offsides.push(Number(r.offsides));
    }
    matchesAnalyzed = statRows.length;

    // 2. Supplement shots & SOT from `match_history` when granular rows are sparse
    if (buckets.shots.length < 6 || buckets.shots_on_target.length < 6) {
      const histRows = adapter.db
        .prepare(
          `SELECT home_team, away_team, shots_home, shots_away, shots_on_target_home, shots_on_target_away
           FROM match_history
           WHERE (home_team IN (${placeholders}) OR away_team IN (${placeholders}))
             AND (shots_home IS NOT NULL OR shots_on_target_home IS NOT NULL)
           ORDER BY date DESC
           LIMIT ?`,
        )
        .all(...names, ...names, Math.max(10, Math.min(60, Number(limit) || 25)));
      const lowerSet = new Set(names.map((n) => n.toLowerCase()));
      for (const r of histRows) {
        const isHome = lowerSet.has(String(r.home_team || '').toLowerCase());
        const sVal = isHome ? r.shots_home : r.shots_away;
        const sotVal = isHome ? r.shots_on_target_home : r.shots_on_target_away;
        if (buckets.shots.length < 30 && Number.isFinite(sVal)) buckets.shots.push(Number(sVal));
        if (buckets.shots_on_target.length < 30 && Number.isFinite(sotVal)) buckets.shots_on_target.push(Number(sotVal));
      }
      matchesAnalyzed = Math.max(matchesAnalyzed, histRows.length);
    }
  } catch (err) {
    logger.warn('SQLite aggregateSingleTeamPropBaselines warning', err instanceof Error ? err.message : String(err));
  }

  const avg = (arr) =>
    arr.length > 0 ? Number((arr.reduce((sum, v) => sum + v, 0) / arr.length).toFixed(2)) : null;

  return {
    per90: {
      shots: avg(buckets.shots),
      shots_on_target: avg(buckets.shots_on_target),
      fouls: avg(buckets.fouls),
      tackles: null,
      offsides: avg(buckets.offsides),
      goal_kicks: null,
      throw_ins: null,
      woodwork: null,
      posts_crossbars: null,
      assists: null,
    },
    firstHalf: {
      ...emptySide.firstHalf,
    },
    sampleCounts: {
      shots: buckets.shots.length,
      shots_on_target: buckets.shots_on_target.length,
      fouls: buckets.fouls.length,
      offsides: buckets.offsides.length,
      tackles: 0,
      goal_kicks: 0,
      throw_ins: 0,
      woodwork: 0,
      posts_crossbars: 0,
      assists: 0,
    },
    matchesAnalyzed,
  };
}

/**
 * Computes real SQLite historical per-90 team-prop baselines for Home & Away.
 * Metrics absent from SQLite remain strictly `null` (zero fabricated stats).
 */
export function getTeamPropHistoricalBaselines({ homeTeam = '', awayTeam = '', limit = 25 } = {}) {
  adapter.init();
  const home = aggregateSingleTeamPropBaselines(homeTeam, limit);
  const away = aggregateSingleTeamPropBaselines(awayTeam, limit);
  return {
    home,
    away,
    team: {
      per90: {
        shots: null,
        shots_on_target: null,
        fouls: null,
        tackles: null,
        offsides: null,
        goal_kicks: null,
        throw_ins: null,
        woodwork: null,
        posts_crossbars: null,
        assists: null,
      },
      firstHalf: {
        shots: null,
        shots_on_target: null,
        fouls: null,
        tackles: null,
        offsides: null,
        goal_kicks: null,
        throw_ins: null,
        woodwork: null,
        posts_crossbars: null,
        assists: null,
      },
      sampleCounts: { assists: 0 },
      matchesAnalyzed: Math.min(home.matchesAnalyzed, away.matchesAnalyzed),
    },
    source: 'sqlite_history',
    generatedAtCat: `${formatZambiaDate(new Date())} ${formatZambiaTimeCAT(new Date())}`,
  };
}

/**
 * Computes real SQLite historical goals & corners per-match averages for Home & Away.
 * Values absent from `match_history` remain strictly `null` (zero fabricated defaults).
 */
export function getMatchGoalsAndCornersBaselines({ homeTeam = '', awayTeam = '', limit = 25 } = {}) {
  adapter.init();
  const safeLimit = Math.max(5, Math.min(60, Number(limit) || 25));

  const querySingleTeam = (teamName) => {
    const empty = {
      goalsAvg: null,
      goalsSamples: 0,
      cornersAvg: null,
      cornersSamples: 0,
    };
    if (adapter.mode !== 'sqlite' || !adapter.db || !teamName) return empty;
    const display = resolveCanonicalTeamDisplayName(teamName) || String(teamName).trim();
    const teamKey = normalizeTeamKey(display);
    const candidates = new Set([String(teamName).trim(), display]);
    if (teamKey) {
      const dir = adapter.ensureTeamDirectory();
      const rawSet = dir?.byTeamKey?.get(teamKey);
      if (rawSet) {
        for (const r of rawSet) candidates.add(r);
      }
    }
    const names = [...candidates].filter(Boolean).slice(0, 12);
    if (names.length === 0) return empty;
    const placeholders = names.map(() => '?').join(', ');
    const lowerSet = new Set(names.map((n) => n.toLowerCase()));

    const goals = [];
    const corners = [];
    try {
      const rows = adapter.db
        .prepare(
          `SELECT home_team, away_team, home_score, away_score, corners_home, corners_away
           FROM match_history
           WHERE (home_team IN (${placeholders}) OR away_team IN (${placeholders}))
             AND (home_score IS NOT NULL AND away_score IS NOT NULL)
           ORDER BY date DESC
           LIMIT ?`,
        )
        .all(...names, ...names, safeLimit);

      for (const r of rows) {
        const isHome = lowerSet.has(String(r.home_team || '').toLowerCase());
        const gVal = isHome ? r.home_score : r.away_score;
        const cVal = isHome ? r.corners_home : r.corners_away;
        if (Number.isFinite(Number(gVal)) && gVal !== null) goals.push(Number(gVal));
        if (Number.isFinite(Number(cVal)) && cVal !== null) corners.push(Number(cVal));
      }
    } catch (err) {
      logger.warn(
        'SQLite getMatchGoalsAndCornersBaselines warning',
        err instanceof Error ? err.message : String(err),
      );
    }

    const avg = (arr) =>
      arr.length > 0 ? Number((arr.reduce((sum, v) => sum + v, 0) / arr.length).toFixed(2)) : null;

    return {
      goalsAvg: avg(goals),
      goalsSamples: goals.length,
      cornersAvg: avg(corners),
      cornersSamples: corners.length,
    };
  };

  const home = querySingleTeam(homeTeam);
  const away = querySingleTeam(awayTeam);

  return {
    homeGoalsAvg: home.goalsAvg,
    homeGoalsSamples: home.goalsSamples,
    awayGoalsAvg: away.goalsAvg,
    awayGoalsSamples: away.goalsSamples,
    homeCornersAvg: home.cornersAvg,
    homeCornersSamples: home.cornersSamples,
    awayCornersAvg: away.cornersAvg,
    awayCornersSamples: away.cornersSamples,
    source: 'sqlite_history',
  };
}
