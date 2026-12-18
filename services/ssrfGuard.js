/**
 * SSRF Guard & Safe Original Article Verifier
 *
 * Enforces strict URL validation, DNS resolution checks against private/loopback/
 * link-local/metadata IP ranges, safe manual redirect validation, response size caps,
 * and script-free HTML text/date/publisher extraction.
 */

import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_FETCH_TIMEOUT_MS = 6000;
const MAX_HTML_BYTES = 512 * 1024; // 512 KB cap per page
const MAX_REDIRECT_HOPS = 3;
const MAX_ARTICLE_EXCERPT_CHARS = 6000;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

/**
 * Checks whether an IPv4 address belongs to private, loopback, link-local,
 * CGNAT, multicast, or unspecified space.
 */
function isBlockedIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Checks whether an IPv6 address belongs to loopback, link-local, ULA,
 * multicast, or IPv4-mapped private space.
 */
function isBlockedIPv6(ip) {
  const normalized = ip.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fe80:') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true; // fc00::/7 unique local
  }
  if (normalized.startsWith('ff')) {
    return true; // multicast
  }
  if (normalized.startsWith('::ffff:')) {
    const mappedV4 = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mappedV4)) {
      return isBlockedIPv4(mappedV4);
    }
  }
  return false;
}

export function isBlockedIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedIPv4(ip);
  if (kind === 6) return isBlockedIPv6(ip);
  return true;
}

/**
 * Validates URL syntax, scheme, credentials, hostname, and DNS records against SSRF.
 */
export async function validateSafePublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Empty URL');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Malformed URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL scheme: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not permitted');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error(`Blocked private or reserved IP: ${hostname}`);
    }
    return parsed.toString();
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${hostname}`);
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new Error(`Resolved address ${record.address} for ${hostname} is private or restricted`);
    }
  }

  return parsed.toString();
}

/**
 * Decodes common HTML entities safely without executing anything.
 */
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

function stripTags(html) {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaContent(html, attrNames) {
  for (const name of attrNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexA = new RegExp(
      `<meta[^>]+(?:name|property|itemprop)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      'i',
    );
    const regexB = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property|itemprop)=["']${escaped}["']`,
      'i',
    );
    const match = html.match(regexA) || html.match(regexB);
    if (match?.[1]) {
      return decodeHtmlEntities(match[1]).trim();
    }
  }
  return null;
}

