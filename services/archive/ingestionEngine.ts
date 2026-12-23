import { and, desc, eq, gte, ilike, lte, or, sql } from 'drizzle-orm';
import { db } from '../../src/db/index.ts';
import {
  archiveMatchEvents,
  archiveMatches,
  archiveMatchStats,
  archiveTeams,
  competitions,
  confederations,
  countries,
  entityAliasOverrides,
  externalIdMappings,
  ingestionCheckpoints,
  players,
  quarantinePayloads,
  rawProviderPayloads,
  seasons,
  venues,
} from '../../src/db/schema.ts';
import {
  computeSha256,
  computeStableId,
  computeStatsCompleteness,
  createAdapterByProvider,
  determineWinnerSide,
  getProviderQuotaMatrix,
  normalizeConfederationCode,
  normalizeCountryCode,
  normalizeEntityKey,
  parseCsvMatches,
  parseStatsBombOrOptaRecords,
  slugifyKey,
  type MalformedRecordItem,
  type NormalizedCompetitionRecord,
  type NormalizedMatchRecord,
  type NormalizedTeamRecord,
  type ProviderName,
} from './adapters.ts';

// ============================================================================
// Live SSE Pub/Sub Hub & Adaptive Cadence State
// ============================================================================
export interface ArchiveLiveEvent {
  type: 'upsert' | 'quarantine' | 'checkpoint' | 'heartbeat';
  timestamp: string;
  provider?: string;
  summary: string;
  ingested?: number;
  skipped?: number;
  quarantined?: number;
  nextPollMs?: number;
}

type LiveSubscriber = (evt: ArchiveLiveEvent) => void;
const liveSubscribers = new Set<LiveSubscriber>();

export function subscribeArchiveLiveEvents(fn: LiveSubscriber): () => void {
  liveSubscribers.add(fn);
  return () => {
    liveSubscribers.delete(fn);
  };
}

function broadcastLiveEvent(evt: ArchiveLiveEvent): void {
  for (const fn of liveSubscribers) {
    try {
      fn(evt);
    } catch {
      // Isolate individual broken SSE listeners
    }
  }
}

// Per-provider sliding-window token bucket (in-memory burst protection)
const providerRequestLog = new Map<string, number[]>();

function checkRateLimit(provider: ProviderName, maxPerMin: number): { allowed: boolean; retryAfterMs: number } {
  const now = Date.now();
  const windowMs = 60_000;
  const list = (providerRequestLog.get(provider) || []).filter((ts) => now - ts < windowMs);
  if (list.length >= maxPerMin) {
    const oldest = list[0];
    return { allowed: false, retryAfterMs: Math.max(1000, windowMs - (now - oldest) + 500) };
  }
  list.push(now);
  providerRequestLog.set(provider, list);
  return { allowed: true, retryAfterMs: 0 };
}

export function getAdaptivePollIntervalMs(liveCount: number, upcomingWithin2hCount: number): number {
  if (liveCount > 0) return 20_000; // 20s during active matches
  if (upcomingWithin2hCount > 0) return 120_000; // 2 min pre-kickoff window
  return 300_000; // 5 min idle
}

// ============================================================================
// Entity Resolution & Manual Alias Overrides
// ============================================================================
export async function upsertAliasOverride(input: {
  entityType: 'team' | 'competition' | 'player' | 'venue';
  aliasRaw: string;
  canonicalId: string;
  countryHint?: string;
  notes?: string;
  createdBy?: string;
}) {
  const aliasRaw = input.aliasRaw.trim();
  const aliasNormalized = normalizeEntityKey(aliasRaw);
  if (!aliasNormalized || !input.canonicalId.trim()) {
    throw new Error('Alias and canonicalId must be non-empty.');
  }

  const [row] = await db
    .insert(entityAliasOverrides)
    .values({
      entityType: input.entityType,
      aliasRaw,
      aliasNormalized,
      canonicalId: input.canonicalId.trim(),
      countryHint: (input.countryHint || '').trim(),
      notes: (input.notes || '').trim(),
      createdBy: (input.createdBy || 'operator').trim(),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [entityAliasOverrides.entityType, entityAliasOverrides.aliasNormalized],
      set: {
        aliasRaw,
        canonicalId: input.canonicalId.trim(),
        countryHint: (input.countryHint || '').trim(),
        notes: (input.notes || '').trim(),
        updatedAt: new Date(),
      },
    })
    .returning();

  return row;
}

export async function listAliasOverrides(limit = 100) {
  return db
    .select()
    .from(entityAliasOverrides)
    .orderBy(desc(entityAliasOverrides.updatedAt))
    .limit(Math.min(500, Math.max(1, limit)));
}

