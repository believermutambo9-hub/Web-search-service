import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Newspaper, RefreshCw, Search, Sparkles } from 'lucide-react';
import type { LiveNewsArticle, LiveNewsResponse } from '../types/chat';

interface LiveNewsViewProps {
  onBriefWithAI: (prompt: string, timeRange: string) => void;
  onRefreshStatus: () => Promise<void>;
}

const NEWS_CATEGORIES = [
  { id: 'football', label: 'Football & Transfers' },
  { id: 'top', label: 'Top Stories' },
  { id: 'world', label: 'World' },
  { id: 'technology', label: 'Technology' },
  { id: 'business', label: 'Business' },
  { id: 'science', label: 'Science' },
  { id: 'sports', label: 'All Sports' },
] as const;

function toSafeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function formatPublishedAge(publishedAt?: string | null, timestamp?: number): string {
  const ts =
    typeof timestamp === 'number' && timestamp > 0
      ? timestamp
      : publishedAt && !Number.isNaN(Date.parse(publishedAt))
        ? Date.parse(publishedAt)
        : 0;

  if (!ts) {
    return publishedAt && publishedAt.trim() ? publishedAt.trim() : 'Recent';
  }

  const diffMs = Date.now() - ts;
  if (diffMs < 60_000) return 'Just now';
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays <= 7) return `${diffDays}d ago`;

  return new Date(ts).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function getDisplaySnippet(article: LiveNewsArticle): string {
  const raw = (article.snippet || '').trim();
  if (!raw) return '';
  const cleanTitle = article.title.replace(/\s+-\s+[^-]+$/, '').trim().toLowerCase();
  if (raw.toLowerCase() === cleanTitle || raw.toLowerCase() === article.title.toLowerCase()) {
    return '';
  }
  return raw;
}

