import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  ChevronUp,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Search,
  Trophy,
} from 'lucide-react';
import { ContractDocsView } from './components/ContractDocsView';
import { MarkdownWithCitations } from './components/MarkdownWithCitations';
import { PredictionCard } from './components/PredictionCard';
import { SearchTesterView } from './components/SearchTesterView';
import { SourceCards } from './components/SourceCards';
import type {
  ChatMessage,
  LeagueStandingsResponse,
  SearchServiceStatusResponse,
} from './types/chat';

type WorkspaceTab = 'chat' | 'tester' | 'contract';
type RailView = 'trace' | 'standings';

const STARTER_PROMPTS = [
  {
    title: 'General Web Research',
    prompt:
      'Compare TypeScript 5.8 vs Node.js native type stripping and summarize key release changes this year.',
    hint: 'Uses web_search with unbiased general citations',
  },
  {
    title: 'Full Match & Best Market Pick',
    prompt:
      'Analyze Arsenal vs Chelsea: compare Strong vs Weak mismatches across all 6 dimensions, scan 1X2/BTTS/Totals/Halves/Corners/Cards, and pick the #1 Best Evidence Market.',
    hint: 'Runs 3-channel stats, odds & injury search + mismatch engine',
  },
  {
    title: 'Global Fixtures & Scores',
    prompt: 'What Premier League, Champions League, and CAF Champions League fixtures are scheduled for today?',
    hint: 'Uses 2-minute live fixtures cache + fallback search',
  },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chat');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [chatMode, setChatMode] = useState<'auto' | 'general' | 'football'>('auto');
  const [provider, setProvider] = useState<string>('auto');
  const [deepSearchMode, setDeepSearchMode] = useState<'auto' | 'always' | 'fast'>('auto');
  const [bypassCache, setBypassCache] = useState(false);
  const [sending, setSending] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [railView, setRailView] = useState<RailView>('trace');
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [hoveredCitation, setHoveredCitation] = useState<number | null>(null);
  const [status, setStatus] = useState<SearchServiceStatusResponse | null>(null);
  const [standingsByMsgId, setStandingsByMsgId] = useState<Record<string, LeagueStandingsResponse>>({});
  const [standingsLoading, setStandingsLoading] = useState(false);
  const [standingsError, setStandingsError] = useState<string | null>(null);
  const [expandedReports, setExpandedReports] = useState<Record<string, boolean>>({});

  const threadEndRef = useRef<HTMLDivElement | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/search/status');
      if (res.ok) {
        const data = (await res.json()) as SearchServiceStatusResponse;
        setStatus(data);
      }
    } catch {
      // Non-blocking status check
    }
  }, []);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sending]);

  const inspectedMessage =
    messages.find((m) => m.id === selectedMessageId) ??
    [...messages].reverse().find((m) => m.role === 'model') ??
    null;

  const extractMatchContextParams = useCallback((msg: ChatMessage | null) => {
    if (!msg) return { league: '', homeTeam: '', awayTeam: '' };
    const comp = msg.matchContext?.competition;
    const toolMatchArgs = msg.toolTrace?.find((t) => t.tool === 'get_football_match_data')?.args;
    const argLeague = typeof toolMatchArgs?.league === 'string' ? toolMatchArgs.league.trim() : '';
    const league =
      comp && comp.toLowerCase() !== 'unspecified competition' ? comp : argLeague;
    const homeTeam =
      msg.matchContext?.homeTeam ||
      (typeof toolMatchArgs?.home_team === 'string' ? toolMatchArgs.home_team.trim() : '');
    const awayTeam =
      msg.matchContext?.awayTeam ||
      (typeof toolMatchArgs?.away_team === 'string' ? toolMatchArgs.away_team.trim() : '');
    return { league, homeTeam, awayTeam };
  }, []);

  const fetchStandingsForMessage = useCallback(
    async (msg: ChatMessage, forceRefresh = false) => {
      const { league, homeTeam, awayTeam } = extractMatchContextParams(msg);
      if (!league && !homeTeam && !awayTeam) {
        return;
      }
      if (!forceRefresh && standingsByMsgId[msg.id]) {
        return;
      }

      setStandingsLoading(true);
      setStandingsError(null);
      try {
        const res = await fetch('/api/football/standings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            league,
            homeTeam,
            awayTeam,
            bypassCache: forceRefresh,
          }),
        });
        const data = (await res.json()) as LeagueStandingsResponse & { error?: string };
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load league standings.');
        }
        setStandingsByMsgId((prev) => ({ ...prev, [msg.id]: data }));
        await refreshStatus();
      } catch (err) {
        setStandingsError(err instanceof Error ? err.message : 'Unable to load league standings.');
      } finally {
        setStandingsLoading(false);
      }
    },
    [extractMatchContextParams, refreshStatus, standingsByMsgId],
  );

  useEffect(() => {
    if (railView === 'standings' && inspectedMessage) {
      fetchStandingsForMessage(inspectedMessage);
    }
  }, [railView, inspectedMessage, fetchStandingsForMessage]);

  async function sendMessage(overrideText?: string) {
    const trimmed = (overrideText ?? input).trim();
    if (!trimmed || sending) return;

    setErrorBanner(null);
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: trimmed,
      createdAt: Date.now(),
    };

    const nextHistory = messages.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    setMessages((prev) => [...prev, userMsg]);
    if (!overrideText) setInput('');
    setSending(true);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmed,
          history: nextHistory,
          options: {
            mode: chatMode,
            provider: provider === 'auto' ? undefined : provider,
            deepAnalysis:
              deepSearchMode === 'always'
                ? true
                : deepSearchMode === 'fast'
                  ? false
                  : undefined,
            maxResults: 6,
            bypassCache,
          },
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Analysis request failed.');
      }

      const modelMsg: ChatMessage = {
        id: `model-${Date.now()}`,
        role: 'model',
        text: data.text || 'No analysis text was generated.',
        sources: Array.isArray(data.sources) ? data.sources : [],
        matchContext: data.matchContext || null,
        predictionCard: data.predictionCard || null,
        predictionJson: data.predictionJson || null,
        toolTrace: Array.isArray(data.toolTrace) ? data.toolTrace : [],
        meta: data.meta,
        createdAt: Date.now(),
      };

      setMessages((prev) => [...prev, modelMsg]);
      setSelectedMessageId(modelMsg.id);
      await refreshStatus();
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to send message.');
    } finally {
      setSending(false);
    }
  }

  function handleNewThread() {
    setMessages([]);
    setSelectedMessageId(null);
    setStandingsByMsgId({});
    setStandingsError(null);
    setExpandedReports({});
    setErrorBanner(null);
    setActiveTab('chat');
  }

  const configuredFallbacks =
    status?.providers.filter((p) => p.name !== 'duckduckgo' && p.configured).map((p) => p.name) ?? [];

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-20 flex items-center justify-between gap-8 border-b border-slate-200 bg-white px-6 py-3.5">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab('chat');
          }}
          className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          PitchIQ Intel
        </a>

        <nav className="flex items-center gap-6 text-sm font-medium" aria-label="Primary">
          <button
            type="button"
            onClick={() => setActiveTab('chat')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              activeTab === 'chat'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            Match Analyst
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('tester')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              activeTab === 'tester'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            Fixtures &amp; Search
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('contract')}
            className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
              activeTab === 'contract'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            Tools &amp; API
          </button>
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={handleNewThread}
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            New Analysis
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 flex flex-col">
        {activeTab === 'tester' && (
          <SearchTesterView status={status} onRefreshStatus={refreshStatus} />
        )}

        {activeTab === 'contract' && <ContractDocsView status={status} />}

        {activeTab === 'chat' && (
          <div className="flex flex-1 min-h-0">
            {/* Chat Column */}
            <div className="flex flex-1 flex-col min-w-0">
              {/* Sub-toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-white/80 px-6 py-2.5 text-xs text-slate-600">
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    aria-label="Assistant mode"
                    value={chatMode}
                    onChange={(e) => setChatMode(e.target.value as 'auto' | 'general' | 'football')}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none"
                  >
                    <option value="auto">Mode: Auto (General + Football)</option>
                    <option value="general">Mode: General Web Only</option>
                    <option value="football">Mode: Football Intel</option>
                  </select>

                  <select
                    aria-label="Search engine order"
                    value={provider}
                    onChange={(e) => setProvider(e.target.value)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none"
                  >
                    <option value="auto">Engine: Free DuckDuckGo First</option>
                    <option value="duckduckgo">DuckDuckGo</option>
                    <option value="searxng">SearXNG</option>
                    <option value="tavily">Prefer Tavily</option>
                    <option value="serper">Prefer Serper</option>
                    <option value="brave">Prefer Brave</option>
                  </select>

                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>

                  <span>
                    DuckDuckGo active
                    {configuredFallbacks.length > 0
                      ? ` + ${configuredFallbacks.join(', ')} fallback`
                      : ' (add Tavily/Serper/Brave/SearXNG in Secrets for extra fallback)'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <select
                    aria-label="Search depth mode"
                    value={deepSearchMode}
                    onChange={(e) =>
                      setDeepSearchMode(e.target.value as 'auto' | 'always' | 'fast')
                    }
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-600 focus:outline-none"
                  >
                    <option value="auto">Deep search: Auto when needed</option>
                    <option value="always">Deep search: Always on</option>
                    <option value="fast">Fast snippet search</option>
                  </select>

                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 select-none">
                    <input
                      type="checkbox"
                      checked={bypassCache}
                      onChange={(e) => setBypassCache(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Bypass cache
                  </label>

                  <button
                    type="button"
                    onClick={() => setInspectorOpen((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                  >
                    {inspectorOpen ? (
                      <>
                        <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
                        Hide Trace
                      </>
                    ) : (
                      <>
                        <PanelRightOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        Show Trace
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Scrollable Conversation Area */}
              <div className="flex-1 overflow-y-auto px-6 py-8">
                <div className="mx-auto w-full max-w-3xl space-y-6">
                  {messages.length === 0 ? (
                    <div className="py-10">
                      <h1 className="text-3xl font-semibold tracking-tight text-slate-900 text-balance">
                        Dual-mode web search &amp; football intelligence
                      </h1>
                      <p className="mt-2.5 max-w-2xl text-[15px] leading-relaxed text-slate-600">
                        Ask any general question (news, coding, finance, tutorials, comparisons) for
                        cited multi-engine web answers, or analyze football fixtures with 6-dimension
                        Strong vs. Weak mismatches and multi-market selection.
                      </p>

                      <div className="mt-8 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        {STARTER_PROMPTS.map((item) => (
                          <button
                            key={item.title}
                            type="button"
                            onClick={() => sendMessage(item.prompt)}
                            className="group flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 text-left transition-colors hover:border-slate-300 hover:bg-slate-50/70"
                          >
                            <div>
                              <span className="text-xs font-semibold text-blue-700">
                                {item.title}
                              </span>
                              <p className="mt-1.5 text-sm font-medium leading-snug text-slate-900">
                                {item.prompt}
                              </p>
                            </div>
                            <span className="mt-3 text-xs text-slate-500">{item.hint}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    messages.map((msg) => {
                      if (msg.role === 'user') {
                        return (
                          <div key={msg.id} className="flex justify-end">
                            <div className="max-w-xl rounded-2xl bg-slate-900 px-4 py-3 text-[15px] leading-relaxed text-white">
                              {msg.text}
                            </div>
                          </div>
                        );
                      }

                      const isSelected = inspectedMessage?.id === msg.id;

                      return (
                        <article
                          key={msg.id}
                          onClick={() => setSelectedMessageId(msg.id)}
                          className={`rounded-2xl border bg-white p-6 transition-colors ${
                            isSelected ? 'border-slate-300' : 'border-slate-200'
                          }`}
                        >
                          <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                            <span className="font-semibold text-slate-900">
                              {msg.predictionCard || msg.meta?.mode === 'football'
                                ? 'Football Analyst Report'
                                : 'Web Search Response'}
                            </span>
                            <span aria-hidden="true">·</span>
                            {msg.meta?.didSearch ? (
                              <span>
                                {msg.toolTrace?.length ?? 1} tool call
                                {(msg.toolTrace?.length ?? 1) === 1 ? '' : 's'} via{' '}
                                {msg.meta.provider} · {msg.meta.cached ? 'Cache Hit' : 'Live'} ·{' '}
                                {msg.meta.searchLatencyMs} ms
                              </span>
                            ) : (
                              <span>Direct response</span>
                            )}
                          </div>

                          {msg.predictionCard ? (
                            <div className="space-y-4">
                              <PredictionCard
                                card={msg.predictionCard}
                                allSources={msg.sources}
                                highlightedCitation={hoveredCitation}
                                onCitationHover={setHoveredCitation}
                              />

                              <div className="flex items-center justify-between pt-1">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setExpandedReports((prev) => ({
                                      ...prev,
                                      [msg.id]: !prev[msg.id],
                                    }));
                                  }}
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0"
                                >
                                  {expandedReports[msg.id] ? (
                                    <>
                                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                      Hide full report
                                    </>
                                  ) : (
                                    <>
                                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                      Read full report
                                    </>
                                  )}
                                </button>
                              </div>

                              {expandedReports[msg.id] && (
                                <div className="pt-3 border-t border-slate-200 space-y-4">
                                  <MarkdownWithCitations
                                    text={msg.text}
                                    sources={msg.sources}
                                    onCitationHover={setHoveredCitation}
                                  />
                                  {msg.sources && msg.sources.length > 0 && (
                                    <SourceCards
                                      sources={msg.sources}
                                      highlightedIndex={hoveredCitation}
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          ) : (
                            <>
                              <MarkdownWithCitations
                                text={msg.text}
                                sources={msg.sources}
                                onCitationHover={setHoveredCitation}
                              />

                              {msg.sources && msg.sources.length > 0 && (
                                <SourceCards
                                  sources={msg.sources}
                                  highlightedIndex={hoveredCitation}
                                />
                              )}
                            </>
                          )}
                        </article>
                      );
                    })
                  )}

                  {sending && (
                    <div className="rounded-2xl border border-slate-200 bg-white p-6">
                      <div className="flex items-center gap-2.5 text-sm font-medium text-slate-600">
                        <Search className="h-4 w-4 text-blue-600" aria-hidden="true" />
                        Checking fixtures, form, H2H, and team injury news across engines...
                      </div>
                    </div>
                  )}

                  {errorBanner && (
                    <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                      {errorBanner}
                    </div>
                  )}

                  <div ref={threadEndRef} />
                </div>
              </div>

              {/* Composer */}
              <div className="border-t border-slate-200 bg-white px-6 py-4">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    sendMessage();
                  }}
                  className="mx-auto flex w-full max-w-3xl items-end gap-3"
                >
                  <textarea
                    rows={1}
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        sendMessage();
                      }
                    }}
                    placeholder="Ask any question (news, coding, finance) or analyze a football match..."
                    className="max-h-36 min-h-[44px] flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:bg-white focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={sending || !input.trim()}
                    aria-label="Analyze match"
                    className="inline-flex h-[44px] items-center gap-1.5 rounded-xl bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    <ArrowUp className="h-4 w-4" aria-hidden="true" />
                    Analyze
                  </button>
                </form>
              </div>
            </div>

            {/* Right Intelligence Trace Rail */}
            {inspectorOpen && (
              <aside className="hidden w-96 shrink-0 border-l border-slate-200 bg-white lg:flex lg:flex-col">
                <div className="border-b border-slate-200 px-5 py-3.5 space-y-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">Intelligence Trace</h2>
                    <p className="text-xs text-slate-500">
                      Tool execution, match packet &amp; league standings
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1">
                    <button
                      type="button"
                      onClick={() => setRailView('trace')}
                      className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        railView === 'trace'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Trace
                    </button>
                    <button
                      type="button"
                      onClick={() => setRailView('standings')}
                      className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        railView === 'standings'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      League Standings
                    </button>
                  </div>
                </div>

                <div className="flex-1 overflow-y-auto p-5 space-y-5">
                  {!inspectedMessage ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center">
                      <Trophy className="mx-auto h-5 w-5 text-slate-400" aria-hidden="true" />
                      <p className="mt-2 text-xs leading-relaxed text-slate-500">
                        {railView === 'standings'
                          ? 'Analyze a football match first to load the top-10 standings for its league.'
                          : 'Run a match query to inspect structured fixture/form lookups, DuckDuckGo search fallback attempts, and tiered TTL cache metrics.'}
                      </p>
                    </div>
                  ) : railView === 'standings' ? (
                    (() => {
                      const { league, homeTeam, awayTeam } =
                        extractMatchContextParams(inspectedMessage);
                      const standingsData = standingsByMsgId[inspectedMessage.id];

                      if (!league && !homeTeam && !awayTeam) {
                        return (
                          <div className="rounded-xl border border-dashed border-slate-200 p-5 text-center">
                            <Trophy className="mx-auto h-5 w-5 text-slate-400" aria-hidden="true" />
                            <p className="mt-2 text-xs leading-relaxed text-slate-500">
                              No specific league or match teams were attached to this response. Ask
                              about a match or league to view top-10 standings.
                            </p>
                          </div>
                        );
                      }

                      if (standingsLoading && !standingsData) {
                        return (
                          <div className="space-y-3" aria-busy="true" aria-label="Loading standings">
                            <div className="flex items-center justify-between text-xs text-slate-500">
                              <span>Loading top-10 standings...</span>
                            </div>
                            <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                              {Array.from({ length: 10 }).map((_, idx) => (
                                <div
                                  key={idx}
                                  className="flex h-9 items-center justify-between px-3"
                                >
                                  <div className="h-3 w-36 rounded bg-slate-100" />
                                  <div className="h-3 w-14 rounded bg-slate-100" />
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div className="space-y-3.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="truncate text-xs font-semibold text-slate-900">
                                {standingsData?.league || league || `${homeTeam} League`}
                              </h3>
                              <p className="text-[11px] text-slate-500 tabular-nums">
                                {standingsData
                                  ? `${standingsData.source} · ${standingsData.cached ? 'Cache Hit (6h)' : 'Fresh'}`
                                  : 'Top 10 table'}
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => fetchStandingsForMessage(inspectedMessage, true)}
                              disabled={standingsLoading}
                              aria-label="Refresh league standings"
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${standingsLoading ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              Refresh
                            </button>
                          </div>

                          {standingsError && (
                            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
                              {standingsError}
                            </div>
                          )}

                          {standingsData?.rows && standingsData.rows.length > 0 ? (
                            <div className="overflow-hidden rounded-xl border border-slate-200">
                              <table className="w-full border-collapse text-xs">
                                <thead>
                                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
                                    <th className="py-2 pl-3 pr-1.5 text-left font-medium w-7">#</th>
                                    <th className="py-2 px-1.5 text-left font-medium">Team</th>
                                    <th className="py-2 px-1.5 text-right font-medium">P</th>
                                    <th className="py-2 px-1.5 text-right font-medium">GD</th>
                                    <th className="py-2 pl-1.5 pr-3 text-right font-medium">Pts</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100 tabular-nums">
                                  {standingsData.rows.map((row) => (
                                    <tr
                                      key={`${row.position}-${row.team}`}
                                      className={
                                        row.isAnalyzedTeam
                                          ? 'bg-blue-50/70 font-semibold text-slate-900'
                                          : 'text-slate-700 hover:bg-slate-50/70'
                                      }
                                    >
                                      <td className="py-2 pl-3 pr-1.5 font-mono text-[11px] text-slate-500">
                                        {row.position}
                                      </td>
                                      <td className="max-w-[140px] truncate py-2 px-1.5">
                                        {row.team}
                                      </td>
                                      <td className="py-2 px-1.5 text-right font-mono text-[11px] text-slate-600">
                                        {row.played ?? '—'}
                                      </td>
                                      <td className="py-2 px-1.5 text-right font-mono text-[11px] text-slate-600">
                                        {row.goalDifference === null
                                          ? '—'
                                          : row.goalDifference > 0
                                            ? `+${row.goalDifference}`
                                            : row.goalDifference}
                                      </td>
                                      <td className="py-2 pl-1.5 pr-3 text-right font-mono font-semibold text-slate-900">
                                        {row.points}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          ) : (
                            standingsData && (
                              <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-900">
                                {standingsData.limitations?.[0] ||
                                  'Top-10 standings could not be verified for this league.'}
                              </div>
                            )
                          )}
                        </div>
                      );
                    })()
                  ) : (
                    <>
                      {inspectedMessage.matchContext && (
                        <div className="rounded-xl border border-slate-200 p-3.5 space-y-2 text-xs">
                          <div className="font-semibold text-slate-900">
                            {inspectedMessage.matchContext.homeTeam} vs{' '}
                            {inspectedMessage.matchContext.awayTeam}
                          </div>
                          <div className="text-slate-500">
                            {inspectedMessage.matchContext.competition} ·{' '}
                            {inspectedMessage.matchContext.structuredProvider || 'Web search intel'}
                          </div>
                          {inspectedMessage.matchContext.standings && (
                            <div className="pt-1 border-t border-slate-100 text-slate-700 tabular-nums">
                              Standings: #{inspectedMessage.matchContext.standings.home?.position ?? '?'} (
                              {inspectedMessage.matchContext.standings.home?.points ?? '?'} pts) vs #
                              {inspectedMessage.matchContext.standings.away?.position ?? '?'} (
                              {inspectedMessage.matchContext.standings.away?.points ?? '?'} pts)
                            </div>
                          )}
                        </div>
                      )}

                      {inspectedMessage.toolTrace && inspectedMessage.toolTrace.length > 0 && (
                        <div className="space-y-2.5">
                          <span className="block text-xs font-semibold text-slate-700">
                            Executed Tools ({inspectedMessage.toolTrace.length})
                          </span>
                          {inspectedMessage.toolTrace.map((trace, tIdx) => (
                            <div
                              key={tIdx}
                              className="rounded-xl border border-slate-200 p-3 text-xs space-y-1.5 tabular-nums"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-mono font-semibold text-slate-900">
                                  {trace.tool}
                                </span>
                                <span className="text-slate-500">
                                  {trace.cached ? 'Cache Hit' : `${trace.latencyMs} ms`}
                                </span>
                              </div>
                              <div className="text-slate-600">
                                Engine: <strong className="capitalize">{trace.provider}</strong> ·{' '}
                                {trace.sourceCount} sources
                                {trace.footballEnriched ? ' · Football domains targeted' : ''}
                                {trace.deepSearchUsed ? ' · Deep search' : ''}
                                {trace.verifiedArticleCount
                                  ? ` · ${trace.verifiedArticleCount} full articles verified`
                                  : ''}
                              </div>
                              {trace.deepSearchReason && (
                                <div className="text-[11px] text-slate-500">
                                  {trace.deepSearchReason}
                                </div>
                              )}
                              {trace.attempts && trace.attempts.length > 0 && (
                                <div className="pt-1 border-t border-slate-100 space-y-0.5 text-[11px] text-slate-500">
                                  {trace.attempts.map((a, aIdx) => (
                                    <div key={aIdx} className="flex justify-between">
                                      <span className="capitalize">{a.provider}</span>
                                      <span>
                                        {a.ok ? `${a.resultCount} hits (${a.latencyMs}ms)` : a.error}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {inspectedMessage.predictionJson && (
                        <div>
                          <span className="block text-xs font-semibold text-slate-700 mb-1.5">
                            Structured Prediction JSON
                          </span>
                          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] leading-relaxed text-slate-100">
                            {JSON.stringify(inspectedMessage.predictionJson, null, 2)}
                          </pre>
                        </div>
                      )}

                      {inspectedMessage.meta?.llmContext && (
                        <div>
                          <span className="block text-xs font-semibold text-slate-700 mb-1.5">
                            Injected LLM Context
                          </span>
                          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-950 p-3.5 font-mono text-[11px] leading-relaxed text-slate-100">
                            {inspectedMessage.meta.llmContext}
                          </pre>
                        </div>
                      )}
                    </>
                  )}

                  {status && (
                    <div className="pt-4 border-t border-slate-200 space-y-2 text-xs text-slate-500 tabular-nums">
                      <div className="flex items-center justify-between">
                        <span>Live fixtures cache (2m)</span>
                        <span className="font-mono text-slate-900">
                          {status.footballFeeds.caches.fixturesLive.activeEntries}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span>News &amp; search cache (30m)</span>
                        <span className="font-mono text-slate-900">
                          {status.cache.activeEntries}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span>Standings &amp; H2H cache (6h)</span>
                        <span className="font-mono text-slate-900">
                          {status.footballFeeds.caches.standingsH2H.activeEntries}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </aside>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