async function resolveCanonicalId(
  entityType: 'team' | 'competition' | 'player' | 'venue',
  provider: ProviderName,
  externalId: string,
  rawName: string,
  fallbackId: string
): Promise<{ canonicalId: string; matchedBy: 'alias_override' | 'external_map' | 'new' }> {
  const norm = normalizeEntityKey(rawName);

  // 1. Manual alias overrides always win
  if (norm) {
    const aliasRows = await db
      .select({ canonicalId: entityAliasOverrides.canonicalId })
      .from(entityAliasOverrides)
      .where(
        and(
          eq(entityAliasOverrides.entityType, entityType),
          eq(entityAliasOverrides.aliasNormalized, norm)
        )
      )
      .limit(1);
    if (aliasRows.length > 0) {
      return { canonicalId: aliasRows[0].canonicalId, matchedBy: 'alias_override' };
    }
  }

  // 2. Existing external ID mapping
  if (externalId) {
    const mapRows = await db
      .select({ canonicalId: externalIdMappings.canonicalId })
      .from(externalIdMappings)
      .where(
        and(
          eq(externalIdMappings.entityType, entityType),
          eq(externalIdMappings.provider, provider),
          eq(externalIdMappings.externalId, externalId)
        )
      )
      .limit(1);
    if (mapRows.length > 0) {
      return { canonicalId: mapRows[0].canonicalId, matchedBy: 'external_map' };
    }
  }

  // 3. Deterministic canonical key (cross-API dedupe via normalized name fallback)
  return { canonicalId: fallbackId, matchedBy: 'new' };
}

async function recordExternalMapping(
  entityType: string,
  canonicalId: string,
  provider: ProviderName,
  externalId: string,
  rawName: string,
  confidence = 1.0
): Promise<void> {
  if (!externalId) return;
  await db
    .insert(externalIdMappings)
    .values({
      entityType,
      canonicalId,
      provider,
      externalId,
      rawName: rawName.slice(0, 200),
      confidence,
      verifiedManual: false,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [externalIdMappings.entityType, externalIdMappings.provider, externalIdMappings.externalId],
      set: {
        canonicalId,
        rawName: rawName.slice(0, 200),
        updatedAt: new Date(),
      },
    });
}

// ============================================================================
// Raw Payload Archiving & Dead-Letter Quarantine
// ============================================================================
export async function archiveRawPayload(
  provider: ProviderName,
  entityType: string,
  externalKey: string,
  payloadJson: Record<string, unknown>,
  httpStatus?: number | null
): Promise<void> {
  const payloadHash = computeSha256(payloadJson);
  const payloadId = computeStableId('raw', [provider, entityType, externalKey, payloadHash]);
  await db
    .insert(rawProviderPayloads)
    .values({
      payloadId,
      provider,
      entityType,
      externalKey: externalKey.slice(0, 160),
      payloadHash,
      payloadJson,
      httpStatus: httpStatus ?? null,
    })
    .onConflictDoNothing();
}

export async function quarantineRecord(
  provider: ProviderName,
  entityType: string,
  item: MalformedRecordItem,
  checkpointKey = ''
): Promise<void> {
  await db.insert(quarantinePayloads).values({
    provider,
    entityType,
    externalKey: item.externalKey.slice(0, 160),
    checkpointKey: checkpointKey.slice(0, 160),
    errorCode: item.errorCode.slice(0, 80),
    errorReason: item.errorReason.slice(0, 500),
    payloadJson: item.payload,
    status: 'pending',
  });
}

export async function listQuarantinePayloads(limit = 50, status?: string) {
  const safeLimit = Math.min(200, Math.max(1, limit));
  if (status && ['pending', 'replayed', 'resolved', 'discarded'].includes(status)) {
    return db
      .select()
      .from(quarantinePayloads)
      .where(eq(quarantinePayloads.status, status))
      .orderBy(desc(quarantinePayloads.createdAt))
      .limit(safeLimit);
  }
  return db
    .select()
    .from(quarantinePayloads)
    .orderBy(desc(quarantinePayloads.createdAt))
    .limit(safeLimit);
}

export async function replayQuarantinePayload(quarantineId: number) {
  const rows = await db
    .select()
    .from(quarantinePayloads)
    .where(eq(quarantinePayloads.quarantineId, quarantineId))
    .limit(1);
  if (rows.length === 0) return { ok: false, reason: 'Quarantine record not found' };

  const row = rows[0];
  const provider = row.provider as ProviderName;
  const parsed =
    provider === 'csv_archive'
      ? (() => {
          const payload = row.payloadJson || {};
          const headers = Object.keys(payload);
          const line = headers.map((h) => `"${String(payload[h] ?? '').replace(/"/g, '""')}"`).join(',');
          return parseCsvMatches(`${headers.join(',')}\n${line}`);
        })()
      : parseStatsBombOrOptaRecords([row.payloadJson], provider === 'opta' ? 'opta' : 'statsbomb');

  if (parsed.matches.length === 0) {
    await db
      .update(quarantinePayloads)
      .set({
        retryCount: row.retryCount + 1,
        errorReason: parsed.malformed[0]?.errorReason || 'Still invalid on replay',
        updatedAt: new Date(),
      })
      .where(eq(quarantinePayloads.quarantineId, quarantineId));
    return { ok: false, reason: parsed.malformed[0]?.errorReason || 'Still malformed' };
  }

  const res = await ingestNormalizedBundle({
    provider,
    matches: parsed.matches,
    malformed: [],
    checkpointKey: row.checkpointKey || `${provider}:replay`,
    workerMode: 'import',
  });

  await db
    .update(quarantinePayloads)
    .set({
      retryCount: row.retryCount + 1,
      status: res.ingested > 0 || res.skipped > 0 ? 'resolved' : 'replayed',
      updatedAt: new Date(),
    })
    .where(eq(quarantinePayloads.quarantineId, quarantineId));

  return { ok: true, result: res };
}

