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
 * - Multi-engine fallback chain: DuckDuckGo + SearXNG (`SEARXNG_URL`) -> Tavily -> Serper -> Brave
 * - Per-provider circuit breaker & smart cooldowns (quota/auth, rate-limit, transient failures)
 * - Multi-engine result deduplication, metadata merging & consensus ranking
 * - SSRF-guarded original article verification (`getVerifiedArticle`)
 * - Tiered in-memory TTL caching (15m general, 2m live scores, 30m football intel) + stale outage fallback
 */

import { CACHE_TTLS, InMemoryTTLCache } from './cacheStore.js';
import { fetchAndVerifyArticle } from './ssrfGuard.js';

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
  'espn.com',
];

const FOOTBALL_FOCUS_SET = new Set([
  'injuries',
  'lineups',
  'tactics',
  'odds_xg',
  'odds_markets',
  'stats',
  'live_scores',
]);

const STRONG_FOOTBALL_KEYWORDS_REGEX =
  /\b(football|soccer|premier league|la liga|serie a|bundesliga|ligue 1|champions league|europa league|conference league|afcon|caf champions|k league|mls|brasileirao|copa libertadores|fifa|uefa|epl|efl|fa cup|carabao cup|copa del rey|dfb pokal|fixture|fixtures|lineup|lineups|starting xi|injured players|suspension|suspended|xg|expected goals|h2h|head to head|btts|both teams to score|over 2\.5|under 2\.5|over 1\.5|under 3\.5|1x2|asian handicap|double chance|draw no bet|clean sheet|goalscorer|yellow cards|red cards|corners stats|football match|match prediction)\b/i;

const KNOWN_FOOTBALL_CLUBS_REGEX =
  /\b(arsenal|chelsea|liverpool|manchester united|man united|manchester city|man city|tottenham|aston villa|newcastle united|west ham|brighton|everton|real madrid|barcelona|atletico madrid|bayern munich|borussia dortmund|bayer leverkusen|juventus|inter milan|ac milan|napoli|roma|psg|paris saint[- ]germain|olympique lyon|marseille|benfica|porto|sporting cp|ajax|psv|al ahly|zamalek|wydad|mamelodi sundowns|flamengo|palmeiras|boca juniors|river plate|ulsan hd|jeonbuk)\b/i;

const MATCHUP_VS_REGEX = /\bvs\.?\b|\bversus\b/i;
const MATCHUP_SPORTS_CONTEXT_REGEX =
  /\b(match|game|fixture|prediction|predict|odds|form|standings|table|goals|score|scores|injuries|lineup|h2h|kickoff|fc|cf)\b/i;

const LIVE_SCORE_KEYWORDS_REGEX =
  /\b(live score|live scores|score today|halftime|full time|kickoff today|today's matches|matches today)\b/i;

const searchCache = new InMemoryTTLCache({ defaultTtlMs: CACHE_TTLS.GENERAL_SEARCH, maxEntries: 400 });
const articleCache = new InMemoryTTLCache({ defaultTtlMs: CACHE_TTLS.NEWS_INTEL, maxEntries: 200 });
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
}

function recordProviderFailure(name, errorMessage, httpStatus = null) {
  const st = getProviderState(name);
  st.consecutiveFailures += 1;
  st.lastError = String(errorMessage || 'Provider error').slice(0, 180);

  const lower = st.lastError.toLowerCase();
  if (
    httpStatus === 401 ||
    httpStatus === 402 ||
    (httpStatus === 403 && !lower.includes('duckduckgo')) ||
    lower.includes('credit') ||
    lower.includes('quota') ||
    lower.includes('exceeded') ||
    lower.includes('unauthorized')
  ) {
    // Credit / key / quota exhaustion -> 10 minute cooldown
    st.cooldownUntil = Date.now() + 10 * 60 * 1000;
  } else if (
    httpStatus === 429 ||
    httpStatus === 202 ||
    lower.includes('rate-limit') ||
    lower.includes('captcha') ||
    lower.includes('anti-bot')
  ) {
    // Rate limit / bot challenge -> 60 second cooldown
    st.cooldownUntil = Date.now() + 60 * 1000;
  } else if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('fetch failed') ||
    st.consecutiveFailures >= 2
  ) {
    // Unreachable host or repeated transient failure -> 2 minute cooldown
    st.cooldownUntil = Date.now() + 2 * 60 * 1000;
  }
}

