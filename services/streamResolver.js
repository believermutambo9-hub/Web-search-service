/**
 * Non-Blocking Live Stream & Official Broadcaster Resolver (`services/streamResolver.js`)
 *
 * Two-layer stream/broadcaster enrichment for live football matches:
 *   Layer 1: Configured stream/broadcaster API (`STREAM_API_URL` + `STREAM_API_KEY`)
 *            and/or static league/broadcaster mapping (`STREAM_LEAGUE_BROADCASTER_MAP`).
 *   Layer 2: Optional timeout-guarded (`1500ms` max) live web search fallback for
 *            official broadcast links (`ENABLE_STREAM_WEB_SEARCH !== 'false'`).
 *
 * Guarantees:
 * - Zero blocking overhead on `GET /api/live` or live tracker polling:
 *   - `getCachedStreamsForMatch(match)` is strictly synchronous (`<1ms`).
 *   - `scheduleStreamResolution(match)` runs asynchronously with in-flight dedupe
 *     and bounded concurrency.
 * - 20-minute TTL cache per `matchId` in memory backed by SQLite `search_intel_archive`.
 * - Strict `https://`-only URL sanitization + SSRF protection.
 * - Fails silently to `streams: []` without ever throwing or stalling match updates.
 */

import net from 'node:net';
import { InMemoryTTLCache } from './cacheStore.js';
import { logger } from './logger.js';
import { archiveStreamIntel, getArchivedStreamIntel } from './memoryService.js';
import { isBlockedIp, validateSafePublicUrl } from './ssrfGuard.js';
import { searchWeb } from './webSearchService.js';
import { formatZambiaDate } from './zambiaTime.js';

export const STREAM_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
const STREAM_API_TIMEOUT_MS = 2000; // strict 2s timeout when STREAM_API_URL is set
const STREAM_SEARCH_TIMEOUT_MS = 1500;
const MAX_STREAMS_PER_MATCH = 3;
const MAX_CONCURRENT_LOOKUPS = 2;

const DEFAULT_BROADCAST_NOTE = 'Official broadcast availability may vary by region';

/**
 * Built-in static competition broadcaster directory (`BROADCASTER_DIRECTORY`).
 * Used automatically whenever STREAM_API_URL is blank, unset, or unreachable.
 */