// ============================================================================
// Core Idempotent Upsert Engine
// ============================================================================
async function ensureCountryIfValid(code?: string | null, confed?: string | null, nameHint?: string) {
  const iso = normalizeCountryCode(code);
  if (!iso) return null;
  const conf = normalizeConfederationCode(confed) || 'FIFA';
  await db
    .insert(countries)
    .values({
      isoCode: iso,
      name: nameHint?.trim() || iso,
      fifaCode: iso,
      confederationCode: conf,
    })
    .onConflictDoNothing();
  return iso;
}

async function upsertCompetition(provider: ProviderName, comp: NormalizedCompetitionRecord): Promise<string> {
  const confCode = normalizeConfederationCode(comp.confederationCode) || null;
  const countryCode = await ensureCountryIfValid(comp.countryCode, confCode, comp.countryName);
  const fallbackId = `comp:${slugifyKey(countryCode || confCode || 'intl')}-${slugifyKey(comp.name)}`;
  const { canonicalId } = await resolveCanonicalId('competition', provider, comp.externalId, comp.name, fallbackId);

  await db
    .insert(competitions)
    .values({
      competitionId: canonicalId,
      canonicalName: comp.name.slice(0, 180),
      shortName: (comp.shortName || comp.name).slice(0, 64),
      countryCode,
      confederationCode: confCode,
      category: comp.category,
      tier: comp.tier ?? null,
      gender: comp.gender || 'men',
      isYouth: Boolean(comp.isYouth),
      isReserve: Boolean(comp.isReserve),
      isInternational: Boolean(comp.isInternational),
      logoUrl: comp.logoUrl || '',
      updatedAt: new Date(),
    })
    .onConflictDoNothing();

  await recordExternalMapping('competition', canonicalId, provider, comp.externalId, comp.name);
  return canonicalId;
}

async function upsertSeason(competitionId: string, seasonLabel: string): Promise<string> {
  const cleanLabel = seasonLabel.trim().slice(0, 32) || 'unknown';
  const seasonId = `${competitionId}:${slugifyKey(cleanLabel)}`;
  const currentYear = new Date().getUTCFullYear();
  const isCurrent = cleanLabel.includes(String(currentYear));

  await db
    .insert(seasons)
    .values({
      seasonId,
      competitionId,
      label: cleanLabel,
      isCurrent,
    })
    .onConflictDoNothing();
  return seasonId;
}

async function upsertTeam(provider: ProviderName, team: NormalizedTeamRecord): Promise<string> {
  const confCode = normalizeConfederationCode(team.confederationCode) || null;
  const countryCode = await ensureCountryIfValid(team.countryCode, confCode);
  const suffix = team.isNational ? 'nat' : team.isYouth ? 'yth' : team.isReserve ? 'res' : 'club';
  const fallbackId = `team:${suffix}-${slugifyKey(team.name)}`;
  const { canonicalId } = await resolveCanonicalId('team', provider, team.externalId, team.name, fallbackId);

  await db
    .insert(archiveTeams)
    .values({
      teamId: canonicalId,
      canonicalName: team.name.slice(0, 160),
      shortName: (team.shortName || team.name).slice(0, 64),
      tla: (team.tla || '').slice(0, 8),
      countryCode,
      confederationCode: confCode,
      isClub: team.isClub,
      isNational: team.isNational,
      isYouth: Boolean(team.isYouth),
      isReserve: Boolean(team.isReserve),
      gender: team.gender || 'men',
      foundedYear: team.foundedYear ?? null,
      crestUrl: team.crestUrl || '',
      updatedAt: new Date(),
    })
    .onConflictDoNothing();

  await recordExternalMapping('team', canonicalId, provider, team.externalId, team.name);
  return canonicalId;
}

