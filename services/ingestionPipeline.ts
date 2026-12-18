import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { matches, syncState, teams } from '../src/db/schema.ts';
import { getFixturesAndLiveScores } from './footballDataService.js';

export interface NormalizedMatchInput {
  matchId?: string;
  competition: string;
  season?: string;
  kickoffUtc: Date | string;
  status: 'SCHEDULED' | 'IN_PLAY' | 'FINISHED' | 'POSTPONED';
  homeName: string;
  awayName: string;
  homeGoals?: number | null;
  awayGoals?: number | null;
  htHomeGoals?: number | null;
  htAwayGoals?: number | null;
  stats?: {
    xgHome?: number | null;
    xgAway?: number | null;
    shotsHome?: number | null;
    shotsAway?: number | null;
    cornersHome?: number | null;
    cornersAway?: number | null;
    cardsHome?: number | null;
    cardsAway?: number | null;
    missingPlayersHome?: string[];
    missingPlayersAway?: string[];
  };
  rawPayload?: unknown;
  sourceProvider?: string;
}

const TEAM_ALIAS_MAP: Record<string, { id: string; canonical: string; short: string }> = {
  arsenal: { id: 'arsenal', canonical: 'Arsenal', short: 'ARS' },
  'arsenal fc': { id: 'arsenal', canonical: 'Arsenal', short: 'ARS' },
  chelsea: { id: 'chelsea', canonical: 'Chelsea', short: 'CHE' },
  'chelsea fc': { id: 'chelsea', canonical: 'Chelsea', short: 'CHE' },
  liverpool: { id: 'liverpool', canonical: 'Liverpool', short: 'LIV' },
  'liverpool fc': { id: 'liverpool', canonical: 'Liverpool', short: 'LIV' },
  'man city': { id: 'manchester-city', canonical: 'Manchester City', short: 'MCI' },
  'manchester city': { id: 'manchester-city', canonical: 'Manchester City', short: 'MCI' },
  'manchester city fc': { id: 'manchester-city', canonical: 'Manchester City', short: 'MCI' },
  'man utd': { id: 'manchester-united', canonical: 'Manchester United', short: 'MUN' },
  'man united': { id: 'manchester-united', canonical: 'Manchester United', short: 'MUN' },
  'manchester utd': { id: 'manchester-united', canonical: 'Manchester United', short: 'MUN' },
  'manchester united': { id: 'manchester-united', canonical: 'Manchester United', short: 'MUN' },
  'manchester united fc': { id: 'manchester-united', canonical: 'Manchester United', short: 'MUN' },
  spurs: { id: 'tottenham-hotspur', canonical: 'Tottenham Hotspur', short: 'TOT' },
  tottenham: { id: 'tottenham-hotspur', canonical: 'Tottenham Hotspur', short: 'TOT' },
  'tottenham hotspur': { id: 'tottenham-hotspur', canonical: 'Tottenham Hotspur', short: 'TOT' },
  newcastle: { id: 'newcastle-united', canonical: 'Newcastle United', short: 'NEW' },
  'newcastle utd': { id: 'newcastle-united', canonical: 'Newcastle United', short: 'NEW' },
  'newcastle united': { id: 'newcastle-united', canonical: 'Newcastle United', short: 'NEW' },
  'aston villa': { id: 'aston-villa', canonical: 'Aston Villa', short: 'AVL' },
  wolves: { id: 'wolverhampton-wanderers', canonical: 'Wolverhampton Wanderers', short: 'WOL' },
  'wolverhampton wanderers': { id: 'wolverhampton-wanderers', canonical: 'Wolverhampton Wanderers', short: 'WOL' },
  'west ham': { id: 'west-ham-united', canonical: 'West Ham United', short: 'WHU' },
  'west ham united': { id: 'west-ham-united', canonical: 'West Ham United', short: 'WHU' },
  brighton: { id: 'brighton-hove-albion', canonical: 'Brighton & Hove Albion', short: 'BHA' },
  'real madrid': { id: 'real-madrid', canonical: 'Real Madrid', short: 'RMA' },
  'real madrid cf': { id: 'real-madrid', canonical: 'Real Madrid', short: 'RMA' },
  barcelona: { id: 'barcelona', canonical: 'Barcelona', short: 'BAR' },
  'fc barcelona': { id: 'barcelona', canonical: 'Barcelona', short: 'BAR' },
  barca: { id: 'barcelona', canonical: 'Barcelona', short: 'BAR' },
  atletico: { id: 'atletico-madrid', canonical: 'Atletico Madrid', short: 'ATM' },
  'atletico madrid': { id: 'atletico-madrid', canonical: 'Atletico Madrid', short: 'ATM' },
  'atletico de madrid': { id: 'atletico-madrid', canonical: 'Atletico Madrid', short: 'ATM' },
  bayern: { id: 'bayern-munich', canonical: 'Bayern Munich', short: 'BAY' },
  'bayern munich': { id: 'bayern-munich', canonical: 'Bayern Munich', short: 'BAY' },
  'fc bayern munchen': { id: 'bayern-munich', canonical: 'Bayern Munich', short: 'BAY' },
  'fc bayern munich': { id: 'bayern-munich', canonical: 'Bayern Munich', short: 'BAY' },
  dortmund: { id: 'borussia-dortmund', canonical: 'Borussia Dortmund', short: 'BVB' },
  'borussia dortmund': { id: 'borussia-dortmund', canonical: 'Borussia Dortmund', short: 'BVB' },
  leverkusen: { id: 'bayer-leverkusen', canonical: 'Bayer Leverkusen', short: 'B04' },
  'bayer leverkusen': { id: 'bayer-leverkusen', canonical: 'Bayer Leverkusen', short: 'B04' },
  psg: { id: 'paris-saint-germain', canonical: 'Paris Saint-Germain', short: 'PSG' },
  'paris sg': { id: 'paris-saint-germain', canonical: 'Paris Saint-Germain', short: 'PSG' },
  'paris saint germain': { id: 'paris-saint-germain', canonical: 'Paris Saint-Germain', short: 'PSG' },
  'paris saint-germain': { id: 'paris-saint-germain', canonical: 'Paris Saint-Germain', short: 'PSG' },
  inter: { id: 'inter-milan', canonical: 'Inter Milan', short: 'INT' },
  'inter milan': { id: 'inter-milan', canonical: 'Inter Milan', short: 'INT' },
  internazionale: { id: 'inter-milan', canonical: 'Inter Milan', short: 'INT' },
  'fc internazionale milano': { id: 'inter-milan', canonical: 'Inter Milan', short: 'INT' },
  milan: { id: 'ac-milan', canonical: 'AC Milan', short: 'MIL' },
  'ac milan': { id: 'ac-milan', canonical: 'AC Milan', short: 'MIL' },
  juventus: { id: 'juventus', canonical: 'Juventus', short: 'JUV' },
  napoli: { id: 'napoli', canonical: 'Napoli', short: 'NAP' },
};

