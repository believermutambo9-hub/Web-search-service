/**
 * Dual-Mode Web Search & Global Football Intelligence Service
 *
 * Architecture:
 * - Dual-mode routing: `mode: "auto" | "general" | "football"`
 *   - "general": Pure unbiased web search with optional `topic` ("general" | "news" | "finance"),
 *     `timeRange` ("day" | "week" | "month" | "year"), `includeDomains`, and `excludeDomains`.
 *   - "football": Specialized football enrichment (FBref, SofaScore, FootyStats, Oddspedia,
 *     Flashscore, Transfermarkt, WhoScored, SportsMole).
 *   - "auto": Inspects query intent to route general queries vs. football intelligence cleanly.
 *
 * Resilience & Quality:
 * - Multi-engine fallback chain: DuckDuckGo + SearXNG (`SEARXNG_URL`) -> Tavily -> Serper -> Google News RSS / Gemini Grounding
 * - Per-provider circuit breaker & smart cooldowns (quota/auth, rate-limit, transient failures)
 * - Multi-engine result deduplication, metadata merging & consensus ranking
 * - SSRF-guarded original article verification (`getVerifiedArticle`)
 * - Tiered in-memory TTL caching (15m general, 2m live scores, 30m football intel) + stale outage fallback
 */

import { GoogleGenAI } from '@google/genai';
import { CACHE_TTLS, InMemoryTTLCache } from './cacheStore.js';
import { logger } from './logger.js';
import {
  clearProviderCooldown,
  extractAndIngestFromSearchResults,
  getProviderCooldownInfo,
  getProviderLookupCache,
  getProviderLookupCacheStats,
  isProviderCoolingDown,
  listProviderCooldowns,
  normalizeFixtureLookupKey,
  recordProviderCooldown,
  setProviderLookupCache,
} from './memoryService.js';
import { paceProviderCall } from './providerPacer.js';
import { fetchAndVerifyArticle } from './ssrfGuard.js';
import { formatZambiaDate } from './zambiaTime.js';

let cachedGroundingAi = null;
function getGroundingAiClient() {
  const apiKey = normalizeSearchApiKey(process.env.GEMINI_API_KEY);
  if (!apiKey) return null;
  if (!cachedGroundingAi) {
    cachedGroundingAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGroundingAi;
}

function normalizeSearchApiKey(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!cleaned || /\s/.test(cleaned)) return '';
  if (/^(?:MY|YOUR|REPLACE|PLACEHOLDER|CHANGEME|NULL|UNDEFINED)/i.test(cleaned)) return '';
  return cleaned;
}

const DEFAULT_TIMEOUT_MS = 8000;
const MIN_TIMEOUT_MS = 1500;
const MAX_TIMEOUT_MS = 20000;
const DEFAULT_MAX_RESULTS = 5;
const DEFAULT_MAX_CONTENT_CHARS = 650;
const MAX_QUERY_LENGTH = 400;
const STALE_FALLBACK_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours emergency outage cache

const VALID_MODES = new Set(['auto', 'general', 'football']);
const VALID_TOPICS = new Set(['general', 'news', 'finance']);
const VALID_TIME_RANGES = new Set(['day', 'week', 'month', 'year']);

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  '_hsenc',
  '_hsmi',
  'igshid',
  'ref',
  'ref_src',
]);

export const FOOTBALL_HIGH_SIGNAL_DOMAINS = [
  'sofascore.com',
  'fbref.com',
  'footystats.org',
  'flashscore.com',
  'whoscored.com',
  'transfermarkt.com',
  'sportsmole.co.uk',
  'oddspedia.com',
  'oddsportal.com',
  'soccerway.com',
  'understat.com',
  'fotmob.com',
  'bbc.co.uk',
  'bbc.com',
  'skysports.com',
  'theguardian.com',
  'theathletic.com',
  'espn.com',
  'goal.com',
  'reuters.com',
  'apnews.com',
  'onefootball.com',
  '90min.com',
  'uefa.com',
  'fifa.com',
  'premierleague.com',
  'sportsgambler.com',
  'rotowire.com',
];

const FOOTBALL_FOCUS_SET = new Set([
  'injuries',
  'lineups',
  'tactics',
  'odds_xg',
  'odds_markets',
  'stats',
  'live_scores',
  'referee',
  'weather',
  'corners_cards',
  'h2h',
]);

const STRONG_FOOTBALL_KEYWORDS_REGEX =
  /\b(football|soccer|premier league|la liga|serie a|bundesliga|ligue 1|champions league|europa league|conference league|afcon|caf champions|caf|afc|concacaf|conmebol|ofc|world cup|copa america|championship|eredivisie|primeira liga|scottish premiership|saudi pro league|j1 league|j-league|zambia super league|k league|mls|brasileirao|copa libertadores|fifa|uefa|epl|efl|fa cup|carabao cup|copa del rey|dfb pokal|fixture|fixtures|lineup|lineups|starting xi|team news|press conference|injured players|injury|injuries|suspension|suspended|xg|xga|npxg|ppda|expected goals|h2h|head to head|btts|both teams to score|over 2\.5|under 2\.5|over 1\.5|under 3\.5|1x2|asian handicap|double chance|draw no bet|clean sheet|goalscorer|shots on target|sot|corners|offsides|fouls|tackles|yellow cards|red cards|referee|football match|match prediction|match preview)\b/i;

const KNOWN_FOOTBALL_CLUBS_REGEX =
  /\b(arsenal|chelsea|liverpool|manchester united|man united|man utd|manchester city|man city|tottenham|spurs|aston villa|newcastle united|newcastle|west ham|brighton|everton|wolves|bournemouth|fulham|brentford|crystal palace|nottingham forest|real madrid|barcelona|atletico madrid|sevilla|real sociedad|athletic bilbao|villarreal|bayern munich|borussia dortmund|bayer leverkusen|rb leipzig|juventus|inter milan|ac milan|napoli|roma|lazio|atalanta|fiorentina|psg|paris saint[- ]germain|olympique lyon|marseille|monaco|lille|benfica|porto|sporting cp|ajax|psv|feyenoord|celtic|rangers|galatasaray|fenerbahce|al ahly|zamalek|wydad|raja casablanca|mamelodi sundowns|orlando pirates|kaizer chiefs|zesco united|power dynamos|nkana|flamengo|palmeiras|boca juniors|river plate|corinthians|sao paulo|ulsan hd|jeonbuk|al hilal|al nassr)\b/i;

const MATCHUP_VS_REGEX = /\bvs\.?\b|\bversus\b/i;
const MATCHUP_SPORTS_CONTEXT_REGEX =
  /\b(match|game|fixture|prediction|predict|preview|odds|form|standings|table|goals|score|scores|injuries|injury|lineup|team news|h2h|kickoff|corners|cards|referee|fc|cf)\b/i;

