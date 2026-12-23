import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  vector,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const savedPredictions = pgTable('saved_predictions', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  matchTitle: text('match_title').notNull(),
  competition: text('competition').notNull(),
  kickoff: text('kickoff').notNull(),
  riskLevel: text('risk_level').notNull(),
  bestPick: text('best_pick').notNull(),
  confidence: text('confidence').notNull(),
  notes: text('notes').notNull().default(''),
  cardPayloadJson: text('card_payload_json').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const teams = pgTable('teams', {
  teamId: text('team_id').primaryKey(),
  canonicalName: text('canonical_name').notNull(),
  shortName: text('short_name').notNull(),
  aliasesJson: text('aliases_json').notNull().default('[]'),
  league: text('league').notNull().default('Unknown'),
  currentElo: doublePrecision('current_elo').notNull().default(1500),
  attackRating: doublePrecision('attack_rating').notNull().default(1.35),
  defenseRating: doublePrecision('defense_rating').notNull().default(1.15),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const matches = pgTable('matches', {
  matchId: text('match_id').primaryKey(),
  competition: text('competition').notNull(),
  season: text('season').notNull(),
  kickoffUtc: timestamp('kickoff_utc', { withTimezone: true }).notNull(),
  status: text('status').notNull().default('SCHEDULED'),
  homeTeamId: text('home_team_id').notNull(),
  awayTeamId: text('away_team_id').notNull(),
  homeName: text('home_name').notNull(),
  awayName: text('away_name').notNull(),
  homeGoals: integer('home_goals'),
  awayGoals: integer('away_goals'),
  htHomeGoals: integer('ht_home_goals'),
  htAwayGoals: integer('ht_away_goals'),
  statsJson: text('stats_json').notNull().default('{}'),
  rawPayloadJson: text('raw_payload_json').notNull().default('{}'),
  statsCompleteness: integer('stats_completeness').notNull().default(0),
  sourceProvider: text('source_provider').notNull().default('web'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const syncState = pgTable('sync_state', {
  syncKey: text('sync_key').primaryKey(),
  source: text('source').notNull(),
  competition: text('competition').notNull(),
  season: text('season').notNull(),
  lastCursor: text('last_cursor').notNull().default(''),
  lastSyncedUtc: timestamp('last_synced_utc', { withTimezone: true }),
  completed: boolean('completed').notNull().default(false),
  backoffUntilUtc: timestamp('backoff_until_utc', { withTimezone: true }),
  consecutiveErrors: integer('consecutive_errors').notNull().default(0),
  lastError: text('last_error').notNull().default(''),
  recordsUpserted: integer('records_upserted').notNull().default(0),
});

export const predictionsLedger = pgTable('predictions_ledger', {
  id: serial('id').primaryKey(),
  matchId: text('match_id').notNull(),
  competition: text('competition').notNull(),
  homeTeamId: text('home_team_id').notNull(),
  awayTeamId: text('away_team_id').notNull(),
  homeName: text('home_name').notNull(),
  awayName: text('away_name').notNull(),
  kickoffUtc: timestamp('kickoff_utc', { withTimezone: true }).notNull(),
  decision: text('decision').notNull(),
  selectedMarket: text('selected_market').notNull(),
  selectedSelection: text('selected_selection').notNull(),
  skipReason: text('skip_reason').notNull().default(''),
  confidence: doublePrecision('confidence').notNull().default(0),
  probHome: doublePrecision('prob_home').notNull().default(33.3),
  probDraw: doublePrecision('prob_draw').notNull().default(33.4),
  probAway: doublePrecision('prob_away').notNull().default(33.3),
  probBttsYes: doublePrecision('prob_btts_yes').notNull().default(50),
  probOver25: doublePrecision('prob_over_25').notNull().default(50),
  eloDiff: doublePrecision('elo_diff').notNull().default(0),
  expectedGoalsHome: doublePrecision('expected_goals_home').notNull().default(1.3),
  expectedGoalsAway: doublePrecision('expected_goals_away').notNull().default(1.1),
  statsCompleteness: integer('stats_completeness').notNull().default(0),
  featuresJson: text('features_json').notNull().default('{}'),
  explanation: text('explanation').notNull().default(''),
  evidenceJson: text('evidence_json').notNull().default('{}'),
  actualOutcome: text('actual_outcome'),
  wasCorrect: boolean('was_correct'),
  brierScore: doublePrecision('brier_score'),
  avoidedLoss: boolean('avoided_loss'),
  gradedAt: timestamp('graded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
});

export const researchMemory = pgTable('research_memory', {
  cacheKey: text('cache_key').primaryKey(),
  queryText: text('query_text').notNull(),
  searchPreset: text('search_preset').notNull().default('all'),
  timeRange: text('time_range').notNull().default('anytime'),
  includeDomains: text('include_domains').notNull().default(''),
  excludeDomains: text('exclude_domains').notNull().default(''),
  provider: text('provider').notNull().default('web'),
  sourcesJson: text('sources_json').notNull().default('[]'),
  extractedFactsJson: text('extracted_facts_json').notNull().default('[]'),
  decisionState: text('decision_state').notNull().default('MODERATE / LEAN'),
  confidenceScore: integer('confidence_score').notNull().default(50),
  missingEvidence: text('missing_evidence').notNull().default(''),
  answerSummary: text('answer_summary').notNull().default(''),
  actualOutcome: text('actual_outcome'),
  wasAccurate: boolean('was_accurate'),
  hitCount: integer('hit_count').notNull().default(1),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  gradedAt: timestamp('graded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow(),
});

export const usersRelations = relations(users, ({ many }) => ({
  savedPredictions: many(savedPredictions),
}));

export const savedPredictionsRelations = relations(savedPredictions, ({ one }) => ({
  author: one(users, {
    fields: [savedPredictions.userId],
    references: [users.id],
  }),
}));

// ============================================================================
// Canonical Global Football Match Archive & Ingestion System (Apex 90)
// All temporal columns use UTC TIMESTAMPTZ. Native RANGE partitioning DDL
// for multi-decade scale lives in /db/migrations/canonical_global_archive.sql.
// ============================================================================

export const confederations = pgTable('confederations', {
  code: text('code').primaryKey(), // AFC | CAF | CONCACAF | CONMEBOL | OFC | UEFA | FIFA
  name: text('name').notNull(),
  region: text('region').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const countries = pgTable('countries', {
  isoCode: text('iso_code').primaryKey(), // ISO-3166-1 alpha-3 or FIFA/sub-nation code (e.g. ENG, SCO, WAL, NIR)
  name: text('name').notNull(),
  fifaCode: text('fifa_code').notNull().default(''),
  confederationCode: text('confederation_code')
    .references(() => confederations.code, { onDelete: 'restrict' })
    .notNull(),
  isTerritory: boolean('is_territory').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_countries_confederation').on(t.confederationCode),
]);

export const competitions = pgTable('competitions', {
  competitionId: text('competition_id').primaryKey(),
  canonicalName: text('canonical_name').notNull(),
  shortName: text('short_name').notNull().default(''),
  countryCode: text('country_code').references(() => countries.isoCode, { onDelete: 'set null' }),
  confederationCode: text('confederation_code').references(() => confederations.code, { onDelete: 'set null' }),
  // top_division | lower_tier | cup | youth | reserve | international | friendly | womens | other
  category: text('category').notNull().default('other'),
  tier: integer('tier'),
  gender: text('gender').notNull().default('men'), // men | women | mixed
  isYouth: boolean('is_youth').notNull().default(false),
  isReserve: boolean('is_reserve').notNull().default(false),
  isInternational: boolean('is_international').notNull().default(false),
  logoUrl: text('logo_url').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_competitions_country_cat').on(t.countryCode, t.category),
  index('idx_competitions_confed').on(t.confederationCode),
]);

export const seasons = pgTable('seasons', {
  seasonId: text('season_id').primaryKey(), // e.g. comp:eng-pl:2025-26
  competitionId: text('competition_id')
    .references(() => competitions.competitionId, { onDelete: 'cascade' })
    .notNull(),
  label: text('label').notNull(), // e.g. 2025-26 or 2026
  startDate: date('start_date'),
  endDate: date('end_date'),
  isCurrent: boolean('is_current').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('uq_seasons_comp_label').on(t.competitionId, t.label),
  index('idx_seasons_current').on(t.isCurrent),
]);

export const venues = pgTable('venues', {
  venueId: text('venue_id').primaryKey(),
  name: text('name').notNull(),
  city: text('city').notNull().default(''),
  countryCode: text('country_code').references(() => countries.isoCode, { onDelete: 'set null' }),
  capacity: integer('capacity'),
  surface: text('surface').notNull().default('unknown'),
  latitude: doublePrecision('latitude'),
  longitude: doublePrecision('longitude'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_venues_country_city').on(t.countryCode, t.city),
]);

export const archiveTeams = pgTable('archive_teams', {
  teamId: text('team_id').primaryKey(),
  canonicalName: text('canonical_name').notNull(),
  shortName: text('short_name').notNull().default(''),
  tla: text('tla').notNull().default(''),
  countryCode: text('country_code').references(() => countries.isoCode, { onDelete: 'set null' }),
  confederationCode: text('confederation_code').references(() => confederations.code, { onDelete: 'set null' }),
  isClub: boolean('is_club').notNull().default(true),
  isNational: boolean('is_national').notNull().default(false),
  isYouth: boolean('is_youth').notNull().default(false),
  isReserve: boolean('is_reserve').notNull().default(false),
  gender: text('gender').notNull().default('men'),
  foundedYear: integer('founded_year'),
  venueId: text('venue_id').references(() => venues.venueId, { onDelete: 'set null' }),
  crestUrl: text('crest_url').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_archive_teams_name').on(t.canonicalName),
  index('idx_archive_teams_flags').on(t.isClub, t.isNational, t.countryCode),
]);

export const players = pgTable('players', {
  playerId: text('player_id').primaryKey(),
  fullName: text('full_name').notNull(),
  displayName: text('display_name').notNull().default(''),
  nationalityCode: text('nationality_code').references(() => countries.isoCode, { onDelete: 'set null' }),
  birthDate: date('birth_date'),
  position: text('position').notNull().default(''),
  heightCm: integer('height_cm'),
  foot: text('foot').notNull().default(''),
  currentTeamId: text('current_team_id').references(() => archiveTeams.teamId, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_players_team').on(t.currentTeamId),
  index('idx_players_name').on(t.fullName),
]);

export const archiveMatches = pgTable('archive_matches', {
  matchId: text('match_id').primaryKey(),
  competitionId: text('competition_id')
    .references(() => competitions.competitionId, { onDelete: 'restrict' })
    .notNull(),
  seasonId: text('season_id')
    .references(() => seasons.seasonId, { onDelete: 'restrict' })
    .notNull(),
  kickoffUtc: timestamp('kickoff_utc', { withTimezone: true }).notNull(),
  status: text('status').notNull().default('SCHEDULED'), // SCHEDULED | LIVE | HALFTIME | FINISHED | POSTPONED | CANCELLED | ABANDONED
  round: text('round').notNull().default(''),
  matchday: integer('matchday'),
  homeTeamId: text('home_team_id')
    .references(() => archiveTeams.teamId, { onDelete: 'restrict' })
    .notNull(),
  awayTeamId: text('away_team_id')
    .references(() => archiveTeams.teamId, { onDelete: 'restrict' })
    .notNull(),
  venueId: text('venue_id').references(() => venues.venueId, { onDelete: 'set null' }),
  referee: text('referee').notNull().default(''),
  attendance: integer('attendance'),
  homeGoals: integer('home_goals'),
  awayGoals: integer('away_goals'),
  htHomeGoals: integer('ht_home_goals'),
  htAwayGoals: integer('ht_away_goals'),
  etHomeGoals: integer('et_home_goals'),
  etAwayGoals: integer('et_away_goals'),
  penHomeGoals: integer('pen_home_goals'),
  penAwayGoals: integer('pen_away_goals'),
  winnerSide: text('winner_side'), // home | away | draw
  isNeutralVenue: boolean('is_neutral_venue').notNull().default(false),
  primaryProvider: text('primary_provider').notNull(),
  statsCompleteness: integer('stats_completeness').notNull().default(0), // 0..100
  dataHash: text('data_hash').notNull().default(''),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_archive_matches_kickoff').on(t.kickoffUtc),
  index('idx_archive_matches_home_kickoff').on(t.homeTeamId, t.kickoffUtc),
  index('idx_archive_matches_away_kickoff').on(t.awayTeamId, t.kickoffUtc),
  index('idx_archive_matches_comp_season').on(t.competitionId, t.seasonId, t.kickoffUtc),
  index('idx_archive_matches_status_kickoff').on(t.status, t.kickoffUtc),
]);

export const archiveMatchEvents = pgTable('archive_match_events', {
  eventId: text('event_id').primaryKey(),
  matchId: text('match_id')
    .references(() => archiveMatches.matchId, { onDelete: 'cascade' })
    .notNull(),
  kickoffUtc: timestamp('kickoff_utc', { withTimezone: true }).notNull(),
  teamId: text('team_id').references(() => archiveTeams.teamId, { onDelete: 'set null' }),
  playerId: text('player_id').references(() => players.playerId, { onDelete: 'set null' }),
  assistPlayerId: text('assist_player_id').references(() => players.playerId, { onDelete: 'set null' }),
  minute: integer('minute').notNull().default(0),
  extraMinute: integer('extra_minute').notNull().default(0),
  period: text('period').notNull().default('1H'), // 1H | 2H | ET1 | ET2 | PEN
  eventType: text('event_type').notNull(), // goal | own_goal | penalty | shot | card | sub | var | offside | corner | foul | other
  detail: text('detail').notNull().default(''),
  scoreSnapshot: text('score_snapshot').notNull().default(''),
  provider: text('provider').notNull(),
  providerEventKey: text('provider_event_key').notNull(),
  rawJson: jsonb('raw_json').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('uq_archive_events_dedupe').on(t.matchId, t.provider, t.providerEventKey),
  index('idx_archive_events_match_min').on(t.matchId, t.minute),
  index('idx_archive_events_kickoff').on(t.kickoffUtc),
  index('idx_archive_events_player').on(t.playerId),
]);

export const archiveMatchStats = pgTable('archive_match_stats', {
  statId: text('stat_id').primaryKey(),
  matchId: text('match_id')
    .references(() => archiveMatches.matchId, { onDelete: 'cascade' })
    .notNull(),
  kickoffUtc: timestamp('kickoff_utc', { withTimezone: true }).notNull(),
  teamId: text('team_id')
    .references(() => archiveTeams.teamId, { onDelete: 'restrict' })
    .notNull(),
  side: text('side').notNull(), // home | away
  period: text('period').notNull().default('FT'), // FT | 1H | 2H | ET
  shotsTotal: integer('shots_total'),
  shotsOnTarget: integer('shots_on_target'),
  xg: doublePrecision('xg'),
  possessionPct: doublePrecision('possession_pct'),
  corners: integer('corners'),
  offsides: integer('offsides'),
  fouls: integer('fouls'),
  tackles: integer('tackles'),
  yellowCards: integer('yellow_cards'),
  redCards: integer('red_cards'),
  goalKicks: integer('goal_kicks'),
  throwIns: integer('throw_ins'),
  woodwork: integer('woodwork'),
  assists: integer('assists'),
  passesTotal: integer('passes_total'),
  passesAccurate: integer('passes_accurate'),
  saves: integer('saves'),
  extraMetrics: jsonb('extra_metrics').$type<Record<string, unknown>>().notNull().default({}),
  provider: text('provider').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('uq_archive_stats_dedupe').on(t.matchId, t.teamId, t.period, t.provider),
  index('idx_archive_stats_team_kickoff').on(t.teamId, t.kickoffUtc),
  index('idx_archive_stats_kickoff').on(t.kickoffUtc),
]);

export const externalIdMappings = pgTable('external_id_mappings', {
  id: serial('id').primaryKey(),
  entityType: text('entity_type').notNull(), // competition | season | team | player | venue | match
  canonicalId: text('canonical_id').notNull(),
  provider: text('provider').notNull(), // api_football | football_data_org | sportmonks | statsbomb | opta | csv_archive | json_archive | parquet_archive | manual
  externalId: text('external_id').notNull(),
  confidence: doublePrecision('confidence').notNull().default(1.0),
  verifiedManual: boolean('verified_manual').notNull().default(false),
  rawName: text('raw_name').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('uq_ext_id_entity_provider_ext').on(t.entityType, t.provider, t.externalId),
  index('idx_ext_id_canonical').on(t.entityType, t.canonicalId),
]);

export const entityAliasOverrides = pgTable('entity_alias_overrides', {
  id: serial('id').primaryKey(),
  entityType: text('entity_type').notNull(), // team | competition | player | venue
  aliasRaw: text('alias_raw').notNull(),
  aliasNormalized: text('alias_normalized').notNull(),
  canonicalId: text('canonical_id').notNull(),
  countryHint: text('country_hint').notNull().default(''),
  notes: text('notes').notNull().default(''),
  createdBy: text('created_by').notNull().default('system'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('uq_alias_override_norm').on(t.entityType, t.aliasNormalized),
  index('idx_alias_override_canonical').on(t.entityType, t.canonicalId),
]);

export const rawProviderPayloads = pgTable('raw_provider_payloads', {
  payloadId: text('payload_id').primaryKey(),
  provider: text('provider').notNull(),
  entityType: text('entity_type').notNull(), // fixture_batch | match | event_batch | stats_batch | csv_row | json_record | webhook
  externalKey: text('external_key').notNull(),
  payloadHash: text('payload_hash').notNull(), // SHA-256 hex
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  fetchedAt: timestamp('fetched_at', { withTimezone: true }).defaultNow().notNull(),
  httpStatus: integer('http_status'),
}, (t) => [
  uniqueIndex('uq_raw_payload_dedupe').on(t.provider, t.entityType, t.externalKey, t.payloadHash),
  index('idx_raw_payload_fetched').on(t.provider, t.fetchedAt),
]);

export const ingestionCheckpoints = pgTable('ingestion_checkpoints', {
  checkpointKey: text('checkpoint_key').primaryKey(), // e.g. football_data_org:PL:2025:backfill
  provider: text('provider').notNull(),
  competitionId: text('competition_id').notNull().default(''),
  seasonLabel: text('season_label').notNull().default(''),
  workerMode: text('worker_mode').notNull().default('backfill'), // backfill | live | import
  cursor: text('cursor').notNull().default(''),
  pageNumber: integer('page_number').notNull().default(0),
  status: text('status').notNull().default('idle'), // idle | running | paused | completed | circuit_open | failed
  recordsIngested: integer('records_ingested').notNull().default(0),
  recordsSkipped: integer('records_skipped').notNull().default(0),
  recordsQuarantined: integer('records_quarantined').notNull().default(0),
  consecutiveErrors: integer('consecutive_errors').notNull().default(0),
  circuitState: text('circuit_state').notNull().default('closed'), // closed | open | half_open
  circuitOpenUntil: timestamp('circuit_open_until', { withTimezone: true }),
  backoffUntil: timestamp('backoff_until', { withTimezone: true }),
  lastError: text('last_error').notNull().default(''),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_checkpoints_provider_status').on(t.provider, t.status),
]);

export const quarantinePayloads = pgTable('quarantine_payloads', {
  quarantineId: serial('quarantine_id').primaryKey(),
  provider: text('provider').notNull(),
  entityType: text('entity_type').notNull(),
  externalKey: text('external_key').notNull().default(''),
  checkpointKey: text('checkpoint_key').notNull().default(''),
  errorCode: text('error_code').notNull(),
  errorReason: text('error_reason').notNull(),
  payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
  retryCount: integer('retry_count').notNull().default(0),
  status: text('status').notNull().default('pending'), // pending | replayed | resolved | discarded
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index('idx_quarantine_status_provider').on(t.status, t.provider, t.createdAt),
]);

export interface BookingSlipLeg {
  matchId: string;
  marketId: string;
  outcomeId: string;
  odds: number;
}

export type BookingSlipType = 'SINGLE' | 'MULTIPLE' | 'SYSTEM';

export const bookingCodes = pgTable('booking_codes', {
  code: varchar('code', { length: 12 }).primaryKey(),
  legsJson: jsonb('legs_json').$type<BookingSlipLeg[]>().notNull(),
  slipType: varchar('slip_type', { length: 16 }).$type<BookingSlipType>().notNull().default('MULTIPLE'),
  combinedOdds: numeric('combined_odds', { precision: 12, scale: 4 }).notNull(),
  stakeAmount: numeric('stake_amount', { precision: 12, scale: 2 }),
  createdAtUtc: timestamp('created_at_utc', { withTimezone: true }).notNull().defaultNow(),
  expiresAtUtc: timestamp('expires_at_utc', { withTimezone: true })
    .notNull()
    .default(sql`NOW() + INTERVAL '48 hours'`),
  accessCount: integer('access_count').notNull().default(0),
  lastLoadedUtc: timestamp('last_loaded_utc', { withTimezone: true }),
}, (t) => [
  index('idx_booking_codes_expires').on(t.expiresAtUtc),
  check(
    'chk_legs_non_empty',
    sql`jsonb_typeof(${t.legsJson}) = 'array' AND jsonb_array_length(${t.legsJson}) > 0`
  ),
  check(
    'chk_odds_positive',
    sql`${t.combinedOdds} >= 1.01`
  ),
]);

export type CanonicalMarketKeyDb =
  | '1X2'
  | 'DOUBLE_CHANCE'
  | 'BTTS'
  | 'OU_0.5'
  | 'OU_1.5'
  | 'OU_2.5'
  | 'OU_3.5'
  | 'DNB'
  | 'HT_FT';

export interface UniversalSlipLegDb {
  canonicalMatchId?: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  marketKey: CanonicalMarketKeyDb;
  selectionKey: string;
  line?: number;
  referenceOdds: number;
}

export const universalBookingCodes = pgTable('universal_booking_codes', {
  code: varchar('code', { length: 12 }).primaryKey(),
  legsJson: jsonb('legs_json').$type<UniversalSlipLegDb[]>().notNull(),
  slipType: varchar('slip_type', { length: 16 }).$type<BookingSlipType>().notNull().default('MULTIPLE'),
  baselineOdds: numeric('baseline_odds', { precision: 12, scale: 4 }).notNull(),
  stakeAmount: numeric('stake_amount', { precision: 12, scale: 2 }),
  createdAtUtc: timestamp('created_at_utc', { withTimezone: true }).notNull().defaultNow(),
  expiresAtUtc: timestamp('expires_at_utc', { withTimezone: true })
    .notNull()
    .default(sql`NOW() + INTERVAL '48 hours'`),
  accessCount: integer('access_count').notNull().default(0),
}, (t) => [
  index('idx_universal_booking_codes_expires').on(t.expiresAtUtc),
  check(
    'chk_u_legs_non_empty',
    sql`jsonb_typeof(${t.legsJson}) = 'array' AND jsonb_array_length(${t.legsJson}) > 0`
  ),
]);

export const bookingCodeMappings = pgTable('booking_code_mappings', {
  universalCode: varchar('universal_code', { length: 12 })
    .notNull()
    .references(() => universalBookingCodes.code, { onDelete: 'cascade' }),
  bookmakerId: varchar('bookmaker_id', { length: 32 }).notNull(),
  nativeCode: text('native_code'),
  resolvedLegs: jsonb('resolved_legs').$type<unknown[]>().notNull(),
  mappedOdds: numeric('mapped_odds', { precision: 12, scale: 4 }),
  updatedAtUtc: timestamp('updated_at_utc', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.universalCode, t.bookmakerId] }),
]);

// 1. Conversation threads
export const conversations = pgTable('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: text('user_id').notNull(),
  title: text('title'),
  summary: text('summary'),
  createdAtUtc: timestamp('created_at_utc', { withTimezone: true }).notNull().defaultNow(),
  updatedAtUtc: timestamp('updated_at_utc', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('idx_conversations_user_updated').on(t.userId, t.updatedAtUtc),
]);

// 2. Full message log (exact saved conversation)
export const messages = pgTable('messages', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  conversationId: uuid('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role').$type<'user' | 'assistant' | 'system' | 'tool'>().notNull(),
  content: text('content').notNull(),
  metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>(),
  createdAtUtc: timestamp('created_at_utc', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('idx_messages_convo_created').on(t.conversationId, t.createdAtUtc),
  check('messages_role_check', sql`${t.role} IN ('user', 'assistant', 'system', 'tool')`),
]);

// 3. Distilled long-term memory (facts, preferences, context)
export const agentMemories = pgTable('agent_memories', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: text('user_id').notNull(),
  sourceConvoId: uuid('source_convo_id').references(() => conversations.id, { onDelete: 'set null' }),
  memoryType: text('memory_type').$type<'fact' | 'preference' | 'episodic' | 'rule'>().notNull().default('episodic'),
  content: text('content').notNull(),
  embedding: vector('embedding', { dimensions: 1536 }),
  createdAtUtc: timestamp('created_at_utc', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('idx_memories_user_type').on(t.userId, t.memoryType),
]);

