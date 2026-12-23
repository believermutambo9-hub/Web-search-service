import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, Radio, RefreshCw, Search, ShieldAlert, ShieldCheck, Square, TrendingUp } from 'lucide-react';
import { ApexStreamClient, type StreamFrame } from '../lib/streamClient';
import type {
  DynamicEdgeBaselineMetric,
  DynamicEdgeEvaluationResponse,
  FixtureTeamsPropsResponse,
  TeamPropMarketEntry,
} from '../types/chat';
import { TeamCrest } from './TeamCrest';

interface TeamsPropsDrawerProps {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  homeCrestUrl?: string | null;
  awayCrestUrl?: string | null;
  onSelectMarketKey?: (marketKey: string, marketName: string) => void;
}

type ScopeFilter = 'all' | 'ft' | 'h1' | 'home' | 'away' | 'assists';

const FILTER_OPTIONS: Array<{ id: ScopeFilter; label: string }> = [
  { id: 'all', label: 'All (27)' },
  { id: 'ft', label: 'Full-Time' },
  { id: 'h1', label: '1st Half' },
  { id: 'home', label: 'Home' },
  { id: 'away', label: 'Away' },
  { id: 'assists', label: 'Assists' },
];

function formatOdds(odds: number | null): string {
  if (typeof odds !== 'number' || !Number.isFinite(odds) || odds <= 1) return '—';
  return odds.toFixed(2);
}

function formatLineLabel(entry: TeamPropMarketEntry, lineValue: number | null): string {
  if (entry.line_type === 'ASSIST_COUNT') {
    return lineValue === null ? 'Feed pending' : `${lineValue}`;
  }
  return lineValue === null ? '—' : lineValue.toFixed(1);
}

function getSideTag(side: TeamPropMarketEntry['side']): string {
  if (side === '1ST_HALF_HOME') return '1H Home';
  if (side === '1ST_HALF_AWAY') return '1H Away';
  if (side === 'HOME') return 'Home';
  if (side === 'AWAY') return 'Away';
  return 'Team';
}

function formatRate(metric?: DynamicEdgeBaselineMetric): string {
  if (!metric || !metric.available || metric.rate === null) return '—';
  return metric.rate.toFixed(1);
}

function formatRaw(val?: number | null): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return val.toFixed(1);
}

