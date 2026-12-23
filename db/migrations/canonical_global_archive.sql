-- ============================================================================
-- Apex 90 Canonical Global Football Archive — Partitioned PostgreSQL DDL
-- ============================================================================
-- Purpose:
--   Production RANGE-partitioned schema (yearly UTC TIMESTAMPTZ partitions)
--   for storing multi-decade worldwide matches, events, and team statistics.
--
-- Note on Drizzle Kit:
--   Drizzle ORM (`src/db/schema.ts`) manages the non-partitioned operational
--   tables via `drizzle-kit push`. Run this migration directly against a
--   dedicated PostgreSQL 15+ instance when scaling beyond ~5M+ match rows.
--   All timestamps are strictly UTC `TIMESTAMPTZ`.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Helper: Create yearly UTC range partition idempotently
CREATE OR REPLACE FUNCTION ensure_archive_year_partition(
  parent_table TEXT,
  target_year INTEGER
) RETURNS VOID AS $$
DECLARE
  partition_name TEXT := format('%I_%s', parent_table, target_year);
  start_ts TIMESTAMPTZ := make_timestamptz(target_year, 1, 1, 0, 0, 0, 'UTC');
  end_ts TIMESTAMPTZ := make_timestamptz(target_year + 1, 1, 1, 0, 0, 0, 'UTC');
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L);',
    partition_name,
    parent_table,
    start_ts,
    end_ts
  );
END;
$$ LANGUAGE plpgsql;

-- 2. Reference tables (confederations, countries, competitions, seasons, venues, teams, players)
CREATE TABLE IF NOT EXISTS confederations (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  region TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO confederations (code, name, region) VALUES
  ('UEFA',     'Union of European Football Associations', 'Europe'),
  ('CONMEBOL', 'South American Football Confederation',   'South America'),
  ('CONCACAF', 'Confederation of North, Central America and Caribbean Association Football', 'North & Central America'),
  ('CAF',      'Confederation of African Football',       'Africa'),
  ('AFC',      'Asian Football Confederation',            'Asia'),
  ('OFC',      'Oceania Football Confederation',          'Oceania'),
  ('FIFA',     'Fédération Internationale de Football Association', 'Global')
ON CONFLICT (code) DO NOTHING;

-- 3. Partitioned Matches Table (by kickoff_utc YEAR)
CREATE TABLE IF NOT EXISTS archive_matches_p (
  match_id           TEXT NOT NULL,
  competition_id     TEXT NOT NULL,
  season_id          TEXT NOT NULL,
  kickoff_utc        TIMESTAMPTZ NOT NULL,
  status             TEXT NOT NULL DEFAULT 'SCHEDULED',
  round              TEXT NOT NULL DEFAULT '',
  matchday           INTEGER,
  home_team_id       TEXT NOT NULL,
  away_team_id       TEXT NOT NULL,
  venue_id           TEXT,
  referee            TEXT NOT NULL DEFAULT '',
  attendance         INTEGER,
  home_goals         INTEGER,
  away_goals         INTEGER,
  ht_home_goals      INTEGER,
  ht_away_goals      INTEGER,
  et_home_goals      INTEGER,
  et_away_goals      INTEGER,
  pen_home_goals     INTEGER,
  pen_away_goals     INTEGER,
  winner_side        TEXT,
  is_neutral_venue   BOOLEAN NOT NULL DEFAULT FALSE,
  primary_provider   TEXT NOT NULL,
  stats_completeness INTEGER NOT NULL DEFAULT 0,
  data_hash          TEXT NOT NULL DEFAULT '',
  last_synced_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, kickoff_utc)
) PARTITION BY RANGE (kickoff_utc);

-- Default partition for historical anomalies / pre-1900 archive records
CREATE TABLE IF NOT EXISTS archive_matches_p_default
  PARTITION OF archive_matches_p DEFAULT;