export async function ingestNormalizedBundle(params: {
  provider: ProviderName;
  matches: NormalizedMatchRecord[];
  malformed: MalformedRecordItem[];
  checkpointKey?: string;
  competitionId?: string;
  seasonLabel?: string;
  workerMode?: 'backfill' | 'live' | 'import';
  cursor?: string | null;
  nextStatus?: 'idle' | 'running' | 'completed' | 'paused';
  httpStatus?: number | null;
  archiveRaw?: boolean;
}) {
  let ingested = 0;
  let skipped = 0;
  let quarantined = 0;
  const checkpointKey = params.checkpointKey || `${params.provider}:${params.competitionId || 'all'}:${params.workerMode || 'import'}`;

  // Quarantine malformed rows first — never silently discard bad payloads
  for (const bad of params.malformed) {
    await quarantineRecord(params.provider, 'match', bad, checkpointKey);
    quarantined += 1;
  }

  for (const m of params.matches) {
    try {
      const kickoffDate = new Date(m.kickoffUtc);
      if (Number.isNaN(kickoffDate.getTime())) {
        await quarantineRecord(
          params.provider,
          'match',
          {
            externalKey: m.externalId,
            errorCode: 'INVALID_KICKOFF_UTC',
            errorReason: `Invalid timestamp: ${m.kickoffUtc}`,
            payload: m.rawPayload || { externalId: m.externalId },
          },
          checkpointKey
        );
        quarantined += 1;
        continue;
      }

      if (params.archiveRaw !== false && m.rawPayload) {
        await archiveRawPayload(params.provider, 'match', m.externalId, m.rawPayload, params.httpStatus);
      }

      const competitionId = await upsertCompetition(params.provider, m.competition);
      const seasonId = await upsertSeason(competitionId, m.seasonLabel);
      const homeTeamId = await upsertTeam(params.provider, m.homeTeam);
      const awayTeamId = await upsertTeam(params.provider, m.awayTeam);

      let venueId: string | null = null;
      if (m.venue?.name) {
        const vCountry = await ensureCountryIfValid(m.venue.countryCode);
        const fallbackVenueId = `venue:${slugifyKey(m.venue.name)}`;
        const resolvedV = await resolveCanonicalId(
          'venue',
          params.provider,
          m.venue.externalId || fallbackVenueId,
          m.venue.name,
          fallbackVenueId
        );
        venueId = resolvedV.canonicalId;
        await db
          .insert(venues)
          .values({
            venueId,
            name: m.venue.name.slice(0, 160),
            city: (m.venue.city || '').slice(0, 80),
            countryCode: vCountry,
            capacity: m.venue.capacity ?? null,
            surface: m.venue.surface || 'unknown',
          })
          .onConflictDoNothing();
      }

      // Cross-API match deduplication: prefer existing external_id_mappings, else canonical fixture signature (date + home + away)
      const signatureFallback = computeStableId('match', [
        kickoffDate.toISOString().slice(0, 10),
        homeTeamId,
        awayTeamId,
      ]);
      const existingMap = await db
        .select({ canonicalId: externalIdMappings.canonicalId })
        .from(externalIdMappings)
        .where(
          and(
            eq(externalIdMappings.entityType, 'match'),
            eq(externalIdMappings.provider, params.provider),
            eq(externalIdMappings.externalId, m.externalId)
          )
        )
        .limit(1);

      const matchId = existingMap[0]?.canonicalId || signatureFallback;
      const statsCompleteness = computeStatsCompleteness(m);
      const winnerSide = determineWinnerSide(m.homeGoals, m.awayGoals);
      const dataHash = computeSha256({
        status: m.status,
        homeGoals: m.homeGoals ?? null,
        awayGoals: m.awayGoals ?? null,
        htHomeGoals: m.htHomeGoals ?? null,
        htAwayGoals: m.htAwayGoals ?? null,
        etHomeGoals: m.etHomeGoals ?? null,
        etAwayGoals: m.etAwayGoals ?? null,
        penHomeGoals: m.penHomeGoals ?? null,
        penAwayGoals: m.penAwayGoals ?? null,
        statsCompleteness,
      });

      const existingMatch = await db
        .select({ dataHash: archiveMatches.dataHash, statsCompleteness: archiveMatches.statsCompleteness })
        .from(archiveMatches)
        .where(eq(archiveMatches.matchId, matchId))
        .limit(1);

      if (existingMatch.length > 0 && existingMatch[0].dataHash === dataHash && !m.events?.length && !m.stats?.length) {
        skipped += 1;
      } else {
        await db
          .insert(archiveMatches)
          .values({
            matchId,
            competitionId,
            seasonId,
            kickoffUtc: kickoffDate,
            status: m.status,
            round: (m.round || '').slice(0, 120),
            matchday: m.matchday ?? null,
            homeTeamId,
            awayTeamId,
            venueId,
            referee: (m.referee || '').slice(0, 120),
            attendance: m.attendance ?? null,
            homeGoals: m.homeGoals ?? null,
            awayGoals: m.awayGoals ?? null,
            htHomeGoals: m.htHomeGoals ?? null,
            htAwayGoals: m.htAwayGoals ?? null,
            etHomeGoals: m.etHomeGoals ?? null,
            etAwayGoals: m.etAwayGoals ?? null,
            penHomeGoals: m.penHomeGoals ?? null,
            penAwayGoals: m.penAwayGoals ?? null,
            winnerSide,
            isNeutralVenue: Boolean(m.isNeutralVenue),
            primaryProvider: params.provider,
            statsCompleteness,
            dataHash,
            lastSyncedAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: archiveMatches.matchId,
            set: {
              status: m.status,
              homeGoals: m.homeGoals ?? null,
              awayGoals: m.awayGoals ?? null,
              htHomeGoals: m.htHomeGoals ?? null,
              htAwayGoals: m.htAwayGoals ?? null,
              etHomeGoals: m.etHomeGoals ?? null,
              etAwayGoals: m.etAwayGoals ?? null,
              penHomeGoals: m.penHomeGoals ?? null,
              penAwayGoals: m.penAwayGoals ?? null,
              winnerSide,
              referee: (m.referee || '').slice(0, 120),
              statsCompleteness: Math.max(statsCompleteness, existingMatch[0]?.statsCompleteness || 0),
              dataHash,
              lastSyncedAt: new Date(),
              updatedAt: new Date(),
            },
          });

        ingested += 1;
      }

      await recordExternalMapping(
        'match',
        matchId,
        params.provider,
        m.externalId,
        `${m.homeTeam.name} vs ${m.awayTeam.name}`
      );

      // Upsert Events (idempotent unique index on matchId + provider + providerEventKey)
      if (m.events && m.events.length > 0) {
        for (const ev of m.events) {
          let playerId: string | null = null;
          if (ev.player?.fullName) {
            const pFallback = `player:${slugifyKey(ev.player.fullName)}`;
            const resolvedP = await resolveCanonicalId(
              'player',
              params.provider,
              ev.player.externalId || pFallback,
              ev.player.fullName,
              pFallback
            );
            playerId = resolvedP.canonicalId;
            await db
              .insert(players)
              .values({
                playerId,
                fullName: ev.player.fullName.slice(0, 160),
                displayName: (ev.player.displayName || ev.player.fullName).slice(0, 100),
                updatedAt: new Date(),
              })
              .onConflictDoNothing();
          }

          const evTeamId = ev.teamSide === 'home' ? homeTeamId : ev.teamSide === 'away' ? awayTeamId : null;
          const eventId = computeStableId('evt', [matchId, params.provider, ev.providerEventKey]);

          await db
            .insert(archiveMatchEvents)
            .values({
              eventId,
              matchId,
              kickoffUtc: kickoffDate,
              teamId: evTeamId,
              playerId,
              minute: ev.minute,
              extraMinute: ev.extraMinute ?? 0,
              period: ev.period,
              eventType: ev.eventType,
              detail: (ev.detail || '').slice(0, 160),
              scoreSnapshot: (ev.scoreSnapshot || '').slice(0, 32),
              provider: params.provider,
              providerEventKey: ev.providerEventKey.slice(0, 120),
              rawJson: ev.rawJson || {},
            })
            .onConflictDoNothing();
        }
      }

      // Upsert Team Match Stats (idempotent unique index on matchId + teamId + period + provider)
      if (m.stats && m.stats.length > 0) {
        for (const st of m.stats) {
          const teamId = st.side === 'home' ? homeTeamId : awayTeamId;
          const statId = computeStableId('stat', [matchId, teamId, st.period, params.provider]);
          await db
            .insert(archiveMatchStats)
            .values({
              statId,
              matchId,
              kickoffUtc: kickoffDate,
              teamId,
              side: st.side,
              period: st.period,
              shotsTotal: st.shotsTotal ?? null,
              shotsOnTarget: st.shotsOnTarget ?? null,
              xg: st.xg ?? null,
              possessionPct: st.possessionPct ?? null,
              corners: st.corners ?? null,
              offsides: st.offsides ?? null,
              fouls: st.fouls ?? null,
              tackles: st.tackles ?? null,
              yellowCards: st.yellowCards ?? null,
              redCards: st.redCards ?? null,
              goalKicks: st.goalKicks ?? null,
              throwIns: st.throwIns ?? null,
              woodwork: st.woodwork ?? null,
              assists: st.assists ?? null,
              passesTotal: st.passesTotal ?? null,
              passesAccurate: st.passesAccurate ?? null,
              saves: st.saves ?? null,
              extraMetrics: st.extraMetrics || {},
              provider: params.provider,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [
                archiveMatchStats.matchId,
                archiveMatchStats.teamId,
                archiveMatchStats.period,
                archiveMatchStats.provider,
              ],
              set: {
                shotsTotal: st.shotsTotal ?? null,
                shotsOnTarget: st.shotsOnTarget ?? null,
                xg: st.xg ?? null,
                possessionPct: st.possessionPct ?? null,
                corners: st.corners ?? null,
                offsides: st.offsides ?? null,
                fouls: st.fouls ?? null,
                tackles: st.tackles ?? null,
                yellowCards: st.yellowCards ?? null,
                redCards: st.redCards ?? null,
                extraMetrics: st.extraMetrics || {},
                updatedAt: new Date(),
              },
            });
        }
      }
    } catch (err) {
      await quarantineRecord(
        params.provider,
        'match',
        {
          externalKey: m.externalId,
          errorCode: 'INGEST_EXCEPTION',
          errorReason: err instanceof Error ? err.message : String(err),
          payload: m.rawPayload || { externalId: m.externalId },
        },
        checkpointKey
      );
      quarantined += 1;
    }
  }

  // Persist checkpoint progress atomically
  await db
    .insert(ingestionCheckpoints)
    .values({
      checkpointKey,
      provider: params.provider,
      competitionId: params.competitionId || '',
      seasonLabel: params.seasonLabel || '',
      workerMode: params.workerMode || 'import',
      cursor: params.cursor ?? '',
      pageNumber: 1,
      status: params.nextStatus || 'completed',
      recordsIngested: ingested,
      recordsSkipped: skipped,
      recordsQuarantined: quarantined,
      consecutiveErrors: 0,
      circuitState: 'closed',
      circuitOpenUntil: null,
      backoffUntil: null,
      lastError: '',
      lastSuccessAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: ingestionCheckpoints.checkpointKey,
      set: {
        cursor: params.cursor ?? '',
        pageNumber: sql`${ingestionCheckpoints.pageNumber} + 1`,
        status: params.nextStatus || 'completed',
        recordsIngested: sql`${ingestionCheckpoints.recordsIngested} + ${ingested}`,
        recordsSkipped: sql`${ingestionCheckpoints.recordsSkipped} + ${skipped}`,
        recordsQuarantined: sql`${ingestionCheckpoints.recordsQuarantined} + ${quarantined}`,
        consecutiveErrors: 0,
        circuitState: 'closed',
        circuitOpenUntil: null,
        backoffUntil: null,
        lastError: '',
        lastSuccessAt: new Date(),
        updatedAt: new Date(),
      },
    });

  broadcastLiveEvent({
    type: 'upsert',
    timestamp: new Date().toISOString(),
    provider: params.provider,
    summary: `${params.provider}: ${ingested} upserted, ${skipped} deduped, ${quarantined} quarantined`,
    ingested,
    skipped,
    quarantined,
  });

  return { checkpointKey, ingested, skipped, quarantined };
}

