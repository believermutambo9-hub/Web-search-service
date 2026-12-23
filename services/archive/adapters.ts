import crypto from 'node:crypto';

export type ProviderName =
  | 'api_football'
  | 'football_data_org'
  | 'sportmonks'
  | 'statsbomb'
  | 'opta'
  | 'csv_archive'
  | 'json_archive'
  | 'parquet_archive'
  | 'manual';

export type CompetitionCategory =
  | 'top_division'
  | 'lower_tier'
  | 'cup'
  | 'youth'
  | 'reserve'
  | 'international'
  | 'friendly'
  | 'womens'
  | 'other';

export interface NormalizedCompetitionRecord {
  externalId: string;
  name: string;
  shortName?: string;
  countryName?: string;
  countryCode?: string | null;
  confederationCode?: string | null;
  category: CompetitionCategory;
  tier?: number | null;
  gender?: 'men' | 'women' | 'mixed';
  isYouth?: boolean;
  isReserve?: boolean;
  isInternational?: boolean;
  logoUrl?: string;
}

export interface NormalizedVenueRecord {
  externalId?: string;
  name: string;
  city?: string;
  countryCode?: string | null;
  capacity?: number | null;
  surface?: string;
}

export interface NormalizedTeamRecord {
  externalId: string;
  name: string;
  shortName?: string;
  tla?: string;
  countryCode?: string | null;
  confederationCode?: string | null;
  isClub: boolean;
  isNational: boolean;
  isYouth?: boolean;
  isReserve?: boolean;
  gender?: 'men' | 'women' | 'mixed';
  foundedYear?: number | null;
  crestUrl?: string;
}

export interface NormalizedPlayerRecord {
  externalId: string;
  fullName: string;
  displayName?: string;
  nationalityCode?: string | null;
  position?: string;
}

export interface NormalizedEventRecord {
  providerEventKey: string;
  teamSide?: 'home' | 'away';
  teamExternalId?: string;
  teamName?: string;
  player?: NormalizedPlayerRecord;
  assistPlayer?: NormalizedPlayerRecord;
  minute: number;
  extraMinute?: number;
  period: '1H' | '2H' | 'ET1' | 'ET2' | 'PEN';
  eventType:
    | 'goal'
    | 'own_goal'
    | 'penalty'
    | 'shot'
    | 'card'
    | 'sub'
    | 'var'
    | 'offside'
    | 'corner'
    | 'foul'
    | 'other';
  detail?: string;
  scoreSnapshot?: string;
  rawJson?: Record<string, unknown>;
}

export interface NormalizedTeamStatRecord {
  side: 'home' | 'away';
  period: 'FT' | '1H' | '2H' | 'ET';
  shotsTotal?: number | null;
  shotsOnTarget?: number | null;
  xg?: number | null;
  possessionPct?: number | null;
  corners?: number | null;
  offsides?: number | null;
  fouls?: number | null;
  tackles?: number | null;
  yellowCards?: number | null;
  redCards?: number | null;
  goalKicks?: number | null;
  throwIns?: number | null;
  woodwork?: number | null;
  assists?: number | null;
  passesTotal?: number | null;
  passesAccurate?: number | null;
  saves?: number | null;
  extraMetrics?: Record<string, unknown>;
}

export interface NormalizedMatchRecord {
  externalId: string;
  provider: ProviderName;
  competition: NormalizedCompetitionRecord;
  seasonLabel: string;
  kickoffUtc: string; // ISO-8601 UTC string
  status: 'SCHEDULED' | 'LIVE' | 'HALFTIME' | 'FINISHED' | 'POSTPONED' | 'CANCELLED' | 'ABANDONED';
  round?: string;
  matchday?: number | null;
  homeTeam: NormalizedTeamRecord;
  awayTeam: NormalizedTeamRecord;
  venue?: NormalizedVenueRecord | null;
  referee?: string;
  attendance?: number | null;
  homeGoals?: number | null;
  awayGoals?: number | null;
  htHomeGoals?: number | null;
  htAwayGoals?: number | null;
  etHomeGoals?: number | null;
  etAwayGoals?: number | null;
  penHomeGoals?: number | null;
  penAwayGoals?: number | null;
  isNeutralVenue?: boolean;
  events?: NormalizedEventRecord[];
  stats?: NormalizedTeamStatRecord[];
  rawPayload?: Record<string, unknown>;
}

export interface MalformedRecordItem {
  externalKey: string;
  errorCode: string;
  errorReason: string;
  payload: Record<string, unknown>;
}

export interface AdapterFetchResult {
  provider: ProviderName;
  matches: NormalizedMatchRecord[];
  malformed: MalformedRecordItem[];
  nextCursor: string | null;
  hasMore: boolean;
  httpStatus?: number;
  rateLimitRemaining?: number | null;
  rawBatch?: Record<string, unknown>;
}

export interface ProviderQuotaInfo {
  provider: ProviderName;
  label: string;
  kind: 'live_api' | 'event_feed' | 'archive_importer';
  configured: boolean;
  envVarName: string;
  rateLimitNote: string;
  freeTierQuota: string;
  historicalCoverage: string;
  licensingNote: string;
  supportsEvents: boolean;
  supportsStats: boolean;
  supportsLive: boolean;
  statusNote: string;
}