const LIVE_SCORE_KEYWORDS_REGEX =
  /\b(live score|live scores|score today|halftime|full time|kickoff today|today's matches|matches today)\b/i;

const NEWS_INTENT_REGEX =
  /\b(news|headline|headlines|breaking|latest|today|yesterday|this week|current events|update|updates|announced|announcement|earnings|election|summit|report)\b/i;

const BREAKING_RECENCY_REGEX =
  /\b(breaking|live news|right now|today|today's|latest news|headlines)\b/i;

const LIVE_NEWS_CATEGORY_QUERIES = {
  top: 'breaking world top news headlines today',
  world: 'latest international world news geopolitics today',
  technology: 'latest technology AI software cybersecurity news today',
  business: 'latest business markets economy finance news today',
  science: 'latest science space health research breakthroughs news',
  sports: 'latest global sports football news headlines today',
};

const searchCache = new InMemoryTTLCache({ defaultTtlMs: CACHE_TTLS.GENERAL_SEARCH, maxEntries: 400 });
const articleCache = new InMemoryTTLCache({ defaultTtlMs: CACHE_TTLS.NEWS_INTEL, maxEntries: 200 });
const footballWireCache = new InMemoryTTLCache({ defaultTtlMs: 2 * 60 * 1000, maxEntries: 20 });
const staleFallbackCache = new InMemoryTTLCache({
  defaultTtlMs: STALE_FALLBACK_MAX_AGE_MS,
  maxEntries: 200,
});

// Per-provider circuit breaker state
const providerHealth = new Map();

function getProviderState(name) {
  if (!providerHealth.has(name)) {
    providerHealth.set(name, {
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastError: null,
    });
  }
  return providerHealth.get(name);
}

function recordProviderSuccess(name) {
  const st = getProviderState(name);
  st.consecutiveFailures = 0;
  st.cooldownUntil = 0;
  st.lastError = null;
  clearProviderCooldown(name);
}

function recordProviderFailure(name, errorMessage, httpStatus = null) {
  const st = getProviderState(name);
  st.consecutiveFailures += 1;
  st.lastError = String(errorMessage || 'Provider error').slice(0, 180);

  const lower = st.lastError.toLowerCase();
  const isQuotaOrAuth =
    httpStatus === 401 ||
    httpStatus === 402 ||
    httpStatus === 432 ||
    (httpStatus === 403 && !lower.includes('duckduckgo')) ||
    lower.includes('resource_exhausted') ||
    lower.includes('credit') ||
    lower.includes('quota') ||
    lower.includes('usage limit') ||
    lower.includes('exceeded') ||
    lower.includes('unauthorized');

  const isRateLimit =
    httpStatus === 429 ||
    httpStatus === 202 ||
    lower.includes('rate-limit') ||
    lower.includes('rate limit') ||
    lower.includes('captcha') ||
    lower.includes('anti-bot');

  const isTransientUnreachable =
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    lower.includes('unreachable') ||
    st.consecutiveFailures >= 2;

  if (isQuotaOrAuth || isRateLimit || isTransientUnreachable) {
    const isUnreachableHost =
      lower.includes('enotfound') ||
      lower.includes('econnrefused') ||
      lower.includes('fetch failed') ||
      lower.includes('unreachable');
    const cooldownRec = recordProviderCooldown(name, {
      httpStatus,
      reason: st.lastError,
      cooldownMs: name === 'searxng' && isUnreachableHost ? 15 * 60 * 1000 : null,
    });
    if (cooldownRec?.cooldownUntilMs) {
      st.cooldownUntil = cooldownRec.cooldownUntilMs;
    }
  }
}

function isProviderInCooldown(name) {
  if (isProviderCoolingDown(name)) return true;
  const st = getProviderState(name);
  if (st.cooldownUntil > Date.now()) return true;
  if (st.cooldownUntil > 0 && st.cooldownUntil <= Date.now()) {
    st.cooldownUntil = 0;
  }
  return false;
}

function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function getValidatedSearxngUrl() {
  const raw = process.env.SEARXNG_URL?.trim();
  if (!raw || /^MY_/i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password ||
      host === '169.254.169.254' ||
      host === 'metadata.google.internal' ||
      host === 'searx.example.com'
    ) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function canonicalizeUrl(rawUrl) {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return '';
  try {
    const u = new URL(safe);
    for (const param of [...u.searchParams.keys()]) {
      if (param.startsWith('utm_') || TRACKING_PARAMS.has(param)) {
        u.searchParams.delete(param);
      }
    }
    u.hash = '';
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return safe;
  }
}

function resolveFaviconUrl(validUrl, explicitFavicon) {
  const safeExplicit = sanitizeHttpUrl(explicitFavicon);
  if (safeExplicit) return safeExplicit;
  try {
    const { hostname } = new URL(validUrl);
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`;
  } catch {
    return '';
  }
}

function cleanBoilerplate(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\b(skip to (?:main )?content|accept all cookies|we use cookies to[^.!?]*[.!?]|enable javascript to view[^.!?]*[.!?]|sign in to continue[^.!?]*[.!?])\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactText(text, maxChars = DEFAULT_MAX_CONTENT_CHARS) {
  if (typeof text !== 'string') return '';
  const normalized = cleanBoilerplate(text);
  if (normalized.length <= maxChars) return normalized;
  const sliced = normalized.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.6 ? sliced.slice(0, lastSpace) : sliced).trim()}...`;
}

function clampQueryLength(query, maxChars = MAX_QUERY_LENGTH) {
  const normalized = String(query || '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  const sliced = normalized.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace > maxChars * 0.7 ? sliced.slice(0, lastSpace) : sliced).trim();
}

function normalizeDomainList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
    .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
    .slice(0, 10);
}

function normalizePublishedAt(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return trimmed.slice(0, 40);
}

function applyDomainOperatorsToQuery(query, includeDomains = [], excludeDomains = []) {
  const parts = [query];
  if (includeDomains.length === 1) {
    parts.push(`site:${includeDomains[0]}`);
  } else if (includeDomains.length > 1) {
    parts.push(`(${includeDomains.map((d) => `site:${d}`).join(' OR ')})`);
  }
  for (const ex of excludeDomains) {
    parts.push(`-site:${ex}`);
  }
  return parts.join(' ');
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 31 && code < 65535 ? String.fromCharCode(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 31 && code < 65535 ? String.fromCharCode(code) : '';
    });
}

function stripHtml(str) {
  return decodeHtmlEntities(str.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function getHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

/**
 * Inspects query and optional focus to detect genuine football intelligence queries
 * without false-triggering on general comparisons like "React vs Vue" or "United Airlines".
 */
export function isFootballQuery(query, focus) {
  if (focus && FOOTBALL_FOCUS_SET.has(String(focus).trim().toLowerCase())) {
    return true;
  }
  if (typeof query !== 'string' || !query.trim()) return false;
  if (STRONG_FOOTBALL_KEYWORDS_REGEX.test(query)) return true;
  if (KNOWN_FOOTBALL_CLUBS_REGEX.test(query)) return true;
  if (MATCHUP_VS_REGEX.test(query) && MATCHUP_SPORTS_CONTEXT_REGEX.test(query)) return true;
  return false;
}

function normalizeMode(rawMode) {
  const cleaned = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : 'auto';
  return VALID_MODES.has(cleaned) ? cleaned : 'auto';
}

function normalizeTopic(rawTopic) {
  const cleaned = typeof rawTopic === 'string' ? rawTopic.trim().toLowerCase() : 'general';
  return VALID_TOPICS.has(cleaned) ? cleaned : 'general';
}

function normalizeTimeRange(rawTimeRange) {
  if (!rawTimeRange || typeof rawTimeRange !== 'string') return null;
  const cleaned = rawTimeRange.trim().toLowerCase();
  if (cleaned === 'd') return 'day';
  if (cleaned === 'w') return 'week';
  if (cleaned === 'm') return 'month';
  if (cleaned === 'y') return 'year';
  return VALID_TIME_RANGES.has(cleaned) ? cleaned : null;
}

function timeRangeToDays(timeRange) {
  switch (timeRange) {
    case 'day':
      return 1;
    case 'week':
      return 7;
    case 'month':
      return 30;
    case 'year':
      return 365;
    default:
      return null;
  }
}

const FOOTBALL_INTEL_SIGNAL_REGEX =
  /\b(injur(?:y|ed|ies)|ruled out|doubtful|fitness|suspend(?:ed|sion)|ban(?:ned)?|line[- ]?up|starting xi|predicted xi|team news|confirmed|xg|expected goals|corners?|cards?|yellow|red|offsides?|fouls?|tackles?|shots? on target|referee|odds|handicap|btts|h2h|head[- ]to[- ]head|preview|press conference)\b/gi;

function extractMatchupTeams(query) {
  if (typeof query !== 'string') return null;
  const m = query.match(/([a-z][a-z\s.'-]{1,32}?)\s+(?:vs\.?|versus|v)\s+([a-z][a-z\s.'-]{1,32})/i);
  if (!m) return null;
  const noise = /\b(injury|injuries|team|news|predicted|lineup|odds|stats|xg|preview|prediction|match|football|soccer|today|live|scores?|h2h|corners?|cards?|referee|premier|league|champions|cup|la|liga|serie|bundesliga)\b/gi;
  const cleanSide = (s) =>
    s
      .replace(noise, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  const a = cleanSide(m[1]);
  const b = cleanSide(m[2]);
  if (a.length < 3 || b.length < 3) return null;
  return [a, b];
}

function isRedirectWrapperUrl(rawUrl) {
  const host = getHostname(rawUrl);
  if (host === 'news.google.com') return true;
  if (host === 'bing.com' && String(rawUrl).includes('/news/apiclick.aspx')) return true;
  return false;
}

function resolveFootballSignalScore(url) {
  const host = getHostname(url);
  const idx = FOOTBALL_HIGH_SIGNAL_DOMAINS.findIndex(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
  return idx === -1 ? 0 : Math.max(2, FOOTBALL_HIGH_SIGNAL_DOMAINS.length - idx);
}

function computeRelevanceScore(item, queryTokens, footballMode, matchupTeams = null) {
  let score = 0;
  const consensusCount = Array.isArray(item.corroboratedBy) ? item.corroboratedBy.length : 1;
  score += (consensusCount - 1) * 18;
  if (item.verified) score += 12;

  // Freshness scoring (crucial for injuries, predicted XIs, odds & team news)
  if (item.publishedAt) {
    score += 5;
    const ts = Date.parse(item.publishedAt);
    if (!Number.isNaN(ts)) {
      const ageHours = (Date.now() - ts) / (60 * 60 * 1000);
      if (ageHours >= -2 && ageHours <= 24) score += 16;
      else if (ageHours <= 72) score += 11;
      else if (ageHours <= 168) score += 6;
      else if (ageHours > 180 * 24) score -= 10;
    }
  }

  const titleLower = String(item.title || '').toLowerCase();
  const contentLower = String(item.snippet || item.content || '').toLowerCase();
  const combined = `${titleLower} ${contentLower}`;
  const urlLower = String(item.url || '').toLowerCase();

  let tokenMatches = 0;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) tokenMatches += 2;
    else if (urlLower.includes(tok)) tokenMatches += 1.5;
    else if (contentLower.includes(tok)) tokenMatches += 0.75;
  }
  score += Math.min(tokenMatches * 3, 24);

  if (footballMode) {
    score += resolveFootballSignalScore(item.url) * 1.5;

    // Penalize unwrapped redirect wrappers so real publisher URLs always rank higher
    if (isRedirectWrapperUrl(item.url)) score -= 8;

    // Exact matchup verification: prevent "Man Utd vs Arsenal" beating "Arsenal vs Chelsea"
    if (matchupTeams && matchupTeams.length === 2) {
      const [teamA, teamB] = matchupTeams;
      const hasA = combined.includes(teamA) || urlLower.includes(teamA.replace(/\s+/g, '-'));
      const hasB = combined.includes(teamB) || urlLower.includes(teamB.replace(/\s+/g, '-'));
      if (hasA && hasB) score += 28;
      else if (hasA || hasB) score -= 4;
      else score -= 18;
    }

    // Boost genuine football intel terms (injuries, XI, xG, corners, cards, referee, odds)
    const intelHits = combined.match(FOOTBALL_INTEL_SIGNAL_REGEX);
    if (intelHits) {
      const uniqueHits = new Set(intelHits.map((m) => m.toLowerCase()));
      score += Math.min(uniqueHits.size * 4, 16);
    }
  }
  return score;
}

function makeProviderError(message, httpStatus = null) {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  return err;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unwraps DuckDuckGo redirect URLs (`//duckduckgo.com/l/?uddg=...`) safely.
 */
function unwrapDuckDuckGoHref(rawHref) {
  if (!rawHref) return null;
  let candidate = decodeHtmlEntities(rawHref.trim());
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  }
  try {
    const parsed = new URL(candidate, 'https://html.duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) {
      return sanitizeHttpUrl(uddg);
    }
    if (parsed.hostname.includes('duckduckgo.com')) {
      return null;
    }
    return sanitizeHttpUrl(parsed.toString());
  } catch {
    return null;
  }
}

/**
 * Parses DuckDuckGo HTML/Lite markup.
 */
function parseDuckDuckGoHtml(html, maxResults) {
  const results = [];
  const blockRegex = /<div[^>]+class="[^"]*result__body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  const blocks = [...html.matchAll(blockRegex)];

  for (const match of blocks) {
    if (results.length >= maxResults) break;
    const block = match[1];
    const linkMatch = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;

    const url = unwrapDuckDuckGoHref(linkMatch[1]);
    if (!url) continue;

    const title = compactText(stripHtml(linkMatch[2]), 150) || url;
    const snippetMatch = block.match(/<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const snippet = compactText(snippetMatch ? stripHtml(snippetMatch[1]) : '', DEFAULT_MAX_CONTENT_CHARS);

    results.push({
      title,
      url,
      publisher: getHostname(url),
      publishedAt: null,
      content: snippet || title,
      snippet: compactText(snippet || title, 230),
      favicon: resolveFaviconUrl(url),
      provider: 'duckduckgo',
    });
  }

  if (results.length === 0) {
    const liteLinks = [...html.matchAll(/<a[^>]+class=["'][^"']*result-link[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const liteSnippets = [...html.matchAll(/<td[^>]+class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi)];

    for (let i = 0; i < liteLinks.length && results.length < maxResults; i += 1) {
      const url = unwrapDuckDuckGoHref(liteLinks[i][1]);
      if (!url) continue;
      const title = compactText(stripHtml(liteLinks[i][2]), 150) || url;
      const snippet = compactText(liteSnippets[i] ? stripHtml(liteSnippets[i][1]) : '', DEFAULT_MAX_CONTENT_CHARS);
      results.push({
        title,
        url,
        publisher: getHostname(url),
        publishedAt: null,
        content: snippet || title,
        snippet: compactText(snippet || title, 230),
        favicon: resolveFaviconUrl(url),
        provider: 'duckduckgo',
      });
    }
  }

  return results;
}

const searchProviders = {
  duckduckgo: {
    name: 'duckduckgo',
    isConfigured: () => true,
    async execute(query, { maxResults, timeRange, includeDomains, excludeDomains, timeoutMs }) {
      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const headers = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded',
      };

      const form = new URLSearchParams({ q: effectiveQuery, kl: 'wt-wt' });
      const ddgTimeMap = { day: 'd', week: 'w', month: 'm', year: 'y' };
      if (timeRange && ddgTimeMap[timeRange]) {
        form.set('df', ddgTimeMap[timeRange]);
      }
      const body = form.toString();

      const endpoints = [
        'https://html.duckduckgo.com/html/',
        'https://lite.duckduckgo.com/lite/',
      ];

      let lastError = null;
      const deadlineMs = Date.now() + Math.max(1500, timeoutMs || DEFAULT_TIMEOUT_MS);
      for (let i = 0; i < endpoints.length; i += 1) {
        const endpoint = endpoints[i];
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 400) break;
        const perAttemptTimeout =
          i === 0 && endpoints.length > 1
            ? Math.min(remainingMs, Math.max(2000, Math.round(timeoutMs * 0.6)))
            : remainingMs;
        try {
          const response = await fetchWithTimeout(
            endpoint,
            { method: 'POST', headers, body },
            perAttemptTimeout,
          );

          if (response.status === 202 || response.status === 429 || response.status === 403) {
            lastError = makeProviderError(
              `DuckDuckGo rate-limited or challenged (HTTP ${response.status})`,
              response.status,
            );
            break;
          }

          if (!response.ok) {
            lastError = makeProviderError(`DuckDuckGo returned HTTP ${response.status}`, response.status);
            continue;
          }

          const html = await response.text();
          if (/anomaly-modal|captcha/i.test(html)) {
            lastError = makeProviderError('DuckDuckGo anti-bot challenge triggered', 429);
            break;
          }

          const parsed = parseDuckDuckGoHtml(html, maxResults);
          if (parsed.length > 0) {
            return parsed;
          }
          lastError = makeProviderError('DuckDuckGo returned zero parseable results');
        } catch (err) {
          lastError = err;
        }
      }

      throw lastError || makeProviderError('DuckDuckGo search failed');
    },
  },

  searxng: {
    name: 'searxng',
    isConfigured: () => Boolean(getValidatedSearxngUrl()),
    async execute(query, { maxResults, topic, timeRange, includeDomains, excludeDomains, timeoutMs }) {
      const baseUrl = getValidatedSearxngUrl();
      if (!baseUrl) {
        throw makeProviderError('SEARXNG_URL is not configured or invalid');
      }

      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const endpoint = new URL(`${baseUrl}/search`);
      endpoint.searchParams.set('q', effectiveQuery);
      endpoint.searchParams.set('format', 'json');
      endpoint.searchParams.set('language', 'en');
      if (topic === 'news') {
        endpoint.searchParams.set('categories', 'news');
      }
      if (timeRange && VALID_TIME_RANGES.has(timeRange)) {
        endpoint.searchParams.set('time_range', timeRange);
      }

      let response;
      try {
        response = await fetchWithTimeout(
          endpoint.toString(),
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
          Math.min(timeoutMs, 5000),
        );
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        const causeCode = err?.cause?.code || err?.cause?.message || '';
        const suffix = causeCode ? ` (${causeCode})` : '';
        throw makeProviderError(`SearXNG unreachable at ${baseUrl}${suffix}`);
      }

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw makeProviderError(
          `SearXNG returned HTTP ${response.status}: ${errorBody.slice(0, 180)}`,
          response.status,
        );
      }

      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.results)) {
        throw makeProviderError('SearXNG returned invalid JSON payload');
      }

      return data.results
        .slice(0, maxResults)
        .map((item) => {
          const url = sanitizeHttpUrl(item?.url);
          if (!url) return null;
          const title = compactText(item?.title || url, 160);
          const content = compactText(item?.content || '', DEFAULT_MAX_CONTENT_CHARS);
          const snippet = compactText(item?.content || '', 230);
          return {
            title,
            url,
            publisher: item?.engine || getHostname(url),
            publishedAt: normalizePublishedAt(item?.publishedDate),
            content: content || title,
            snippet: snippet || title,
            favicon: resolveFaviconUrl(url),
            provider: 'searxng',
          };
        })
        .filter(Boolean);
    },
  },

  tavily: {
    name: 'tavily',
    isConfigured: () => Boolean(normalizeSearchApiKey(process.env.TAVILY_API_KEY)),
    async execute(
      query,
      { maxResults, searchDepth, topic, timeRange, includeDomains, excludeDomains, days, timeoutMs },
    ) {
      const apiKey = normalizeSearchApiKey(process.env.TAVILY_API_KEY);
      if (!apiKey) {
        throw makeProviderError('TAVILY_API_KEY is not configured');
      }

      const payload = {
        api_key: apiKey,
        query,
        search_depth: searchDepth || 'basic',
        topic: VALID_TOPICS.has(topic) ? topic : 'general',
        include_answer: false,
        include_raw_content: false,
        include_images: false,
        max_results: maxResults,
      };

      if (timeRange && VALID_TIME_RANGES.has(timeRange)) {
        payload.time_range = timeRange;
      }
      if (payload.topic === 'news') {
        const effectiveDays = timeRangeToDays(timeRange) || (Number.isFinite(days) && days > 0 ? days : null);
        if (effectiveDays) payload.days = effectiveDays;
      }
      if (includeDomains?.length) {
        payload.include_domains = includeDomains;
      }
      if (excludeDomains?.length) {
        payload.exclude_domains = excludeDomains;
      }

      const response = await fetchWithTimeout(
        'https://api.tavily.com/search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        timeoutMs,
      );

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        const cleanSummary =
          response.status === 432 || /usage limit|exceeds/i.test(errorBody)
            ? `Tavily usage limit reached (HTTP ${response.status}); using fallback search feeds`
            : `Tavily unavailable (HTTP ${response.status})`;
        throw makeProviderError(cleanSummary, response.status);
      }

      const data = await response.json().catch(() => null);
      const rawResults = Array.isArray(data?.results) ? data.results : [];

      return rawResults
        .map((item) => {
          const url = sanitizeHttpUrl(item?.url);
          if (!url) return null;
          const title = compactText(item?.title || url, 160);
          const content = compactText(item?.content || item?.snippet || '', DEFAULT_MAX_CONTENT_CHARS);
          const snippet = compactText(item?.content || item?.snippet || '', 230);
          const favicon = resolveFaviconUrl(url, item?.favicon);
          return {
            title,
            url,
            publisher: getHostname(url),
            publishedAt: normalizePublishedAt(item?.published_date),
            content,
            snippet,
            favicon,
            provider: 'tavily',
          };
        })
        .filter(Boolean);
    },
  },

  serper: {
    name: 'serper',
    isConfigured: () => Boolean(process.env.SERPER_API_KEY?.trim()),
    async execute(query, { maxResults, topic, timeRange, includeDomains, excludeDomains, timeoutMs }) {
      const apiKey = process.env.SERPER_API_KEY?.trim();
      if (!apiKey) {
        throw makeProviderError('SERPER_API_KEY is not configured');
      }

      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const endpoint = topic === 'news' ? 'https://google.serper.dev/news' : 'https://google.serper.dev/search';
      const bodyPayload = { q: effectiveQuery, num: maxResults };
      const tbsMap = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };
      if (timeRange && tbsMap[timeRange]) {
        bodyPayload.tbs = tbsMap[timeRange];
      }

      const response = await fetchWithTimeout(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-KEY': apiKey,
          },
          body: JSON.stringify(bodyPayload),
        },
        timeoutMs,
      );

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw makeProviderError(
          `Serper API returned ${response.status}: ${errorBody.slice(0, 180)}`,
          response.status,
        );
      }

      const data = await response.json().catch(() => null);
      const rawResults =
        topic === 'news'
          ? (Array.isArray(data?.news) ? data.news : Array.isArray(data?.organic) ? data.organic : [])
          : (Array.isArray(data?.organic) ? data.organic : []);

      return rawResults
        .slice(0, maxResults)
        .map((item) => {
          const url = sanitizeHttpUrl(item?.link);
          if (!url) return null;
          const title = compactText(item?.title || url, 160);
          const content = compactText(item?.snippet || '', DEFAULT_MAX_CONTENT_CHARS);
          const snippet = compactText(item?.snippet || '', 230);
          return {
            title,
            url,
            publisher: item?.source || getHostname(url),
            publishedAt: normalizePublishedAt(item?.date),
            content,
            snippet,
            favicon: resolveFaviconUrl(url),
            provider: 'serper',
          };
        })
        .filter(Boolean);
    },
  },

  google_news_rss: {
    name: 'google_news_rss',
    isConfigured: () => true, // Zero-key live RSS headlines fallback
    async execute(query, { maxResults, mode, timeRange, includeDomains, excludeDomains, timeoutMs }) {
      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const whenSuffix =
        timeRange === 'day'
          ? ' when:1d'
          : timeRange === 'week'
            ? ' when:7d'
            : timeRange === 'month'
              ? ' when:30d'
              : '';
      const isFootball = mode === 'football' || isFootballQuery(query);

      const fetchRss = async (qStr) => {
        const rssUrl = new URL('https://news.google.com/rss/search');
        rssUrl.searchParams.set('q', qStr.trim());
        // Use en-GB for global football coverage (far richer EPL/UCL/CAF/La Liga/Serie A results)
        rssUrl.searchParams.set('hl', isFootball ? 'en-GB' : 'en-US');
        rssUrl.searchParams.set('gl', isFootball ? 'GB' : 'US');
        rssUrl.searchParams.set('ceid', isFootball ? 'GB:en' : 'US:en');

        const response = await fetchWithTimeout(
          rssUrl.toString(),
          {
            method: 'GET',
            headers: {
              Accept: 'application/rss+xml, application/xml, text/xml',
              'User-Agent': 'Mozilla/5.0 (compatible; Apex90NewsBot/1.0)',
            },
          },
          Math.min(timeoutMs, 6000),
        );

        if (!response.ok) {
          throw makeProviderError(`Google News RSS returned HTTP ${response.status}`, response.status);
        }

        const xml = await response.text();
        const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
        const parsed = [];

        for (const match of items) {
          if (parsed.length >= maxResults) break;
          const block = match[1];
          const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
          const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '';
          const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
          const rawDesc = block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '';
          const sourceMatch = block.match(/<source(?:\s+url=["']([^"']+)["'])?[^>]*>([\s\S]*?)<\/source>/i);

          const url = sanitizeHttpUrl(decodeHtmlEntities(rawLink.trim()));
          if (!url) continue;

          const cleanTitle = compactText(stripHtml(rawTitle), 160) || url;
          const publisher = sourceMatch?.[2]
            ? compactText(stripHtml(sourceMatch[2]), 60)
            : getHostname(url);
          const sourceDomainUrl = sourceMatch?.[1] ? sanitizeHttpUrl(decodeHtmlEntities(sourceMatch[1])) : null;
          const faviconUrl = resolveFaviconUrl(sourceDomainUrl || url);

          let publishedAt = null;
          if (rawPubDate) {
            const ts = Date.parse(rawPubDate.trim());
            if (!Number.isNaN(ts)) {
              publishedAt = new Date(ts).toISOString();
            }
          }

          const cleanDesc = compactText(stripHtml(rawDesc), 230) || cleanTitle;
          parsed.push({
            title: cleanTitle,
            url,
            publisher,
            publishedAt,
            content: cleanDesc,
            snippet: cleanDesc,
            favicon: faviconUrl,
            provider: 'google_news_rss',
          });
        }

        return parsed;
      };

      const withWhen = await fetchRss(`${effectiveQuery}${whenSuffix}`);
      if (withWhen.length > 0 || !whenSuffix) {
        return withWhen;
      }
      return fetchRss(effectiveQuery);
    },
  },

  bing_news_rss: {
    name: 'bing_news_rss',
    isConfigured: () => true, // Zero-key live Bing News RSS fallback
    async execute(query, { maxResults, mode, includeDomains, excludeDomains, timeoutMs }) {
      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const rssUrl = new URL('https://www.bing.com/news/search');
      rssUrl.searchParams.set('q', effectiveQuery.trim());
      rssUrl.searchParams.set('format', 'rss');
      const isFootball = mode === 'football' || isFootballQuery(query);
      rssUrl.searchParams.set('setlang', isFootball ? 'en-gb' : 'en-us');
      if (isFootball) {
        rssUrl.searchParams.set('cc', 'GB');
      }

      const response = await fetchWithTimeout(
        rssUrl.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/rss+xml, application/xml, text/xml',
            'Accept-Language': isFootball ? 'en-GB,en;q=0.9' : 'en-US,en;q=0.9',
            'User-Agent': 'Mozilla/5.0 (compatible; Apex90NewsBot/1.0)',
          },
        },
        Math.min(timeoutMs, 6000),
      );

      if (!response.ok) {
        throw makeProviderError(`Bing News RSS returned HTTP ${response.status}`, response.status);
      }

      const xml = await response.text();
      const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
      const parsed = [];

      for (const match of items) {
        if (parsed.length >= maxResults) break;
        const block = match[1];
        const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
        const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '';
        const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
        const rawDesc = block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '';
        const rawSource = block.match(/<News:Source>([\s\S]*?)<\/News:Source>/i)?.[1] || '';

        // CRITICAL FIX: decode HTML entities (&amp; -> &) BEFORE extracting Bing's real target URL
        const decodedLink = decodeHtmlEntities(rawLink.trim());
        let extractedUrl = sanitizeHttpUrl(decodedLink);
        if (extractedUrl && extractedUrl.includes('bing.com/news/apiclick.aspx')) {
          try {
            const inner = new URL(extractedUrl).searchParams.get('url');
            const safeInner = inner ? sanitizeHttpUrl(inner) : null;
            if (safeInner) extractedUrl = safeInner;
          } catch {
            // Keep outer link only if URL parser rejects query param
          }
        }
        if (!extractedUrl) continue;

        const cleanTitle = compactText(stripHtml(rawTitle), 160) || extractedUrl;
        const publisher = rawSource
          ? compactText(stripHtml(rawSource), 60)
          : getHostname(extractedUrl);
        let publishedAt = null;
        if (rawPubDate) {
          const ts = Date.parse(rawPubDate.trim());
          if (!Number.isNaN(ts)) {
            publishedAt = new Date(ts).toISOString();
          }
        }
        const cleanDesc = compactText(stripHtml(rawDesc), 230) || cleanTitle;
        parsed.push({
          title: cleanTitle,
          url: extractedUrl,
          publisher,
          publishedAt,
          content: cleanDesc,
          snippet: cleanDesc,
          favicon: resolveFaviconUrl(extractedUrl),
          provider: 'bing_news_rss',
        });
      }

      return parsed;
    },
  },

  football_wire_rss: {
    name: 'football_wire_rss',
    isConfigured: () => true, // Zero-key direct BBC Sport + Sky Sports + Guardian football feeds
    async execute(query, { maxResults, timeoutMs }) {
      const feeds = [
        { name: 'BBC Sport', url: 'https://feeds.bbci.co.uk/sport/football/rss.xml' },
        { name: 'Sky Sports', url: 'https://www.skysports.com/rss/12040' },
        { name: 'The Guardian', url: 'https://www.theguardian.com/football/rss' },
      ];

      const { value: allItems } = await footballWireCache.getOrCompute(
        'football-wire-v1',
        2 * 60 * 1000,
        async () => {
          const fetched = await Promise.all(
            feeds.map(async (feed) => {
              try {
                const res = await fetchWithTimeout(
                  feed.url,
                  {
                    method: 'GET',
                    headers: {
                      Accept: 'application/rss+xml, application/xml, text/xml',
                      'User-Agent': 'Mozilla/5.0 (compatible; Apex90NewsBot/1.0)',
                    },
                  },
                  Math.min(timeoutMs || 4500, 4500),
                );
                if (!res.ok) return [];
                const xml = await res.text();
                const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
                return items
                  .slice(0, 35)
                  .map((m) => {
                    const block = m[1];
                    const rawTitle = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i)?.[1] || '';
                    const rawLink = block.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i)?.[1] || '';
                    const rawPubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
                    const rawDesc = block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1] || '';
                    const url = sanitizeHttpUrl(decodeHtmlEntities(rawLink.trim()));
                    if (!url) return null;
                    const title = compactText(stripHtml(rawTitle), 160) || url;
                    const snippet = compactText(stripHtml(rawDesc), 260) || title;
                    let publishedAt = null;
                    if (rawPubDate) {
                      const ts = Date.parse(rawPubDate.trim());
                      if (!Number.isNaN(ts)) publishedAt = new Date(ts).toISOString();
                    }
                    return {
                      title,
                      url,
                      publisher: feed.name,
                      publishedAt,
                      content: snippet,
                      snippet,
                      favicon: resolveFaviconUrl(url),
                      provider: 'football_wire_rss',
                    };
                  })
                  .filter(Boolean);
              } catch {
                return [];
              }
            }),
          );
          return fetched.flat();
        },
      );

      if (!Array.isArray(allItems) || allItems.length === 0) return [];

      const stopWords = new Set(['football', 'soccer', 'news', 'latest', 'team', 'match', 'today', 'live', 'stats', 'preview', 'predicted', 'lineup', 'injuries', 'injury', 'odds', 'and', 'the', 'for', 'with', 'from']);
      const tokens = String(query || '')
        .toLowerCase()
        .split(/\W+/)
        .filter((t) => t.length >= 3 && !stopWords.has(t));
      const matchupTeams = extractMatchupTeams(query);

      if (tokens.length === 0) {
        return allItems
          .slice()
          .sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0))
          .slice(0, maxResults);
      }

      const scored = allItems
        .map((item) => {
          const hay = `${item.title} ${item.snippet}`.toLowerCase();
          let hits = 0;
          for (const tok of tokens) {
            if (hay.includes(tok)) hits += 1;
          }
          if (matchupTeams) {
            const hasA = hay.includes(matchupTeams[0]);
            const hasB = hay.includes(matchupTeams[1]);
            if (hasA && hasB) hits += 4;
            else if (hasA || hasB) hits += 1;
          }
          return { item, hits };
        })
        .filter((entry) => entry.hits > 0)
        .sort((a, b) => {
          if (b.hits !== a.hits) return b.hits - a.hits;
          return (Date.parse(b.item.publishedAt || '') || 0) - (Date.parse(a.item.publishedAt || '') || 0);
        });

      return scored.slice(0, maxResults).map((s) => s.item);
    },
  },

  gemini_grounding: {
    name: 'gemini_grounding',
    isConfigured: () => Boolean(normalizeSearchApiKey(process.env.GEMINI_API_KEY)),
    async execute(query, { maxResults, focus, timeoutMs }) {
      const client = getGroundingAiClient();
      if (!client) {
        throw makeProviderError('GEMINI_API_KEY is not configured for Search Grounding');
      }
      const focusPromptMap = {
        injuries: 'Summarize confirmed injuries, suspensions, doubts, and manager fitness updates with dates.',
        lineups: 'Summarize predicted starting XIs, confirmed lineups, and key tactical absences.',
        odds_markets: 'Summarize latest 1X2, over/under goals, BTTS, Asian handicap, corners, and cards market context.',
        odds_xg: 'Summarize expected goals (xG/xGA), shooting volume, and market odds value indicators.',
        stats: 'Summarize home/away goals, xG, shots on target, corners, fouls, offsides, and half-time trends.',
        tactics: 'Summarize formation matchups, pressing style, set-piece strength, and tactical mismatches.',
        referee: 'Summarize the assigned referee, cards per game, fouls per game, and penalty tendencies.',
        corners_cards: 'Summarize team corners won/conceded, fouls, yellow/red card averages, and booking angles.',
        h2h: 'Summarize recent head-to-head results, scorelines, and recurring trends between the sides.',
      };
      const detailInstruction =
        focusPromptMap[focus] ||
        'Summarize confirmed team updates, recent form, key statistics, and verified match facts concisely.';

      const timeoutToken = Symbol('gemini_grounding_timeout');
      const perCallTimeout = Math.max(3000, Math.min(timeoutMs || 7000, 9000));
      const response = await Promise.race([
        client.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `Search live web sources for: ${query}. ${detailInstruction}`,
          config: {
            tools: [{ googleSearch: {} }],
          },
        }),
        new Promise((resolve) => setTimeout(() => resolve(timeoutToken), perCallTimeout)),
      ]);

      if (response === timeoutToken) {
        const err = new Error(`Gemini Search Grounding timed out after ${perCallTimeout}ms`);
        err.name = 'AbortError';
        throw err;
      }

      const summaryText = compactText(response?.text || '', DEFAULT_MAX_CONTENT_CHARS);
      const metadata = response?.candidates?.[0]?.groundingMetadata;
      const chunks = Array.isArray(metadata?.groundingChunks) ? metadata.groundingChunks : [];
      const results = [];
      const seen = new Set();

      for (const chunk of chunks) {
        if (results.length >= maxResults) break;
        const rawUri = chunk?.web?.uri;
        const cleanUrl = sanitizeHttpUrl(rawUri);
        if (!cleanUrl || seen.has(cleanUrl)) continue;
        seen.add(cleanUrl);
        const title = compactText(chunk?.web?.title || getHostname(cleanUrl), 160);
        results.push({
          title,
          url: cleanUrl,
          publisher: getHostname(cleanUrl),
          publishedAt: null,
          content: summaryText || title,
          snippet: compactText(summaryText || title, 230),
          favicon: resolveFaviconUrl(cleanUrl),
          provider: 'gemini_grounding',
        });
      }

      return results;
    },
  },
};