// ============================================================================
// Resumable Backfill Step with Circuit Breaker & Exponential Backoff
// ============================================================================
export async function runBackfillStep(input: {
  provider: ProviderName;
  competitionCode: string;
  season?: string;
  limit?: number;
  workerMode?: 'backfill' | 'live';
}) {
  const adapter = createAdapterByProvider(input.provider);
  if (!adapter) {
    return { ok: false, status: 'unsupported_provider', message: `No live API adapter for ${input.provider}` };
  }
  if (!adapter.isConfigured()) {
    return { ok: false, status: 'unconfigured', message: `${input.provider} API key is not configured` };
  }

  const mode = input.workerMode || 'backfill';
  const checkpointKey = `${input.provider}:${input.competitionCode.toUpperCase()}:${input.season || 'current'}:${mode}`;

  const existingRows = await db
    .select()
    .from(ingestionCheckpoints)
    .where(eq(ingestionCheckpoints.checkpointKey, checkpointKey))
    .limit(1);
  const cp = existingRows[0];
  const now = Date.now();

  if (cp?.circuitState === 'open' && cp.circuitOpenUntil && cp.circuitOpenUntil.getTime() > now) {
    return {
      ok: false,
      status: 'circuit_open',
      checkpointKey,
      retryAt: cp.circuitOpenUntil.toISOString(),
      message: `Circuit breaker open until ${cp.circuitOpenUntil.toISOString()} (${cp.lastError})`,
    };
  }
  if (cp?.backoffUntil && cp.backoffUntil.getTime() > now) {
    return {
      ok: false,
      status: 'backoff',
      checkpointKey,
      retryAt: cp.backoffUntil.toISOString(),
      message: `Backing off until ${cp.backoffUntil.toISOString()}`,
    };
  }

  const rateCheck = checkRateLimit(input.provider, adapter.maxRequestsPerMinute);
  if (!rateCheck.allowed) {
    return {
      ok: false,
      status: 'rate_limited',
      checkpointKey,
      retryAfterMs: rateCheck.retryAfterMs,
      message: `Local rate limiter paused ${input.provider} for ${Math.ceil(rateCheck.retryAfterMs / 1000)}s`,
    };
  }

  try {
    const fetchResult = await adapter.fetchBatch({
      competitionCode: input.competitionCode,
      season: input.season,
      cursor: mode === 'live' ? '0' : cp?.cursor || '0',
      limit: input.limit || 100,
    });

    if (fetchResult.rawBatch) {
      await archiveRawPayload(
        input.provider,
        'fixture_batch',
        `${input.competitionCode}:${input.season || 'current'}:${cp?.cursor || '0'}`,
        fetchResult.rawBatch,
        fetchResult.httpStatus
      );
    }

    const res = await ingestNormalizedBundle({
      provider: input.provider,
      matches: fetchResult.matches,
      malformed: fetchResult.malformed,
      checkpointKey,
      competitionId: input.competitionCode,
      seasonLabel: input.season || 'current',
      workerMode: mode,
      cursor: fetchResult.nextCursor ?? '',
      nextStatus: fetchResult.hasMore ? 'paused' : 'completed',
      httpStatus: fetchResult.httpStatus,
    });

    return {
      ok: true,
      status: fetchResult.hasMore ? 'paused' : 'completed',
      hasMore: fetchResult.hasMore,
      nextCursor: fetchResult.nextCursor,
      rateLimitRemaining: fetchResult.rateLimitRemaining ?? null,
      ...res,
    };
  } catch (err) {
    const e = err as Error & { httpStatus?: number };
    const prevErrors = (cp?.consecutiveErrors || 0) + 1;
    const isHardAuthOrSuspend = e.httpStatus === 401 || e.httpStatus === 403;
    const openCircuit = isHardAuthOrSuspend || prevErrors >= 3;
    const backoffMs = Math.min(30 * 60_000, 10_000 * Math.pow(2, prevErrors));
    const circuitOpenMs = isHardAuthOrSuspend ? 60 * 60_000 : 10 * 60_000;

    await db
      .insert(ingestionCheckpoints)
      .values({
        checkpointKey,
        provider: input.provider,
        competitionId: input.competitionCode,
        seasonLabel: input.season || 'current',
        workerMode: mode,
        cursor: cp?.cursor || '0',
        status: openCircuit ? 'circuit_open' : 'failed',
        consecutiveErrors: prevErrors,
        circuitState: openCircuit ? 'open' : 'closed',
        circuitOpenUntil: openCircuit ? new Date(now + circuitOpenMs) : null,
        backoffUntil: new Date(now + backoffMs),
        lastError: e.message.slice(0, 300),
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: ingestionCheckpoints.checkpointKey,
        set: {
          status: openCircuit ? 'circuit_open' : 'failed',
          consecutiveErrors: prevErrors,
          circuitState: openCircuit ? 'open' : 'closed',
          circuitOpenUntil: openCircuit ? new Date(now + circuitOpenMs) : null,
          backoffUntil: new Date(now + backoffMs),
          lastError: e.message.slice(0, 300),
          updatedAt: new Date(),
        },
      });

    return {
      ok: false,
      status: openCircuit ? 'circuit_open' : 'failed',
      checkpointKey,
      message: e.message,
      circuitState: openCircuit ? 'open' : 'closed',
    };
  }
}