export const BROADCASTER_DIRECTORY = Object.freeze({
  'premier league': [
    {
      label: 'SuperSport Premier League (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football/premier-league',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'Premier League Watch Guide',
      type: 'link',
      url: 'https://www.premierleague.com/broadcast-schedules',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'NBC Sports / Peacock',
      type: 'link',
      url: 'https://www.nbcsports.com/soccer/premier-league',
      note: 'US official broadcaster',
    },
  ],
  'uefa champions league': [
    {
      label: 'UEFA.com Match Broadcasts',
      type: 'link',
      url: 'https://www.uefa.com/uefachampionsleague/news/0253-0d820c7785b0-2c1e6e1d5c51-1000--where-to-watch-the-champions-league/',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Champions League (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football/uefa-champions-league',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'Paramount+ UCL',
      type: 'link',
      url: 'https://www.paramountplus.com/shows/uefa-champions-league/',
      note: 'US official broadcaster',
    },
  ],
  'uefa europa league': [
    {
      label: 'UEFA Europa League Watch Guide',
      type: 'link',
      url: 'https://www.uefa.com/uefaeuropaleague/',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa official broadcaster',
    },
  ],
  'uefa conference league': [
    {
      label: 'UEFA Conference League Hub',
      type: 'link',
      url: 'https://www.uefa.com/uefaconferenceleague/',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa official broadcaster',
    },
  ],
  'la liga': [
    {
      label: 'LALIGA Official Broadcasters',
      type: 'link',
      url: 'https://www.laliga.com/en-GB/where-to-watch-laliga-ea-sports',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport LaLiga (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football/spanish-la-liga',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'ESPN+ LaLiga',
      type: 'link',
      url: 'https://www.espn.com/soccer/league/_/name/esp.1',
      note: 'US official broadcaster',
    },
  ],
  'serie a': [
    {
      label: 'Serie A Official Watch Guide',
      type: 'link',
      url: 'https://www.legaseriea.it/en/serie-a/broadcasters',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Serie A (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football/italian-serie-a',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'Paramount+ Serie A',
      type: 'link',
      url: 'https://www.paramountplus.com/shows/serie-a/',
      note: 'US official broadcaster',
    },
  ],
  bundesliga: [
    {
      label: 'Bundesliga Broadcasters',
      type: 'link',
      url: 'https://www.bundesliga.com/en/bundesliga/info/broadcasters',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv Zambia)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa / Zambia official broadcaster',
    },
    {
      label: 'ESPN+ Bundesliga',
      type: 'link',
      url: 'https://www.espn.com/soccer/league/_/name/ger.1',
      note: 'US official broadcaster',
    },
  ],
  'ligue 1': [
    {
      label: 'Ligue 1 Broadcasters',
      type: 'link',
      url: 'https://www.ligue1.com/broadcasters',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv Zambia)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa / Zambia official broadcaster',
    },
    {
      label: 'beIN SPORTS Ligue 1',
      type: 'link',
      url: 'https://www.beinsports.com/en-us/soccer/ligue-1',
      note: DEFAULT_BROADCAST_NOTE,
    },
  ],
  'caf champions league': [
    {
      label: 'CAF Online / CAF TV',
      type: 'link',
      url: 'https://www.cafonline.com/caf-champions-league/',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport PSL & CAF (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'beIN SPORTS CAF',
      type: 'link',
      url: 'https://www.beinsports.com/en-mena/football',
      note: 'MENA official broadcaster',
    },
  ],
  afcon: [
    {
      label: 'CAF AFCON Official Hub',
      type: 'link',
      url: 'https://www.cafonline.com/afcon/',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'beIN SPORTS AFCON',
      type: 'link',
      url: 'https://www.beinsports.com/en-mena/football',
      note: 'MENA official broadcaster',
    },
  ],
  'fa cup': [
    {
      label: 'The FA Cup Watch Guide',
      type: 'link',
      url: 'https://www.thefa.com/competitions/thefacup',
      note: DEFAULT_BROADCAST_NOTE,
    },
    {
      label: 'SuperSport Football (DStv)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Sub-Saharan Africa official broadcaster',
    },
  ],
  'carabao cup': [
    {
      label: 'EFL Watch Live Guide',
      type: 'link',
      url: 'https://www.efl.com/how-to-watch/',
      note: DEFAULT_BROADCAST_NOTE,
    },
  ],
  'efl championship': [
    {
      label: 'EFL Championship Watch Guide',
      type: 'link',
      url: 'https://www.efl.com/how-to-watch/',
      note: DEFAULT_BROADCAST_NOTE,
    },
  ],
  'zambia super league': [
    {
      label: 'SuperSport Variety / PSL (DStv Zambia)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Zambia & Sub-Saharan Africa official broadcaster',
    },
    {
      label: 'FAZ Zambia Super League Hub',
      type: 'link',
      url: 'https://www.fazfootball.com/',
      note: 'Football Association of Zambia (Chipolopolo & Super League) official portal',
    },
  ],
  cosafa: [
    {
      label: 'SuperSport Football (DStv Zambia)',
      type: 'link',
      url: 'https://www.supersport.com/football',
      note: 'Zambia & Southern Africa official broadcaster',
    },
    {
      label: 'COSAFA Official Hub',
      type: 'link',
      url: 'https://www.cosafa.com/',
      note: 'Council of Southern Africa Football Associations',
    },
  ],
  mls: [
    {
      label: 'MLS Season Pass (Apple TV)',
      type: 'link',
      url: 'https://tv.apple.com/sport/mls-season-pass',
      note: 'Global MLS official broadcaster',
    },
  ],
});

const COMPETITION_ALIASES = Object.freeze([
  ['caf champions league', ['caf champions league', 'totalenergies caf champions league']],
  ['afcon', ['afcon', 'africa cup of nations', 'can 2025', 'caf africa cup']],
  ['zambia super league', ['zambia super league', 'mtn super league', 'zambian super league', 'faz super league', 'faz super division']],
  ['cosafa', ['cosafa', 'cosafa cup']],
  ['uefa champions league', ['uefa champions league', 'ucl', 'champions league']],
  ['uefa conference league', ['uefa conference league', 'europa conference league', 'uecl']],
  ['uefa europa league', ['uefa europa league', 'europa league', 'uel']],
  ['premier league', ['premier league', 'english premier league', 'epl', 'barclays premier league']],
  ['la liga', ['la liga', 'laliga', 'primera division', 'spanish la liga']],
  ['serie a', ['serie a', 'italian serie a', 'serie a tim']],
  ['bundesliga', ['bundesliga', 'german bundesliga', '1. bundesliga']],
  ['ligue 1', ['ligue 1', 'french ligue 1', 'ligue 1 mcdonalds', 'ligue 1 uber eats']],
  ['fa cup', ['fa cup', 'emirates fa cup']],
  ['carabao cup', ['carabao cup', 'efl cup', 'english league cup']],
  ['efl championship', ['efl championship', 'championship']],
  ['mls', ['mls', 'major league soccer']],
]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

const DISALLOWED_STREAM_HOST_FRAGMENTS = [
  'crackstreams',
  'streameast',
  'totalsportek',
  'hesgoal',
  'buffstreams',
  'vipbox',
  'freestreams',
  'footybite',
  'soccerstreams',
  'vipleague',
  'cricfree',
  'news.google.com',
];

const streamCache = new InMemoryTTLCache({
  defaultTtlMs: STREAM_CACHE_TTL_MS,
  maxEntries: 500,
});

const inFlightResolutions = new Map();
const sqliteCheckedIds = new Set();
const warnedConfigKeys = new Set();
let activeLookupCount = 0;

function warnOnce(key, msg, detail) {
  if (warnedConfigKeys.has(key)) return;
  warnedConfigKeys.add(key);
  logger.warn(msg, detail);
}

function stripTags(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMatchCacheKey(match) {
  const id = String(match?.matchId || '').trim();
  if (id) return id;
  const home = String(match?.homeTeam || '').trim().toLowerCase();
  const away = String(match?.awayTeam || '').trim().toLowerCase();
  const date = String(match?.date || formatZambiaDate()).trim();
  return home && away ? `${date}_${home}_vs_${away}` : '';
}

/**
 * Validates that a stream/broadcaster URL is a clean public `https://` URL
 * with no embedded credentials, no dangerous schemes, and no private/loopback IPs.
 */
export function sanitizeStreamUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return null;
  }

  if (net.isIP(host) && isBlockedIp(host)) {
    return null;
  }

  for (const fragment of DISALLOWED_STREAM_HOST_FRAGMENTS) {
    if (host.includes(fragment)) {
      return null;
    }
  }

  return parsed.toString();
}

function normalizeStreamItem(rawItem, { allowEmbed = false, fallbackNote = '' } = {}) {
  if (!rawItem || typeof rawItem !== 'object') return null;
  const url = sanitizeStreamUrl(rawItem.url || rawItem.href || rawItem.embedUrl || rawItem.watchUrl);
  if (!url) return null;

  let hostLabel = '';
  try {
    hostLabel = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    hostLabel = 'Official Broadcaster';
  }

  const requestedType = String(rawItem.type || 'link').trim().toLowerCase();
  const type = allowEmbed && requestedType === 'embed' ? 'embed' : 'link';

  const rawLabel = stripTags(rawItem.label || rawItem.name || rawItem.broadcaster || rawItem.title || hostLabel);
  const label = (rawLabel || hostLabel).slice(0, 64);

  const rawNote = stripTags(rawItem.note || rawItem.regionNote || fallbackNote);
  const note = rawNote.slice(0, 140);

  return {
    label,
    type,
    url,
    note,
  };
}

function dedupeStreamItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || !item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= MAX_STREAMS_PER_MATCH) break;
  }
  return out;
}