const DEEP_SEARCH_INTENT_REGEX =
  /\b(analy[sz]e|analysis|predict|prediction|preview|compare|comparison|versus|vs\.?|fact[- ]?check|verify|verified|deep|research|explain|why|how|report|injur(?:y|ies)|lineup|lineups|starting xi|suspend(?:ed|sion)|standings|table|head[- ]?to[- ]?head|h2h|xg|expected goals|odds|latest|breaking|news|confirm|timeline|history)\b/i;

export function assessDeepSearchNeed(query, { focus, explicitDeep, footballMode } = {}) {
  if (explicitDeep === true) {
    return { deep: true, reason: 'Deep search explicitly enabled' };
  }
  if (explicitDeep === false) {
    return { deep: false, reason: 'Fast snippet search explicitly selected' };
  }

  if (footballMode || (focus && FOOTBALL_FOCUS_SET.has(String(focus).trim().toLowerCase()))) {
    return {
      deep: true,
      reason: 'Football intelligence requires multi-source verification',
    };
  }

  if (DEEP_SEARCH_INTENT_REGEX.test(query)) {
    return {
      deep: true,
      reason: 'Research, verification, or comparison intent detected',
    };
  }

  const wordCount = query.trim().split(/\s+/).filter(Boolean).length;
  if (wordCount >= 5) {
    return {
      deep: true,
      reason: 'Multi-term query requires deeper source synthesis',
    };
  }

  return { deep: false, reason: 'Simple lookup (auto-escalates if sparse)' };
}