// ============================================================================
// Fast Query Layer (Overview, Matches, H2H, Checkpoints)
// ============================================================================
export async function getGlobalArchiveOverview() {
  const [
    confCount,
    countryCount,
    compCount,
    seasonCount,
    teamCount,
    venueCount,
    playerCount,
    matchCount,
    eventCount,
    statCount,
    extMapCount,
    aliasCount,
    rawCount,
    quarantinePendingCount,
    liveMatchCount,
    upcomingSoonCount,
  ] = await Promise.all([
    db.select({ c: sql<number>`count(*)::int` }).from(confederations),
    db.select({ c: sql<number>`count(*)::int` }).from(countries),
    db.select({ c: sql<number>`count(*)::int` }).from(competitions),
    db.select({ c: sql<number>`count(*)::int` }).from(seasons),
    db.select({ c: sql<number>`count(*)::int` }).from(archiveTeams),
    db.select({ c: sql<number>`count(*)::int` }).from(venues),
    db.select({ c: sql<number>`count(*)::int` }).from(players),
    db.select({ c: sql<number>`count(*)::int` }).from(archiveMatches),
    db.select({ c: sql<number>`count(*)::int` }).from(archiveMatchEvents),
    db.select({ c: sql<number>`count(*)::int` }).from(archiveMatchStats),
    db.select({ c: sql<number>`count(*)::int` }).from(externalIdMappings),
    db.select({ c: sql<number>`count(*)::int` }).from(entityAliasOverrides),
    db.select({ c: sql<number>`count(*)::int` }).from(rawProviderPayloads),
    db
      .select({ c: sql<number>`count(*)::int` })
      .from(quarantinePayloads)
      .where(eq(quarantinePayloads.status, 'pending')),
    db
      .select({ c: sql<number>`count(*)::int` })
      .from(archiveMatches)
      .where(or(eq(archiveMatches.status, 'LIVE'), eq(archiveMatches.status, 'HALFTIME'))),
    db
      .select({ c: sql<number>`count(*)::int` })
      .from(archiveMatches)
      .where(
        and(
          eq(archiveMatches.status, 'SCHEDULED'),
          gte(archiveMatches.kickoffUtc, new Date()),
          lte(archiveMatches.kickoffUtc, new Date(Date.now() + 2 * 60 * 60 * 1000))
        )
      ),
  ]);

  const liveMatches = liveMatchCount[0]?.c || 0;
  const upcoming2h = upcomingSoonCount[0]?.c || 0;

  return {
    engine: 'postgresql_canonical_v1',
    timezoneStandard: 'UTC (TIMESTAMPTZ)',
    partitioningMigration: '/db/migrations/canonical_global_archive.sql',
    adaptiveLivePollMs: getAdaptivePollIntervalMs(liveMatches, upcoming2h),
    counts: {
      confederations: confCount[0]?.c || 0,
      countries: countryCount[0]?.c || 0,
      competitions: compCount[0]?.c || 0,
      seasons: seasonCount[0]?.c || 0,
      teams: teamCount[0]?.c || 0,
      venues: venueCount[0]?.c || 0,
      players: playerCount[0]?.c || 0,
      matches: matchCount[0]?.c || 0,
      events: eventCount[0]?.c || 0,
      stats: statCount[0]?.c || 0,
      externalIdMappings: extMapCount[0]?.c || 0,
      aliasOverrides: aliasCount[0]?.c || 0,
      rawPayloads: rawCount[0]?.c || 0,
      quarantinePending: quarantinePendingCount[0]?.c || 0,
      liveMatches,
      upcomingWithin2h: upcoming2h,
    },
    providers: getProviderQuotaMatrix(),
  };
}