function isProviderInCooldown(name) {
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

function resolveFootballSignalScore(url) {
  const host = getHostname(url);
  const idx = FOOTBALL_HIGH_SIGNAL_DOMAINS.findIndex(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
  return idx === -1 ? 0 : FOOTBALL_HIGH_SIGNAL_DOMAINS.length - idx;
}

function computeRelevanceScore(item, queryTokens, footballMode) {
  let score = 0;
  const consensusCount = Array.isArray(item.corroboratedBy) ? item.corroboratedBy.length : 1;
  score += (consensusCount - 1) * 18;
  if (item.verified) score += 12;
  if (item.publishedAt) score += 5;

  const titleLower = String(item.title || '').toLowerCase();
  const urlLower = String(item.url || '').toLowerCase();
  let tokenMatches = 0;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) tokenMatches += 2;
    else if (urlLower.includes(tok)) tokenMatches += 1;
  }
  score += Math.min(tokenMatches * 3, 20);

  if (footballMode) {
    score += resolveFootballSignalScore(item.url) * 3;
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
      for (const endpoint of endpoints) {
        try {
          const response = await fetchWithTimeout(
            endpoint,
            { method: 'POST', headers, body },
            timeoutMs,
          );

          if (response.status === 202 || response.status === 429 || response.status === 403) {
            lastError = makeProviderError(
              `DuckDuckGo rate-limited or challenged (HTTP ${response.status})`,
              response.status,
            );
            continue;
          }

          if (!response.ok) {
            lastError = makeProviderError(`DuckDuckGo returned HTTP ${response.status}`, response.status);
            continue;
          }

          const html = await response.text();
          if (/anomaly-modal|captcha/i.test(html)) {
            lastError = makeProviderError('DuckDuckGo anti-bot challenge triggered', 429);
            continue;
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

      const response = await fetchWithTimeout(
        endpoint.toString(),
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        Math.min(timeoutMs, 5000),
      );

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
            publishedAt: typeof item?.publishedDate === 'string' ? item.publishedDate.slice(0, 10) : null,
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
    isConfigured: () => Boolean(process.env.TAVILY_API_KEY?.trim()),
    async execute(
      query,
      { maxResults, searchDepth, topic, timeRange, includeDomains, excludeDomains, days, timeoutMs },
    ) {
      const apiKey = process.env.TAVILY_API_KEY?.trim();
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
        throw makeProviderError(
          `Tavily API returned ${response.status}: ${errorBody.slice(0, 180)}`,
          response.status,
        );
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
            publishedAt: typeof item?.published_date === 'string' ? item.published_date.slice(0, 10) : null,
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
            publishedAt: typeof item?.date === 'string' ? item.date : null,
            content,
            snippet,
            favicon: resolveFaviconUrl(url),
            provider: 'serper',
          };
        })
        .filter(Boolean);
    },
  },

  brave: {
    name: 'brave',
    isConfigured: () => Boolean(process.env.BRAVE_API_KEY?.trim()),
    async execute(query, { maxResults, timeRange, includeDomains, excludeDomains, timeoutMs }) {
      const apiKey = process.env.BRAVE_API_KEY?.trim();
      if (!apiKey) {
        throw makeProviderError('BRAVE_API_KEY is not configured');
      }

      const effectiveQuery = applyDomainOperatorsToQuery(query, includeDomains, excludeDomains);
      const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
      endpoint.searchParams.set('q', effectiveQuery);
      endpoint.searchParams.set('count', String(maxResults));
      const braveFreshness = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
      if (timeRange && braveFreshness[timeRange]) {
        endpoint.searchParams.set('freshness', braveFreshness[timeRange]);
      }

      const response = await fetchWithTimeout(
        endpoint.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
        },
        timeoutMs,
      );

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw makeProviderError(
          `Brave Search API returned ${response.status}: ${errorBody.slice(0, 180)}`,
          response.status,
        );
      }

      const data = await response.json().catch(() => null);
      const rawResults = Array.isArray(data?.web?.results) ? data.web.results : [];

      return rawResults
        .slice(0, maxResults)
        .map((item) => {
          const url = sanitizeHttpUrl(item?.url);
          if (!url) return null;
          const title = compactText(item?.title || url, 160);
          const content = compactText(item?.description || '', DEFAULT_MAX_CONTENT_CHARS);
          const snippet = compactText(item?.description || '', 230);
          return {
            title,
            url,
            publisher: getHostname(url),
            publishedAt: typeof item?.age === 'string' ? item.age : null,
            content,
            snippet,
            favicon: resolveFaviconUrl(url, item?.profile?.img),
            provider: 'brave',
          };
        })
        .filter(Boolean);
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
function buildEngineRotation({ provider, deepAnalysis }) {
  const zeroKeyOrder = ['duckduckgo', ...(searchProviders.searxng.isConfigured() ? ['searxng'] : [])];
  const apiOrder = ['tavily', 'serper', 'brave'].filter((p) => searchProviders[p].isConfigured());
  const requested = provider && searchProviders[provider] ? provider : null;

  let baseOrder;
  if (requested) {
    const rest = [...zeroKeyOrder, ...apiOrder].filter((p) => p !== requested);
    baseOrder = [requested, ...rest];
  } else if (deepAnalysis && apiOrder.length > 0) {
    baseOrder = [...apiOrder, ...zeroKeyOrder];
  } else {
    baseOrder = [...zeroKeyOrder, ...apiOrder];
  }

  const healthy = baseOrder.filter((eng) => !isProviderInCooldown(eng));
  const cooling = baseOrder.filter((eng) => isProviderInCooldown(eng));
  return [...healthy, ...cooling];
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

  const startedAt = Date.now();
  try {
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
    const message = isTimeout ? `Timed out after ${options.timeoutMs}ms` : err?.message || 'Search error';
    const httpStatus = typeof err?.httpStatus === 'number' ? err.httpStatus : null;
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
      for (const engine of engineOrder) {
        const outcome = await runSingleEngine(engine, query, options);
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
async function verifyTopResults(results, bypassCache = false, limit = 3) {
  const targets = results.slice(0, limit);
  const verifications = await Promise.all(
    targets.map((item) => getVerifiedArticle(item.url, item.title, bypassCache).catch(() => null)),
  );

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
  const provider =
    typeof options.provider === 'string' && options.provider !== 'auto'
      ? options.provider.trim().toLowerCase()
      : undefined;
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
  const effectiveTopic =
    requestedTopic !== 'general'
      ? requestedTopic
      : footballMode && LIVE_SCORE_KEYWORDS_REGEX.test(cleanQuery)
        ? 'news'
        : 'general';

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
    timeRange,
    includeDomains,
    excludeDomains,
    days: options.days || 7,
    timeoutMs,
    bypassCache,
  });

  let engineOpts = buildEngineOpts(deepAnalysis);

  const queriesToRun = [cleanQuery];
  if (footballMode && includeDomains.length === 0) {
    let focusSuffix = 'stats form xG';
    let domainFilter =
      '(site:sofascore.com OR site:fbref.com OR site:footystats.org OR site:flashscore.com OR site:whoscored.com OR site:transfermarkt.com OR site:oddspedia.com)';

    if (focus === 'injuries' || focus === 'lineups') {
      focusSuffix = 'injuries suspensions team news predicted lineup';
      domainFilter = '(site:transfermarkt.com OR site:whoscored.com OR site:sportsmole.co.uk)';
    } else if (focus === 'odds_markets' || focus === 'odds_xg') {
      focusSuffix = 'betting odds asian handicap over under btts corners cards';
      domainFilter = '(site:oddspedia.com OR site:flashscore.com OR site:oddsportal.com)';
    } else if (focus === 'stats' || focus === 'tactics') {
      focusSuffix = 'xG home away splits half time goals corners cards averages';
      domainFilter = '(site:fbref.com OR site:sofascore.com OR site:footystats.org)';
    }

    if (typeof options.customDomainFilter === 'string' && options.customDomainFilter.trim()) {
      domainFilter = options.customDomainFilter.trim();
    }

    const enrichedQuery = clampQueryLength(`${cleanQuery} ${focusSuffix} ${domainFilter}`);
    queriesToRun.push(enrichedQuery);
  }

  const batch = await Promise.all(
    queriesToRun.map((q) => executeQueryWithFallback(q, engineOpts)),
  );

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
    (a, b) => computeRelevanceScore(b, queryTokens, footballMode) - computeRelevanceScore(a, queryTokens, footballMode),
  );
  mergedResults = mergedResults.slice(0, maxResults + (footballMode ? 2 : 0));

  const providersUsed = [...providersUsedSet];
  let anyCached = batch.every((b) => b.cached);
  const totalLatencyMs = batch.reduce((s, b) => s + (b.latencyMs || 0), 0);
  const staleKey = `stale:${resolvedMode}:${effectiveTopic}:${timeRange || 'any'}:${cleanQuery.toLowerCase()}`;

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
      timeRange,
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
    const verification = await verifyTopResults(mergedResults, bypassCache, 3);
    mergedResults = verification.enriched;
    verifiedArticleCount = verification.verifiedCount;
    anyCached = anyCached && verification.allArticlesCached;
  }

  const { llmContext, sources } = formatSearchOutputs(cleanQuery, mergedResults);

  const responsePayload = {
    ok: true,
    query: cleanQuery,
    mode: resolvedMode,
    topic: effectiveTopic,
    timeRange,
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

  const [statsSearch, oddsSearch, injurySearch] = await Promise.all([
    searchWeb({
      query: `${matchup} ${cleanComp} team stats xG home away form half time corners cards averages`,
      mode: 'football',
      focus: 'stats',
      deepAnalysis: true,
      maxResults: 6,
      bypassCache,
    }),
    searchWeb({
      query: `${matchup} ${cleanComp} odds lines 1X2 over under asian handicap btts corners cards`,
      mode: 'football',
      focus: 'odds_markets',
      deepAnalysis: true,
      maxResults: 5,
      bypassCache,
    }),
    searchWeb({
      query: `${matchup} team news injuries suspensions predicted lineup`,
      mode: 'football',
      focus: 'injuries',
      topic: 'news',
      deepAnalysis: true,
      maxResults: 5,
      bypassCache,
    }),
  ]);

  return {
    statsSearch,
    oddsSearch,
    injurySearch,
  };
}

export async function getVerifiedArticle(rawUrl, expectedTitle = '', bypassCache = false) {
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
    () => fetchAndVerifyArticle(rawUrl, expectedTitle),
    { bypassCache },
  );

  return { ...value, cached };
}