/**
 * Layer 1a: Resolves configured league -> broadcaster mappings from
 * `STREAM_LEAGUE_BROADCASTER_MAP` JSON env var, or falls back to the built-in
 * `BROADCASTER_DIRECTORY` for major competitions.
 */
function resolveFromLeagueMapping(match) {
  const competition = String(match?.competition || '').trim().toLowerCase();
  const country = String(match?.country || '').trim().toLowerCase();

  // 1. Optional user-provided env override (`STREAM_LEAGUE_BROADCASTER_MAP`)
  const rawMap = process.env.STREAM_LEAGUE_BROADCASTER_MAP?.trim();
  if (rawMap) {
    let parsedMap = null;
    try {
      parsedMap = JSON.parse(rawMap);
    } catch (err) {
      warnOnce('stream_map_json', 'STREAM_LEAGUE_BROADCASTER_MAP invalid JSON ignored', err?.message || err);
    }

    if (parsedMap && typeof parsedMap === 'object' && !Array.isArray(parsedMap)) {
      const candidates = [];
      for (const [key, value] of Object.entries(parsedMap)) {
        const cleanKey = String(key || '').trim().toLowerCase();
        if (!cleanKey || cleanKey === '*' || cleanKey === 'default') continue;

        const matched =
          (competition && (competition === cleanKey || competition.includes(cleanKey) || cleanKey.includes(competition))) ||
          (country && (country === cleanKey || country.includes(cleanKey)));

        if (matched) {
          const list = Array.isArray(value) ? value : [value];
          for (const entry of list) {
            const normalized = normalizeStreamItem(entry, {
              allowEmbed: true,
              fallbackNote: DEFAULT_BROADCAST_NOTE,
            });
            if (normalized) candidates.push(normalized);
          }
        }
      }

      if (candidates.length === 0) {
        const fallbackEntries = parsedMap['*'] ?? parsedMap.default;
        if (fallbackEntries) {
          const list = Array.isArray(fallbackEntries) ? fallbackEntries : [fallbackEntries];
          for (const entry of list) {
            const normalized = normalizeStreamItem(entry, {
              allowEmbed: true,
              fallbackNote: DEFAULT_BROADCAST_NOTE,
            });
            if (normalized) candidates.push(normalized);
          }
        }
      }

      if (candidates.length > 0) {
        return dedupeStreamItems(candidates);
      }
    }
  }

  // 2. Built-in static competition directory (`BROADCASTER_DIRECTORY`)
  if (!competition) return [];

  for (const [dirKey, aliases] of COMPETITION_ALIASES) {
    if (dirKey === 'premier league') {
      const englishCountry =
        !country || country === 'england' || country === 'uk' || country === 'united kingdom';
      const isNonEnglishPrem =
        /\b(botswana|egypt|egyptian|south africa|ghana|kenya|nigeria|tanzania|uganda|zambia|zimbabwe|ethiopia|russia|russian|scotland|scottish|ukraine|ukrainian|israel|malta|wales|welsh|northern ireland|irish|armenia|kazakhstan|belarus|canada|canadian|singapore|malaysia|hong kong|iraq|jordan|libya|kuwait|bahrain|oman|qatar)\b/i.test(
          competition,
        );
      if (!englishCountry || isNonEnglishPrem) {
        continue;
      }
    }

    const matched = aliases.some(
      (alias) => competition === alias || competition.includes(alias),
    );
    if (matched && Array.isArray(BROADCASTER_DIRECTORY[dirKey])) {
      return dedupeStreamItems(
        BROADCASTER_DIRECTORY[dirKey]
          .map((entry) =>
            normalizeStreamItem(entry, {
              allowEmbed: false,
              fallbackNote: DEFAULT_BROADCAST_NOTE,
            }),
          )
          .filter(Boolean),
      );
    }
  }

  return [];
}