function normalizeIsoDate(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  const parsed = Date.parse(cleaned);
  if (Number.isNaN(parsed)) return null;
  const year = new Date(parsed).getUTCFullYear();
  if (year < 1990 || year > 2100) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

function extractJsonLdMetadata(html) {
  const scripts = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  let datePublished = null;
  let publisherName = null;
  let headline = null;

  for (const block of scripts.slice(0, 6)) {
    const inner = block.replace(/^<script[^>]*>|<\/script>$/gi, '').trim();
    try {
      const parsed = JSON.parse(inner);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (!datePublished && typeof item.datePublished === 'string') {
          datePublished = normalizeIsoDate(item.datePublished);
        }
        if (!headline && typeof item.headline === 'string') {
          headline = decodeHtmlEntities(item.headline).trim();
        }
        if (!publisherName && item.publisher) {
          if (typeof item.publisher === 'string') publisherName = item.publisher.trim();
          else if (typeof item.publisher?.name === 'string') publisherName = item.publisher.name.trim();
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks safely
    }
  }

  return { datePublished, publisherName, headline };
}

/**
 * Checks approximate word overlap between search result title and retrieved page title.
 */
function titlesRoughlyMatch(expectedTitle, pageTitle) {
  if (!expectedTitle || !pageTitle) return false;
  const tokenize = (s) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4);

  const a = new Set(tokenize(expectedTitle));
  const b = new Set(tokenize(pageTitle));
  if (a.size === 0 || b.size === 0) return false;

  let overlap = 0;
  for (const word of a) {
    if (b.has(word)) overlap += 1;
  }
  return overlap >= Math.min(2, Math.ceil(a.size * 0.35));
}

/**
 * Reads response body safely up to `MAX_HTML_BYTES`.
 */
async function readBoundedText(response, maxBytes = MAX_HTML_BYTES) {
  if (!response.body) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetches an original publisher webpage with full SSRF + redirect protection
 * and extracts verified metadata and article body prose.
 */
export async function fetchAndVerifyArticle(rawUrl, expectedTitle = '', timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
  const startedAt = Date.now();
  const effectiveTimeoutMs = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_FETCH_TIMEOUT_MS, 12000));
  const deadlineMs = startedAt + effectiveTimeoutMs;
  let currentUrl = rawUrl;

  try {
    let response = null;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const remainingBeforeDns = deadlineMs - Date.now();
      if (remainingBeforeDns <= 250) {
        throw new Error(`Article fetch timed out after ${effectiveTimeoutMs}ms`);
      }

      const safeUrl = await Promise.race([
        validateSafePublicUrl(currentUrl),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`DNS/URL check timed out after ${effectiveTimeoutMs}ms`)),
            Math.min(remainingBeforeDns, 2500),
          ),
        ),
      ]);

      const remainingForFetch = deadlineMs - Date.now();
      if (remainingForFetch <= 200) {
        throw new Error(`Article fetch timed out after ${effectiveTimeoutMs}ms`);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingForFetch);

      try {
        response = await fetch(safeUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'ZedWebEngine/1.0 (+research-verifier)',
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
          },
        });
      } finally {
        clearTimeout(timer);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`Redirect (${response.status}) missing Location header`);
        }
        currentUrl = new URL(location, safeUrl).toString();
        continue;
      }

      break;
    }

    if (!response) {
      throw new Error('No response received');
    }

    if (response.status >= 300 && response.status < 400) {
      throw new Error('Too many redirects');
    }

    if (!response.ok) {
      return {
        pageRetrieved: false,
        finalUrl: currentUrl,
        httpStatus: response.status,
        publisher: null,
        pageTitle: null,
        headlineMatched: false,
        publicationDate: null,
        dateVerified: false,
        articleTextRetrieved: false,
        articleExcerpt: '',
        latencyMs: Date.now() - startedAt,
        fetchError: `HTTP ${response.status}`,
      };
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (
      !contentType.includes('text/html') &&
      !contentType.includes('application/xhtml+xml') &&
      !contentType.includes('text/plain')
    ) {
      return {
        pageRetrieved: true,
        finalUrl: currentUrl,
        httpStatus: response.status,
        publisher: new URL(currentUrl).hostname.replace(/^www\./, ''),
        pageTitle: null,
        headlineMatched: false,
        publicationDate: null,
        dateVerified: false,
        articleTextRetrieved: false,
        articleExcerpt: '',
        latencyMs: Date.now() - startedAt,
        fetchError: `Unsupported content-type: ${contentType || 'unknown'}`,
      };
    }

    const rawBody = await readBoundedText(response);

    if (contentType.includes('text/plain')) {
      const cleanPlain = rawBody.replace(/\s+/g, ' ').trim().slice(0, MAX_ARTICLE_EXCERPT_CHARS);
      return {
        pageRetrieved: true,
        finalUrl: currentUrl,
        httpStatus: response.status,
        publisher: new URL(currentUrl).hostname.replace(/^www\./, ''),
        pageTitle: expectedTitle || currentUrl,
        headlineMatched: Boolean(expectedTitle),
        publicationDate: null,
        dateVerified: false,
        articleTextRetrieved: cleanPlain.length >= 120,
        articleExcerpt: cleanPlain,
        latencyMs: Date.now() - startedAt,
        fetchError: null,
      };
    }

    const jsonLd = extractJsonLdMetadata(rawBody);
    const titleTagMatch = rawBody.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const ogTitle = extractMetaContent(rawBody, ['og:title', 'twitter:title']);
    const pageTitle =
      jsonLd.headline ||
      ogTitle ||
      (titleTagMatch?.[1] ? decodeHtmlEntities(titleTagMatch[1]).replace(/\s+/g, ' ').trim() : null);

    const publisher =
      extractMetaContent(rawBody, ['og:site_name', 'application-name', 'publisher']) ||
      jsonLd.publisherName ||
      new URL(currentUrl).hostname.replace(/^www\./, '');

    const metaDate = extractMetaContent(rawBody, [
      'article:published_time',
      'og:published_time',
      'publish-date',
      'pubdate',
      'date',
      'DC.date.issued',
      'parsely-pub-date',
    ]);
    const timeTagMatch = rawBody.match(/<time[^>]+datetime=["']([^"']+)["']/i);
    const publicationDate =
      normalizeIsoDate(metaDate) ||
      jsonLd.datePublished ||
      normalizeIsoDate(timeTagMatch?.[1] || '');

    // Prefer <article> or <main> body if available, otherwise fall back to paragraph tags
    const articleMatch = rawBody.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    const mainMatch = rawBody.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    const targetRegion = articleMatch?.[1] || mainMatch?.[1] || rawBody;

    const tableRows = [...targetRegion.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map((m) => {
        const cells = [...m[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
          .map((c) => stripTags(c[1]))
          .filter(Boolean);
        return cells.length >= 3 ? cells.join(' | ') : '';
      })
      .filter(Boolean)
      .slice(0, 25);

    const paragraphs = [...targetRegion.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => stripTags(m[1]))
      .filter((p) => p.length >= 40);

    const sections = [];
    if (tableRows.length >= 3) {
      sections.push(tableRows.join('\n'));
    }
    if (paragraphs.length > 0) {
      sections.push(paragraphs.join('\n\n'));
    }

    const extractedProse =
      sections.length > 0 ? sections.join('\n\n') : stripTags(targetRegion);

    const articleExcerpt = extractedProse.slice(0, MAX_ARTICLE_EXCERPT_CHARS).trim();
    const articleTextRetrieved = articleExcerpt.length >= 160;

    return {
      pageRetrieved: true,
      finalUrl: currentUrl,
      httpStatus: response.status,
      publisher,
      pageTitle,
      headlineMatched: titlesRoughlyMatch(expectedTitle, pageTitle || ''),
      publicationDate,
      dateVerified: Boolean(publicationDate),
      articleTextRetrieved,
      articleExcerpt,
      latencyMs: Date.now() - startedAt,
      fetchError: null,
    };
  } catch (err) {
    const errorMessage =
      err?.name === 'AbortError'
        ? `Article fetch timed out after ${timeoutMs}ms`
        : err?.message || 'Failed to retrieve article';

    return {
      pageRetrieved: false,
      finalUrl: currentUrl,
      httpStatus: null,
      publisher: null,
      pageTitle: null,
      headlineMatched: false,
      publicationDate: null,
      dateVerified: false,
      articleTextRetrieved: false,
      articleExcerpt: '',
      latencyMs: Date.now() - startedAt,
      fetchError: errorMessage,
    };
  }
}