export function TeamsPropsDrawer({
  fixtureId,
  homeTeam,
  awayTeam,
  homeCrestUrl,
  awayCrestUrl,
  onSelectMarketKey,
}: TeamsPropsDrawerProps) {
  const [data, setData] = useState<FixtureTeamsPropsResponse | null>(null);
  const [edgeData, setEdgeData] = useState<DynamicEdgeEvaluationResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [query, setQuery] = useState<string>('');
  const [streamFrames, setStreamFrames] = useState<StreamFrame[]>([]);
  const [streaming, setStreaming] = useState<boolean>(false);
  const streamClientRef = useRef<ApexStreamClient | null>(null);

  const stopStream = useCallback(() => {
    streamClientRef.current?.abort('Stopped by user.');
    setStreaming(false);
  }, []);

  const startLiveEdgeStream = useCallback(async () => {
    stopStream();
    const client = new ApexStreamClient();
    streamClientRef.current = client;
    setStreamFrames([]);
    setStreaming(true);

    const params = new URLSearchParams();
    if (homeTeam) params.set('homeTeam', homeTeam);
    if (awayTeam) params.set('awayTeam', awayTeam);
    const qs = params.toString();
    const url = `/api/fixtures/${encodeURIComponent(fixtureId)}/edge-stream${qs ? `?${qs}` : ''}`;

    try {
      for await (const frame of client.stream({ url, method: 'GET', maxRetries: 2 })) {
        setStreamFrames((prev) => [...prev.slice(-19), frame]);
      }
    } finally {
      if (streamClientRef.current === client) {
        streamClientRef.current = null;
        setStreaming(false);
      }
    }
  }, [fixtureId, homeTeam, awayTeam, stopStream]);

  useEffect(() => {
    return () => {
      streamClientRef.current?.abort('Drawer unmounted.');
    };
  }, []);

  const loadMarkets = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const marketParams = new URLSearchParams({ group: 'TEAMS_PROPS' });
      const edgeParams = new URLSearchParams();
      if (homeTeam) {
        marketParams.set('homeTeam', homeTeam);
        edgeParams.set('homeTeam', homeTeam);
      }
      if (awayTeam) {
        marketParams.set('awayTeam', awayTeam);
        edgeParams.set('awayTeam', awayTeam);
      }
      const edgeQuery = edgeParams.toString();
      const [marketsRes, edgeRes] = await Promise.all([
        fetch(`/api/fixtures/${encodeURIComponent(fixtureId)}/markets?${marketParams.toString()}`),
        fetch(
          `/api/fixtures/${encodeURIComponent(fixtureId)}/edge-evaluation${edgeQuery ? `?${edgeQuery}` : ''}`,
        ).catch(() => null),
      ]);

      const payload = (await marketsRes.json()) as FixtureTeamsPropsResponse;
      if (!marketsRes.ok || !payload.ok) {
        setError(payload.error || 'Unable to load Teams Props markets for this fixture.');
        setData(null);
      } else {
        setData(payload);
      }

      if (edgeRes && edgeRes.ok) {
        const edgePayload = (await edgeRes.json()) as DynamicEdgeEvaluationResponse;
        setEdgeData(edgePayload.ok ? edgePayload : null);
      } else {
        setEdgeData(null);
      }
    } catch {
      setError('Network error while loading Teams Props markets.');
      setData(null);
      setEdgeData(null);
    } finally {
      setLoading(false);
    }
  }, [fixtureId, homeTeam, awayTeam]);

  useEffect(() => {
    void loadMarkets();
  }, [loadMarkets]);

  const filteredMarkets = useMemo(() => {
    const list = data?.markets ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((m) => {
      if (scope === 'ft' && m.half_scope !== 'FT') return false;
      if (scope === 'h1' && m.half_scope !== '1H') return false;
      if (scope === 'home' && m.side !== 'HOME' && m.side !== '1ST_HALF_HOME') return false;
      if (scope === 'away' && m.side !== 'AWAY' && m.side !== '1ST_HALF_AWAY') return false;
      if (scope === 'assists' && m.line_type !== 'ASSIST_COUNT') return false;
      if (q) {
        const hay = `${m.market_key} ${m.name} ${m.metric} ${m.provenance}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    });
  }, [data, scope, query]);

  const resolvedHomeCrest = data?.crest_url?.home || homeCrestUrl || null;
  const resolvedAwayCrest = data?.crest_url?.away || awayCrestUrl || null;

  return (
    <div className="px-4 py-4 space-y-4 sm:px-5" aria-label="Teams Props Market Tab">
      {/* Header row with real crests + provenance summary */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div className="flex items-center gap-2.5 min-w-0">
          <TeamCrest src={resolvedHomeCrest} teamName={homeTeam} size="sm" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-white">
              <span className="truncate">{homeTeam}</span>
              <span className="text-slate-400 font-normal">vs</span>
              <span className="truncate">{awayTeam}</span>
            </div>
            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              {data ? (
                <>
                  TEAMS_PROPS · {data.summary.totalMarkets} markets · {data.summary.openMarkets} open ·{' '}
                  {data.summary.lockedMarkets} locked · {data.dataStatus}
                </>
              ) : (
                'TEAMS_PROPS · 27 canonical markets'
              )}
            </div>
          </div>
          <TeamCrest src={resolvedAwayCrest} teamName={awayTeam} size="sm" />
        </div>

        <button
          type="button"
          onClick={() => void loadMarkets()}
          disabled={loading}
          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      {/* Dynamic Edge-Weighting Verdict Banner */}
      {edgeData && (
        <section
          aria-label="Dynamic Edge-Weighting Verdict"
          className={`rounded-xl border px-3.5 py-3 space-y-2.5 ${
            edgeData.decision === 'PUBLISH' && edgeData.selected_edge
              ? 'border-emerald-300 bg-emerald-50/75 text-emerald-950 dark:border-emerald-700/70 dark:bg-emerald-950/35 dark:text-emerald-100'
              : 'border-amber-300/90 bg-amber-50/70 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-100'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              {edgeData.decision === 'PUBLISH' && edgeData.selected_edge ? (
                <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
              ) : (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              )}
              <div className="min-w-0">
                <div className="text-[10px] font-semibold uppercase tracking-wide opacity-75">
                  Dynamic Edge-Weighting Engine · Gate ≥ {(edgeData.threshold_pct ?? 4).toFixed(1)}%
                </div>
                <div className="mt-0.5 font-mono text-[11px] font-bold break-words">
                  {edgeData.verdict}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {edgeData.audit && (
                <span className="font-mono text-[10px] opacity-75 tabular-nums">
                  {edgeData.calculations_executed === false
                    ? 'AUTO PASS · 0 calcs run'
                    : `${edgeData.audit.total_evaluated_lines} lines checked`}
                </span>
              )}
              <button
                type="button"
                onClick={() => (streaming ? stopStream() : void startLiveEdgeStream())}
                className="inline-flex items-center gap-1 rounded border border-current/25 bg-white/70 px-2 py-0.5 font-mono text-[10px] font-semibold transition-colors hover:bg-white dark:bg-slate-900/70 dark:hover:bg-slate-900"
              >
                {streaming ? (
                  <>
                    <Square className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                    <span>Stop</span>
                  </>
                ) : (
                  <>
                    <Radio className="h-2.5 w-2.5" aria-hidden="true" />
                    <span>Stream</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {streamFrames.length > 0 && (
            <div
              aria-label="Live SSE Evaluation Frames"
              className="rounded-lg border border-slate-900/10 bg-white/75 p-2 font-mono text-[10px] space-y-1 max-h-40 overflow-y-auto dark:border-white/10 dark:bg-slate-900/70"
            >
              {streamFrames.map((frame, i) => (
                <div key={`${frame.stage}-${frame.timestamp}-${i}`} className="flex items-start justify-between gap-2">
                  <span className="shrink-0 font-bold uppercase opacity-70">{frame.stage}</span>
                  <span className="min-w-0 flex-1 break-words text-right opacity-90">
                    {frame.stage === 'processing' && `${frame.step}: ${frame.message}`}
                    {frame.stage === 'baseline_comparison' &&
                      `${frame.metric} · base ${frame.baselineValue}${frame.unit || ''} vs imp ${frame.currentValue}${frame.unit || ''} (Δ ${frame.delta >= 0 ? '+' : ''}${frame.delta}${frame.unit || ''})`}
                    {frame.stage === 'edge_calculation' &&
                      `${frame.label} · edge ${frame.edgeValue >= 0 ? '+' : ''}${frame.edgeValue}% / gate ${frame.threshold}%`}
                    {frame.stage === 'verdict' && `${frame.verdict} — ${frame.rationale}`}
                  </span>
                </div>
              ))}
            </div>
          )}

          {edgeData.calculations_executed === false && edgeData.validation?.missing_essentials?.length ? (
            <div className="font-mono text-[10px] opacity-80">
              Validation gate halted calculations · Missing:{' '}
              {edgeData.validation.missing_essentials.join(', ')}
            </div>
          ) : null}

          {edgeData.decision === 'PUBLISH' && edgeData.selected_edge && (
            <div className="grid grid-cols-2 gap-2 rounded-lg border border-emerald-200/80 bg-white/80 p-2.5 text-[11px] font-mono tabular-nums dark:border-emerald-800/60 dark:bg-slate-900/70 sm:grid-cols-5">
              <div>
                <div className="font-sans text-[10px] text-slate-500 dark:text-slate-400">Baseline Rate</div>
                <div className="font-bold text-slate-900 dark:text-white">
                  {edgeData.selected_edge.baseline_rate.toFixed(2)} ({edgeData.selected_edge.sample_count}g)
                </div>
              </div>
              <div>
                <div className="font-sans text-[10px] text-slate-500 dark:text-slate-400">Model Prob</div>
                <div className="font-bold text-slate-900 dark:text-white">
                  {edgeData.selected_edge.baseline_prob_pct.toFixed(1)}%
                </div>
              </div>
              <div>
                <div className="font-sans text-[10px] text-slate-500 dark:text-slate-400">Market Implied</div>
                <div className="font-bold text-slate-900 dark:text-white">
                  {edgeData.selected_edge.implied_prob_pct.toFixed(1)}%
                </div>
              </div>
              <div>
                <div className="font-sans text-[10px] text-slate-500 dark:text-slate-400">Variance Edge</div>
                <div className="font-bold text-emerald-700 dark:text-emerald-400">
                  +{edgeData.selected_edge.variance_pct.toFixed(2)}%
                </div>
              </div>
              <div>
                <div className="font-sans text-[10px] text-slate-500 dark:text-slate-400">Odds / Source</div>
                <div className="font-bold text-slate-900 dark:text-white truncate" title={edgeData.selected_edge.provider_source}>
                  {edgeData.selected_edge.bookmaker_odds.toFixed(2)} · {edgeData.selected_edge.provider_source}
                </div>
              </div>
            </div>
          )}

          {(edgeData.baselines || edgeData.stage1_snapshot) && (
            <div className="grid grid-cols-2 gap-1.5 pt-1 text-[10px] font-mono tabular-nums sm:grid-cols-4">
              <div className="rounded border border-slate-900/10 bg-white/60 px-2 py-1 dark:border-white/10 dark:bg-slate-900/50">
                <div className="font-sans text-[9px] opacity-70">Goals (H / A)</div>
                <div className="font-semibold">
                  {edgeData.baselines
                    ? `${formatRate(edgeData.baselines.home.goals)} / ${formatRate(edgeData.baselines.away.goals)}`
                    : `${formatRaw(edgeData.stage1_snapshot?.home.goals)} / ${formatRaw(edgeData.stage1_snapshot?.away.goals)}`}
                </div>
              </div>
              <div className="rounded border border-slate-900/10 bg-white/60 px-2 py-1 dark:border-white/10 dark:bg-slate-900/50">
                <div className="font-sans text-[9px] opacity-70">Shots · SOT (H / A)</div>
                <div className="font-semibold">
                  {edgeData.baselines
                    ? `${formatRate(edgeData.baselines.home.shots)}·${formatRate(edgeData.baselines.home.shots_on_target)} / ${formatRate(edgeData.baselines.away.shots)}·${formatRate(edgeData.baselines.away.shots_on_target)}`
                    : `${formatRaw(edgeData.stage1_snapshot?.home.shots)}·${formatRaw(edgeData.stage1_snapshot?.home.shots_on_target)} / ${formatRaw(edgeData.stage1_snapshot?.away.shots)}·${formatRaw(edgeData.stage1_snapshot?.away.shots_on_target)}`}
                </div>
              </div>
              <div className="rounded border border-slate-900/10 bg-white/60 px-2 py-1 dark:border-white/10 dark:bg-slate-900/50">
                <div className="font-sans text-[9px] opacity-70">Corners · Offsides</div>
                <div className="font-semibold">
                  {edgeData.baselines
                    ? `${formatRate(edgeData.baselines.home.corners)}·${formatRate(edgeData.baselines.home.offsides)} / ${formatRate(edgeData.baselines.away.corners)}·${formatRate(edgeData.baselines.away.offsides)}`
                    : `${formatRaw(edgeData.stage1_snapshot?.home.corners)}·${formatRaw(edgeData.stage1_snapshot?.home.offsides)} / ${formatRaw(edgeData.stage1_snapshot?.away.corners)}·${formatRaw(edgeData.stage1_snapshot?.away.offsides)}`}
                </div>
              </div>
              <div className="rounded border border-slate-900/10 bg-white/60 px-2 py-1 dark:border-white/10 dark:bg-slate-900/50">
                <div className="font-sans text-[9px] opacity-70">Fouls · Tackles</div>
                <div className="font-semibold">
                  {edgeData.baselines
                    ? `${formatRate(edgeData.baselines.home.fouls)}·${formatRate(edgeData.baselines.home.tackles)} / ${formatRate(edgeData.baselines.away.fouls)}·${formatRate(edgeData.baselines.away.tackles)}`
                    : `${formatRaw(edgeData.stage1_snapshot?.home.fouls)}·${formatRaw(edgeData.stage1_snapshot?.home.tackles)} / ${formatRaw(edgeData.stage1_snapshot?.away.fouls)}·${formatRaw(edgeData.stage1_snapshot?.away.tackles)}`}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter team prop markets">
          {FILTER_OPTIONS.map((opt) => {
            const active = scope === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setScope(opt.id)}
                className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'border-emerald-600 bg-emerald-600 text-white dark:border-emerald-500 dark:bg-emerald-500 dark:text-slate-950'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-52">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter metric or key..."
            className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>
      </div>

      {/* Zero Guesses Gate Notice */}
      {data && data.summary.openMarkets === 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300/80 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
          <div>
            <span className="font-semibold">Zero Guesses / PASS Gate Active:</span> All lines currently missing live bookmaker odds or required historical baselines stay explicitly marked <span className="font-mono font-bold">LOCKED</span> and cannot auto-publish into slips.
          </div>
        </div>
      )}

      {loading && !data ? (
        <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
          Loading all 27 TEAMS_PROPS markets &amp; SQLite baselines...
        </div>
      ) : error ? (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-3 text-xs text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/40 dark:text-rose-200">
          {error}
        </div>
      ) : filteredMarkets.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
          No team-prop markets match your current filter.
        </div>
      ) : (
        <div className="space-y-3 max-h-[560px] overflow-y-auto pr-0.5">
          {filteredMarkets.map((mkt) => (
            <div
              key={mkt.market_key}
              className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-700/80 dark:bg-slate-900/60"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3 py-2 dark:border-slate-700/80 dark:bg-slate-900/90">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-slate-900 dark:text-white">
                      {mkt.name}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {getSideTag(mkt.side)}
                    </span>
                    <span className="font-mono text-[10px] text-slate-400 dark:text-slate-500">
                      {mkt.market_key}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                    Baseline:{' '}
                    {mkt.baseline.available && mkt.baseline.value !== null
                      ? `${mkt.baseline.value.toFixed(2)} avg (${mkt.baseline.sampleCount} games)`
                      : 'Unavailable'}{' '}
                    · Source: {mkt.provider_source} · {mkt.fetched_at_cat}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                      mkt.is_locked
                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300'
                        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300'
                    }`}
                  >
                    {mkt.is_locked ? (
                      <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                    ) : (
                      <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                    )}
                    {mkt.is_locked ? 'LOCKED' : `${mkt.open_lines_count} OPEN`}
                  </span>
                  {onSelectMarketKey && (
                    <button
                      type="button"
                      onClick={() => onSelectMarketKey(mkt.market_key, mkt.name)}
                      className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:border-emerald-600 hover:text-emerald-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-emerald-400"
                    >
                      Target
                    </button>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-100 text-[10px] font-semibold text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="py-1.5 pl-3 pr-2 text-left font-medium">Line</th>
                      <th className="py-1.5 px-2 text-right font-medium">Over</th>
                      <th className="py-1.5 px-2 text-right font-medium">Under</th>
                      <th className="py-1.5 px-2 text-center font-medium">Status</th>
                      <th className="py-1.5 pl-2 pr-3 text-right font-medium">Provenance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono text-[11px] tabular-nums dark:divide-slate-800/70">
                    {mkt.lines.map((line, idx) => (
                      <tr
                        key={`${mkt.market_key}-${line.line_value ?? 'null'}-${idx}`}
                        className="hover:bg-slate-50/70 dark:hover:bg-slate-800/35"
                      >
                        <td className="py-1.5 pl-3 pr-2 font-semibold text-slate-800 dark:text-slate-100">
                          {formatLineLabel(mkt, line.line_value)}
                        </td>
                        <td className="py-1.5 px-2 text-right text-slate-700 dark:text-slate-200">
                          {formatOdds(line.over_odds)}
                        </td>
                        <td className="py-1.5 px-2 text-right text-slate-700 dark:text-slate-200">
                          {formatOdds(line.under_odds)}
                        </td>
                        <td className="py-1.5 px-2 text-center">
                          <span
                            title={line.lock_reason || 'Verified baseline + live odds'}
                            className={`text-[10px] font-bold ${
                              line.can_publish
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {line.can_publish ? 'OPEN' : 'LOCKED'}
                          </span>
                        </td>
                        <td
                          className="max-w-[200px] truncate py-1.5 pl-2 pr-3 text-right font-sans text-[10px] text-slate-500 dark:text-slate-400"
                          title={line.lock_reason || line.provenance}
                        >
                          {line.provenance}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}

      {data && (
        <div className="border-t border-slate-200 pt-2.5 font-mono text-[10px] text-slate-500 dark:border-slate-800 dark:text-slate-400 tabular-nums">
          Fixture ID: {data.fixture_id} · Provenance: {data.data_source} · Snapshot CAT: {data.fetched_at_cat}
        </div>
      )}
    </div>
  );
}