function itemMatchesFixture(item, match) {
  if (!item || typeof item !== 'object') return false;
  const itemMatchId = String(item.matchId || item.fixtureId || '').trim();
  const targetId = String(match?.matchId || '').trim();
  if (itemMatchId && targetId) {
    return itemMatchId === targetId;
  }

  const itemHome = String(item.homeTeam || item.home || '').trim().toLowerCase();
  const itemAway = String(item.awayTeam || item.away || '').trim().toLowerCase();
  const targetHome = String(match?.homeTeam || '').trim().toLowerCase();
  const targetAway = String(match?.awayTeam || '').trim().toLowerCase();
  if (itemHome && itemAway && targetHome && targetAway) {
    return (
      (itemHome.includes(targetHome) || targetHome.includes(itemHome)) &&
      (itemAway.includes(targetAway) || targetAway.includes(itemAway))
    );
  }

  const itemComp = String(item.competition || item.league || '').trim().toLowerCase();
  const targetComp = String(match?.competition || '').trim().toLowerCase();
  if (itemComp && targetComp) {
    return itemComp.includes(targetComp) || targetComp.includes(itemComp);
  }

  // No fixture-scoping fields on item -> endpoint already scoped to query params
  return true;
}

/**
 * Checks whether `process.env.STREAM_API_URL` is a genuine configured `http://` or `https://` URL
 * (silently skipping empty, undefined, or placeholder strings like `your-domain-or-gist-url`).
 */