export function LiveNewsView({ onBriefWithAI, onRefreshStatus }: LiveNewsViewProps) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('football');
  const [timeRange, setTimeRange] = useState<string>('day');
  const [provider, setProvider] = useState<string>('auto');
  const [bypassCache, setBypassCache] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<LiveNewsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchLiveNews = useCallback(
    async (overrides?: {
      query?: string;
      category?: string;
      timeRange?: string;
      provider?: string;
      bypassCache?: boolean;
    }) => {
      const activeQuery = overrides?.query ?? query;
      const activeCategory = overrides?.category ?? category;
      const activeTimeRange = overrides?.timeRange ?? timeRange;
      const activeProvider = overrides?.provider ?? provider;
      const activeBypass = overrides?.bypassCache ?? bypassCache;

      setLoading(true);
      setError(null);

      try {
        const res = await fetch('/api/news/live', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: activeQuery,
            category: activeCategory,
            timeRange: activeTimeRange,
            maxResults: 10,
            provider: activeProvider === 'auto' ? undefined : activeProvider,
            bypassCache: activeBypass,
          }),
        });

        const payload = (await res.json()) as LiveNewsResponse & { error?: string };
        if (!res.ok) {
          throw new Error(payload.error || 'Failed to retrieve live news.');
        }

        setData(payload);
        await onRefreshStatus();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to load live news.');
      } finally {
        setLoading(false);
      }
    },
    [bypassCache, category, onRefreshStatus, provider, query, timeRange],
  );

  useEffect(() => {
    fetchLiveNews({
      category: 'sports',
      query: 'football soccer Premier League Champions League team injury transfer news',
      timeRange: 'day',
    });
    // Fetch initial Football & Transfers stories on first visit to Football News desk
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleCategorySelect(nextCategory: string) {
    setCategory(nextCategory);
    if (nextCategory === 'football') {
      const footballQuery = 'football soccer Premier League Champions League team injury transfer news';
      setQuery(footballQuery);
      fetchLiveNews({ category: 'sports', query: footballQuery });
      return;
    }
    setQuery('');
    fetchLiveNews({ category: nextCategory, query: '' });
  }

  function handleBriefStory(article: LiveNewsArticle) {
    const cleanHeadline = article.title.replace(/\s+-\s+[^-]+$/, '').trim();
    const prompt = `Give me a verified, cited live news briefing on: "${cleanHeadline}" (${article.publisher}). Include latest updates, key context, and publication dates.`;
    onBriefWithAI(prompt, timeRange);
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8 space-y-6">
      {/* Editorial Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 dark:border-slate-800 pb-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-white text-balance">
            Live News Search
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            Real-time breaking headlines across Tavily News, Serper News, and free
            Google News RSS with 3-minute live TTL caching.
          </p>
        </div>

        {data && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            <span className="font-semibold text-slate-900 dark:text-white">{data.articles.length} headlines</span>
            <span aria-hidden="true">·</span>
            <span className="capitalize">Engine: {data.provider}</span>
            <span aria-hidden="true">·</span>
            <span>{data.cached ? 'Cache Hit (3m TTL)' : `Live (${data.latencyMs} ms)`}</span>
          </div>
        )}
      </div>

      {/* Search & Filter Bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          fetchLiveNews();
        }}
        className="apex-glass-card rounded-xl border border-slate-200 p-4 space-y-3 dark:border-slate-800"
      >
        <div className="flex flex-col gap-3 md:flex-row">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search breaking news, companies, policies, or global events..."
              aria-label="Live news search query"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 py-2.5 pl-10 pr-4 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              aria-label="News time window"
              value={timeRange}
              onChange={(e) => {
                const nextRange = e.target.value;
                setTimeRange(nextRange);
                fetchLiveNews({ timeRange: nextRange });
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value="day">Past 24 hours</option>
              <option value="week">Past 7 days</option>
              <option value="month">Past 30 days</option>
            </select>

            <select
              aria-label="Live news engine"
              value={provider}
              onChange={(e) => {
                const nextProvider = e.target.value;
                setProvider(nextProvider);
                fetchLiveNews({ provider: nextProvider });
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              <option value="auto">Auto (Best News Engine)</option>
              <option value="google_news_rss">Google News RSS (Free)</option>
              <option value="tavily">Tavily News</option>
              <option value="serper">Serper News</option>
              <option value="searxng">SearXNG News</option>
            </select>

            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 dark:bg-emerald-600 dark:hover:bg-emerald-500"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {loading ? 'Updating...' : query.trim() ? 'Search News' : 'Refresh Feed'}
            </button>
          </div>
        </div>

        {/* Category Tabs + Cache Option */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            {NEWS_CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => handleCategorySelect(cat.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  category === cat.id
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-950 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 select-none">
            <input
              type="checkbox"
              checked={bypassCache}
              onChange={(e) => setBypassCache(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
            Bypass 3m cache
          </label>
        </div>
      </form>

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {/* Headlines Feed */}
      {loading && !data ? (
        <div
          className="apex-glass-card divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800"
          aria-busy="true"
          aria-label="Loading live news"
        >
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="p-5 space-y-2.5">
              <div className="h-3 w-40 rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 w-3/4 rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-3 w-full rounded bg-slate-100 dark:bg-slate-800" />
            </div>
          ))}
        </div>
      ) : data && data.articles.length > 0 ? (
        <div className="apex-glass-card divide-y divide-slate-200 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
          {data.articles.map((article, idx) => {
            const safeUrl = toSafeHttpUrl(article.url);
            const snippet = getDisplaySnippet(article);
            const ageLabel = formatPublishedAge(article.publishedAt, article.publishedTimestamp);

            return (
              <article
                key={`${article.url}-${idx}`}
                className="flex flex-col gap-3 p-5 transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/40 sm:flex-row sm:items-start sm:justify-between sm:gap-6"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {article.favicon && (
                      <img
                        src={article.favicon}
                        alt=""
                        className="h-3.5 w-3.5 rounded-sm object-contain"
                        loading="lazy"
                      />
                    )}
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{article.publisher}</span>
                    <span aria-hidden="true">·</span>
                    <span title={article.publishedAt || undefined}>{ageLabel}</span>
                    {article.provider && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">
                          {article.provider}
                        </span>
                      </>
                    )}
                  </div>

                  {safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group inline-flex items-start gap-1.5 text-[15px] font-semibold leading-snug text-slate-900 hover:text-blue-700 dark:text-white dark:hover:text-cyan-300"
                    >
                      <span>{article.title}</span>
                      <ArrowUpRight
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition-colors group-hover:text-blue-700 dark:group-hover:text-cyan-300"
                        aria-hidden="true"
                      />
                    </a>
                  ) : (
                    <h2 className="text-[15px] font-semibold leading-snug text-slate-900 dark:text-white">
                      {article.title}
                    </h2>
                  )}

                  {snippet && (
                    <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-300 line-clamp-2">{snippet}</p>
                  )}
                </div>

                <div className="flex shrink-0 items-center sm:pt-1">
                  <button
                    type="button"
                    onClick={() => handleBriefStory(article)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-blue-600 dark:text-cyan-400" aria-hidden="true" />
                    Brief with AI
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="apex-glass-card flex min-h-[280px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 px-6 py-12 text-center dark:border-slate-700">
          <Newspaper className="h-6 w-6 text-slate-400" aria-hidden="true" />
          <h2 className="mt-3 text-base font-semibold text-slate-900 dark:text-white">No live headlines found</h2>
          <p className="mt-1 max-w-sm text-sm text-slate-500 dark:text-slate-400">
            Try widening the time window to 7 days, switching categories, or selecting Google News
            RSS.
          </p>
        </div>
      )}
    </div>
  );
}