function formatSearchOutputs(query, normalizedResults) {
  if (!normalizedResults.length) {
    return {
      llmContext: `No relevant web search results were found for "${query}".`,
      sources: [],
    };
  }

  const llmBlocks = normalizedResults.map((item, idx) => {
    const freshness = item.publishedAt ? ` | Date: ${item.publishedAt}` : '';
    const verifyTag = item.verified ? ' | Verified Full Article' : ' | Search Snippet';
    const engineLabel =
      Array.isArray(item.corroboratedBy) && item.corroboratedBy.length > 1
        ? item.corroboratedBy.join('+')
        : item.provider;
    return `[${idx + 1}] ${item.title}\nSource: ${item.publisher || getHostname(item.url)}${freshness} | Engine: ${engineLabel}${verifyTag}\nURL: ${item.url}\nContent: ${item.content || item.snippet || 'No excerpt available.'}`;
  });

  const sources = normalizedResults.map((item) => ({
    title: item.title,
    url: item.url,
    snippet: item.snippet,
    favicon: item.favicon,
    provider: item.provider,
    verified: Boolean(item.verified),
    publishedAt: item.publishedAt || null,
  }));

  return {
    llmContext: llmBlocks.join('\n\n'),
    sources,
  };
}

/**
 * Determines engine order while prioritizing healthy (non-cooled-down) configured engines
 * and placing cooled-down engines at the tail as last-resort fallbacks.
 */