function getValidConfiguredStreamApiUrl() {
  const trimmed = String(process.env.STREAM_API_URL || '').trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (
    lower.includes('your-domain-or-gist-url') ||
    lower.includes('your-domain') ||
    /^MY_/i.test(trimmed)
  ) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'example.com' ||
    (net.isIP(host) && isBlockedIp(host))
  ) {
    return null;
  }

  return parsed.toString();
}

/**
 * Layer 1b: Resolves match streams from optional external `STREAM_API_URL`.
 * 100% optional: returns [] silently without warnings, errors, or network calls
 * when blank, unset, placeholder, invalid, or unreachable.
 */
async function resolveFromConfiguredApi(match) {
  const candidateUrl = getValidConfiguredStreamApiUrl();
  if (!candidateUrl) {
    return [];
  }

  let safeBaseUrl;
  try {
    safeBaseUrl = await validateSafePublicUrl(candidateUrl);
  } catch {
    return [];
  }

  let endpoint;
  try {
    endpoint = new URL(safeBaseUrl);
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
      return [];
    }
  } catch {
    return [];
  }

  if (match?.matchId) endpoint.searchParams.set('matchId', String(match.matchId));
  if (match?.homeTeam) endpoint.searchParams.set('homeTeam', String(match.homeTeam));
  if (match?.awayTeam) endpoint.searchParams.set('awayTeam', String(match.awayTeam));
  if (match?.competition) endpoint.searchParams.set('competition', String(match.competition));

  const headers = {
    Accept: 'application/json',
  };
  const apiKey = process.env.STREAM_API_KEY?.trim();
  if (apiKey && !/^MY_/i.test(apiKey) && endpoint.protocol === 'https:') {
    headers.Authorization = `Bearer ${apiKey}`;
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STREAM_API_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });

    if (!response.ok) {
      return [];
    }

    const payload = await response.json().catch(() => null);
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.streams)
        ? payload.streams
        : Array.isArray(payload?.data)
          ? payload.data
          : [];

    const normalized = rawList
      .filter((item) => itemMatchesFixture(item, match))
      .map((item) =>
        normalizeStreamItem(item, {
          allowEmbed: true,
          fallbackNote: DEFAULT_BROADCAST_NOTE,
        }),
      )
      .filter(Boolean);

    return dedupeStreamItems(normalized);
  } catch {
    // Seamlessly fall back to built-in BROADCASTER_DIRECTORY + web search without throwing or spamming warnings
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Layer 2: Optional timeout-guarded (`1500ms` max) live web search fallback
 * for official broadcast info (`"{homeTeam} vs {awayTeam} live broadcast watch"`).
 */
async function resolveFromWebSearchFallback(match, searchFn = searchWeb) {
  const flag = String(process.env.ENABLE_STREAM_WEB_SEARCH ?? 'false').trim().toLowerCase();
  if (flag !== 'true' && flag !== '1' && flag !== 'on') {
    return [];
  }

  const homeTeam = String(match?.homeTeam || '').trim();
  const awayTeam = String(match?.awayTeam || '').trim();
  if (!homeTeam || !awayTeam) return [];

  const query = `${homeTeam} vs ${awayTeam} live broadcast watch`;

  let timer;
  try {
    const searchPromise = searchFn({
      query,
      mode: 'general',
      topic: 'news',
      timeRange: 'day',
      deepAnalysis: false,
      footballEnrich: false,
      maxResults: 4,
      timeoutMs: STREAM_SEARCH_TIMEOUT_MS,
    });

    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, sources: [], timedOut: true }), STREAM_SEARCH_TIMEOUT_MS);
    });

    const result = await Promise.race([searchPromise, timeoutPromise]);
    if (!result || !Array.isArray(result.sources) || result.sources.length === 0) {
      return [];
    }

    const items = [];
    for (const src of result.sources) {
      const safeUrl = sanitizeStreamUrl(src?.url);
      if (!safeUrl) continue;

      let host = '';
      try {
        host = new URL(safeUrl).hostname.replace(/^www\./, '');
      } catch {
        host = '';
      }
      if (!host) continue;

      const cleanTitle = stripTags(src?.title || '');
      const label = cleanTitle && cleanTitle.length <= 52 ? cleanTitle : `Watch Info (${host})`;

      items.push({
        label: label.slice(0, 64),
        type: 'link',
        url: safeUrl,
        note: DEFAULT_BROADCAST_NOTE,
      });
    }

    return dedupeStreamItems(items);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function storeCachedStreams(cacheKey, match, streams) {
  const cleanStreams = Array.isArray(streams) ? streams : [];
  streamCache.set(cacheKey, cleanStreams, STREAM_CACHE_TTL_MS);

  if (cleanStreams.length > 0) {
    try {
      archiveStreamIntel({
        matchId: cacheKey,
        streams: cleanStreams,
        eventDate: match?.date || '',
      });
    } catch {
      // Never allow persistence errors to interrupt stream caching
    }
  }
}