export async function listCheckpoints(limit = 100) {
  return db
    .select()
    .from(ingestionCheckpoints)
    .orderBy(desc(ingestionCheckpoints.updatedAt))
    .limit(Math.min(300, Math.max(1, limit)));
}

export async function queryArchiveMatches(params: {
  team?: string;
  competitionId?: string;
  season?: string;
  from?: string;
  to?: string;
  status?: string;
  limit?: number;
  offset?: number;
}) {
  const safeLimit = Math.min(200, Math.max(1, params.limit || 50));
  const safeOffset = Math.max(0, params.offset || 0);
  const conditions = [];

  if (params.competitionId?.trim()) {
    conditions.push(eq(archiveMatches.competitionId, params.competitionId.trim()));
  }
  if (params.season?.trim()) {
    conditions.push(ilike(archiveMatches.seasonId, `%${slugifyKey(params.season.trim())}%`));
  }
  if (params.status?.trim()) {
    conditions.push(eq(archiveMatches.status, params.status.trim().toUpperCase()));
  }
  if (params.from?.trim()) {
    const d = new Date(params.from.trim());
    if (!Number.isNaN(d.getTime())) conditions.push(gte(archiveMatches.kickoffUtc, d));
  }
  if (params.to?.trim()) {
    const d = new Date(params.to.trim());
    if (!Number.isNaN(d.getTime())) conditions.push(lte(archiveMatches.kickoffUtc, d));
  }

  let teamIds: string[] = [];
  if (params.team?.trim()) {
    const q = `%${params.team.trim()}%`;
    const matchedTeams = await db
      .select({ teamId: archiveTeams.teamId })
      .from(archiveTeams)
      .where(or(eq(archiveTeams.teamId, params.team.trim()), ilike(archiveTeams.canonicalName, q)))
      .limit(20);
    teamIds = matchedTeams.map((t) => t.teamId);
    if (teamIds.length === 0) return { total: 0, items: [] };
    conditions.push(
      or(
        ...teamIds.map((tid) => eq(archiveMatches.homeTeamId, tid)),
        ...teamIds.map((tid) => eq(archiveMatches.awayTeamId, tid))
      )
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const rows = await db
    .select()
    .from(archiveMatches)
    .where(whereClause)
    .orderBy(desc(archiveMatches.kickoffUtc))
    .limit(safeLimit)
    .offset(safeOffset);

  const countRes = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(archiveMatches)
    .where(whereClause);

  if (rows.length === 0) return { total: countRes[0]?.c || 0, items: [] };

  const allTeamIds = Array.from(new Set(rows.flatMap((r) => [r.homeTeamId, r.awayTeamId])));
  const allCompIds = Array.from(new Set(rows.map((r) => r.competitionId)));
  const allMatchIds = rows.map((r) => r.matchId);

  const [teamRows, compRows, statRows] = await Promise.all([
    db.select().from(archiveTeams).where(or(...allTeamIds.map((id) => eq(archiveTeams.teamId, id)))),
    db.select().from(competitions).where(or(...allCompIds.map((id) => eq(competitions.competitionId, id)))),
    db.select().from(archiveMatchStats).where(or(...allMatchIds.map((id) => eq(archiveMatchStats.matchId, id)))),
  ]);

  const teamMap = new Map(teamRows.map((t) => [t.teamId, t]));
  const compMap = new Map(compRows.map((c) => [c.competitionId, c]));
  const statMap = new Map<string, typeof statRows>();
  for (const s of statRows) {
    const arr = statMap.get(s.matchId) || [];
    arr.push(s);
    statMap.set(s.matchId, arr);
  }

  const items = rows.map((r) => ({
    ...r,
    kickoffUtc: r.kickoffUtc.toISOString(),
    homeTeamName: teamMap.get(r.homeTeamId)?.canonicalName || r.homeTeamId,
    awayTeamName: teamMap.get(r.awayTeamId)?.canonicalName || r.awayTeamId,
    competitionName: compMap.get(r.competitionId)?.canonicalName || r.competitionId,
    competitionCategory: compMap.get(r.competitionId)?.category || 'other',
    stats: statMap.get(r.matchId) || [],
  }));

  return { total: countRes[0]?.c || items.length, items };
}

export async function queryHeadToHead(params: { teamA: string; teamB: string; limit?: number }) {
  const safeLimit = Math.min(100, Math.max(1, params.limit || 20));
  const [aTeams, bTeams] = await Promise.all([
    db
      .select({ teamId: archiveTeams.teamId, name: archiveTeams.canonicalName })
      .from(archiveTeams)
      .where(
        or(eq(archiveTeams.teamId, params.teamA.trim()), ilike(archiveTeams.canonicalName, `%${params.teamA.trim()}%`))
      )
      .limit(10),
    db
      .select({ teamId: archiveTeams.teamId, name: archiveTeams.canonicalName })
      .from(archiveTeams)
      .where(
        or(eq(archiveTeams.teamId, params.teamB.trim()), ilike(archiveTeams.canonicalName, `%${params.teamB.trim()}%`))
      )
      .limit(10),
  ]);

  if (aTeams.length === 0 || bTeams.length === 0) {
    return { teamA: params.teamA, teamB: params.teamB, meetings: 0, summary: { teamAWins: 0, draws: 0, teamBWins: 0 }, matches: [] };
  }

  const aIds = new Set(aTeams.map((t) => t.teamId));
  const bIds = new Set(bTeams.map((t) => t.teamId));

  const pairConditions = [];
  for (const a of aIds) {
    for (const b of bIds) {
      pairConditions.push(and(eq(archiveMatches.homeTeamId, a), eq(archiveMatches.awayTeamId, b)));
      pairConditions.push(and(eq(archiveMatches.homeTeamId, b), eq(archiveMatches.awayTeamId, a)));
    }
  }

  const rows = await db
    .select()
    .from(archiveMatches)
    .where(or(...pairConditions))
    .orderBy(desc(archiveMatches.kickoffUtc))
    .limit(safeLimit);

  let teamAWins = 0;
  let teamBWins = 0;
  let draws = 0;

  for (const r of rows) {
    if (r.winnerSide === 'draw') draws += 1;
    else if (r.winnerSide === 'home') {
      if (aIds.has(r.homeTeamId)) teamAWins += 1;
      else teamBWins += 1;
    } else if (r.winnerSide === 'away') {
      if (aIds.has(r.awayTeamId)) teamAWins += 1;
      else teamBWins += 1;
    }
  }

  return {
    teamA: aTeams[0].name,
    teamB: bTeams[0].name,
    meetings: rows.length,
    summary: { teamAWins, draws, teamBWins },
    matches: rows.map((r) => ({
      matchId: r.matchId,
      kickoffUtc: r.kickoffUtc.toISOString(),
      status: r.status,
      homeTeamId: r.homeTeamId,
      awayTeamId: r.awayTeamId,
      homeGoals: r.homeGoals,
      awayGoals: r.awayGoals,
      winnerSide: r.winnerSide,
      competitionId: r.competitionId,
      seasonId: r.seasonId,
    })),
  };
}
