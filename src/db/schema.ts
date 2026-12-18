import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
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


