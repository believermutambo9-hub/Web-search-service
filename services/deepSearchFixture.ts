export interface SearchSourceSnippet {
  provider: "brave" | "tavily" | "serper" | "google_news" | "ddg";
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface DeepSearchReport {
  canonicalMatchId: string;
  queriesRun: string[];
  sourcesChecked: number;
  snippets: SearchSourceSnippet[];
  signals: {
    injuryOrSuspensionMentions: number;
    lineupNewsMentions: number;
    formOrH2hMentions: number;
    weatherOrVenueMentions: number;
  };
  evidenceScore: number; // 0–100 based on source depth & freshness
  searchedAtUtc: string;
}

export interface SearchProviderAdapter {
  name: SearchSourceSnippet["provider"];
  search(query: string, signal?: AbortSignal): Promise<SearchSourceSnippet[]>;
}

const MAX_SNIPPETS_PER_MATCH = 12;
const MAX_RESULTS_PER_QUERY = 5;

function buildQueries(home: string, away: string, league: string, kickoffIso: string): string[] {
  const dateStr = kickoffIso.slice(0, 10); // YYYY-MM-DD
  return [
    `"${home}" "${away}" preview prediction ${dateStr}`,
    `"${home}" "${away}" team news injuries lineup ${dateStr}`,
    `${home} vs ${away} ${league} head to head form stats`,
  ];
}

function deduplicateByUrl(items: SearchSourceSnippet[]): SearchSourceSnippet[] {
  const seen = new Set<string>();
  const out: SearchSourceSnippet[] = [];
  for (const item of items) {
    const key = item.url.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function scoreSignals(snippets: SearchSourceSnippet[]) {
  const combined = snippets.map((s) => `${s.title} ${s.snippet}`.toLowerCase());
  const countMatch = (re: RegExp) => combined.filter((t) => re.test(t)).length;

  const injuryOrSuspensionMentions = countMatch(/\b(injur|suspend|doubtful|ruled out|miss(?:es|ing)|sidelined)\b/);
  const lineupNewsMentions = countMatch(/\b(lineup|starting xi|predicted xi|rotation|bench|squad)\b/);
  const formOrH2hMentions = countMatch(/\b(h2h|head[- ]to[- ]head|unbeaten|streak|last 5|winless)\b/);
  const weatherOrVenueMentions = countMatch(/\b(rain|storm|wind|pitch|heavy ground|altitude)\b/);

  const rawScore =
    Math.min(40, snippets.length * 4) +
    Math.min(25, injuryOrSuspensionMentions * 8) +
    Math.min(20, lineupNewsMentions * 7) +
    Math.min(15, formOrH2hMentions * 5);

  return {
    signals: {
      injuryOrSuspensionMentions,
      lineupNewsMentions,
      formOrH2hMentions,
      weatherOrVenueMentions,
    },
    evidenceScore: Math.min(100, rawScore),
  };
}

/**
 * Runs parallel multi-source web research for a single fixture with a hard timeout
 * so slow search providers never block the prediction pipeline.
 */
export async function runDeepFixtureSearch(
  fixture: {
    canonicalMatchId: string;
    homeTeam: string;
    awayTeam: string;
    competition: string;
    kickoffUtc: string;
  },
  adapters: SearchProviderAdapter[],
  timeoutMs = 6000
): Promise<DeepSearchReport> {
  const queries = buildQueries(
    fixture.homeTeam,
    fixture.awayTeam,
    fixture.competition,
    fixture.kickoffUtc
  );

  const safeTimeout = Math.max(500, Math.min(15_000, Math.round(timeoutMs || 6000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), safeTimeout);

  try {
    const tasks: Promise<SearchSourceSnippet[]>[] = [];
    for (const adapter of adapters) {
      for (const q of queries) {
        tasks.push(adapter.search(q, controller.signal).catch(() => []));
      }
    }

    const settled = await Promise.all(tasks);
    const merged = deduplicateByUrl(settled.flat()).slice(0, MAX_SNIPPETS_PER_MATCH);
    const { signals, evidenceScore } = scoreSignals(merged);

    return {
      canonicalMatchId: fixture.canonicalMatchId,
      queriesRun: queries,
      sourcesChecked: adapters.length * queries.length,
      snippets: merged,
      signals,
      evidenceScore,
      searchedAtUtc: new Date().toISOString(),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Safe Real Provider Adapters (allowlisted HTTPS endpoints, env-only keys)
// ---------------------------------------------------------------------------

function normalizeApiKey(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^['"]+|['"]+$/g, "").trim();
  if (!cleaned || /\s/.test(cleaned)) return "";
  if (/^(?:MY|YOUR|REPLACE|PLACEHOLDER|CHANGEME|NULL|UNDEFINED)/i.test(cleaned)) return "";
  return cleaned;
}

function sanitizeHttpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 31 && code < 65535 ? String.fromCharCode(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 31 && code < 65535 ? String.fromCharCode(code) : "";
    });
}

function stripTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const space = sliced.lastIndexOf(" ");
  return `${(space > maxChars * 0.6 ? sliced.slice(0, space) : sliced).trim()}...`;
}

function normalizeIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

function unwrapDuckDuckGoHref(rawHref: string): string | null {
  if (!rawHref) return null;
  let candidate = decodeHtmlEntities(rawHref.trim());
  if (candidate.startsWith("//")) candidate = `https:${candidate}`;
  try {
    const parsed = new URL(candidate, "https://html.duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) return sanitizeHttpUrl(uddg);
    if (parsed.hostname.includes("duckduckgo.com")) return null;
    return sanitizeHttpUrl(parsed.toString());
  } catch {
    return null;
  }
}

function parseDdgHtml(html: string): SearchSourceSnippet[] {
  const results: SearchSourceSnippet[] = [];
  const blockRegex = /<div[^>]+class="[^"]*result__body[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;

  for (const match of html.matchAll(blockRegex)) {
    if (results.length >= MAX_RESULTS_PER_QUERY) break;
    const block = match[1];
    const linkMatch = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const url = unwrapDuckDuckGoHref(linkMatch[1]);
    if (!url) continue;
    const title = clip(stripTags(linkMatch[2]), 160) || url;
    const snippetMatch = block.match(/<(?:a|div)[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const snippet = clip(snippetMatch ? stripTags(snippetMatch[1]) : title, 320);
    results.push({ provider: "ddg", title, url, snippet });
  }

  if (results.length === 0) {
    const liteLinks = [
      ...html.matchAll(/<a[^>]+class=["'][^"']*result-link[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi),
    ];
    const liteSnippets = [
      ...html.matchAll(/<td[^>]+class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi),
    ];
    for (let i = 0; i < liteLinks.length && results.length < MAX_RESULTS_PER_QUERY; i += 1) {
      const url = unwrapDuckDuckGoHref(liteLinks[i][1]);
      if (!url) continue;
      const title = clip(stripTags(liteLinks[i][2]), 160) || url;
      const snippet = clip(liteSnippets[i] ? stripTags(liteSnippets[i][1]) : title, 320);
      results.push({ provider: "ddg", title, url, snippet });
    }
  }

  return results;
}

export function createBraveSearchAdapter(): SearchProviderAdapter | null {
  const apiKey = normalizeApiKey(process.env.BRAVE_API_KEY);
  if (!apiKey) return null;
  return {
    name: "brave",
    async search(query, signal) {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query.slice(0, 300));
      url.searchParams.set("count", String(MAX_RESULTS_PER_QUERY));
      const res = await fetch(url.toString(), {
        method: "GET",
        signal,
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => null)) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string; page_age?: string }> };
      } | null;
      const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
      const out: SearchSourceSnippet[] = [];
      for (const item of rows.slice(0, MAX_RESULTS_PER_QUERY)) {
        const safeUrl = sanitizeHttpUrl(item?.url);
        if (!safeUrl) continue;
        const title = clip(stripTags(String(item?.title || safeUrl)), 160);
        const snippet = clip(stripTags(String(item?.description || title)), 320);
        out.push({
          provider: "brave",
          title,
          url: safeUrl,
          snippet,
          publishedAt: normalizeIsoDate(item?.page_age ?? item?.age),
        });
      }
      return out;
    },
  };
}

export function createTavilySearchAdapter(): SearchProviderAdapter | null {
  const apiKey = normalizeApiKey(process.env.TAVILY_API_KEY);
  if (!apiKey) return null;
  return {
    name: "tavily",
    async search(query, signal) {
      const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query: query.slice(0, 300),
          search_depth: "basic",
          include_answer: false,
          include_raw_content: false,
          include_images: false,
          max_results: MAX_RESULTS_PER_QUERY,
        }),
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => null)) as {
        results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }>;
      } | null;
      const rows = Array.isArray(data?.results) ? data.results : [];
      const out: SearchSourceSnippet[] = [];
      for (const item of rows.slice(0, MAX_RESULTS_PER_QUERY)) {
        const safeUrl = sanitizeHttpUrl(item?.url);
        if (!safeUrl) continue;
        const title = clip(stripTags(String(item?.title || safeUrl)), 160);
        const snippet = clip(stripTags(String(item?.content || title)), 320);
        out.push({
          provider: "tavily",
          title,
          url: safeUrl,
          snippet,
          publishedAt: normalizeIsoDate(item?.published_date),
        });
      }
      return out;
    },
  };
}

export function createSerperSearchAdapter(): SearchProviderAdapter | null {
  const apiKey = normalizeApiKey(process.env.SERPER_API_KEY);
  if (!apiKey) return null;
  return {
    name: "serper",
    async search(query, signal) {
      const res = await fetch("https://google.serper.dev/search", {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey,
        },
        body: JSON.stringify({
          q: query.slice(0, 300),
          num: MAX_RESULTS_PER_QUERY,
        }),
      });
      if (!res.ok) return [];
      const data = (await res.json().catch(() => null)) as {
        organic?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
      } | null;
      const rows = Array.isArray(data?.organic) ? data.organic : [];
      const out: SearchSourceSnippet[] = [];
      for (const item of rows.slice(0, MAX_RESULTS_PER_QUERY)) {
        const safeUrl = sanitizeHttpUrl(item?.link);
        if (!safeUrl) continue;
        const title = clip(stripTags(String(item?.title || safeUrl)), 160);
        const snippet = clip(stripTags(String(item?.snippet || title)), 320);
        out.push({
          provider: "serper",
          title,
          url: safeUrl,
          snippet,
          publishedAt: normalizeIsoDate(item?.date),
        });
      }
      return out;
    },
  };
}