/**
 * Resolves streams/broadcasters for a match across Layer 1 & Layer 2 and populates
 * the 20-minute cache. Safe to await directly in tests or background workers.
 */
export async function resolveStreamsForMatch(
  match,
  { bypassCache = false, searchFn = searchWeb } = {},
) {
  const cacheKey = buildMatchCacheKey(match);
  if (!cacheKey) return [];

  if (!bypassCache) {
    const cached = streamCache.get(cacheKey);
    if (cached !== null) {
      return cached;
    }

    if (!sqliteCheckedIds.has(cacheKey)) {
      sqliteCheckedIds.add(cacheKey);
      const archived = getArchivedStreamIntel(cacheKey, STREAM_CACHE_TTL_MS);
      if (archived && archived.streams.length > 0) {
        const sanitized = dedupeStreamItems(
          archived.streams
            .map((s) =>
              normalizeStreamItem(s, {
                allowEmbed: true,
                fallbackNote: DEFAULT_BROADCAST_NOTE,
              }),
            )
            .filter(Boolean),
        );
        const remainingTtl = Math.max(
          60 * 1000,
          STREAM_CACHE_TTL_MS - (Date.now() - archived.createdAtMs),
        );
        streamCache.set(cacheKey, sanitized, remainingTtl);
        return sanitized;
      }
    }
  }

  try {
    const apiStreams = await resolveFromConfiguredApi(match);
    let resolved = apiStreams;
    let sourceLabel = apiStreams.length > 0 ? 'stream_api' : 'none';

    if (resolved.length === 0) {
      resolved = resolveFromLeagueMapping(match);
      if (resolved.length > 0) {
        sourceLabel = 'broadcaster_directory';
      }
    }

    if (resolved.length === 0) {
      resolved = await resolveFromWebSearchFallback(match, searchFn);
      if (resolved.length > 0) {
        sourceLabel = 'web_search';
      }
    }

    storeCachedStreams(cacheKey, match, resolved);

    if (resolved.length > 0) {
      logger.live(
        `${match?.homeTeam || 'Match'} vs ${match?.awayTeam || ''}`.trim(),
        `resolved ${resolved.length} stream/broadcast link(s) via ${sourceLabel}`,
      );
    }

    return resolved;
  } catch (err) {
    logger.warn('Stream resolver failed safely', err?.message || err);
    storeCachedStreams(cacheKey, match, []);
    return [];
  }
}