function buildEngineRotation({ provider, deepAnalysis, topic, mode }) {
  const isFootball = mode === 'football';
  const zeroKeyOrder = isFootball
    ? [
        'google_news_rss',
        'bing_news_rss',
        'football_wire_rss',
        'duckduckgo',
        ...(searchProviders.searxng.isConfigured() ? ['searxng'] : []),
        ...(searchProviders.gemini_grounding.isConfigured() ? ['gemini_grounding'] : []),
      ]
    : [
        ...(topic === 'news' ? ['google_news_rss', 'bing_news_rss'] : []),
        'duckduckgo',
        ...(topic !== 'news' ? ['bing_news_rss', 'google_news_rss'] : []),
        ...(searchProviders.searxng.isConfigured() ? ['searxng'] : []),
        ...(searchProviders.gemini_grounding.isConfigured() ? ['gemini_grounding'] : []),
      ];
  const apiOrder = ['tavily', 'serper'].filter((p) => searchProviders[p].isConfigured());
  const requested = provider && searchProviders[provider] ? provider : null;

  let baseOrder;
  if (requested) {
    const rest = [...zeroKeyOrder, ...apiOrder].filter((p) => p !== requested);
    baseOrder = [requested, ...new Set(rest)];
  } else if ((deepAnalysis || topic === 'news') && apiOrder.length > 0) {
    baseOrder = [...apiOrder, ...zeroKeyOrder];
  } else {
    baseOrder = [...zeroKeyOrder, ...apiOrder];
  }

  const healthy = baseOrder.filter((eng) => !isProviderInCooldown(eng));
  return healthy.length > 0
    ? healthy
    : baseOrder.filter(
        (eng) =>
          eng === 'google_news_rss' ||
          eng === 'bing_news_rss' ||
          eng === 'football_wire_rss' ||
          eng === 'duckduckgo',
      );
}

async function runSingleEngine(providerName, query, options) {
  const provider = searchProviders[providerName];
  if (!provider) {
    return { ok: false, provider: providerName, results: [], error: 'Unknown search provider', latencyMs: 0 };
  }

  if (!provider.isConfigured()) {
    return {
      ok: false,
      provider: providerName,
      results: [],
      error: `${providerName.toUpperCase()} is not configured`,
      latencyMs: 0,
    };
  }

  if (isProviderInCooldown(providerName)) {
    const info = getProviderCooldownInfo(providerName);
    return {
      ok: false,
      provider: providerName,
      results: [],
      error: `${providerName} skipped (cooldown ${Math.ceil((info?.remainingMs || 0) / 1000)}s remaining)`,
      latencyMs: 0,
    };
  }

  const startedAt = Date.now();
  try {
    await paceProviderCall(`web:${providerName}`, 200);
    const results = await provider.execute(query, options);
    if (results.length > 0) {
      recordProviderSuccess(providerName);
    }
    return {
      ok: results.length > 0,
      provider: providerName,
      results,
      error: results.length === 0 ? 'Zero results returned' : null,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    const causeDetail =
      err?.message === 'fetch failed' && (err?.cause?.code || err?.cause?.message)
        ? `fetch failed (${err.cause.code || err.cause.message})`
        : err?.message || 'Search error';
    const message = isTimeout ? `Timed out after ${options.timeoutMs}ms` : causeDetail;
    const rawStatus =
      typeof err?.httpStatus === 'number'
        ? err.httpStatus
        : typeof err?.status === 'number'
          ? err.status
          : null;
    const httpStatus = rawStatus && rawStatus > 0 ? rawStatus : null;
    recordProviderFailure(providerName, message, httpStatus);
    return {
      ok: false,
      provider: providerName,
      results: [],
      error: message,
      latencyMs: Date.now() - startedAt,
    };
  }
}

/**
 * Executes a single-query search with automatic multi-engine fallback and tiered TTL cache:
 * - Live football scores: 2 minutes
 * - Football intel/news: 30 minutes
 * - General web search: 15 minutes
 */
async function executeQueryWithFallback(query, options) {
  let ttlMs = CACHE_TTLS.GENERAL_SEARCH;
  if (options.mode === 'football') {
    ttlMs = LIVE_SCORE_KEYWORDS_REGEX.test(query) ? CACHE_TTLS.LIVE_SCORES : CACHE_TTLS.NEWS_INTEL;
  } else if (options.topic === 'news') {
    ttlMs = CACHE_TTLS.LIVE_NEWS;
  }

  const engineOrder = buildEngineRotation(options);
  const incKey = (options.includeDomains || []).join(',');
  const excKey = (options.excludeDomains || []).join(',');
  const cacheKey = `q:${options.mode}:${options.topic}:${options.timeRange || 'any'}:${options.deepAnalysis ? 'deep' : 'std'}:${options.provider || 'auto'}:${options.maxResults}:${incKey}:${excKey}:${query.toLowerCase()}`;

  const { value, cached } = await searchCache.getOrCompute(
    cacheKey,
    ttlMs,
    async () => {
      const attempts = [];
      const budgetMs = Math.min(
        Number(options.totalBudgetMs) || Math.round((options.timeoutMs || DEFAULT_TIMEOUT_MS) * 1.35),
        11000,
      );
      const deadlineMs = Date.now() + budgetMs;

      for (const engine of engineOrder) {
        const remainingMs = deadlineMs - Date.now();
        if (attempts.length > 0 && remainingMs < 600) {
          break;
        }
        const effectiveTimeout = Math.max(800, Math.min(options.timeoutMs || DEFAULT_TIMEOUT_MS, remainingMs));
        const outcome = await runSingleEngine(engine, query, {
          ...options,
          timeoutMs: effectiveTimeout,
        });
        attempts.push({
          provider: engine,
          ok: outcome.ok,
          latencyMs: outcome.latencyMs,
          resultCount: outcome.results.length,
          error: outcome.error,
        });
        if (outcome.ok && outcome.results.length > 0) {
          return {
            ok: true,
            provider: engine,
            results: outcome.results,
            attempts,
            latencyMs: outcome.latencyMs,
          };
        }
      }
      return {
        ok: false,
        provider: engineOrder[0] || 'duckduckgo',
        results: [],
        attempts,
        latencyMs: attempts.reduce((s, a) => s + a.latencyMs, 0),
        error: attempts.map((a) => `${a.provider}: ${a.error}`).join('; '),
      };
    },
    { bypassCache: options.bypassCache },
  );

  return {
    ...value,
    cached,
    latencyMs: cached ? 0 : value.latencyMs,
  };
}

/**
 * Enriches top search candidates with SSRF-guarded full article verification (`getVerifiedArticle`).
 */
async function verifyTopResults(results, bypassCache = false, limit = 3, timeoutMs = undefined) {
  const targets = results.slice(0, limit);
  const overallCapMs = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) + 400 : 4000;
  const verifications = await Promise.race([
    Promise.all(
      targets.map((item) => {
        if (isRedirectWrapperUrl(item.url)) {
          return Promise.resolve(null);
        }
        return getVerifiedArticle(item.url, item.title, bypassCache, timeoutMs).catch(() => null);
      }),
    ),
    new Promise((resolve) => setTimeout(() => resolve(targets.map(() => null)), overallCapMs)),
  ]);

  let verifiedCount = 0;
  let allArticlesCached = verifications.length > 0;

  const enriched = results.map((item, idx) => {
    if (idx >= limit) return item;
    const v = verifications[idx];
    if (!v || !v.cached) {
      allArticlesCached = false;
    }
    if (v?.articleTextRetrieved && v.articleExcerpt) {
      verifiedCount += 1;
      return {
        ...item,
        publisher: v.publisher || item.publisher,
        publishedAt: v.publicationDate || item.publishedAt,
        content: compactText(v.articleExcerpt, 900),
        snippet: item.snippet || compactText(v.articleExcerpt, 230),
        verified: true,
      };
    }
    return item;
  });

  return { enriched, verifiedCount, allArticlesCached };
}

/**
 * Dual-Mode Web Search entry point.
 * Supports both:
 *   searchWeb({ query, mode = "auto", maxResults = 5, topic = "general", timeRange = null, includeDomains, excludeDomains, ... })
 * and positional:
 *   searchWeb(query, options)
 */