export interface FootballDataAdapter {
  readonly provider: ProviderName;
  readonly maxRequestsPerMinute: number;
  isConfigured(): boolean;
  fetchBatch(params: {
    competitionCode?: string;
    season?: string;
    cursor?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<AdapterFetchResult>;
}

export function normalizeEntityKey(raw: string): string {
  return String(raw || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|bfc|cfc|fk|sk|sv|vfb|vfl|cd|ca|ud|sd|rc|rcd|club|athletic|united|city|de|la|el)\b/g, (m) => m)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function slugifyKey(raw: string): string {
  const s = String(raw || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, 64) || 'unknown';
}

export function computeSha256(input: unknown): string {
  const text = typeof input === 'string' ? input : JSON.stringify(input ?? {});
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function computeStableId(prefix: string, parts: Array<string | number | null | undefined>): string {
  const digest = computeSha256(parts.map((p) => String(p ?? '').trim().toLowerCase()).join('|')).slice(0, 16);
  return `${prefix}:${digest}`;
}

export function normalizeMatchStatus(
  raw: unknown
): NormalizedMatchRecord['status'] {
  const s = String(raw || '').trim().toUpperCase();
  if (['FINISHED', 'FT', 'AET', 'PEN', 'FULL_TIME', 'AWARDED'].includes(s)) return 'FINISHED';
  if (['HALFTIME', 'HT', 'PAUSED'].includes(s)) return 'HALFTIME';
  if (['LIVE', 'IN_PLAY', '1H', '2H', 'ET', 'BT', 'P'].includes(s)) return 'LIVE';
  if (['POSTPONED', 'PST', 'SUSP', 'SUSPENDED'].includes(s)) return 'POSTPONED';
  if (['CANCELLED', 'CANCELED', 'CANC'].includes(s)) return 'CANCELLED';
  if (['ABANDONED', 'ABD', 'INT'].includes(s)) return 'ABANDONED';
  return 'SCHEDULED';
}

export function determineWinnerSide(
  homeGoals?: number | null,
  awayGoals?: number | null
): 'home' | 'away' | 'draw' | null {
  if (typeof homeGoals !== 'number' || typeof awayGoals !== 'number') return null;
  if (!Number.isFinite(homeGoals) || !Number.isFinite(awayGoals)) return null;
  if (homeGoals > awayGoals) return 'home';
  if (awayGoals > homeGoals) return 'away';
  return 'draw';
}

export function inferCompetitionCategory(name: string, typeHint = ''): {
  category: CompetitionCategory;
  isYouth: boolean;
  isReserve: boolean;
  isInternational: boolean;
  gender: 'men' | 'women' | 'mixed';
} {
  const hay = `${name} ${typeHint}`.toLowerCase();
  const isYouth = /\b(u15|u16|u17|u18|u19|u20|u21|u23|youth|junior|academy|primavera|juvenil)\b/.test(hay);
  const isReserve = /\b(reserve|reserves|premier league 2|ii\b| b team|b-team|second team)\b/.test(hay);
  const isWomen = /\b(women|woman|womens|women's|femenina|feminine|frauen|wsl|nwsl)\b/.test(hay);
  const isInternational = /\b(world cup|euro\b|copa america|afcon|africa cup|asian cup|gold cup|nations league|qualifying|qualifiers|olympic|international|fifa)\b/.test(hay);
  const isFriendly = /\b(friendly|friendlies|exhibition|club friendlies|test match)\b/.test(hay);
  const isCup = /\b(cup|copa|coupe|pokal|coppa|trophy|shield|supercup|super cup|taça|beker|knockout|champions league|europa league|conference league|libertadores|sudamericana)\b/.test(hay);
  const isLower = /\b(championship|league one|league two|national league|serie b|serie c|segunda|2\. bundesliga|3\. liga|ligue 2|eerste divisie|tier 2|tier 3|division 2|division 3)\b/.test(hay);

  let category: CompetitionCategory = 'other';
  if (isFriendly) category = 'friendly';
  else if (isYouth) category = 'youth';
  else if (isReserve) category = 'reserve';
  else if (isInternational) category = 'international';
  else if (isWomen) category = 'womens';
  else if (isCup) category = 'cup';
  else if (isLower) category = 'lower_tier';
  else if (/\b(premier league|la liga|primera|serie a|bundesliga|ligue 1|eredivisie|primeira liga|brasileirao|mls|j1 league|super lig|premiership|pro league|a-league)\b/.test(hay)) {
    category = 'top_division';
  }

  return {
    category,
    isYouth,
    isReserve,
    isInternational,
    gender: isWomen ? 'women' : 'men',
  };
}

export function computeStatsCompleteness(record: NormalizedMatchRecord): number {
  let score = 0;
  if (record.homeGoals !== null && record.homeGoals !== undefined && record.awayGoals !== null && record.awayGoals !== undefined) {
    score += 30;
  }
  if (record.htHomeGoals !== null && record.htHomeGoals !== undefined) score += 10;
  if (record.events && record.events.length > 0) score += 20;
  const stats = record.stats || [];
  if (stats.length > 0) {
    const hasShots = stats.some((s) => typeof s.shotsTotal === 'number');
    const hasCorners = stats.some((s) => typeof s.corners === 'number');
    const hasFouls = stats.some((s) => typeof s.fouls === 'number');
    const hasOffsides = stats.some((s) => typeof s.offsides === 'number');
    const hasXg = stats.some((s) => typeof s.xg === 'number');
    if (hasShots) score += 12;
    if (hasCorners) score += 10;
    if (hasFouls) score += 6;
    if (hasOffsides) score += 6;
    if (hasXg) score += 6;
  }
  return Math.min(100, score);
}

const VALID_CONFEDERATION_CODES = new Set(['AFC', 'CAF', 'CONCACAF', 'CONMEBOL', 'OFC', 'UEFA', 'FIFA']);

export function normalizeConfederationCode(raw?: string | null): string | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (VALID_CONFEDERATION_CODES.has(upper)) return upper;
  if (upper.includes('EUROPE')) return 'UEFA';
  if (upper.includes('SOUTH AMERICA')) return 'CONMEBOL';
  if (upper.includes('NORTH') || upper.includes('CENTRAL') || upper.includes('CARIBBEAN')) return 'CONCACAF';
  if (upper.includes('AFRICA')) return 'CAF';
  if (upper.includes('ASIA')) return 'AFC';
  if (upper.includes('OCEANIA')) return 'OFC';
  if (upper.includes('WORLD') || upper.includes('GLOBAL') || upper.includes('FIFA')) return 'FIFA';
  return null;
}

export function normalizeCountryCode(raw?: string | null): string | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (upper.length === 3) return upper;
  const map: Record<string, string> = {
    GB: 'GBR',
    UK: 'GBR',
    EN: 'ENG',
    SC: 'SCO',
    WA: 'WAL',
    ES: 'ESP',
    IT: 'ITA',
    DE: 'DEU',
    FR: 'FRA',
    PT: 'PRT',
    NL: 'NLD',
    BR: 'BRA',
    AR: 'ARG',
    US: 'USA',
    MX: 'MEX',
    JP: 'JPN',
    KR: 'KOR',
    ZM: 'ZMB',
    ZA: 'ZAF',
    NG: 'NGA',
    EG: 'EGY',
    MA: 'MAR',
    INT: 'INT',
  };
  return map[upper] || null;
}

function toFiniteInt(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function toFiniteFloat(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function toIsoUtc(val: unknown): string | null {
  if (!val) return null;
  const d = new Date(String(val));
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function seasonLabelFromIso(iso: string): string {
  const d = new Date(iso);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  // European-style split label default (Aug–Jul), callers can pass explicit season label
  if (month >= 7) return `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
  return `${year - 1}-${String(year % 100).padStart(2, '0')}`;
}

function parseApiKey(envVarName: string): string {
  const raw = process.env[envVarName]?.trim() || '';
  if (!raw || raw.startsWith('YOUR_') || raw === 'placeholder') return '';
  return raw;
}

export function getProviderQuotaMatrix(): ProviderQuotaInfo[] {
  return [
    {
      provider: 'football_data_org',
      label: 'football-data.org v4',
      kind: 'live_api',
      configured: Boolean(parseApiKey('FOOTBALL_DATA_API_KEY')),
      envVarName: 'FOOTBALL_DATA_API_KEY',
      rateLimitNote: '10 req/min on free tier (Apex 90 paces safely at 8 req/min)',
      freeTierQuota: '12 top competitions free; paid plans add lower tiers & deeper seasons',
      historicalCoverage: 'Major European leagues & World Cup/Euros from ~2018+ (free tier ~1–3 seasons)',
      licensingNote: 'Personal/non-commercial free tier; commercial redistribution requires paid license',
      supportsEvents: false,
      supportsStats: false,
      supportsLive: true,
      statusNote: parseApiKey('FOOTBALL_DATA_API_KEY')
        ? 'API key configured — ready for checkpointed live & backfill steps.'
        : 'Add FOOTBALL_DATA_API_KEY to enable live sync.',
    },
    {
      provider: 'api_football',
      label: 'API-Football v3 (API-Sports)',
      kind: 'live_api',
      configured: Boolean(parseApiKey('API_FOOTBALL_KEY')),
      envVarName: 'API_FOOTBALL_KEY',
      rateLimitNote: 'Free: 100 req/day; Pro: 7,500/day; Ultra/Mega: 75,000–150,000/day',
      freeTierQuota: '100 requests/day total (all leagues, cups, youth & reserve tiers listed)',
      historicalCoverage: 'Broadest worldwide coverage (~1,100+ leagues), generally 2010–present (stats richer 2018+)',
      licensingNote: 'Strict API-Sports terms; caching permitted for app operation, no raw resale',
      supportsEvents: true,
      supportsStats: true,
      supportsLive: true,
      statusNote: parseApiKey('API_FOOTBALL_KEY')
        ? 'Key present — circuit breaker guards against HTTP 403/suspended or quota limits.'
        : 'Add API_FOOTBALL_KEY to enable worldwide lower-tier & cup ingestion.',
    },
    {
      provider: 'sportmonks',
      label: 'Sportmonks Football API v3',
      kind: 'live_api',
      configured: Boolean(parseApiKey('SPORTMONKS_API_TOKEN')),
      envVarName: 'SPORTMONKS_API_TOKEN',
      rateLimitNote: 'Up to 3,000 req/hour per entity depending on plan',
      freeTierQuota: 'Free plan covers Danish Superliga & Scottish Premiership only',
      historicalCoverage: 'Paid worldwide tiers 2005+ with xG, events, lineups & odds add-ons',
      licensingNote: 'Commercial tiers allow display & analytics; storage caps depend on contract',
      supportsEvents: true,
      supportsStats: true,
      supportsLive: true,
      statusNote: parseApiKey('SPORTMONKS_API_TOKEN')
        ? 'Token configured — ready for v3 fixture & include ingestion.'
        : 'Unconfigured — optional paid adapter (set SPORTMONKS_API_TOKEN).',
    },
    {
      provider: 'statsbomb',
      label: 'StatsBomb Open Data / Opta Feed',
      kind: 'event_feed',
      configured: true,
      envVarName: 'OPTA_API_KEY (optional for paid feeds)',
      rateLimitNote: 'Local/batch JSON upload; no external polling limit',
      freeTierQuota: 'StatsBomb Open Data (selected competitions) free via GitHub JSON; Opta is enterprise paid',
      historicalCoverage: 'Deep event-level coordinates, xG, pressures & shots (selected historic seasons)',
      licensingNote: 'StatsBomb Open Data requires public attribution (CC-BY/StatsBomb license); Opta requires commercial contract',
      supportsEvents: true,
      supportsStats: true,
      supportsLive: false,
      statusNote: 'Ready for JSON batch import via /api/global-archive/import.',
    },
    {
      provider: 'csv_archive',
      label: 'CSV / JSON / NDJSON Archive Importer',
      kind: 'archive_importer',
      configured: true,
      envVarName: 'None required',
      rateLimitNote: 'Bounded batch import (up to 5,000 rows per request)',
      freeTierQuota: 'Unlimited local import from open datasets (e.g. football-data.co.uk, openfootball, Kaggle international results)',
      historicalCoverage: '1872–present international results & multi-decade domestic CSVs with shots/corners/fouls',
      licensingNote: 'Respect source dataset license (CC0 / MIT / attribution where required)',
      supportsEvents: true,
      supportsStats: true,
      supportsLive: false,
      statusNote: 'Active — supports CSV, JSON, and NDJSON with automatic quarantine for bad rows.',
    },
    {
      provider: 'parquet_archive',
      label: 'Parquet Columnar Archive Importer',
      kind: 'archive_importer',
      configured: false,
      envVarName: 'Optional DuckDB/Parquet worker',
      rateLimitNote: 'Chunked offline ETL recommended for 1M+ row Parquet datasets',
      freeTierQuota: 'Self-hosted open files; no API quota',
      historicalCoverage: 'Full-history lakes (100k–10M+ matches/events)',
      licensingNote: 'Same as source dataset',
      supportsEvents: true,
      supportsStats: true,
      supportsLive: false,
      statusNote: 'Convert Parquet to CSV/NDJSON before upload, or attach a DuckDB ETL worker.',
    },
  ];
}

// ============================================================================
// 1. football-data.org v4 Adapter
// ============================================================================
export class FootballDataOrgAdapter implements FootballDataAdapter {
  readonly provider: ProviderName = 'football_data_org';
  readonly maxRequestsPerMinute = 8; // Safety margin below 10 req/min free tier

  isConfigured(): boolean {
    return Boolean(parseApiKey('FOOTBALL_DATA_API_KEY'));
  }

  async fetchBatch(params: {
    competitionCode?: string;
    season?: string;
    cursor?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<AdapterFetchResult> {
    const key = parseApiKey('FOOTBALL_DATA_API_KEY');
    if (!key) {
      throw new Error('FOOTBALL_DATA_API_KEY is not configured');
    }

    const code = (params.competitionCode || 'PL').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const url = new URL(`https://api.football-data.org/v4/competitions/${code}/matches`);
    if (params.season && /^\d{4}$/.test(params.season)) {
      url.searchParams.set('season', params.season);
    }
    if (params.dateFrom) url.searchParams.set('dateFrom', params.dateFrom);
    if (params.dateTo) url.searchParams.set('dateTo', params.dateTo);

    const res = await fetch(url.toString(), {
      headers: {
        'X-Auth-Token': key,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });

    const rateRemRaw = res.headers.get('x-requests-available-minute');
    const rateLimitRemaining = rateRemRaw !== null ? Number(rateRemRaw) : null;

    if (!res.ok) {
      const err: Error & { httpStatus?: number } = new Error(
        `football-data.org HTTP ${res.status}`
      );
      err.httpStatus = res.status;
      throw err;
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const compRaw = (payload.competition || {}) as Record<string, unknown>;
    const compName = String(compRaw.name || code);
    const areaRaw = (payload.area || compRaw.area || {}) as Record<string, unknown>;
    const catInfo = inferCompetitionCategory(compName, String(compRaw.type || ''));
    const rawMatches = Array.isArray(payload.matches) ? payload.matches : [];

    // Cursor-based slicing for resumable batch commits even when API returns full season
    const offset = Math.max(0, Number.parseInt(params.cursor || '0', 10) || 0);
    const pageSize = Math.min(200, Math.max(10, params.limit || 100));
    const slice = rawMatches.slice(offset, offset + pageSize);

    const matches: NormalizedMatchRecord[] = [];
    const malformed: MalformedRecordItem[] = [];

    for (const item of slice) {
      const m = (item || {}) as Record<string, unknown>;
      const extId = String(m.id ?? '').trim();
      const kickoffUtc = toIsoUtc(m.utcDate);
      const home = (m.homeTeam || {}) as Record<string, unknown>;
      const away = (m.awayTeam || {}) as Record<string, unknown>;
      const homeName = String(home.name || home.shortName || '').trim();
      const awayName = String(away.name || away.shortName || '').trim();

      if (!extId || !kickoffUtc || !homeName || !awayName) {
        malformed.push({
          externalKey: extId || `row_${offset}`,
          errorCode: 'MISSING_REQUIRED_FIELDS',
          errorReason: 'Missing match id, utcDate, homeTeam.name, or awayTeam.name',
          payload: m,
        });
        continue;
      }

      const score = (m.score || {}) as Record<string, unknown>;
      const ft = (score.fullTime || {}) as Record<string, unknown>;
      const ht = (score.halfTime || {}) as Record<string, unknown>;
      const et = (score.extraTime || {}) as Record<string, unknown>;
      const pen = (score.penalties || {}) as Record<string, unknown>;
      const seasonObj = (m.season || {}) as Record<string, unknown>;
      const seasonLabel = params.season
        ? params.season
        : typeof seasonObj.startDate === 'string' && seasonObj.startDate.length >= 4
        ? seasonObj.startDate.slice(0, 4)
        : seasonLabelFromIso(kickoffUtc);

      const isInternational = catInfo.isInternational || String(compRaw.type || '').toUpperCase() === 'CUP' && code === 'WC';

      matches.push({
        externalId: extId,
        provider: 'football_data_org',
        competition: {
          externalId: String(compRaw.id || code),
          name: compName,
          shortName: String(compRaw.code || code),
          countryCode: normalizeCountryCode(String(areaRaw.code || '')),
          confederationCode: code === 'WC' ? 'FIFA' : code === 'CL' || code === 'EC' ? 'UEFA' : null,
          category: catInfo.category,
          gender: catInfo.gender,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          isInternational,
          logoUrl: String(compRaw.emblem || ''),
        },
        seasonLabel,
        kickoffUtc,
        status: normalizeMatchStatus(m.status),
        round: String(m.stage || ''),
        matchday: toFiniteInt(m.matchday),
        homeTeam: {
          externalId: String(home.id || slugifyKey(homeName)),
          name: homeName,
          shortName: String(home.shortName || ''),
          tla: String(home.tla || ''),
          countryCode: normalizeCountryCode(String(areaRaw.code || '')),
          isClub: !isInternational,
          isNational: isInternational,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          crestUrl: String(home.crest || ''),
        },
        awayTeam: {
          externalId: String(away.id || slugifyKey(awayName)),
          name: awayName,
          shortName: String(away.shortName || ''),
          tla: String(away.tla || ''),
          countryCode: normalizeCountryCode(String(areaRaw.code || '')),
          isClub: !isInternational,
          isNational: isInternational,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          crestUrl: String(away.crest || ''),
        },
        referee: Array.isArray(m.referees) && m.referees[0]
          ? String((m.referees[0] as Record<string, unknown>).name || '')
          : '',
        homeGoals: toFiniteInt(ft.home),
        awayGoals: toFiniteInt(ft.away),
        htHomeGoals: toFiniteInt(ht.home),
        htAwayGoals: toFiniteInt(ht.away),
        etHomeGoals: toFiniteInt(et.home),
        etAwayGoals: toFiniteInt(et.away),
        penHomeGoals: toFiniteInt(pen.home),
        penAwayGoals: toFiniteInt(pen.away),
        rawPayload: m,
      });
    }

    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < rawMatches.length;

    return {
      provider: 'football_data_org',
      matches,
      malformed,
      nextCursor: hasMore ? String(nextOffset) : null,
      hasMore,
      httpStatus: res.status,
      rateLimitRemaining,
      rawBatch: {
        competition: code,
        totalMatchesInResponse: rawMatches.length,
        sliceOffset: offset,
        sliceCount: slice.length,
      },
    };
  }
}

// ============================================================================
// 2. API-Football v3 Adapter
// ============================================================================
export class ApiFootballAdapter implements FootballDataAdapter {
  readonly provider: ProviderName = 'api_football';
  readonly maxRequestsPerMinute = 20;

  isConfigured(): boolean {
    return Boolean(parseApiKey('API_FOOTBALL_KEY'));
  }

  async fetchBatch(params: {
    competitionCode?: string;
    season?: string;
    cursor?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<AdapterFetchResult> {
    const key = parseApiKey('API_FOOTBALL_KEY');
    if (!key) throw new Error('API_FOOTBALL_KEY is not configured');

    const url = new URL('https://v3.football.api-sports.io/fixtures');
    if (params.competitionCode) url.searchParams.set('league', params.competitionCode);
    if (params.season) url.searchParams.set('season', params.season);
    if (params.dateFrom) url.searchParams.set('from', params.dateFrom);
    if (params.dateTo) url.searchParams.set('to', params.dateTo);

    const res = await fetch(url.toString(), {
      headers: {
        'x-apisports-key': key,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });

    const remRaw = res.headers.get('x-ratelimit-requests-remaining');
    const rateLimitRemaining = remRaw !== null ? Number(remRaw) : null;

    if (!res.ok) {
      const err: Error & { httpStatus?: number } = new Error(`API-Football HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const errors = payload.errors as Record<string, unknown> | unknown[] | undefined;
    if (errors && !Array.isArray(errors) && Object.keys(errors).length > 0) {
      const err: Error & { httpStatus?: number } = new Error(
        `API-Football error: ${JSON.stringify(errors).slice(0, 180)}`
      );
      err.httpStatus = 403;
      throw err;
    }

    const rows = Array.isArray(payload.response) ? payload.response : [];
    const offset = Math.max(0, Number.parseInt(params.cursor || '0', 10) || 0);
    const pageSize = Math.min(200, Math.max(10, params.limit || 100));
    const slice = rows.slice(offset, offset + pageSize);

    const matches: NormalizedMatchRecord[] = [];
    const malformed: MalformedRecordItem[] = [];

    for (const row of slice) {
      const r = (row || {}) as Record<string, unknown>;
      const fx = (r.fixture || {}) as Record<string, unknown>;
      const lg = (r.league || {}) as Record<string, unknown>;
      const tm = (r.teams || {}) as Record<string, unknown>;
      const home = (tm.home || {}) as Record<string, unknown>;
      const away = (tm.away || {}) as Record<string, unknown>;
      const gl = (r.goals || {}) as Record<string, unknown>;
      const sc = (r.score || {}) as Record<string, unknown>;
      const ht = (sc.halftime || {}) as Record<string, unknown>;
      const et = (sc.extratime || {}) as Record<string, unknown>;
      const pen = (sc.penalty || {}) as Record<string, unknown>;
      const st = (fx.status || {}) as Record<string, unknown>;
      const vn = (fx.venue || {}) as Record<string, unknown>;

      const extId = String(fx.id ?? '').trim();
      const kickoffUtc = toIsoUtc(fx.date);
      const homeName = String(home.name || '').trim();
      const awayName = String(away.name || '').trim();
      if (!extId || !kickoffUtc || !homeName || !awayName) {
        malformed.push({
          externalKey: extId || `af_${offset}`,
          errorCode: 'MISSING_REQUIRED_FIELDS',
          errorReason: 'Missing fixture.id, fixture.date, or team names',
          payload: r,
        });
        continue;
      }

      const compName = String(lg.name || 'Unknown League');
      const catInfo = inferCompetitionCategory(compName, String(lg.type || ''));
      const venueName = String(vn.name || '').trim();

      matches.push({
        externalId: extId,
        provider: 'api_football',
        competition: {
          externalId: String(lg.id || slugifyKey(compName)),
          name: compName,
          countryName: String(lg.country || ''),
          category: catInfo.category,
          gender: catInfo.gender,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          isInternational: catInfo.isInternational,
          logoUrl: String(lg.logo || ''),
        },
        seasonLabel: String(lg.season || params.season || seasonLabelFromIso(kickoffUtc)),
        kickoffUtc,
        status: normalizeMatchStatus(st.short || st.long),
        round: String(lg.round || ''),
        homeTeam: {
          externalId: String(home.id || slugifyKey(homeName)),
          name: homeName,
          isClub: !catInfo.isInternational,
          isNational: catInfo.isInternational,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          crestUrl: String(home.logo || ''),
        },
        awayTeam: {
          externalId: String(away.id || slugifyKey(awayName)),
          name: awayName,
          isClub: !catInfo.isInternational,
          isNational: catInfo.isInternational,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          crestUrl: String(away.logo || ''),
        },
        venue: venueName
          ? {
              externalId: vn.id ? String(vn.id) : undefined,
              name: venueName,
              city: String(vn.city || ''),
            }
          : null,
        referee: String(fx.referee || ''),
        homeGoals: toFiniteInt(gl.home),
        awayGoals: toFiniteInt(gl.away),
        htHomeGoals: toFiniteInt(ht.home),
        htAwayGoals: toFiniteInt(ht.away),
        etHomeGoals: toFiniteInt(et.home),
        etAwayGoals: toFiniteInt(et.away),
        penHomeGoals: toFiniteInt(pen.home),
        penAwayGoals: toFiniteInt(pen.away),
        rawPayload: r,
      });
    }

    const nextOffset = offset + slice.length;
    return {
      provider: 'api_football',
      matches,
      malformed,
      nextCursor: nextOffset < rows.length ? String(nextOffset) : null,
      hasMore: nextOffset < rows.length,
      httpStatus: res.status,
      rateLimitRemaining,
    };
  }
}

// ============================================================================
// 3. Sportmonks v3 Adapter
// ============================================================================
export class SportmonksAdapter implements FootballDataAdapter {
  readonly provider: ProviderName = 'sportmonks';
  readonly maxRequestsPerMinute = 40;

  isConfigured(): boolean {
    return Boolean(parseApiKey('SPORTMONKS_API_TOKEN'));
  }

  async fetchBatch(params: {
    competitionCode?: string;
    season?: string;
    cursor?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<AdapterFetchResult> {
    const token = parseApiKey('SPORTMONKS_API_TOKEN');
    if (!token) throw new Error('SPORTMONKS_API_TOKEN is not configured');

    const page = Math.max(1, Number.parseInt(params.cursor || '1', 10) || 1);
    const url = new URL('https://api.sportmonks.com/v3/football/fixtures');
    url.searchParams.set('api_token', token);
    url.searchParams.set('include', 'participants;scores;league;venue');
    url.searchParams.set('page', String(page));
    if (params.competitionCode) url.searchParams.set('filters', `fixtureLeagues:${params.competitionCode}`);

    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const err: Error & { httpStatus?: number } = new Error(`Sportmonks HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }

    const payload = (await res.json()) as Record<string, unknown>;
    const rows = Array.isArray(payload.data) ? payload.data : [];
    const pagination = (payload.pagination || {}) as Record<string, unknown>;
    const hasMore = Boolean(pagination.has_more);

    const matches: NormalizedMatchRecord[] = [];
    const malformed: MalformedRecordItem[] = [];

    for (const item of rows) {
      const f = (item || {}) as Record<string, unknown>;
      const extId = String(f.id ?? '').trim();
      const kickoffUtc = toIsoUtc(f.starting_at);
      const participants = Array.isArray(f.participants) ? f.participants : [];
      const home = participants.find(
        (p) => String(((p as Record<string, unknown>).meta as Record<string, unknown> | undefined)?.location) === 'home'
      ) as Record<string, unknown> | undefined;
      const away = participants.find(
        (p) => String(((p as Record<string, unknown>).meta as Record<string, unknown> | undefined)?.location) === 'away'
      ) as Record<string, unknown> | undefined;

      if (!extId || !kickoffUtc || !home?.name || !away?.name) {
        malformed.push({
          externalKey: extId || `sm_p${page}`,
          errorCode: 'MISSING_REQUIRED_FIELDS',
          errorReason: 'Missing id, starting_at, or home/away participant',
          payload: f,
        });
        continue;
      }

      const league = (f.league || {}) as Record<string, unknown>;
      const compName = String(league.name || params.competitionCode || 'Sportmonks League');
      const catInfo = inferCompetitionCategory(compName, String(league.sub_type || ''));
      const scores = Array.isArray(f.scores) ? f.scores : [];
      let homeGoals: number | null = null;
      let awayGoals: number | null = null;
      for (const sRaw of scores) {
        const s = sRaw as Record<string, unknown>;
        const desc = String(s.description || '').toUpperCase();
        const scObj = (s.score || {}) as Record<string, unknown>;
        if (desc === 'CURRENT' || desc === '2ND_HALF' || desc === 'FT') {
          if (scObj.participant === 'home') homeGoals = toFiniteInt(scObj.goals);
          if (scObj.participant === 'away') awayGoals = toFiniteInt(scObj.goals);
        }
      }

      matches.push({
        externalId: extId,
        provider: 'sportmonks',
        competition: {
          externalId: String(league.id || slugifyKey(compName)),
          name: compName,
          category: catInfo.category,
          gender: catInfo.gender,
          isYouth: catInfo.isYouth,
          isReserve: catInfo.isReserve,
          isInternational: catInfo.isInternational,
        },
        seasonLabel: String(params.season || f.season_id || seasonLabelFromIso(kickoffUtc)),
        kickoffUtc,
        status: normalizeMatchStatus(f.state_id === 5 ? 'FINISHED' : 'SCHEDULED'),
        homeTeam: {
          externalId: String(home.id || slugifyKey(String(home.name))),
          name: String(home.name),
          isClub: !catInfo.isInternational,
          isNational: catInfo.isInternational,
        },
        awayTeam: {
          externalId: String(away.id || slugifyKey(String(away.name))),
          name: String(away.name),
          isClub: !catInfo.isInternational,
          isNational: catInfo.isInternational,
        },
        homeGoals,
        awayGoals,
        rawPayload: f,
      });
    }

    return {
      provider: 'sportmonks',
      matches,
      malformed,
      nextCursor: hasMore ? String(page + 1) : null,
      hasMore,
      httpStatus: res.status,
    };
  }
}

// ============================================================================
// 4. StatsBomb Open Data / Opta Event Feed Normalizer
// ============================================================================
export function parseStatsBombOrOptaRecords(
  rawItems: unknown[],
  provider: 'statsbomb' | 'opta' = 'statsbomb'
): { matches: NormalizedMatchRecord[]; malformed: MalformedRecordItem[] } {
  const matches: NormalizedMatchRecord[] = [];
  const malformed: MalformedRecordItem[] = [];

  for (let i = 0; i < rawItems.length; i++) {
    const r = (rawItems[i] || {}) as Record<string, unknown>;
    const extId = String(r.match_id ?? r.external_id ?? r.id ?? '').trim();
    const homeObj = (r.home_team || r.homeTeam || {}) as Record<string, unknown>;
    const awayObj = (r.away_team || r.awayTeam || {}) as Record<string, unknown>;
    const compObj = (r.competition || {}) as Record<string, unknown>;
    const seasonObj = (r.season || {}) as Record<string, unknown>;
    const stadiumObj = (r.stadium || r.venue || {}) as Record<string, unknown>;

    const homeName = String(
      homeObj.home_team_name || homeObj.name || r.home_team_name || ''
    ).trim();
    const awayName = String(
      awayObj.away_team_name || awayObj.name || r.away_team_name || ''
    ).trim();

    const datePart = String(r.match_date || r.date || r.kickoff_utc || r.kickoffUtc || '').trim();
    const timePart = String(r.kick_off || '').trim();
    const isoCandidate = datePart.includes('T')
      ? datePart
      : timePart
      ? `${datePart}T${timePart.replace(/Z$/, '')}Z`
      : datePart
      ? `${datePart}T00:00:00Z`
      : '';
    const kickoffUtc = toIsoUtc(isoCandidate);

    if (!extId || !kickoffUtc || !homeName || !awayName) {
      malformed.push({
        externalKey: extId || `${provider}_${i}`,
        errorCode: 'INVALID_STATS_BOMB_OPTA_RECORD',
        errorReason: 'Missing match_id, valid date/kickoff, home team, or away team',
        payload: r,
      });
      continue;
    }

    const compName = String(compObj.competition_name || compObj.name || r.competition_name || 'Open Data Competition');
    const catInfo = inferCompetitionCategory(compName, String(compObj.competition_gender || ''));
    const isNational =
      Boolean(compObj.competition_international) ||
      catInfo.isInternational ||
      String(homeObj.home_team_gender || '').toLowerCase() === 'international';

    // Convert optional StatsBomb/Opta event array into normalized events + aggregated team stats
    const rawEvents = Array.isArray(r.events) ? r.events : [];
    const events: NormalizedEventRecord[] = [];
    const homeAgg = { shots: 0, sot: 0, xg: 0, fouls: 0, corners: 0, offsides: 0, cardsY: 0, cardsR: 0 };
    const awayAgg = { shots: 0, sot: 0, xg: 0, fouls: 0, corners: 0, offsides: 0, cardsY: 0, cardsR: 0 };

    for (let eIdx = 0; eIdx < rawEvents.length; eIdx++) {
      const ev = (rawEvents[eIdx] || {}) as Record<string, unknown>;
      const evTypeObj = (ev.type || {}) as Record<string, unknown>;
      const evTypeName = String(evTypeObj.name || ev.event_type || ev.type || '').toLowerCase();
      const evTeamObj = (ev.team || {}) as Record<string, unknown>;
      const evTeamName = String(evTeamObj.name || ev.team_name || '').trim();
      const side: 'home' | 'away' | undefined =
        evTeamName && normalizeEntityKey(evTeamName) === normalizeEntityKey(homeName)
          ? 'home'
          : evTeamName && normalizeEntityKey(evTeamName) === normalizeEntityKey(awayName)
          ? 'away'
          : undefined;
      const bucket = side === 'home' ? homeAgg : side === 'away' ? awayAgg : null;

      let mappedType: NormalizedEventRecord['eventType'] = 'other';
      if (evTypeName.includes('shot')) {
        mappedType = 'shot';
        const shotObj = (ev.shot || {}) as Record<string, unknown>;
        const outcomeName = String(((shotObj.outcome || {}) as Record<string, unknown>).name || '').toLowerCase();
        const xgVal = toFiniteFloat(shotObj.statsbomb_xg ?? shotObj.xg ?? ev.xg);
        if (bucket) {
          bucket.shots += 1;
          if (outcomeName === 'goal' || outcomeName === 'saved') bucket.sot += 1;
          if (xgVal !== null) bucket.xg += xgVal;
        }
        if (outcomeName === 'goal') mappedType = 'goal';
      } else if (evTypeName.includes('goal')) {
        mappedType = 'goal';
      } else if (evTypeName.includes('foul committed') || evTypeName === 'foul') {
        mappedType = 'foul';
        if (bucket) bucket.fouls += 1;
      } else if (evTypeName.includes('offside')) {
        mappedType = 'offside';
        if (bucket) bucket.offsides += 1;
      } else if (evTypeName.includes('corner')) {
        mappedType = 'corner';
        if (bucket) bucket.corners += 1;
      } else if (evTypeName.includes('card')) {
        mappedType = 'card';
        const cardLower = String(ev.detail || '').toLowerCase();
        if (bucket) {
          if (cardLower.includes('red')) bucket.cardsR += 1;
          else bucket.cardsY += 1;
        }
      }

      const periodNum = toFiniteInt(ev.period) ?? 1;
      const period: NormalizedEventRecord['period'] =
        periodNum === 1 ? '1H' : periodNum === 2 ? '2H' : periodNum === 3 ? 'ET1' : periodNum === 4 ? 'ET2' : 'PEN';
      const playerObj = (ev.player || {}) as Record<string, unknown>;

      events.push({
        providerEventKey: String(ev.id || `${extId}_${eIdx}`),
        teamSide: side,
        teamExternalId: evTeamObj.id ? String(evTeamObj.id) : undefined,
        teamName: evTeamName || undefined,
        player: playerObj.name
          ? { externalId: String(playerObj.id || slugifyKey(String(playerObj.name))), fullName: String(playerObj.name) }
          : undefined,
        minute: toFiniteInt(ev.minute) ?? 0,
        extraMinute: toFiniteInt(ev.second) ? 0 : 0,
        period,
        eventType: mappedType,
        detail: String(ev.detail || evTypeObj.name || ''),
        rawJson: ev,
      });
    }

    const stats: NormalizedTeamStatRecord[] = [];
    if (rawEvents.length > 0) {
      stats.push(
        {
          side: 'home',
          period: 'FT',
          shotsTotal: homeAgg.shots,
          shotsOnTarget: homeAgg.sot,
          xg: Number(homeAgg.xg.toFixed(3)),
          corners: homeAgg.corners,
          offsides: homeAgg.offsides,
          fouls: homeAgg.fouls,
          yellowCards: homeAgg.cardsY,
          redCards: homeAgg.cardsR,
        },
        {
          side: 'away',
          period: 'FT',
          shotsTotal: awayAgg.shots,
          shotsOnTarget: awayAgg.sot,
          xg: Number(awayAgg.xg.toFixed(3)),
          corners: awayAgg.corners,
          offsides: awayAgg.offsides,
          fouls: awayAgg.fouls,
          yellowCards: awayAgg.cardsY,
          redCards: awayAgg.cardsR,
        }
      );
    }

    matches.push({
      externalId: extId,
      provider,
      competition: {
        externalId: String(compObj.competition_id || compObj.id || slugifyKey(compName)),
        name: compName,
        countryName: String(compObj.country_name || ''),
        category: catInfo.category,
        gender: String(compObj.competition_gender || '').toLowerCase() === 'female' ? 'women' : catInfo.gender,
        isYouth: Boolean(compObj.competition_youth) || catInfo.isYouth,
        isReserve: catInfo.isReserve,
        isInternational: isNational,
      },
      seasonLabel: String(seasonObj.season_name || r.season || seasonLabelFromIso(kickoffUtc)),
      kickoffUtc,
      status: normalizeMatchStatus(r.status || (r.home_score !== undefined ? 'FINISHED' : 'SCHEDULED')),
      round: String((r.competition_stage as Record<string, unknown> | undefined)?.name || r.round || ''),
      matchday: toFiniteInt(r.match_week ?? r.matchday),
      homeTeam: {
        externalId: String(homeObj.home_team_id || homeObj.id || slugifyKey(homeName)),
        name: homeName,
        countryCode: normalizeCountryCode(String(((homeObj.country || {}) as Record<string, unknown>).name || '')),
        isClub: !isNational,
        isNational,
        gender: String(homeObj.home_team_gender || '').toLowerCase() === 'female' ? 'women' : 'men',
      },
      awayTeam: {
        externalId: String(awayObj.away_team_id || awayObj.id || slugifyKey(awayName)),
        name: awayName,
        countryCode: normalizeCountryCode(String(((awayObj.country || {}) as Record<string, unknown>).name || '')),
        isClub: !isNational,
        isNational,
        gender: String(awayObj.away_team_gender || '').toLowerCase() === 'female' ? 'women' : 'men',
      },
      venue: stadiumObj.name
        ? {
            externalId: stadiumObj.id ? String(stadiumObj.id) : undefined,
            name: String(stadiumObj.name),
          }
        : null,
      referee: String(((r.referee || {}) as Record<string, unknown>).name || r.referee || ''),
      homeGoals: toFiniteInt(r.home_score ?? r.homeGoals),
      awayGoals: toFiniteInt(r.away_score ?? r.awayGoals),
      events,
      stats,
      rawPayload: r,
    });
  }

  return { matches, malformed };
}

// ============================================================================
// 5. Tabular Archive Importer (CSV / JSON / NDJSON; Parquet guarded honestly)
// ============================================================================
export function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseCsvMatches(
  csvText: string,
  options: { maxRows?: number; defaultCompetition?: string; defaultSeason?: string } = {}
): { matches: NormalizedMatchRecord[]; malformed: MalformedRecordItem[] } {
  const maxRows = Math.min(5000, options.maxRows || 2000);
  const lines = csvText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    return {
      matches: [],
      malformed: [
        {
          externalKey: 'csv_header',
          errorCode: 'EMPTY_CSV',
          errorReason: 'CSV must include a header row and at least one data row.',
          payload: { lineCount: lines.length },
        },
      ],
    };
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().trim());
  const matches: NormalizedMatchRecord[] = [];
  const malformed: MalformedRecordItem[] = [];

  const getField = (row: Record<string, string>, keys: string[]): string => {
    for (const k of keys) {
      if (row[k] !== undefined && row[k] !== '') return row[k];
    }
    return '';
  };

  const count = Math.min(lines.length - 1, maxRows);
  for (let i = 1; i <= count; i++) {
    const vals = parseCsvLine(lines[i]);
    const row: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]] = vals[c] ?? '';
    }

    const rawDate = getField(row, ['kickoff_utc', 'date', 'match_date', 'datetime']);
    const rawTime = getField(row, ['time', 'kickoff_time']);
    const homeName = getField(row, ['hometeam', 'home_team', 'home', 'home_name']);
    const awayName = getField(row, ['awayteam', 'away_team', 'away', 'away_name']);

    // Handle DD/MM/YYYY format common in football-data.co.uk CSVs
    let normalizedDate = rawDate;
    const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(rawDate);
    if (dmy) {
      const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
      normalizedDate = `${year}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    const isoCandidate = normalizedDate.includes('T')
      ? normalizedDate
      : rawTime && /^\d{1,2}:\d{2}/.test(rawTime)
      ? `${normalizedDate}T${rawTime.slice(0, 5)}:00Z`
      : normalizedDate
      ? `${normalizedDate}T00:00:00Z`
      : '';
    const kickoffUtc = toIsoUtc(isoCandidate);

    if (!kickoffUtc || !homeName || !awayName) {
      malformed.push({
        externalKey: getField(row, ['match_id', 'id']) || `csv_row_${i}`,
        errorCode: 'MALFORMED_CSV_ROW',
        errorReason: 'Missing valid date, home team, or away team',
        payload: row,
      });
      continue;
    }

    const compName = getField(row, ['competition', 'tournament', 'league', 'div']) || options.defaultCompetition || 'Imported CSV Archive';
    const catInfo = inferCompetitionCategory(compName);
    const seasonLabel = getField(row, ['season']) || options.defaultSeason || seasonLabelFromIso(kickoffUtc);
    const homeGoals = toFiniteInt(getField(row, ['fthg', 'home_score', 'home_goals', 'hg']));
    const awayGoals = toFiniteInt(getField(row, ['ftag', 'away_score', 'away_goals', 'ag']));
    const extId = getField(row, ['match_id', 'id']) || computeStableId('csvm', [compName, kickoffUtc.slice(0, 10), homeName, awayName]);
    const isNational = catInfo.isInternational || getField(row, ['is_national', 'international']).toLowerCase() === 'true';

    const stats: NormalizedTeamStatRecord[] = [];
    const hs = toFiniteInt(getField(row, ['hs', 'home_shots']));
    const as = toFiniteInt(getField(row, ['as', 'away_shots']));
    const hst = toFiniteInt(getField(row, ['hst', 'home_sot', 'home_shots_on_target']));
    const ast = toFiniteInt(getField(row, ['ast', 'away_sot', 'away_shots_on_target']));
    const hc = toFiniteInt(getField(row, ['hc', 'home_corners']));
    const ac = toFiniteInt(getField(row, ['ac', 'away_corners']));
    const hf = toFiniteInt(getField(row, ['hf', 'home_fouls']));
    const af = toFiniteInt(getField(row, ['af', 'away_fouls']));
    const ho = toFiniteInt(getField(row, ['ho', 'home_offsides']));
    const ao = toFiniteInt(getField(row, ['ao', 'away_offsides']));
    const hy = toFiniteInt(getField(row, ['hy', 'home_yellow']));
    const ay = toFiniteInt(getField(row, ['ay', 'away_yellow']));
    const hr = toFiniteInt(getField(row, ['hr', 'home_red']));
    const ar = toFiniteInt(getField(row, ['ar', 'away_red']));
    const hxg = toFiniteFloat(getField(row, ['home_xg', 'hxg']));
    const axg = toFiniteFloat(getField(row, ['away_xg', 'axg']));

    if ([hs, as, hst, ast, hc, ac, hf, af, ho, ao, hy, ay, hr, ar, hxg, axg].some((v) => v !== null)) {
      stats.push(
        {
          side: 'home',
          period: 'FT',
          shotsTotal: hs,
          shotsOnTarget: hst,
          corners: hc,
          fouls: hf,
          offsides: ho,
          yellowCards: hy,
          redCards: hr,
          xg: hxg,
        },
        {
          side: 'away',
          period: 'FT',
          shotsTotal: as,
          shotsOnTarget: ast,
          corners: ac,
          fouls: af,
          offsides: ao,
          yellowCards: ay,
          redCards: ar,
          xg: axg,
        }
      );
    }

    matches.push({
      externalId: extId,
      provider: 'csv_archive',
      competition: {
        externalId: slugifyKey(compName),
        name: compName,
        countryName: getField(row, ['country']),
        category: catInfo.category,
        gender: catInfo.gender,
        isYouth: catInfo.isYouth,
        isReserve: catInfo.isReserve,
        isInternational: isNational,
      },
      seasonLabel,
      kickoffUtc,
      status: normalizeMatchStatus(getField(row, ['status']) || (homeGoals !== null && awayGoals !== null ? 'FINISHED' : 'SCHEDULED')),
      round: getField(row, ['round', 'stage']),
      homeTeam: {
        externalId: slugifyKey(homeName),
        name: homeName,
        countryCode: normalizeCountryCode(getField(row, ['home_country', 'country'])),
        isClub: !isNational,
        isNational,
      },
      awayTeam: {
        externalId: slugifyKey(awayName),
        name: awayName,
        countryCode: normalizeCountryCode(getField(row, ['away_country', 'country'])),
        isClub: !isNational,
        isNational,
      },
      venue: getField(row, ['venue', 'stadium'])
        ? { name: getField(row, ['venue', 'stadium']), city: getField(row, ['city']) }
        : null,
      referee: getField(row, ['referee']),
      homeGoals,
      awayGoals,
      htHomeGoals: toFiniteInt(getField(row, ['hthg', 'ht_home_goals'])),
      htAwayGoals: toFiniteInt(getField(row, ['htag', 'ht_away_goals'])),
      isNeutralVenue: getField(row, ['neutral']).toLowerCase() === 'true',
      stats,
      rawPayload: row,
    });
  }

  return { matches, malformed };
}

export function createAdapterByProvider(provider: ProviderName): FootballDataAdapter | null {
  switch (provider) {
    case 'football_data_org':
      return new FootballDataOrgAdapter();
    case 'api_football':
      return new ApiFootballAdapter();
    case 'sportmonks':
      return new SportmonksAdapter();
    default:
      return null;
  }
}