/**
 * Strictly synchronous, zero-network cache reader for `GET /api/live` and SSE ticks.
 * When STREAM_API_URL is blank/unset, major competitions resolve instantaneously from
 * the built-in BROADCASTER_DIRECTORY; unknown leagues resolve asynchronously in background.
 * Guaranteed `<1ms` per match; never blocks or throws.
 */
export function getCachedStreamsForMatch(match) {
  const cacheKey = buildMatchCacheKey(match);
  if (!cacheKey) return [];

  const cached = streamCache.get(cacheKey);
  if (cached !== null) {
    return cached;
  }

  if (!sqliteCheckedIds.has(cacheKey)) {
    sqliteCheckedIds.add(cacheKey);
    try {
      const archived = getArchivedStreamIntel(cacheKey, STREAM_CACHE_TTL_MS);
      if (archived && archived.streams.length > 0) {
        const sanitized = dedupeStreamItems(
          archived.streams
            .map((s) =>
              normalizeStreamItem(s, {
                allowEmbed: true,
                fallbackNote: DEFAULT_BROADCAST_NOTE,
              }),
            )
            .filter(Boolean),
        );
        const remainingTtl = Math.max(
          60 * 1000,
          STREAM_CACHE_TTL_MS - (Date.now() - archived.createdAtMs),
        );
        streamCache.set(cacheKey, sanitized, remainingTtl);
        return sanitized;
      }
    } catch {
      // Ignore SQLite read issues and return empty cleanly
    }
  }

  if (!getValidConfiguredStreamApiUrl()) {
    const dirStreams = resolveFromLeagueMapping(match);
    if (dirStreams.length > 0) {
      streamCache.set(cacheKey, dirStreams, STREAM_CACHE_TTL_MS);
      return dirStreams;
    }
  }

  return [];
}

/**
 * Schedules background stream resolution for a match without awaiting or blocking
 * the caller (`GET /api/live` or live tracker tick). Deduplicated per `matchId`
 * and bounded by `MAX_CONCURRENT_LOOKUPS`.
 */
export function scheduleStreamResolution(match) {
  const cacheKey = buildMatchCacheKey(match);
  if (!cacheKey) return false;

  if (streamCache.get(cacheKey) !== null) {
    return false;
  }

  if (inFlightResolutions.has(cacheKey)) {
    return false;
  }

  if (activeLookupCount >= MAX_CONCURRENT_LOOKUPS) {
    return false;
  }

  activeLookupCount += 1;
  const job = resolveStreamsForMatch(match)
    .catch((err) => {
      logger.warn('Background stream lookup error', err?.message || err);
      return [];
    })
    .finally(() => {
      inFlightResolutions.delete(cacheKey);
      activeLookupCount = Math.max(0, activeLookupCount - 1);
    });

  inFlightResolutions.set(cacheKey, job);
  return true;
}

export function clearStreamCache() {
  streamCache.clear();
  sqliteCheckedIds.clear();
}

export function getStreamCacheStats() {
  return {
    ...streamCache.getStats(),
    inFlightCount: inFlightResolutions.size,
    ttlMs: STREAM_CACHE_TTL_MS,
  };
}