export async function searchWeb(queryOrParams, maybeOptions = {}) {
  const isObjectArg =
    queryOrParams !== null && typeof queryOrParams === 'object' && !Array.isArray(queryOrParams);

  const options = isObjectArg ? queryOrParams : maybeOptions || {};
  const rawQuery = isObjectArg ? queryOrParams.query : queryOrParams;

  const cleanQuery = clampQueryLength(typeof rawQuery === 'string' ? rawQuery : '');
  const requestedMode = normalizeMode(options.mode);
  const requestedTopic = normalizeTopic(options.topic);
  const timeRange = normalizeTimeRange(options.timeRange ?? options.time_range);
  const requestedMaxResults = Math.min(Math.max(Number(options.maxResults) || DEFAULT_MAX_RESULTS, 1), 10);
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(Math.max(rawTimeout, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;
  const explicitDeep = typeof options.deepAnalysis === 'boolean' ? options.deepAnalysis : undefined;
  const bypassCache = Boolean(options.bypassCache);
  const includeDomains = normalizeDomainList(options.includeDomains ?? options.include_domains);
  const excludeDomains = normalizeDomainList(options.excludeDomains ?? options.exclude_domains);
  const rawProvider = typeof options.provider === 'string' ? options.provider.trim().toLowerCase() : '';
  const provider = rawProvider && rawProvider !== 'auto' ? rawProvider : undefined;
  const focus = typeof options.focus === 'string' ? options.focus.trim().toLowerCase() : undefined;

  if (!cleanQuery) {
    return {
      ok: false,
      query: '',
      mode: requestedMode === 'football' ? 'football' : 'general',
      topic: requestedTopic,
      timeRange,
      provider: 'duckduckgo',
      providersUsed: [],
      attempts: [],
      cached: false,
      footballEnriched: false,
      deepSearchUsed: false,
      deepSearchReason: 'Empty query',
      verifiedArticleCount: 0,
      llmContext: 'Web search skipped because the query was empty.',
      sources: [],
      latencyMs: 0,
      error: 'Empty search query',
    };
  }

  let footballMode = false;
  if (requestedMode === 'general') {
    footballMode = false;
  } else if (requestedMode === 'football') {
    footballMode = true;
  } else if (requestedTopic === 'finance' && !STRONG_FOOTBALL_KEYWORDS_REGEX.test(cleanQuery)) {
    footballMode = false;
  } else {
    footballMode = options.footballEnrich !== false && isFootballQuery(cleanQuery, focus);
  }

  const resolvedMode = footballMode ? 'football' : 'general';
  const autoNewsIntent =
    !footballMode &&
    requestedTopic === 'general' &&
    NEWS_INTENT_REGEX.test(cleanQuery);
  const effectiveTopic =
    requestedTopic !== 'general'
      ? requestedTopic
      : footballMode && LIVE_SCORE_KEYWORDS_REGEX.test(cleanQuery)
        ? 'news'
        : autoNewsIntent
          ? 'news'
          : 'general';
  const effectiveTimeRange =
    timeRange ||
    (effectiveTopic === 'news' && BREAKING_RECENCY_REGEX.test(cleanQuery) ? 'day' : null);

  let { deep: deepAnalysis, reason: deepSearchReason } = assessDeepSearchNeed(cleanQuery, {
    focus: footballMode ? focus : undefined,
    explicitDeep,
    footballMode,
  });

  const maxResults = deepAnalysis ? Math.max(requestedMaxResults, 8) : requestedMaxResults;

  const buildEngineOpts = (useDeep, overrideProvider = provider) => ({
    mode: resolvedMode,
    provider: overrideProvider,
    deepAnalysis: useDeep,
    maxResults: useDeep ? Math.max(requestedMaxResults, 8) : requestedMaxResults,
    searchDepth: useDeep ? 'advanced' : 'basic',
    topic: effectiveTopic,
    timeRange: effectiveTimeRange,
    includeDomains,
    excludeDomains,
    days: options.days || 7,
    timeoutMs,
    bypassCache,
  });

  let engineOpts = buildEngineOpts(deepAnalysis);

  const queriesToRun = [cleanQuery];
  const matchupTeams = footballMode ? extractMatchupTeams(cleanQuery) : null;
  const runParallelFootballFeeds = footballMode && !provider && includeDomains.length === 0;

  if (footballMode && includeDomains.length === 0) {
    // Domain-scoped stat query ONLY helps web-index engines (Tavily/Serper/DDG/SearXNG), NOT RSS news feeds!
    let focusSuffix = 'stats form xG team news';
    let domainFilter =
      '(site:sofascore.com OR site:fbref.com OR site:footystats.org OR site:flashscore.com OR site:whoscored.com OR site:transfermarkt.com OR site:oddspedia.com)';

    if (focus === 'injuries' || focus === 'lineups') {
      focusSuffix = 'injuries suspensions team news predicted lineup';
      domainFilter = '(site:transfermarkt.com OR site:whoscored.com OR site:sportsmole.co.uk OR site:bbc.co.uk OR site:skysports.com)';
    } else if (focus === 'odds_markets' || focus === 'odds_xg') {
      focusSuffix = 'betting odds asian handicap over under btts corners cards';
      domainFilter = '(site:oddspedia.com OR site:flashscore.com OR site:oddsportal.com OR site:sportsgambler.com)';
    } else if (focus === 'stats' || focus === 'tactics') {
      focusSuffix = 'xG home away splits half time goals corners cards averages';
      domainFilter = '(site:fbref.com OR site:sofascore.com OR site:footystats.org OR site:understat.com)';
    } else if (focus === 'referee') {
      focusSuffix = 'referee appointed cards fouls average stats';
      domainFilter = '(site:whoscored.com OR site:transfermarkt.com OR site:footystats.org)';
    } else if (focus === 'corners_cards') {
      focusSuffix = 'corners cards fouls offsides average per game stats';
      domainFilter = '(site:footystats.org OR site:sofascore.com OR site:fbref.com)';
    }

    if (typeof options.customDomainFilter === 'string' && options.customDomainFilter.trim()) {
      domainFilter = options.customDomainFilter.trim();
    }

    // Only append raw site: filters when a web-index engine is healthy; otherwise keep query clean for RSS feeds!
    const hasHealthyWebIndex = ['tavily', 'serper', 'searxng', 'duckduckgo'].some(
      (eng) => searchProviders[eng]?.isConfigured() && !isProviderInCooldown(eng),
    );
    if (hasHealthyWebIndex && !runParallelFootballFeeds) {
      queriesToRun.push(clampQueryLength(`${cleanQuery} ${focusSuffix} ${domainFilter}`));
    }
  }

  const batch = [];
  if (runParallelFootballFeeds) {
    // Run elite live football sources IN PARALLEL so every matchup gets cross-source corroboration in <1s
    const parallelEngines = [
      'google_news_rss',
      'bing_news_rss',
      'football_wire_rss',
      ...(['tavily', 'serper', 'gemini_grounding'].filter(
        (eng) => searchProviders[eng]?.isConfigured() && !isProviderInCooldown(eng),
      )),
    ];
    const cleanFocusQuery =
      focus === 'injuries' || focus === 'lineups'
        ? `${cleanQuery} team news`
        : focus === 'stats' || focus === 'corners_cards'
          ? `${cleanQuery} stats preview`
          : cleanQuery;
    const parallelRes = await Promise.all(
      parallelEngines.map((eng) =>
        runSingleEngine(eng, eng === 'football_wire_rss' ? cleanQuery : cleanFocusQuery, {
          ...engineOpts,
          mode: 'football',
          timeoutMs: Math.min(timeoutMs, 5500),
          maxResults: Math.max(requestedMaxResults, 6),
        }).then((outcome) => ({
          ok: outcome.ok,
          provider: eng,
          results: outcome.results,
          attempts: [
            {
              provider: eng,
              ok: outcome.ok,
              latencyMs: outcome.latencyMs,
              resultCount: outcome.results.length,
              error: outcome.error,
            },
          ],
          cached: false,
          latencyMs: outcome.latencyMs,
          error: outcome.error,
        })),
      ),
    );
    batch.push(...parallelRes);
  } else {
    for (const q of queriesToRun) {
      batch.push(await executeQueryWithFallback(q, engineOpts));
    }
  }

  // Merge, deduplicate, and preserve richest content/dates + multi-engine corroboration
  const mergedMap = new Map();
  const providersUsedSet = new Set();
  const allAttempts = [];

  const absorbBatchResults = (itemsList) => {
    for (const res of itemsList) {
      if (res.ok) providersUsedSet.add(res.provider);
      if (Array.isArray(res.attempts)) allAttempts.push(...res.attempts);
      for (const item of res.results || []) {
        const canon = canonicalizeUrl(item.url);
        if (!canon) continue;

        if (!mergedMap.has(canon)) {
          mergedMap.set(canon, {
            ...item,
            corroboratedBy: [item.provider].filter(Boolean),
          });
        } else {
          const existing = mergedMap.get(canon);
          if (item.provider && !existing.corroboratedBy.includes(item.provider)) {
            existing.corroboratedBy.push(item.provider);
          }
          if (!existing.publishedAt && item.publishedAt) {
            existing.publishedAt = item.publishedAt;
          }
          if ((item.content || '').length > (existing.content || '').length) {
            existing.content = item.content;
          }
          if ((item.snippet || '').length > (existing.snippet || '').length) {
            existing.snippet = item.snippet;
          }
        }
      }
    }
  };

  absorbBatchResults(batch);

  const avgSnippetLen =
    mergedMap.size > 0
      ? [...mergedMap.values()].reduce((s, r) => s + (r.content || r.snippet || '').length, 0) /
        mergedMap.size
      : 0;

  if (!deepAnalysis && explicitDeep === undefined && (mergedMap.size < 3 || avgSnippetLen < 110)) {
    deepAnalysis = true;
    deepSearchReason = 'Auto-escalated to deep search due to sparse or thin initial results';
    engineOpts = buildEngineOpts(true);
    const escalated = await executeQueryWithFallback(cleanQuery, engineOpts);
    batch.push(escalated);
    absorbBatchResults([escalated]);
  }

  if (deepAnalysis && mergedMap.size < 4) {
    const nextEngine = buildEngineRotation(engineOpts).find(
      (eng) =>
        eng !== 'duckduckgo' &&
        (eng !== 'searxng' || provider === 'searxng') &&
        !providersUsedSet.has(eng) &&
        searchProviders[eng]?.isConfigured() &&
        !isProviderInCooldown(eng),
    );
    if (nextEngine) {
      const corroborated = await executeQueryWithFallback(
        cleanQuery,
        buildEngineOpts(true, nextEngine),
      );
      batch.push(corroborated);
      absorbBatchResults([corroborated]);
    }
  }

  const queryTokens = cleanQuery
    .toLowerCase()
    .split(/\W+/)
    .filter((t) => t.length >= 3);

  let mergedResults = [...mergedMap.values()];
  mergedResults.sort(
    (a, b) =>
      computeRelevanceScore(b, queryTokens, footballMode, matchupTeams) -
      computeRelevanceScore(a, queryTokens, footballMode, matchupTeams),
  );
  mergedResults = mergedResults.slice(0, maxResults + (footballMode ? 2 : 0));

  const providersUsed = [...providersUsedSet];
  let anyCached = batch.every((b) => b.cached);
  const totalLatencyMs = batch.reduce((s, b) => s + (b.latencyMs || 0), 0);
  const staleKey = `stale:${resolvedMode}:${effectiveTopic}:${effectiveTimeRange || 'any'}:${cleanQuery.toLowerCase()}`;

  if (mergedResults.length === 0) {
    if (!bypassCache) {
      const stale = staleFallbackCache.get(staleKey);
      if (stale) {
        return {
          ...stale,
          cached: true,
          staleFallback: true,
          latencyMs: 0,
          attempts: allAttempts,
        };
      }
    }

    const fallbackError = batch.map((b) => b.error).filter(Boolean).join(' | ') || 'No results retrieved';
    return {
      ok: false,
      query: cleanQuery,
      mode: resolvedMode,
      topic: effectiveTopic,
      timeRange: effectiveTimeRange,
      provider: providersUsed[0] || engineOpts.provider || 'duckduckgo',
      providersUsed,
      attempts: allAttempts,
      cached: false,
      footballEnriched: footballMode,
      deepSearchUsed: deepAnalysis,
      deepSearchReason,
      verifiedArticleCount: 0,
      llmContext:
        `Web search for "${cleanQuery}" failed across available engines (${fallbackError}). ` +
        'Do not fabricate sources or URLs. Explain clearly that live search was unavailable.',
      sources: [],
      latencyMs: totalLatencyMs,
      error: fallbackError,
    };
  }

  let verifiedArticleCount = 0;
  if (deepAnalysis) {
    const verifyLimit = Number.isFinite(Number(options.verifyLimit)) ? Number(options.verifyLimit) : 3;
    const verifyTimeoutMs = Number.isFinite(Number(options.verifyTimeoutMs))
      ? Number(options.verifyTimeoutMs)
      : undefined;
    if (verifyLimit > 0) {
      const verification = await verifyTopResults(mergedResults, bypassCache, verifyLimit, verifyTimeoutMs);
      mergedResults = verification.enriched;
      verifiedArticleCount = verification.verifiedCount;
      anyCached = anyCached && verification.allArticlesCached;
    }
  }

  const { llmContext, sources } = formatSearchOutputs(cleanQuery, mergedResults);

  if (footballMode || /\bvs\.?\b|\b\d+\s*[-–:]\s*\d+\b/i.test(cleanQuery)) {
    extractAndIngestFromSearchResults({
      query: cleanQuery,
      sources,
      llmContext,
    });
  }

  const responsePayload = {
    ok: true,
    query: cleanQuery,
    mode: resolvedMode,
    topic: effectiveTopic,
    timeRange: effectiveTimeRange,
    provider: providersUsed.join(', '),
    providersUsed,
    attempts: allAttempts,
    cached: anyCached,
    footballEnriched: footballMode,
    deepSearchUsed: deepAnalysis,
    deepSearchReason,
    verifiedArticleCount,
    llmContext,
    sources,
    latencyMs: anyCached ? 0 : totalLatencyMs,
  };

  staleFallbackCache.set(staleKey, responsePayload, STALE_FALLBACK_MAX_AGE_MS);
  return responsePayload;
}

/**
 * Dedicated Live News Search across Tavily News, Serper News,
 * SearXNG News, and Google News RSS (zero-key fallback) with 3-minute TTL caching.
 */
export async function searchLiveNews({
  query = '',
  category = 'top',
  timeRange = 'day',
  maxResults = 8,
  provider = '',
  deepAnalysis = false,
  bypassCache = false,
} = {}) {
  const cleanCategory =
    typeof category === 'string' && LIVE_NEWS_CATEGORY_QUERIES[category.trim().toLowerCase()]
      ? category.trim().toLowerCase()
      : 'top';
  const cleanQuery = typeof query === 'string' ? query.trim() : '';
  const effectiveQuery = cleanQuery || LIVE_NEWS_CATEGORY_QUERIES[cleanCategory];
  const effectiveTimeRange = normalizeTimeRange(timeRange) || 'day';

  const res = await searchWeb({
    query: effectiveQuery,
    mode: cleanCategory === 'sports' && /football|soccer|premier league|champions league/i.test(effectiveQuery) ? 'football' : 'general',
    topic: 'news',
    timeRange: effectiveTimeRange,
    maxResults: Math.min(Math.max(Number(maxResults) || 8, 1), 10),
    provider,
    deepAnalysis: Boolean(deepAnalysis),
    bypassCache: Boolean(bypassCache),
  });

  // Sort articles with verified timestamps first by recency when dates are available
  const articles = [...(res.sources || [])]
    .map((src) => ({
      ...src,
      publisher: src.provider === 'google_news_rss' ? src.title.split(' - ').slice(-1)[0] || getHostname(src.url) : getHostname(src.url),
      publishedTimestamp: src.publishedAt && !Number.isNaN(Date.parse(src.publishedAt)) ? Date.parse(src.publishedAt) : 0,
    }))
    .sort((a, b) => b.publishedTimestamp - a.publishedTimestamp);

  return {
    ...res,
    category: cleanCategory,
    articles,
  };
}

/**
 * Runs 3 parallel targeted deep searches for a specific football matchup covering:
 * 1. Team stats, xG, home/away splits, half-time trends, corners/cards averages
 * 2. Bookmaker lines & market odds movement across 1X2, totals, AH, BTTS, corners/cards
 * 3. Latest confirmed injuries, suspensions, and predicted lineups
 */
export async function runMultiMarketMatchSearch({
  homeTeam,
  awayTeam,
  competition = '',
  bypassCache = false,
} = {}) {
  const cleanHome = typeof homeTeam === 'string' ? homeTeam.trim() : '';
  const cleanAway = typeof awayTeam === 'string' ? awayTeam.trim() : '';
  const cleanComp = typeof competition === 'string' ? competition.trim() : '';
  const matchup = `${cleanHome} vs ${cleanAway}`.trim();

  if (!matchup) {
    return {
      statsSearch: null,
      oddsSearch: null,
      injurySearch: null,
    };
  }

  const withSoftTimeout = (promise, ms) =>
    Promise.race([
      promise.catch(() => null),
      new Promise((resolve) => setTimeout(() => resolve(null), ms)),
    ]);

  const [statsSearch, oddsSearch, injurySearch] = await Promise.all([
    withSoftTimeout(
      searchWeb({
        query: `${matchup} ${cleanComp} team stats xG home away form half time corners cards averages`,
        mode: 'football',
        focus: 'stats',
        deepAnalysis: true,
        maxResults: 4,
        verifyLimit: 1,
        verifyTimeoutMs: 1800,
        timeoutMs: 4200,
        totalBudgetMs: 5000,
        bypassCache,
      }),
      5800,
    ),
    withSoftTimeout(
      searchWeb({
        query: `${matchup} ${cleanComp} odds lines 1X2 over under asian handicap btts corners cards`,
        mode: 'football',
        focus: 'odds_markets',
        deepAnalysis: true,
        maxResults: 4,
        verifyLimit: 1,
        verifyTimeoutMs: 1800,
        timeoutMs: 4200,
        totalBudgetMs: 5000,
        bypassCache,
      }),
      5800,
    ),
    withSoftTimeout(
      searchWeb({
        query: `${matchup} team news injuries suspensions predicted lineup`,
        mode: 'football',
        focus: 'injuries',
        topic: 'news',
        deepAnalysis: true,
        maxResults: 4,
        verifyLimit: 1,
        verifyTimeoutMs: 1800,
        timeoutMs: 4200,
        totalBudgetMs: 5000,
        bypassCache,
      }),
      5800,
    ),
  ]);

  return {
    statsSearch,
    oddsSearch,
    injurySearch,
  };
}

export async function getVerifiedArticle(
  rawUrl,
  expectedTitle = '',
  bypassCache = false,
  timeoutMs = undefined,
) {
  const canonical = canonicalizeUrl(rawUrl);
  if (!canonical) {
    return {
      pageRetrieved: false,
      finalUrl: rawUrl,
      articleTextRetrieved: false,
      articleExcerpt: '',
      fetchError: 'Invalid URL',
    };
  }

  const { value, cached } = await articleCache.getOrCompute(
    canonical,
    CACHE_TTLS.NEWS_INTEL,
    () => fetchAndVerifyArticle(rawUrl, expectedTitle, timeoutMs),
    { bypassCache },
  );

  return { ...value, cached };
}

const STRICT_NEWS_PREMATCH_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours pre-match
const STRICT_NEWS_FINALIZED_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours finalized
const STRICT_NEWS_CACHE_TTL_MS = STRICT_NEWS_PREMATCH_TTL_MS;

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function buildBroadNewsFallbackQuery(query) {
  return clampQueryLength(
    String(query || '')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
      .replace(
        /\b(manager press conference|manager quotes|predicted lineups?|head to head|suspensions?|suspended|injuries|injury|form|preview|team news|odds|lines|stats)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function buildStrictNewsQueryCandidates({ cleanQuery, broadenedQuery, homeTeam, awayTeam, competition }) {
  const candidates = [];
  const pushUnique = (q) => {
    const cleaned = clampQueryLength(String(q || '').replace(/\s+/g, ' ').trim());
    if (cleaned && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }
  };
  const h = String(homeTeam || '').trim();
  const a = String(awayTeam || '').trim();
  const comp = String(competition || '').trim();

  if (h && a) {
    pushUnique(`${h} vs ${a}`);
    pushUnique(`${h} ${a} ${comp && comp.toLowerCase() !== 'unspecified competition' ? comp : 'football'}`);
  }
  pushUnique(broadenedQuery);
  pushUnique(cleanQuery);
  if (h) pushUnique(`${h} football news`);
  if (a) pushUnique(`${a} football news`);

  return candidates;
}

/**
 * Resilient Live Web News check for Stage 1 Check 2 (`webNews`):
 *   1. Checks persistent SQLite `provider_lookup_cache` keyed by `(webNews, normalized_fixture_key, match_date_cat)`.
 *   2. Skips any provider currently in shared `provider_cooldowns` (`429`, `432`, `403`, `RESOURCE_EXHAUSTED`).
 *   3. Applies 200ms provider pacing and tries healthy Search API providers (`tavily`, `serper`)
 *      before failing over cleanly to live zero-key web/news feeds (`google_news_rss`, `duckduckgo`, `gemini_grounding`).
 *   4. Persists successful lookups for 3h pre-match or 12h once finalized.
 */
export async function searchStrictWebNews(
  query,
  {
    homeTeam = '',
    awayTeam = '',
    competition = '',
    date = '',
    finalized = false,
    timeoutMs = 8000,
    retryCount = 1,
    retryBackoffMs = 1500,
    maxResults = 5,
    topic = 'news',
    timeRange = 'week',
    bypassCache = false,
    _providersMap = null,
  } = {},
) {
  const startedAt = Date.now();
  const cleanQuery = clampQueryLength(typeof query === 'string' ? query : '');
  const broadenedQuery = buildBroadNewsFallbackQuery(cleanQuery);
  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || 8000);
  const effectiveRetries = Math.max(0, Math.min(3, Number.isFinite(Number(retryCount)) ? Number(retryCount) : 1));
  const effectiveBackoffMs = Math.max(0, Number.isFinite(Number(retryBackoffMs)) ? Number(retryBackoffMs) : 1500);
  const effectiveMaxResults = Math.max(1, Math.min(10, Number(maxResults) || 5));
  const matchDateCat = formatZambiaDate(date ? `${String(date).slice(0, 10)}T12:00:00+02:00` : new Date());
  const fixtureKey = normalizeFixtureLookupKey({
    homeTeam,
    awayTeam,
    competition,
    query: cleanQuery,
  });

  if (!cleanQuery) {
    return {
      ok: false,
      status: 'failed',
      provider: 'none',
      articlesCount: 0,
      sources: [],
      llmContext: '',
      attempts: [],
      cached: false,
      cacheHit: false,
      latencyMs: 0,
      reason: 'Empty web news query',
    };
  }

  const providerRegistry = _providersMap || searchProviders;
  const paidCandidates = ['tavily', 'serper'].filter((p) =>
    Boolean(providerRegistry[p]?.isConfigured?.()),
  );
  const liveFallbackCandidates = _providersMap
    ? []
    : ['google_news_rss', 'bing_news_rss', 'football_wire_rss', 'duckduckgo', 'gemini_grounding'].filter((p) =>
        Boolean(providerRegistry[p]?.isConfigured?.()),
      );

  const queryFallbacks = buildStrictNewsQueryCandidates({
    cleanQuery,
    broadenedQuery,
    homeTeam,
    awayTeam,
    competition,
  });

  const baseConfigured = [...paidCandidates, ...liveFallbackCandidates];

  if (baseConfigured.length === 0) {
    return {
      ok: false,
      status: 'missing',
      provider: 'none',
      articlesCount: 0,
      sources: [],
      llmContext: '',
      attempts: [],
      cached: false,
      cacheHit: false,
      latencyMs: Date.now() - startedAt,
      reason: 'No web news providers available',
    };
  }

  const cacheKey = `strict-news-v3:${fixtureKey || cleanQuery.toLowerCase()}:${matchDateCat}:${topic}:${timeRange || 'any'}:${effectiveMaxResults}`;
  if (!bypassCache && !_providersMap) {
    const sqliteHit = fixtureKey
      ? getProviderLookupCache({
          sourceType: 'webNews',
          fixtureKey,
          matchDateCat,
        })
      : null;

    if (
      sqliteHit?.hit &&
      sqliteHit.payload?.ok &&
      Array.isArray(sqliteHit.payload.sources) &&
      sqliteHit.payload.sources.length > 0
    ) {
      return {
        ...sqliteHit.payload,
        cached: true,
        cacheHit: true,
        cachedAtCat: sqliteHit.cachedAtCat,
        latencyMs: 0,
      };
    }

    const cachedHit = searchCache.get(cacheKey);
    if (cachedHit && cachedHit.ok && Array.isArray(cachedHit.sources) && cachedHit.sources.length > 0) {
      return {
        ...cachedHit,
        cached: true,
        cacheHit: true,
        latencyMs: 0,
      };
    }
  }

  const attempts = [];
  let anyTimedOut = false;
  let priorFailedProvider = null;
  const providerNotes = [];

  // Skip providers currently in cooldown cleanly so no quota/requests are wasted on exhausted APIs
  const configured = [];
  for (const p of baseConfigured) {
    if (!_providersMap && isProviderInCooldown(p)) {
      const cdInfo = getProviderCooldownInfo(p);
      const remSec = Math.max(1, Math.ceil((cdInfo?.remainingMs || 0) / 1000));
      const skipMsg = `${p} skipped (cooldown ${remSec}s${cdInfo?.httpStatus ? `, HTTP ${cdInfo.httpStatus}` : ''})`;
      providerNotes.push(skipMsg);
      attempts.push({
        provider: p,
        attempt: 0,
        ok: false,
        skippedCooldown: true,
        httpStatus: cdInfo?.httpStatus ?? null,
        latencyMs: 0,
        resultCount: 0,
        error: skipMsg,
      });
      priorFailedProvider = priorFailedProvider || p;
      continue;
    }
    configured.push(p);
  }

  for (const providerName of configured) {
    const providerImpl = providerRegistry[providerName];
    const isZeroKeyFallback = liveFallbackCandidates.includes(providerName);
    const maxAttemptsForProvider = isZeroKeyFallback ? 0 : effectiveRetries;

    for (let attemptIdx = 0; attemptIdx <= maxAttemptsForProvider; attemptIdx += 1) {
      if (attemptIdx > 0 && effectiveBackoffMs > 0) {
        await sleepMs(effectiveBackoffMs);
      }
      const t0 = Date.now();
      try {
        if (!_providersMap) {
          await paceProviderCall(`web:${providerName}`, 200);
        }
        let queryToRun = isZeroKeyFallback ? queryFallbacks[0] || cleanQuery : cleanQuery;
        let rawResults = await providerImpl.execute(queryToRun, {
          maxResults: effectiveMaxResults,
          searchDepth: 'basic',
          topic,
          timeRange,
          includeDomains: [],
          excludeDomains: [],
          timeoutMs: effectiveTimeoutMs,
        });

        let validResults = Array.isArray(rawResults)
          ? rawResults.filter((r) => r && typeof r.url === 'string' && r.url.startsWith('http'))
          : [];

        // If a query returns 0 on zero-key RSS feeds, progressively broaden to matchup / team news
        if (validResults.length === 0 && isZeroKeyFallback) {
          for (const fallbackQ of queryFallbacks) {
            if (fallbackQ === queryToRun) continue;
            if (!_providersMap) {
              await paceProviderCall(`web:${providerName}`, 120);
            }
            queryToRun = fallbackQ;
            rawResults = await providerImpl.execute(queryToRun, {
              maxResults: effectiveMaxResults,
              searchDepth: 'basic',
              topic,
              timeRange,
              includeDomains: [],
              excludeDomains: [],
              timeoutMs: effectiveTimeoutMs,
            });
            validResults = Array.isArray(rawResults)
              ? rawResults.filter((r) => r && typeof r.url === 'string' && r.url.startsWith('http'))
              : [];
            if (validResults.length > 0) break;
          }
        }

        const latency = Date.now() - t0;
        if (validResults.length > 0) {
          if (!_providersMap) {
            recordProviderSuccess(providerName);
          }
          const deduped = [];
          const seen = new Set();
          for (const item of validResults) {
            const canon = canonicalizeUrl(item.url) || item.url;
            if (seen.has(canon)) continue;
            seen.add(canon);
            deduped.push({ ...item, verified: false });
          }

          const { llmContext, sources } = formatSearchOutputs(queryToRun, deduped);
          attempts.push({
            provider: providerName,
            attempt: attemptIdx + 1,
            ok: true,
            latencyMs: latency,
            resultCount: sources.length,
            error: null,
          });

          if (priorFailedProvider) {
            logger.info(
              `Web News failover succeeded via "${providerName}" (switched from "${priorFailedProvider}")`,
              `${sources.length} articles`,
            );
          }

          const ttlMs = finalized ? STRICT_NEWS_FINALIZED_TTL_MS : STRICT_NEWS_PREMATCH_TTL_MS;
          const payload = {
            ok: true,
            status: 'ok',
            provider: providerName,
            fallbackFrom: priorFailedProvider,
            providerNotes,
            articlesCount: sources.length,
            sources,
            llmContext,
            attempts,
            cached: false,
            cacheHit: false,
            matchDateCat,
            latencyMs: Date.now() - startedAt,
            reason: null,
          };

          if (!_providersMap) {
            searchCache.set(cacheKey, payload, ttlMs);
            if (fixtureKey) {
              setProviderLookupCache({
                sourceType: 'webNews',
                fixtureKey,
                matchDateCat,
                provider: providerName,
                statusTag: finalized ? 'finalized' : 'prematch',
                payload,
                ttlMs,
              });
            }
          }
          return payload;
        }

        attempts.push({
          provider: providerName,
          attempt: attemptIdx + 1,
          ok: false,
          latencyMs: latency,
          resultCount: 0,
          error: `${providerName} returned 0 articles`,
        });
      } catch (err) {
        const isTimeout = err?.name === 'AbortError' || /timeout|timed out|abort/i.test(String(err?.message || ''));
        if (isTimeout) anyTimedOut = true;
        const msg = isTimeout
          ? `Timed out after ${effectiveTimeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'Web news search error';
        const inferredStatus =
          typeof err?.httpStatus === 'number'
            ? err.httpStatus
            : typeof err?.status === 'number'
              ? err.status
              : /\b432\b/.test(msg)
                ? 432
                : /\b429\b/.test(msg)
                  ? 429
                  : /\b401\b/.test(msg)
                    ? 401
                    : /\b402\b/.test(msg)
                      ? 402
                      : /\b403\b/.test(msg)
                        ? 403
                        : null;

        if (!_providersMap) {
          recordProviderFailure(providerName, msg, inferredStatus);
        }
        attempts.push({
          provider: providerName,
          attempt: attemptIdx + 1,
          ok: false,
          timedOut: isTimeout,
          httpStatus: inferredStatus,
          latencyMs: Date.now() - t0,
          resultCount: 0,
          error: msg,
        });

        // Treat 432 (usage limit), 429 (rate limit), 400/401/402/403, and RESOURCE_EXHAUSTED as non-retryable
        const isNonRetryableError =
          inferredStatus === 400 ||
          inferredStatus === 401 ||
          inferredStatus === 402 ||
          inferredStatus === 403 ||
          inferredStatus === 429 ||
          inferredStatus === 432 ||
          /resource_exhausted|usage limit|quota|rate limit|exceeded|unauthorized/i.test(msg);

        if (isNonRetryableError) {
          priorFailedProvider = priorFailedProvider || providerName;
          providerNotes.push(`${providerName} (${inferredStatus || 'quota/auth'})`);
          const nextProviders = configured.slice(configured.indexOf(providerName) + 1);
          if (nextProviders.length > 0) {
            logger.info(
              `Web News provider "${providerName}" unavailable (status ${inferredStatus || 'quota/auth'}); switching immediately to ${nextProviders.join(', ')}`,
            );
          }
          break;
        }
      }
    }
    if (!priorFailedProvider) {
      priorFailedProvider = providerName;
    }
  }

  const summaryErrors = attempts
    .map((a) => `${a.provider}#${a.attempt}: ${a.error || '0 articles'}`)
    .join('; ');

  return {
    ok: false,
    status: anyTimedOut ? 'timeout' : 'failed',
    provider: baseConfigured.join('+'),
    providerNotes,
    articlesCount: 0,
    sources: [],
    llmContext: '',
    attempts,
    cached: false,
    cacheHit: false,
    matchDateCat,
    latencyMs: Date.now() - startedAt,
    reason: summaryErrors || 'Web news providers returned 0 articles',
  };
}

/**
 * Health diagnostic helper for `GET /api/health/checks` verifying live Web News connectivity
 * across API providers (`tavily`, `serper`) and live failover feeds (`google_news_rss`, `duckduckgo`, `gemini_grounding`).
 */
export async function checkWebNewsProvidersHealth({ probe = true, timeoutMs = 4500 } = {}) {
  const startedAt = Date.now();
  const tavilyConfigured = searchProviders.tavily.isConfigured();
  const serperConfigured = searchProviders.serper.isConfigured();

  if (!probe) {
    const activeNames = [
      tavilyConfigured ? 'tavily' : null,
      serperConfigured ? 'serper' : null,
      'google_news_rss',
      'bing_news_rss',
      'duckduckgo',
      searchProviders.gemini_grounding.isConfigured() ? 'gemini_grounding' : null,
    ].filter(Boolean);
    return {
      ok: true,
      status: 'configured',
      symbol: '✅',
      tavilyConfigured,
      serperConfigured,
      providers: activeNames,
      latencyMs: Date.now() - startedAt,
      reason: `Configured web news sources: ${activeNames.join(', ')}`,
    };
  }

  const probeRes = await searchStrictWebNews('football premier league team news', {
    timeoutMs,
    retryCount: 0,
    maxResults: 2,
    topic: 'news',
    timeRange: 'week',
    bypassCache: true,
  });

  const failoverDetail = probeRes.fallbackFrom ? ` (failover from ${probeRes.fallbackFrom})` : '';

  return {
    ok: probeRes.ok,
    status: probeRes.status,
    symbol: probeRes.ok ? '✅' : '❌',
    tavilyConfigured,
    serperConfigured,
    activeProvider: probeRes.provider,
    fallbackFrom: probeRes.fallbackFrom || null,
    articlesCount: probeRes.articlesCount,
    latencyMs: probeRes.latencyMs,
    reason: probeRes.ok
      ? `${probeRes.provider} live${failoverDetail} (${probeRes.articlesCount} sample articles in ${probeRes.latencyMs}ms)`
      : probeRes.reason,
  };
}

export function getSearchServiceStatus() {
  const searxConfigured = searchProviders.searxng.isConfigured();
  const buildProviderStatus = (name, configured, tier) => {
    const st = getProviderState(name);
    const cd = getProviderCooldownInfo(name);
    const inCooldown = Boolean(cd && cd.coolingDown) || isProviderInCooldown(name);
    const remainingMs = cd?.remainingMs ?? (st.cooldownUntil > Date.now() ? st.cooldownUntil - Date.now() : 0);
    return {
      name,
      configured,
      tier,
      healthy: configured ? !inCooldown : false,
      cooldownRemainingMs: inCooldown ? Math.max(0, remainingMs) : 0,
      consecutiveFailures: cd?.consecutiveFailures ?? st.consecutiveFailures,
      lastError: cd?.reason || st.lastError,
    };
  };

  return {
    activeProvider: 'google_news_rss + bing_news_rss + football_wire_rss (BBC/Sky/Guardian)',
    fallbackChain: [
      'google_news_rss',
      'bing_news_rss',
      'football_wire_rss',
      'duckduckgo',
      ...(searxConfigured ? ['searxng'] : []),
      ...(searchProviders.gemini_grounding.isConfigured() ? ['gemini_grounding'] : []),
      'tavily',
      'serper',
    ],
    providers: [
      buildProviderStatus('google_news_rss', true, 'Free Live News RSS (en-GB)'),
      buildProviderStatus('bing_news_rss', true, 'Free Live News RSS (unwrapped URLs)'),
      buildProviderStatus('football_wire_rss', true, 'Free BBC Sport + Sky + Guardian Wire'),
      buildProviderStatus('duckduckgo', true, 'Free / Unlimited Web Index'),
      buildProviderStatus('searxng', searxConfigured, 'Self-Hosted (SEARXNG_URL)'),
      buildProviderStatus('gemini_grounding', searchProviders.gemini_grounding.isConfigured(), 'Gemini Google Search Grounding'),
      buildProviderStatus('tavily', searchProviders.tavily.isConfigured(), 'Free Tier API'),
      buildProviderStatus('serper', searchProviders.serper.isConfigured(), '2,500 free queries'),
    ],
    footballDomains: FOOTBALL_HIGH_SIGNAL_DOMAINS,
    cache: searchCache.getStats(),
    articleCache: articleCache.getStats(),
    footballWireCache: footballWireCache.getStats(),
    sqliteLookupCache: getProviderLookupCacheStats(),
    activeCooldowns: listProviderCooldowns(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

export function clearSearchCache() {
  searchCache.clear();
  articleCache.clear();
  staleFallbackCache.clear();
  providerHealth.clear();
}
