import { useState } from 'react';
import { RefreshCw, Search, Trash2, Trophy } from 'lucide-react';
import type {
  DirectSearchResponse,
  FixturesResponse,
  MatchPredictionContextData,
  SearchServiceStatusResponse,
} from '../types/chat';
import { SourceCards } from './SourceCards';

interface SearchTesterViewProps {
  status: SearchServiceStatusResponse | null;
  onRefreshStatus: () => Promise<void>;
}

const SAMPLE_QUERIES = [
  'React 19 vs Vue 3 server components performance',
  'NVIDIA Q4 earnings financial outlook',
  'Arsenal vs Chelsea injury news predicted lineup',
];

export function SearchTesterView({ status, onRefreshStatus }: SearchTesterViewProps) {
  const [testerMode, setTesterMode] = useState<'search' | 'football'>('football');

  // Search tester state
  const [query, setQuery] = useState('React 19 vs Vue 3 server components performance');
  const [searchMode, setSearchMode] = useState<'auto' | 'general' | 'football'>('auto');
  const [topic, setTopic] = useState<'general' | 'news' | 'finance'>('general');
  const [timeRange, setTimeRange] = useState<string>('');
  const [provider, setProvider] = useState<string>('auto');
  const [deepSearchMode, setDeepSearchMode] = useState<'auto' | 'always' | 'fast'>('auto');
  const [focus, setFocus] = useState('general');
  const [bypassCache, setBypassCache] = useState(false);
  const [outputTab, setOutputTab] = useState<'sources' | 'context'>('sources');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchResult, setSearchResult] = useState<DirectSearchResponse | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Football feed tester state
  const [feedAction, setFeedAction] = useState<'match' | 'fixtures'>('match');
  const [homeTeam, setHomeTeam] = useState('Arsenal');
  const [awayTeam, setAwayTeam] = useState('Chelsea');
  const [league, setLeague] = useState('Premier League');
  const [date, setDate] = useState('');
  const [feedLoading, setFeedLoading] = useState(false);
  const [fixturesResult, setFixturesResult] = useState<FixturesResponse | null>(null);
  const [matchResult, setMatchResult] = useState<MatchPredictionContextData | null>(null);
  const [feedError, setFeedError] = useState<string | null>(null);

  const [clearing, setClearing] = useState(false);

  async function handleRunSearch(customQuery?: string) {
    const activeQuery = (customQuery ?? query).trim();
    if (!activeQuery || searchLoading) return;

    setSearchLoading(true);
    setSearchError(null);

    try {
      const res = await fetch('/api/search/direct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: activeQuery,
          mode: searchMode,
          topic,
          timeRange: timeRange || null,
          provider,
          deepAnalysis:
            deepSearchMode === 'always'
              ? true
              : deepSearchMode === 'fast'
                ? false
                : undefined,
          focus: searchMode === 'general' ? 'general' : focus,
          maxResults: 5,
          bypassCache,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Search request failed.');
      setSearchResult(data as DirectSearchResponse);
      await onRefreshStatus();
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Unable to execute search.');
    } finally {
      setSearchLoading(false);
    }
  }

  async function handleRunFootballFeed() {
    if (feedLoading) return;
    setFeedLoading(true);
    setFeedError(null);

    try {
      if (feedAction === 'match') {
        const res = await fetch('/api/football/match-context', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            homeTeam,
            awayTeam,
            competition: league,
            date,
            bypassCache,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to fetch match context.');
        setMatchResult(data as MatchPredictionContextData);
      } else {
        const res = await fetch('/api/football/fixtures', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: date || undefined,
            league: league || undefined,
            team: homeTeam || undefined,
            bypassCache,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to fetch fixtures.');
        setFixturesResult(data as FixturesResponse);
      }
      await onRefreshStatus();
    } catch (err) {
      setFeedError(err instanceof Error ? err.message : 'Football feed request failed.');
    } finally {
      setFeedLoading(false);
    }
  }

  async function handleClearCache() {
    setClearing(true);
    try {
      await fetch('/api/search/cache/clear', { method: 'POST' });
      await onRefreshStatus();
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between pb-6 border-b border-slate-200">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 text-balance">
            Fixtures & Multi-Engine Search Tester
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600">
            Verify structured football feeds (2m live scores / 6h standings & H2H), DuckDuckGo
            free primary search, and Tavily/Serper/Brave fallback rotation.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 tabular-nums">
          <span>
            Live cache (2m):{' '}
            <strong className="font-semibold text-slate-900">
              {status?.footballFeeds.caches.fixturesLive.activeEntries ?? 0}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            News cache (30m):{' '}
            <strong className="font-semibold text-slate-900">
              {status?.cache.activeEntries ?? 0}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Standings/H2H (6h):{' '}
            <strong className="font-semibold text-slate-900">
              {status?.footballFeeds.caches.standingsH2H.activeEntries ?? 0}
            </strong>
          </span>
          <button
            type="button"
            onClick={handleClearCache}
            disabled={clearing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            {clearing ? 'Clearing...' : 'Clear Caches'}
          </button>
        </div>
      </div>

      {/* Mode Switcher */}
      <div className="mt-6 inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1">
        <button
          type="button"
          onClick={() => setTesterMode('football')}
          className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            testerMode === 'football'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Structured Football Feed
        </button>
        <button
          type="button"
          onClick={() => setTesterMode('search')}
          className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            testerMode === 'search'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Multi-Engine Search Fallback
        </button>
      </div>

      {testerMode === 'football' ? (
        <div className="mt-6 grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleRunFootballFeed();
              }}
              className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
            >
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => setFeedAction('match')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    feedAction === 'match'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Pre-Match Packet
                </button>
                <button
                  type="button"
                  onClick={() => setFeedAction('fixtures')}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    feedAction === 'fixtures'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Fixtures & Live Scores
                </button>
              </div>

              {feedAction === 'match' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="home-team-input"
                      className="block text-xs font-semibold text-slate-700 mb-1"
                    >
                      Home Team
                    </label>
                    <input
                      id="home-team-input"
                      type="text"
                      value={homeTeam}
                      onChange={(e) => setHomeTeam(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="away-team-input"
                      className="block text-xs font-semibold text-slate-700 mb-1"
                    >
                      Away Team
                    </label>
                    <input
                      id="away-team-input"
                      type="text"
                      value={awayTeam}
                      onChange={(e) => setAwayTeam(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <label
                    htmlFor="team-filter-input"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Team Filter (optional)
                  </label>
                  <input
                    id="team-filter-input"
                    type="text"
                    value={homeTeam}
                    onChange={(e) => setHomeTeam(e.target.value)}
                    placeholder="e.g. Arsenal, Flamengo, Al Ahly"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="league-input"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Competition / League
                  </label>
                  <input
                    id="league-input"
                    type="text"
                    value={league}
                    onChange={(e) => setLeague(e.target.value)}
                    placeholder="Premier League, CAF, K League"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="date-input"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Date or &quot;live&quot;
                  </label>
                  <input
                    id="date-input"
                    type="text"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    placeholder="YYYY-MM-DD or live"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 select-none">
                <input
                  type="checkbox"
                  checked={bypassCache}
                  onChange={(e) => setBypassCache(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                Bypass TTL cache
              </label>

              <button
                type="submit"
                disabled={feedLoading}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
              >
                {feedLoading ? (
                  <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Trophy className="h-4 w-4" aria-hidden="true" />
                )}
                {feedLoading
                  ? 'Fetching Intelligence...'
                  : feedAction === 'match'
                    ? 'Fetch Pre-Match Intelligence'
                    : 'Fetch Fixtures & Live Scores'}
              </button>
            </form>
          </div>

          <div className="lg:col-span-7">
            {feedError && (
              <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                {feedError}
              </div>
            )}

            {feedAction === 'match' && matchResult ? (
              <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 tabular-nums">
                  <span className="font-semibold text-slate-900">
                    {matchResult.homeTeam} vs {matchResult.awayTeam}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{matchResult.competition}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {matchResult.structuredProvider || 'Web search fallback'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{matchResult.cached ? 'Cache Hit' : 'Fresh Lookup'}</span>
                </div>

                {matchResult.limitations && matchResult.limitations.length > 0 && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-900">
                    {matchResult.limitations.join(' ')}
                  </p>
                )}

                <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                  {matchResult.llmContext}
                </pre>

                <SourceCards sources={matchResult.sources} />
              </div>
            ) : feedAction === 'fixtures' && fixturesResult ? (
              <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 tabular-nums">
                  <span className="font-semibold text-slate-900">{fixturesResult.source}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fixturesResult.date}</span>
                  <span aria-hidden="true">·</span>
                  <span>{fixturesResult.cached ? 'Cache Hit (2m TTL)' : 'Fresh Lookup'}</span>
                </div>

                {fixturesResult.fixtures.length > 0 && (
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 text-xs tabular-nums">
                    {fixturesResult.fixtures.map((f, idx) => (
                      <div key={idx} className="flex items-center justify-between px-3.5 py-2.5">
                        <div>
                          <div className="font-semibold text-slate-900">
                            {f.homeTeam} vs {f.awayTeam}
                          </div>
                          <div className="text-slate-500">
                            {f.competition} · {f.utcDate}
                          </div>
                        </div>
                        <div className="font-mono font-semibold text-slate-900">
                          {f.score || f.status}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                  {fixturesResult.llmContext}
                </pre>

                <SourceCards sources={fixturesResult.sources} />
              </div>
            ) : (
              <div className="flex min-h-[340px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
                <Trophy className="h-6 w-6 text-slate-400" aria-hidden="true" />
                <h2 className="mt-3 text-base font-semibold text-slate-900">
                  Structured football intelligence ready
                </h2>
                <p className="mt-1 max-w-sm text-sm text-slate-500">
                  Fetch pre-match form, H2H, standings, and injury news — automatically falling back
                  to DuckDuckGo &amp; free search engines if football API keys are unset.
                </p>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-6 grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5 space-y-5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleRunSearch();
              }}
              className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
            >
              <div>
                <label
                  htmlFor="direct-search-query"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Search Query
                </label>
                <input
                  id="direct-search-query"
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="search-mode-select"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Router Mode
                  </label>
                  <select
                    id="search-mode-select"
                    value={searchMode}
                    onChange={(e) => setSearchMode(e.target.value as 'auto' | 'general' | 'football')}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="auto">Auto-Detect</option>
                    <option value="general">General Web</option>
                    <option value="football">Football Intel</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="provider-select"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Engine Order
                  </label>
                  <select
                    id="provider-select"
                    value={provider}
                    onChange={(e) => setProvider(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="auto">Auto (DuckDuckGo first)</option>
                    <option value="duckduckgo">DuckDuckGo (Free)</option>
                    <option value="searxng">SearXNG (Self-Hosted)</option>
                    <option value="tavily">Tavily</option>
                    <option value="serper">Serper.dev</option>
                    <option value="brave">Brave Search</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="topic-select"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Topic
                  </label>
                  <select
                    id="topic-select"
                    value={topic}
                    onChange={(e) => setTopic(e.target.value as 'general' | 'news' | 'finance')}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="general">General</option>
                    <option value="news">News</option>
                    <option value="finance">Finance</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="time-range-select"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Time Range
                  </label>
                  <select
                    id="time-range-select"
                    value={timeRange}
                    onChange={(e) => setTimeRange(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="">Any time</option>
                    <option value="day">Past day</option>
                    <option value="week">Past week</option>
                    <option value="month">Past month</option>
                    <option value="year">Past year</option>
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="focus-select"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Football Focus (when Football mode active)
                </label>
                <select
                  id="focus-select"
                  value={focus}
                  onChange={(e) => setFocus(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                >
                  <option value="general">Auto / General</option>
                  <option value="stats">Stats, xG, Corners &amp; Cards</option>
                  <option value="odds_markets">Market Lines &amp; Odds</option>
                  <option value="injuries">Injuries &amp; Suspensions</option>
                  <option value="lineups">Predicted Lineups</option>
                  <option value="live_scores">Live Scores</option>
                </select>
              </div>

              <div className="space-y-3">
                <div>
                  <label
                    htmlFor="deep-mode-select"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Deep Search Mode
                  </label>
                  <select
                    id="deep-mode-select"
                    value={deepSearchMode}
                    onChange={(e) =>
                      setDeepSearchMode(e.target.value as 'auto' | 'always' | 'fast')
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="auto">Auto when needed (corroborates &amp; verifies articles)</option>
                    <option value="always">Always Deep Search (every query)</option>
                    <option value="fast">Fast Snippet Only (DuckDuckGo first)</option>
                  </select>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 select-none">
                  <input
                    type="checkbox"
                    checked={bypassCache}
                    onChange={(e) => setBypassCache(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  Bypass TTL cache
                </label>
              </div>

              <button
                type="submit"
                disabled={searchLoading || !query.trim()}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
              >
                {searchLoading ? (
                  <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="h-4 w-4" aria-hidden="true" />
                )}
                {searchLoading ? 'Searching Engines...' : 'Run Multi-Engine Search'}
              </button>
            </form>

            <div className="space-y-2">
              <span className="block text-xs font-medium text-slate-500">
                Sample football intel queries
              </span>
              <div className="flex flex-col gap-1.5">
                {SAMPLE_QUERIES.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => {
                      setQuery(sample);
                      handleRunSearch(sample);
                    }}
                    className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-left text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50"
                  >
                    <span className="truncate">{sample}</span>
                    <span className="ml-2 shrink-0 text-slate-400">Run</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="lg:col-span-7">
            {searchError && (
              <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                {searchError}
              </div>
            )}

            {!searchResult ? (
              <div className="flex min-h-[340px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
                <Search className="h-6 w-6 text-slate-400" aria-hidden="true" />
                <h2 className="mt-3 text-base font-semibold text-slate-900">
                  Test DuckDuckGo &amp; fallback search engines
                </h2>
                <p className="mt-1 max-w-sm text-sm text-slate-500">
                  Run a query to inspect football domain enrichment (SofaScore, FBref, WhoScored,
                  Flashscore) and fallback engine telemetry.
                </p>
              </div>
            ) : (
              <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-3.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 tabular-nums">
                    <span className="font-semibold capitalize text-slate-900">
                      {searchResult.provider}
                    </span>
                    {searchResult.mode && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="capitalize">{searchResult.mode} mode</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{searchResult.cached ? 'Cache Hit' : 'Cache Miss'}</span>
                    <span aria-hidden="true">·</span>
                    <span>{searchResult.latencyMs} ms</span>
                    {searchResult.footballEnriched && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Football Domains Enriched</span>
                      </>
                    )}
                    {searchResult.deepSearchUsed && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          Deep Search
                          {searchResult.verifiedArticleCount
                            ? ` (${searchResult.verifiedArticleCount} verified)`
                            : ''}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-1">
                    <button
                      type="button"
                      onClick={() => setOutputTab('sources')}
                      className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        outputTab === 'sources'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Sources ({searchResult.sources.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutputTab('context')}
                      className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        outputTab === 'context'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      llmContext
                    </button>
                  </div>
                </div>

                <div className="p-5">
                  {outputTab === 'context' ? (
                    <pre className="max-h-[440px] overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-100">
                      {searchResult.llmContext}
                    </pre>
                  ) : (
                    <SourceCards sources={searchResult.sources} />
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