export function createGoogleNewsSearchAdapter(): SearchProviderAdapter {
  return {
    name: "google_news",
    async search(query, signal) {
      const rssUrl = new URL("https://news.google.com/rss/search");
      rssUrl.searchParams.set("q", query.slice(0, 300));
      rssUrl.searchParams.set("hl", "en-GB");
      rssUrl.searchParams.set("gl", "GB");
      rssUrl.searchParams.set("ceid", "GB:en");

      const res = await fetch(rssUrl.toString(), {
        method: "GET",
        signal,
        headers: {
          Accept: "application/rss+xml, application/xml, text/xml",
          "User-Agent": "Mozilla/5.0 (compatible; Apex90NewsBot/1.0)",
        },
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
      const out: SearchSourceSnippet[] = [];

      for (const m of items) {
        if (out.length >= MAX_RESULTS_PER_QUERY) break;
        const block = m[1];
        const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || "";
        const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || "";
        const rawPub = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || "";
        const rawDesc = block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || "";

        const safeUrl = sanitizeHttpUrl(decodeHtmlEntities(rawLink.trim()));
        if (!safeUrl) continue;
        const title = clip(stripTags(rawTitle), 160) || safeUrl;
        const snippet = clip(stripTags(rawDesc) || title, 320);
        out.push({
          provider: "google_news",
          title,
          url: safeUrl,
          snippet,
          publishedAt: normalizeIsoDate(rawPub),
        });
      }
      return out;
    },
  };
}

export function createDdgSearchAdapter(): SearchProviderAdapter {
  return {
    name: "ddg",
    async search(query, signal) {
      const form = new URLSearchParams({ q: query.slice(0, 300), kl: "wt-wt" });
      const res = await fetch("https://html.duckduckgo.com/html/", {
        method: "POST",
        signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      if (!res.ok || res.status === 202 || res.status === 429) return [];
      const html = await res.text();
      if (/anomaly-modal|captcha/i.test(html)) return [];
      return parseDdgHtml(html);
    },
  };
}

/**
 * Builds the active real-world adapter list from configured server env keys
 * plus zero-key Google News RSS (and DuckDuckGo when no paid API keys are set).
 */
export function createDefaultSearchAdapters(): SearchProviderAdapter[] {
  const keyed = [
    createBraveSearchAdapter(),
    createTavilySearchAdapter(),
    createSerperSearchAdapter(),
  ].filter((a): a is SearchProviderAdapter => a !== null);

  const zeroKey: SearchProviderAdapter[] = [
    createGoogleNewsSearchAdapter(),
    ...(keyed.length === 0 ? [createDdgSearchAdapter()] : []),
  ];

  return [...keyed, ...zeroKey];
}