export function getSearchServiceStatus() {
  const searxConfigured = searchProviders.searxng.isConfigured();
  const buildProviderStatus = (name, configured, tier) => {
    const st = getProviderState(name);
    const inCooldown = isProviderInCooldown(name);
    return {
      name,
      configured,
      tier,
      healthy: configured ? !inCooldown : false,
      cooldownRemainingMs: inCooldown ? Math.max(0, st.cooldownUntil - Date.now()) : 0,
      consecutiveFailures: st.consecutiveFailures,
      lastError: st.lastError,
    };
  };

  return {
    activeProvider: 'duckduckgo (free primary)',
    fallbackChain: [
      'duckduckgo',
      ...(searxConfigured ? ['searxng'] : []),
      'tavily',
      'serper',
      'brave',
    ],
    providers: [
      buildProviderStatus('duckduckgo', true, 'Free / Unlimited'),
      buildProviderStatus('searxng', searxConfigured, 'Self-Hosted (SEARXNG_URL)'),
      buildProviderStatus('tavily', searchProviders.tavily.isConfigured(), 'Free Tier API'),
      buildProviderStatus('serper', searchProviders.serper.isConfigured(), '2,500 free queries'),
      buildProviderStatus('brave', searchProviders.brave.isConfigured(), '2,000 free queries'),
    ],
    footballDomains: FOOTBALL_HIGH_SIGNAL_DOMAINS,
    cache: searchCache.getStats(),
    articleCache: articleCache.getStats(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

export function clearSearchCache() {
  searchCache.clear();
  articleCache.clear();
  staleFallbackCache.clear();
  providerHealth.clear();
}