CREATE INDEX IF NOT EXISTS idx_amp_home_kickoff ON archive_matches_p (home_team_id, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amp_away_kickoff ON archive_matches_p (away_team_id, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amp_comp_season  ON archive_matches_p (competition_id, season_id, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amp_status       ON archive_matches_p (status, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amp_h2h_pair     ON archive_matches_p (LEAST(home_team_id, away_team_id), GREATEST(home_team_id, away_team_id), kickoff_utc DESC);

-- 4. Partitioned Match Events Table (by kickoff_utc YEAR)
CREATE TABLE IF NOT EXISTS archive_match_events_p (
  event_id           TEXT NOT NULL,
  match_id           TEXT NOT NULL,
  kickoff_utc        TIMESTAMPTZ NOT NULL,
  team_id            TEXT,
  player_id          TEXT,
  assist_player_id   TEXT,
  minute             INTEGER NOT NULL DEFAULT 0,
  extra_minute       INTEGER NOT NULL DEFAULT 0,
  period             TEXT NOT NULL DEFAULT '1H',
  event_type         TEXT NOT NULL,
  detail             TEXT NOT NULL DEFAULT '',
  score_snapshot     TEXT NOT NULL DEFAULT '',
  provider           TEXT NOT NULL,
  provider_event_key TEXT NOT NULL,
  raw_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, kickoff_utc),
  UNIQUE (match_id, provider, provider_event_key, kickoff_utc)
) PARTITION BY RANGE (kickoff_utc);

CREATE TABLE IF NOT EXISTS archive_match_events_p_default
  PARTITION OF archive_match_events_p DEFAULT;

CREATE INDEX IF NOT EXISTS idx_amep_match_min ON archive_match_events_p (match_id, minute, extra_minute);
CREATE INDEX IF NOT EXISTS idx_amep_player    ON archive_match_events_p (player_id, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amep_raw_gin   ON archive_match_events_p USING GIN (raw_json);

-- 5. Partitioned Match Stats Table (by kickoff_utc YEAR)
CREATE TABLE IF NOT EXISTS archive_match_stats_p (
  stat_id         TEXT NOT NULL,
  match_id        TEXT NOT NULL,
  kickoff_utc     TIMESTAMPTZ NOT NULL,
  team_id         TEXT NOT NULL,
  side            TEXT NOT NULL,
  period          TEXT NOT NULL DEFAULT 'FT',
  shots_total     INTEGER,
  shots_on_target INTEGER,
  xg              DOUBLE PRECISION,
  possession_pct  DOUBLE PRECISION,
  corners         INTEGER,
  offsides        INTEGER,
  fouls           INTEGER,
  tackles         INTEGER,
  yellow_cards    INTEGER,
  red_cards       INTEGER,
  goal_kicks      INTEGER,
  throw_ins       INTEGER,
  woodwork        INTEGER,
  assists         INTEGER,
  passes_total    INTEGER,
  passes_accurate INTEGER,
  saves           INTEGER,
  extra_metrics   JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider        TEXT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (stat_id, kickoff_utc),
  UNIQUE (match_id, team_id, period, provider, kickoff_utc)
) PARTITION BY RANGE (kickoff_utc);

CREATE TABLE IF NOT EXISTS archive_match_stats_p_default
  PARTITION OF archive_match_stats_p DEFAULT;

CREATE INDEX IF NOT EXISTS idx_amsp_team_kickoff ON archive_match_stats_p (team_id, kickoff_utc DESC);
CREATE INDEX IF NOT EXISTS idx_amsp_extra_gin    ON archive_match_stats_p USING GIN (extra_metrics);

-- Pre-create yearly partitions from 1990 through 2030 (adjust start year back to 1872 for full archival load)
DO $$
DECLARE
  yr INTEGER;
BEGIN
  FOR yr IN 1990..2030 LOOP
    PERFORM ensure_archive_year_partition('archive_matches_p', yr);
    PERFORM ensure_archive_year_partition('archive_match_events_p', yr);
    PERFORM ensure_archive_year_partition('archive_match_stats_p', yr);
  END LOOP;
END $$;

-- 6. Trigram search index helper for fast fuzzy team/competition resolution
CREATE INDEX IF NOT EXISTS idx_archive_teams_name_trgm
  ON archive_teams USING GIN (canonical_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_competitions_name_trgm
  ON competitions USING GIN (canonical_name gin_trgm_ops);