function stripDiacritics(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

export function slugify(input: string): string {
  return stripDiacritics(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function normalizeTeamIdentity(rawName: string): {
  teamId: string;
  canonicalName: string;
  shortName: string;
} {
  const cleaned = stripDiacritics(String(rawName || 'Unknown Team').trim()).replace(/\s+/g, ' ');
  const key = cleaned.toLowerCase();
  const alias = TEAM_ALIAS_MAP[key];
  if (alias) {
    return {
      teamId: alias.id,
      canonicalName: alias.canonical,
      shortName: alias.short,
    };
  }

  const strippedSuffix = key
    .replace(/\b(fc|cf|sc|ac|afc|fk|sk|bk)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const aliasStripped = TEAM_ALIAS_MAP[strippedSuffix];
  if (aliasStripped) {
    return {
      teamId: aliasStripped.id,
      canonicalName: aliasStripped.canonical,
      shortName: aliasStripped.short,
    };
  }

  const slug = slugify(strippedSuffix || cleaned) || 'unknown-team';
  const words = (strippedSuffix || cleaned).split(' ').filter(Boolean);
  const shortName =
    words.length >= 2
      ? `${words[0].slice(0, 2)}${words[1].slice(0, 1)}`.toUpperCase()
      : cleaned.slice(0, 3).toUpperCase();

  return {
    teamId: slug,
    canonicalName: cleaned,
    shortName: shortName || 'TBD',
  };
}

export function normalizeCompetitionName(rawCompetition: string): string {
  const clean = String(rawCompetition || '').trim();
  if (!clean || clean.toLowerCase() === 'unspecified competition') {
    return 'Global Football';
  }
  const lower = clean.toLowerCase();
  if (lower.includes('premier league') || lower === 'epl' || lower === 'pl') {
    return 'Premier League';
  }
  if (lower.includes('la liga') || lower === 'primera division' || lower === 'pd') {
    return 'La Liga';
  }
  if (lower.includes('serie a') || lower === 'sa') {
    return 'Serie A';
  }
  if (lower.includes('bundesliga') || lower === 'bl1') {
    return 'Bundesliga';
  }
  if (lower.includes('ligue 1') || lower === 'fl1') {
    return 'Ligue 1';
  }
  if (lower.includes('champions league') && !lower.includes('caf')) {
    return 'UEFA Champions League';
  }
  if (lower.includes('europa league')) {
    return 'UEFA Europa League';
  }
  return clean;
}

export function buildDeterministicMatchId(
  competition: string,
  kickoffUtc: Date | string,
  homeName: string,
  awayName: string,
): string {
  const compSlug = slugify(normalizeCompetitionName(competition)) || 'football';
  const dateObj = kickoffUtc instanceof Date ? kickoffUtc : new Date(kickoffUtc);
  const validDate = Number.isNaN(dateObj.getTime()) ? new Date() : dateObj;
  const datePart = validDate.toISOString().slice(0, 10);
  const homeId = normalizeTeamIdentity(homeName).teamId;
  const awayId = normalizeTeamIdentity(awayName).teamId;
  return `${compSlug}_${datePart}_${homeId}_vs_${awayId}`;
}

export function computeStatsCompleteness(input: NormalizedMatchInput): number {
  let score = 20; // base fixture identity
  const kickoff = input.kickoffUtc instanceof Date ? input.kickoffUtc : new Date(input.kickoffUtc);
  if (!Number.isNaN(kickoff.getTime())) score += 15;
  if (input.competition && normalizeCompetitionName(input.competition) !== 'Global Football') {
    score += 10;
  }
  if (typeof input.homeGoals === 'number' && typeof input.awayGoals === 'number') {
    score += 25;
  }
  if (typeof input.htHomeGoals === 'number' && typeof input.htAwayGoals === 'number') {
    score += 10;
  }
  const s = input.stats;
  if (s) {
    if (typeof s.xgHome === 'number' && typeof s.xgAway === 'number') score += 8;
    if (typeof s.shotsHome === 'number' && typeof s.shotsAway === 'number') score += 6;
    if (typeof s.cornersHome === 'number' && typeof s.cornersAway === 'number') score += 3;
    if (typeof s.cardsHome === 'number' && typeof s.cardsAway === 'number') score += 3;
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

function deriveSeasonFromDate(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth() + 1;
  return m >= 7 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

export async function upsertNormalizedMatch(input: NormalizedMatchInput): Promise<{
  matchId: string;
  homeTeamId: string;
  awayTeamId: string;
}> {
  const competition = normalizeCompetitionName(input.competition);
  const kickoffDate =
    input.kickoffUtc instanceof Date ? input.kickoffUtc : new Date(input.kickoffUtc || Date.now());
  const safeKickoff = Number.isNaN(kickoffDate.getTime()) ? new Date() : kickoffDate;

  const homeIdent = normalizeTeamIdentity(input.homeName);
  const awayIdent = normalizeTeamIdentity(input.awayName);
  const matchId =
    input.matchId ||
    buildDeterministicMatchId(competition, safeKickoff, homeIdent.canonicalName, awayIdent.canonicalName);

  const season = input.season || deriveSeasonFromDate(safeKickoff);
  const completeness = computeStatsCompleteness(input);

  // Upsert Teams safely without throwing if SQL isn't available
  for (const ident of [homeIdent, awayIdent]) {
    await db
      .insert(teams)
      .values({
        teamId: ident.teamId,
        canonicalName: ident.canonicalName,
        shortName: ident.shortName,
        aliasesJson: JSON.stringify([ident.canonicalName]),
        league: competition,
      })
      .onConflictDoUpdate({
        target: teams.teamId,
        set: {
          canonicalName: ident.canonicalName,
          shortName: ident.shortName,
          league:
            competition !== 'Global Football'
              ? competition
              : sql`${teams.league}`,
          updatedAt: new Date(),
        },
      });
  }

  await db
    .insert(matches)
    .values({
      matchId,
      competition,
      season,
      kickoffUtc: safeKickoff,
      status: input.status,
      homeTeamId: homeIdent.teamId,
      awayTeamId: awayIdent.teamId,
      homeName: homeIdent.canonicalName,
      awayName: awayIdent.canonicalName,
      homeGoals: typeof input.homeGoals === 'number' ? input.homeGoals : null,
      awayGoals: typeof input.awayGoals === 'number' ? input.awayGoals : null,
      htHomeGoals: typeof input.htHomeGoals === 'number' ? input.htHomeGoals : null,
      htAwayGoals: typeof input.htAwayGoals === 'number' ? input.htAwayGoals : null,
      statsJson: JSON.stringify(input.stats || {}),
      rawPayloadJson: JSON.stringify(input.rawPayload || {}),
      statsCompleteness: completeness,
      sourceProvider: input.sourceProvider || 'web',
    })
    .onConflictDoUpdate({
      target: matches.matchId,
      set: {
        status: input.status,
        kickoffUtc: safeKickoff,
        homeGoals:
          typeof input.homeGoals === 'number'
            ? input.homeGoals
            : sql`${matches.homeGoals}`,
        awayGoals:
          typeof input.awayGoals === 'number'
            ? input.awayGoals
            : sql`${matches.awayGoals}`,
        htHomeGoals:
          typeof input.htHomeGoals === 'number'
            ? input.htHomeGoals
            : sql`${matches.htHomeGoals}`,
        htAwayGoals:
          typeof input.htAwayGoals === 'number'
            ? input.htAwayGoals
            : sql`${matches.htAwayGoals}`,
        statsJson:
          input.stats && Object.keys(input.stats).length > 0
            ? JSON.stringify(input.stats)
            : sql`${matches.statsJson}`,
        statsCompleteness: sql`GREATEST(${matches.statsCompleteness}, ${completeness})`,
        updatedAt: new Date(),
      },
    });

  return {
    matchId,
    homeTeamId: homeIdent.teamId,
    awayTeamId: awayIdent.teamId,
  };
}

/**
 * Rate-limited HTTP GET with jittered exponential backoff on 429 / 5xx responses
 * and PostgreSQL sync_state checkpoint tracking.
 */
async function fetchWithRateLimitBackoff(
  url: string,
  headers: Record<string, string>,
  syncKey: string,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; error?: string }> {
  const existing = await db
    .select()
    .from(syncState)
    .where(eq(syncState.syncKey, syncKey))
    .limit(1);

  const row = existing[0];
  if (row?.backoffUntilUtc && row.backoffUntilUtc.getTime() > Date.now()) {
    return {
      ok: false,
      status: 429,
      data: null,
      error: `Respecting rate-limit backoff until ${row.backoffUntilUtc.toISOString()}`,
    };
  }

  let lastStatus = 0;
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) {
      const delay = 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, delay));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      lastStatus = res.status;
      if (res.ok) {
        const json = (await res.json()) as Record<string, unknown>;
        return { ok: true, status: res.status, data: json };
      }
      lastErr = `HTTP ${res.status}`;
      if (res.status !== 429 && res.status < 500) {
        break;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'Network error';
    } finally {
      clearTimeout(timer);
    }
  }

  const nextErrors = (row?.consecutiveErrors || 0) + 1;
  const backoffMinutes = Math.min(30, Math.pow(2, nextErrors));
  const backoffUntil = new Date(Date.now() + backoffMinutes * 60 * 1000);

  await db
    .insert(syncState)
    .values({
      syncKey,
      source: syncKey.split(':')[0] || 'api',
      competition: syncKey.split(':')[1] || 'ALL',
      season: syncKey.split(':')[2] || 'current',
      lastSyncedUtc: new Date(),
      backoffUntilUtc: backoffUntil,
      consecutiveErrors: nextErrors,
      lastError: lastErr || `HTTP ${lastStatus}`,
    })
    .onConflictDoUpdate({
      target: syncState.syncKey,
      set: {
        lastSyncedUtc: new Date(),
        backoffUntilUtc: backoffUntil,
        consecutiveErrors: nextErrors,
        lastError: lastErr || `HTTP ${lastStatus}`,
      },
    });

  return { ok: false, status: lastStatus, data: null, error: lastErr };
}

function parseScoreString(score: string | null | undefined): { home: number | null; away: number | null } {
  if (!score) return { home: null, away: null };
  const match = String(score).match(/(\d+)\s*[-:]\s*(\d+)/);
  if (!match) return { home: null, away: null };
  return { home: Number(match[1]), away: Number(match[2]) };
}

/**
 * Ingests structured form & H2H match histories returned by live football search/API context
 * into normalized PostgreSQL matches so team history grows organically across sessions.
 */
export async function ingestMatchContextIntoMemory(context: {
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc?: string | null;
  homeForm?: {
    overallLast5?: {
      matchHistory?: Array<{
        goalsFor?: number | null;
        goalsAgainst?: number | null;
        opponent?: string;
        isHome?: boolean;
        date?: string | null;
      }>;
    };
  } | null;
  awayForm?: {
    overallLast5?: {
      matchHistory?: Array<{
        goalsFor?: number | null;
        goalsAgainst?: number | null;
        opponent?: string;
        isHome?: boolean;
        date?: string | null;
      }>;
    };
  } | null;
  h2h?: {
    recentMeetings?: Array<{
      date?: string;
      competition?: string;
      home?: string;
      away?: string;
      score?: string;
    }>;
  } | null;
  structuredProvider?: string | null;
}): Promise<number> {
  let count = 0;
  const comp = normalizeCompetitionName(context.competition);

  const ingestSideHistory = async (
    teamName: string,
    history?: Array<{
      goalsFor?: number | null;
      goalsAgainst?: number | null;
      opponent?: string;
      isHome?: boolean;
      date?: string | null;
    }>,
  ) => {
    if (!Array.isArray(history)) return;
    for (let i = 0; i < history.length; i += 1) {
      const pt = history[i];
      if (!pt?.opponent || typeof pt.goalsFor !== 'number' || typeof pt.goalsAgainst !== 'number') {
        continue;
      }
      const isHome = pt.isHome !== false;
      const fallbackDate = new Date(Date.now() - (history.length - i) * 7 * 86400_000);
      const dt = pt.date ? new Date(pt.date) : fallbackDate;
      const safeDt = Number.isNaN(dt.getTime()) ? fallbackDate : dt;
      // Ensure ingested form history stays strictly in the past relative to kickoff
      if (safeDt.getTime() >= Date.now()) continue;

      await upsertNormalizedMatch({
        competition: comp,
        kickoffUtc: safeDt,
        status: 'FINISHED',
        homeName: isHome ? teamName : pt.opponent,
        awayName: isHome ? pt.opponent : teamName,
        homeGoals: isHome ? pt.goalsFor : pt.goalsAgainst,
        awayGoals: isHome ? pt.goalsAgainst : pt.goalsFor,
        rawPayload: pt,
        sourceProvider: context.structuredProvider || 'match_context',
      });
      count += 1;
    }
  };

  await ingestSideHistory(context.homeTeam, context.homeForm?.overallLast5?.matchHistory);
  await ingestSideHistory(context.awayTeam, context.awayForm?.overallLast5?.matchHistory);

  if (Array.isArray(context.h2h?.recentMeetings)) {
    for (const meeting of context.h2h.recentMeetings) {
      if (!meeting.home || !meeting.away || !meeting.score) continue;
      const parsed = parseScoreString(meeting.score);
      if (parsed.home === null || parsed.away === null) continue;
      const dt = meeting.date ? new Date(meeting.date) : new Date(Date.now() - 120 * 86400_000);
      const safeDt = Number.isNaN(dt.getTime()) ? new Date(Date.now() - 120 * 86400_000) : dt;

      await upsertNormalizedMatch({
        competition: normalizeCompetitionName(meeting.competition || comp),
        kickoffUtc: safeDt,
        status: 'FINISHED',
        homeName: meeting.home,
        awayName: meeting.away,
        homeGoals: parsed.home,
        awayGoals: parsed.away,
        rawPayload: meeting,
        sourceProvider: context.structuredProvider || 'h2h',
      });
      count += 1;
    }
  }

  return count;
}

/**
 * Recomputes chronological Elo ratings + attack/defense strengths across all finished matches
 * in PostgreSQL (`ORDER BY kickoff_utc ASC` — zero future leakage).
 */
export async function recomputeChronologicalTeamRatings(): Promise<{
  matchesProcessed: number;
  teamsUpdated: number;
}> {
  const finished = await db
    .select()
    .from(matches)
    .where(eq(matches.status, 'FINISHED'))
    .orderBy(asc(matches.kickoffUtc));

  const eloMap = new Map<string, number>();
  const attackMap = new Map<string, number>();
  const defenseMap = new Map<string, number>();

  const K = 24;
  const HOME_ADV = 65;

  for (const m of finished) {
    if (m.homeGoals === null || m.awayGoals === null) continue;
    const hElo = eloMap.get(m.homeTeamId) ?? 1500;
    const aElo = eloMap.get(m.awayTeamId) ?? 1500;
    const expectedHome = 1 / (1 + Math.pow(10, (aElo - (hElo + HOME_ADV)) / 400));
    const actualHome = m.homeGoals > m.awayGoals ? 1 : m.homeGoals === m.awayGoals ? 0.5 : 0;
    const marginMult = Math.min(1.6, 1 + 0.15 * Math.abs(m.homeGoals - m.awayGoals));
    const delta = K * marginMult * (actualHome - expectedHome);

    eloMap.set(m.homeTeamId, Number((hElo + delta).toFixed(2)));
    eloMap.set(m.awayTeamId, Number((aElo - delta).toFixed(2)));

    const prevHAtk = attackMap.get(m.homeTeamId) ?? 1.35;
    const prevHDef = defenseMap.get(m.homeTeamId) ?? 1.15;
    const prevAAtk = attackMap.get(m.awayTeamId) ?? 1.25;
    const prevADef = defenseMap.get(m.awayTeamId) ?? 1.25;

    attackMap.set(m.homeTeamId, Number((prevHAtk * 0.85 + m.homeGoals * 0.15).toFixed(3)));
    defenseMap.set(m.homeTeamId, Number((prevHDef * 0.85 + m.awayGoals * 0.15).toFixed(3)));
    attackMap.set(m.awayTeamId, Number((prevAAtk * 0.85 + m.awayGoals * 0.15).toFixed(3)));
    defenseMap.set(m.awayTeamId, Number((prevADef * 0.85 + m.homeGoals * 0.15).toFixed(3)));
  }

  for (const [teamId, elo] of eloMap.entries()) {
    await db
      .update(teams)
      .set({
        currentElo: elo,
        attackRating: attackMap.get(teamId) ?? 1.35,
        defenseRating: defenseMap.get(teamId) ?? 1.15,
        updatedAt: new Date(),
      })
      .where(eq(teams.teamId, teamId));
  }

  return {
    matchesProcessed: finished.length,
    teamsUpdated: eloMap.size,
  };
}

/**
 * Incremental & Backfill Web/API Collector.
 * Pulls structured leagues from football-data.org (if configured) and today's global slate
 * with sync_state checkpoints and backoff protection.
 */
export async function runIncrementalIngestionSync(options?: {
  competitions?: string[];
  includeCompletedBackfill?: boolean;
}): Promise<{
  ok: boolean;
  upsertedCount: number;
  sourcesSynced: string[];
  skippedCheckpoints: string[];
  errors: string[];
  ratingsUpdated: { matchesProcessed: number; teamsUpdated: number };
}> {
  let upsertedCount = 0;
  const sourcesSynced: string[] = [];
  const skippedCheckpoints: string[] = [];
  const errors: string[] = [];

  const targetCodes = options?.competitions && options.competitions.length > 0
    ? options.competitions
    : ['PL', 'PD', 'SA', 'BL1', 'FL1', 'CL'];

  const fdKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
  const seasonYear = new Date().getUTCMonth() + 1 >= 7
    ? new Date().getUTCFullYear()
    : new Date().getUTCFullYear() - 1;

  if (fdKey) {
    for (const code of targetCodes) {
      const syncKey = `football-data:${code}:${seasonYear}`;
      const existing = await db
        .select()
        .from(syncState)
        .where(eq(syncState.syncKey, syncKey))
        .limit(1);

      if (
        existing[0]?.completed &&
        !options?.includeCompletedBackfill &&
        existing[0].lastSyncedUtc &&
        Date.now() - existing[0].lastSyncedUtc.getTime() < 60 * 60 * 1000
      ) {
        skippedCheckpoints.push(syncKey);
        continue;
      }

      const url = `https://api.football-data.org/v4/competitions/${encodeURIComponent(code)}/matches`;
      const res = await fetchWithRateLimitBackoff(url, { 'X-Auth-Token': fdKey }, syncKey);
      if (!res.ok || !res.data) {
        if (res.error) errors.push(`${syncKey}: ${res.error}`);
        continue;
      }

      const rawMatches = Array.isArray(res.data.matches) ? res.data.matches : [];
      let batchUpserts = 0;
      for (const item of rawMatches as Array<Record<string, unknown>>) {
        const homeTeamObj = item.homeTeam as Record<string, unknown> | undefined;
        const awayTeamObj = item.awayTeam as Record<string, unknown> | undefined;
        const scoreObj = item.score as Record<string, unknown> | undefined;
        const ftObj = scoreObj?.fullTime as Record<string, unknown> | undefined;
        const htObj = scoreObj?.halfTime as Record<string, unknown> | undefined;
        const compObj = item.competition as Record<string, unknown> | undefined;

        const homeName = String(homeTeamObj?.shortName || homeTeamObj?.name || '').trim();
        const awayName = String(awayTeamObj?.shortName || awayTeamObj?.name || '').trim();
        if (!homeName || !awayName) continue;

        const rawStatus = String(item.status || 'SCHEDULED').toUpperCase();
        const status: NormalizedMatchInput['status'] =
          rawStatus === 'FINISHED'
            ? 'FINISHED'
            : rawStatus === 'IN_PLAY' || rawStatus === 'PAUSED'
              ? 'IN_PLAY'
              : rawStatus === 'POSTPONED' || rawStatus === 'CANCELLED'
                ? 'POSTPONED'
                : 'SCHEDULED';

        await upsertNormalizedMatch({
          competition: String(compObj?.name || code),
          season: `${seasonYear}-${seasonYear + 1}`,
          kickoffUtc: String(item.utcDate || new Date().toISOString()),
          status,
          homeName,
          awayName,
          homeGoals: typeof ftObj?.home === 'number' ? ftObj.home : null,
          awayGoals: typeof ftObj?.away === 'number' ? ftObj.away : null,
          htHomeGoals: typeof htObj?.home === 'number' ? htObj.home : null,
          htAwayGoals: typeof htObj?.away === 'number' ? htObj.away : null,
          rawPayload: item,
          sourceProvider: 'football-data.org',
        });
        batchUpserts += 1;
      }

      upsertedCount += batchUpserts;
      sourcesSynced.push(syncKey);

      await db
        .insert(syncState)
        .values({
          syncKey,
          source: 'football-data.org',
          competition: code,
          season: `${seasonYear}-${seasonYear + 1}`,
          lastCursor: String(rawMatches.length),
          lastSyncedUtc: new Date(),
          completed: false,
          consecutiveErrors: 0,
          lastError: '',
          recordsUpserted: batchUpserts,
        })
        .onConflictDoUpdate({
          target: syncState.syncKey,
          set: {
            lastCursor: String(rawMatches.length),
            lastSyncedUtc: new Date(),
            consecutiveErrors: 0,
            lastError: '',
            recordsUpserted: batchUpserts,
          },
        });
    }
  }

  // Free structured public ESPN Soccer collector (no API key required)
  // Covers Premier League, La Liga, Bundesliga, Serie A, Ligue 1, Champions League
  const espnLeagues = [
    { slug: 'eng.1', name: 'Premier League' },
    { slug: 'esp.1', name: 'La Liga' },
    { slug: 'ger.1', name: 'Bundesliga' },
    { slug: 'ita.1', name: 'Serie A' },
    { slug: 'fra.1', name: 'Ligue 1' },
    { slug: 'uefa.champions', name: 'UEFA Champions League' },
  ];

  const ingestEspnEvents = async (events: unknown[], fallbackCompName: string) => {
    let added = 0;
    for (const rawEv of events) {
      const ev = rawEv as Record<string, unknown>;
      const competitions = Array.isArray(ev.competitions)
        ? (ev.competitions as Array<Record<string, unknown>>)
        : [];
      const comp0 = competitions[0];
      const competitors = Array.isArray(comp0?.competitors)
        ? (comp0.competitors as Array<Record<string, unknown>>)
        : [];
      const homeComp = competitors.find((c) => c.homeAway === 'home') || competitors[0];
      const awayComp = competitors.find((c) => c.homeAway === 'away') || competitors[1];
      if (!homeComp || !awayComp) continue;

      const homeTeamObj = (homeComp.team || {}) as Record<string, unknown>;
      const awayTeamObj = (awayComp.team || {}) as Record<string, unknown>;
      const homeName = String(homeTeamObj.displayName || homeTeamObj.shortDisplayName || '').trim();
      const awayName = String(awayTeamObj.displayName || awayTeamObj.shortDisplayName || '').trim();
      if (!homeName || !awayName) continue;

      const statusObj = (ev.status as Record<string, unknown> | undefined) ||
        (comp0?.status as Record<string, unknown> | undefined);
      const statusType = (statusObj?.type || {}) as Record<string, unknown>;
      const stateStr = String(statusType.state || '').toLowerCase();
      const completedFlag = Boolean(statusType.completed);

      const status: NormalizedMatchInput['status'] =
        completedFlag || stateStr === 'post'
          ? 'FINISHED'
          : stateStr === 'in'
            ? 'IN_PLAY'
            : 'SCHEDULED';

      const parseEspnScore = (rawScore: unknown): number | null => {
        if (typeof rawScore === 'number' && Number.isFinite(rawScore)) return rawScore;
        if (typeof rawScore === 'string' && rawScore.trim() !== '' && !Number.isNaN(Number(rawScore))) {
          return Number(rawScore);
        }
        if (rawScore && typeof rawScore === 'object' && 'value' in rawScore) {
          const v = Number((rawScore as { value?: unknown }).value);
          return Number.isFinite(v) ? v : null;
        }
        return null;
      };

      const homeGoals = status === 'FINISHED' || status === 'IN_PLAY' ? parseEspnScore(homeComp.score) : null;
      const awayGoals = status === 'FINISHED' || status === 'IN_PLAY' ? parseEspnScore(awayComp.score) : null;

      await upsertNormalizedMatch({
        competition: fallbackCompName,
        season: `${seasonYear}-${seasonYear + 1}`,
        kickoffUtc: String(ev.date || new Date().toISOString()),
        status,
        homeName,
        awayName,
        homeGoals,
        awayGoals,
        rawPayload: { id: ev.id, name: ev.name, date: ev.date },
        sourceProvider: 'espn-public',
      });
      added += 1;
    }
    return added;
  };

  for (const lg of espnLeagues) {
    const syncKey = `espn:${lg.slug}:${seasonYear}`;
    const existing = await db
      .select()
      .from(syncState)
      .where(eq(syncState.syncKey, syncKey))
      .limit(1);

    if (
      existing[0]?.lastSyncedUtc &&
      !options?.includeCompletedBackfill &&
      Date.now() - existing[0].lastSyncedUtc.getTime() < 20 * 60 * 1000 &&
      (existing[0].recordsUpserted || 0) > 0
    ) {
      skippedCheckpoints.push(syncKey);
      continue;
    }

    const sbUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg.slug}/scoreboard`;
    const sbRes = await fetchWithRateLimitBackoff(sbUrl, {}, syncKey);
    let lgUpserted = 0;

    if (sbRes.ok && sbRes.data) {
      const events = Array.isArray(sbRes.data.events) ? sbRes.data.events : [];
      lgUpserted += await ingestEspnEvents(events, lg.name);
    }

    // Backfill team schedules for top teams in this league (up to 6 teams per sync cycle)
    const teamsUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg.slug}/teams`;
    const teamsRes = await fetchWithRateLimitBackoff(teamsUrl, {}, `${syncKey}:teams`);
    if (teamsRes.ok && teamsRes.data) {
      const sports = Array.isArray(teamsRes.data.sports)
        ? (teamsRes.data.sports as Array<Record<string, unknown>>)
        : [];
      const leaguesArr = Array.isArray(sports[0]?.leagues)
        ? (sports[0].leagues as Array<Record<string, unknown>>)
        : [];
      const teamEntries = Array.isArray(leaguesArr[0]?.teams)
        ? (leaguesArr[0].teams as Array<Record<string, unknown>>)
        : [];

      const sliceLimit = options?.includeCompletedBackfill ? 20 : 8;
      const schedulePromises = teamEntries.slice(0, sliceLimit).map(async (entry) => {
        const t = (entry.team || {}) as Record<string, unknown>;
        const tid = String(t.id || '').trim();
        if (!tid) return 0;
        const schedUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg.slug}/teams/${tid}/schedule`;
        try {
          const r = await fetch(schedUrl);
          if (!r.ok) return 0;
          const json = (await r.json()) as Record<string, unknown>;
          const evs = Array.isArray(json.events) ? json.events : [];
          return await ingestEspnEvents(evs, lg.name);
        } catch {
          return 0;
        }
      });

      const counts = await Promise.all(schedulePromises);
      lgUpserted += counts.reduce((a, b) => a + b, 0);
    }

    if (lgUpserted > 0) {
      upsertedCount += lgUpserted;
      sourcesSynced.push(syncKey);
      await db
        .insert(syncState)
        .values({
          syncKey,
          source: 'espn-public',
          competition: lg.name,
          season: `${seasonYear}-${seasonYear + 1}`,
          lastCursor: String(lgUpserted),
          lastSyncedUtc: new Date(),
          completed: false,
          consecutiveErrors: 0,
          lastError: '',
          recordsUpserted: lgUpserted,
        })
        .onConflictDoUpdate({
          target: syncState.syncKey,
          set: {
            lastCursor: String(lgUpserted),
            lastSyncedUtc: new Date(),
            consecutiveErrors: 0,
            lastError: '',
            recordsUpserted: lgUpserted,
          },
        });
    }
  }

  // Always sync live/upcoming slate from footballDataService (uses APIs or web search fallback)
  try {
    const slate = await getFixturesAndLiveScores({ bypassCache: false });
    const list = Array.isArray(slate.fixtures) ? slate.fixtures : [];
    for (const fix of list) {
      if (!fix.homeTeam || !fix.awayTeam) continue;
      const parsed = parseScoreString(fix.score);
      const rawStatus = String(fix.status || '').toUpperCase();
      const status: NormalizedMatchInput['status'] =
        rawStatus === 'FT' || rawStatus === 'FINISHED' || rawStatus === 'AET' || rawStatus === 'PEN'
          ? 'FINISHED'
          : rawStatus === 'LIVE' || rawStatus === '1H' || rawStatus === '2H' || rawStatus === 'HT' || rawStatus === 'IN_PLAY'
            ? 'IN_PLAY'
            : 'SCHEDULED';

      await upsertNormalizedMatch({
        competition: fix.competition || 'Global Football',
        kickoffUtc: fix.utcDate || new Date().toISOString(),
        status,
        homeName: fix.homeTeam,
        awayName: fix.awayTeam,
        homeGoals: parsed.home,
        awayGoals: parsed.away,
        rawPayload: fix,
        sourceProvider: fix.provider || slate.source || 'web_slate',
      });
      upsertedCount += 1;
    }
    sourcesSynced.push(`live-slate:${slate.source || 'web'}`);
    await db
      .insert(syncState)
      .values({
        syncKey: 'live-slate:today',
        source: slate.source || 'web_slate',
        competition: 'ALL',
        season: `${seasonYear}-${seasonYear + 1}`,
        lastCursor: String(list.length),
        lastSyncedUtc: new Date(),
        completed: false,
        consecutiveErrors: 0,
        lastError: '',
        recordsUpserted: list.length,
      })
      .onConflictDoUpdate({
        target: syncState.syncKey,
        set: {
          source: slate.source || 'web_slate',
          lastCursor: String(list.length),
          lastSyncedUtc: new Date(),
          consecutiveErrors: 0,
          lastError: '',
          recordsUpserted: list.length,
        },
      });
  } catch (err) {
    errors.push(err instanceof Error ? err.message : 'Live slate sync failed');
  }

  const ratingsUpdated = await recomputeChronologicalTeamRatings();

  return {
    ok: errors.length === 0 || upsertedCount > 0,
    upsertedCount,
    sourcesSynced,
    skippedCheckpoints,
    errors,
    ratingsUpdated,
  };
}

export async function getIngestionStats() {
  const [matchCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(matches);
  const [finishedCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(matches)
    .where(eq(matches.status, 'FINISHED'));
  const [teamCountRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(teams);
  const checkpoints = await db
    .select()
    .from(syncState)
    .orderBy(desc(syncState.lastSyncedUtc))
    .limit(10);

  return {
    totalMatches: matchCountRow?.count ?? 0,
    finishedMatches: finishedCountRow?.count ?? 0,
    totalTeams: teamCountRow?.count ?? 0,
    checkpoints,
  };
}

export interface UpcomingFixtureDto {
  id: string;
  competition: string;
  utcDate: string;
  status: string;
  homeTeam: string;
  awayTeam: string;
  score: string | null;
  provider: string;
}

const UPCOMING_ESPN_LEAGUES = [
  { slug: 'eng.1', name: 'Premier League' },
  { slug: 'esp.1', name: 'La Liga' },
  { slug: 'ger.1', name: 'Bundesliga' },
  { slug: 'ita.1', name: 'Serie A' },
  { slug: 'fra.1', name: 'Ligue 1' },
  { slug: 'uefa.champions', name: 'UEFA Champions League' },
];

async function refreshUpcomingFromEspnScoreboards(): Promise<void> {
  const parseEspnScore = (rawScore: unknown): number | null => {
    if (typeof rawScore === 'number' && Number.isFinite(rawScore)) return rawScore;
    if (typeof rawScore === 'string' && rawScore.trim() !== '' && !Number.isNaN(Number(rawScore))) {
      return Number(rawScore);
    }
    if (rawScore && typeof rawScore === 'object' && 'value' in rawScore) {
      const v = Number((rawScore as { value?: unknown }).value);
      return Number.isFinite(v) ? v : null;
    }
    return null;
  };

  await Promise.all(
    UPCOMING_ESPN_LEAGUES.map(async (lg) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      try {
        const res = await fetch(
          `https://site.api.espn.com/apis/site/v2/sports/soccer/${lg.slug}/scoreboard`,
          { signal: controller.signal },
        );
        if (!res.ok) return;
        const json = (await res.json()) as { events?: unknown[] };
        const events = Array.isArray(json.events) ? json.events : [];
        for (const rawEv of events) {
          const ev = rawEv as Record<string, unknown>;
          const competitions = Array.isArray(ev.competitions)
            ? (ev.competitions as Array<Record<string, unknown>>)
            : [];
          const comp0 = competitions[0];
          const competitors = Array.isArray(comp0?.competitors)
            ? (comp0.competitors as Array<Record<string, unknown>>)
            : [];
          const homeComp = competitors.find((c) => c.homeAway === 'home') || competitors[0];
          const awayComp = competitors.find((c) => c.homeAway === 'away') || competitors[1];
          if (!homeComp || !awayComp) continue;

          const homeTeamObj = (homeComp.team || {}) as Record<string, unknown>;
          const awayTeamObj = (awayComp.team || {}) as Record<string, unknown>;
          const homeName = String(
            homeTeamObj.displayName || homeTeamObj.shortDisplayName || '',
          ).trim();
          const awayName = String(
            awayTeamObj.displayName || awayTeamObj.shortDisplayName || '',
          ).trim();
          if (!homeName || !awayName) continue;

          const statusObj =
            (ev.status as Record<string, unknown> | undefined) ||
            (comp0?.status as Record<string, unknown> | undefined);
          const statusType = (statusObj?.type || {}) as Record<string, unknown>;
          const stateStr = String(statusType.state || '').toLowerCase();
          const completedFlag = Boolean(statusType.completed);

          const status: NormalizedMatchInput['status'] =
            completedFlag || stateStr === 'post'
              ? 'FINISHED'
              : stateStr === 'in'
                ? 'IN_PLAY'
                : 'SCHEDULED';

          await upsertNormalizedMatch({
            competition: lg.name,
            kickoffUtc: String(ev.date || new Date().toISOString()),
            status,
            homeName,
            awayName,
            homeGoals: status === 'FINISHED' || status === 'IN_PLAY' ? parseEspnScore(homeComp.score) : null,
            awayGoals: status === 'FINISHED' || status === 'IN_PLAY' ? parseEspnScore(awayComp.score) : null,
            rawPayload: { id: ev.id, name: ev.name, date: ev.date },
            sourceProvider: 'espn-public',
          });
        }
      } catch {
        // Non-fatal scoreboard fetch failure
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}

export async function listUpcomingMatches(options?: {
  limit?: number;
  refresh?: boolean;
}): Promise<UpcomingFixtureDto[]> {
  const limit = Math.min(24, Math.max(4, options?.limit ?? 12));
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);

  const queryUpcoming = async () =>
    db
      .select()
      .from(matches)
      .where(
        and(
          inArray(matches.status, ['SCHEDULED', 'IN_PLAY']),
          gte(matches.kickoffUtc, twoHoursAgo),
        ),
      )
      .orderBy(asc(matches.kickoffUtc))
      .limit(limit * 2);

  let rows = await queryUpcoming();
  const realRows = rows.filter(
    (r) => r.sourceProvider === 'espn-public' || r.sourceProvider === 'football-data' || r.sourceProvider === 'api-football',
  );

  if (options?.refresh || realRows.length < 6) {
    await refreshUpcomingFromEspnScoreboards();
    rows = await queryUpcoming();
  }

  const nowMs = Date.now();
  const sorted = [...rows].sort((a, b) => {
    const aReal = a.sourceProvider === 'espn-public' ? 0 : 1;
    const bReal = b.sourceProvider === 'espn-public' ? 0 : 1;
    if (aReal !== bReal) return aReal - bReal;
    return a.kickoffUtc.getTime() - b.kickoffUtc.getTime();
  });

  const seenPairs = new Set<string>();
  const fixtures: UpcomingFixtureDto[] = [];

  for (const row of sorted) {
    const pairKey = `${row.homeName.toLowerCase()}__${row.awayName.toLowerCase()}`;
    if (seenPairs.has(pairKey)) continue;

    // Exclude already-started non-live synthetic entries older than 15 minutes
    if (
      row.status === 'SCHEDULED' &&
      row.sourceProvider !== 'espn-public' &&
      row.kickoffUtc.getTime() < nowMs - 15 * 60 * 1000
    ) {
      continue;
    }

    seenPairs.add(pairKey);
    fixtures.push({
      id: row.matchId,
      competition: row.competition,
      utcDate: row.kickoffUtc.toISOString(),
      status: row.status === 'IN_PLAY' ? 'LIVE' : 'UPCOMING',
      homeTeam: row.homeName,
      awayTeam: row.awayName,
      score:
        row.status === 'IN_PLAY' && row.homeGoals !== null && row.awayGoals !== null
          ? `${row.homeGoals} - ${row.awayGoals}`
          : null,
      provider: row.sourceProvider,
    });

    if (fixtures.length >= limit) break;
  }

  return fixtures;
}

