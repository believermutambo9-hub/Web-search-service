import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  RefreshCw,
  Search,
  Tv,
} from 'lucide-react';
import type {
  LiveMatchSnapshot,
  LiveMatchesResponse,
  LiveTrackerStatusSnapshot,
} from '../types/chat';
import { formatZambiaTimeCAT } from '../utils/zambiaTime';
import { SettlementAlertsToggle } from './SettlementAlertToast';
import { TeamCrest } from './TeamCrest';

interface LiveTrackerViewProps {
  onInspectMatch?: (homeTeam: string, awayTeam: string, competition?: string) => void;
}

type StatusFilter = 'all' | 'live' | 'ht' | 'ft';

const STATUS_FILTER_OPTIONS: Array<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'live', label: 'Live' },
  { id: 'ht', label: 'Halftime' },
  { id: 'ft', label: 'Finished' },
];

function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatMinuteLabel(match: LiveMatchSnapshot): string {
  if (match.status === 'HT') return 'HT';
  if (match.isFinished) return match.status || 'FT';
  if (match.elapsedMinute !== null && match.elapsedMinute !== undefined) {
    return `${match.elapsedMinute}'`;
  }
  return match.status || 'LIVE';
}

function StatComparisonRow({
  label,
  home,
  away,
  suffix = '',
}: {
  label: string;
  home: number | null;
  away: number | null;
  suffix?: string;
}) {
  if (home === null && away === null) return null;
  const h = home ?? 0;
  const a = away ?? 0;
  const total = h + a;
  const homePct = total > 0 ? Math.round((h / total) * 100) : 50;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs tabular-nums">
        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
          {h}
          {suffix}
        </span>
        <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
          {label}
        </span>
        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
          {a}
          {suffix}
        </span>
      </div>
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <div
          className="bg-emerald-600 transition-all duration-300 dark:bg-emerald-500"
          style={{ width: `${homePct}%` }}
        />
      </div>
    </div>
  );
}

export function LiveTrackerView({ onInspectMatch }: LiveTrackerViewProps) {
  const [matches, setMatches] = useState<LiveMatchSnapshot[]>([]);
  const [tracker, setTracker] = useState<LiveTrackerStatusSnapshot | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [queryText, setQueryText] = useState<string>('');
  const [visibleLimit, setVisibleLimit] = useState<number>(16);
  const [expandedMatchIds, setExpandedMatchIds] = useState<Record<string, boolean>>({});
  const [openEmbedUrl, setOpenEmbedUrl] = useState<Record<string, string | null>>({});
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadLiveMatches = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorMsg(null);

    try {
      const url = forceRefresh ? '/api/live?refresh=true' : '/api/live';
      const res = await fetch(url);
      const data = (await res.json()) as LiveMatchesResponse & { error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Failed to load live tracker (${res.status})`);
      }
      setMatches(Array.isArray(data.matches) ? data.matches : []);
      setTracker(data.tracker || null);
    } catch (err) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setErrorMsg('Offline mode: live in-play scores require an active internet connection.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to fetch live matches.');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadLiveMatches(false);
  }, [loadLiveMatches]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/live/stream');
    es.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data) as {
          matches?: LiveMatchSnapshot[];
          tracker?: LiveTrackerStatusSnapshot;
        };
        if (Array.isArray(payload.matches)) {
          setMatches(payload.matches);
        }
        if (payload.tracker) {
          setTracker(payload.tracker);
        }
      } catch {
        // Ignore non-JSON SSE heartbeats
      }
    };
    return () => {
      es.close();
    };
  }, []);

  const filteredMatches = useMemo(() => {
    const needle = queryText.trim().toLowerCase();
    return matches.filter((m) => {
      if (statusFilter === 'live' && !m.isLive) return false;
      if (statusFilter === 'ht' && m.status !== 'HT') return false;
      if (statusFilter === 'ft' && !m.isFinished) return false;
      if (needle) {
        const haystack = `${m.homeTeam} ${m.awayTeam} ${m.competition} ${m.country}`.toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }, [matches, queryText, statusFilter]);

  const liveCount = useMemo(() => matches.filter((m) => m.isLive).length, [matches]);

  function toggleStats(matchId: string) {
    setExpandedMatchIds((prev) => ({
      ...prev,
      [matchId]: !prev[matchId],
    }));
  }

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-4xl space-y-5">
        {/* Header & Filter Bar */}
        <section className="tracker-shell apex-glass-card rounded-xl border border-slate-200 p-4 sm:p-5 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
                  Live Match Tracker
                </h1>
              </div>
              <p className="text-xs text-slate-500 tabular-nums dark:text-slate-400">
                {liveCount} in-play · {matches.length} tracked (2h window · Africa/Lusaka CAT)
                {tracker?.lastSuccessAt
                  ? ` · Updated ${tracker.lastSuccessCat || formatZambiaTimeCAT(tracker.lastSuccessAt)}`
                  : ''}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setStatusFilter(opt.id)}
                    className={`min-h-[36px] rounded-md px-3 text-xs font-semibold transition-colors whitespace-nowrap ${
                      statusFilter === opt.id
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  placeholder="Team or league..."
                  aria-label="Filter live matches by team or league"
                  className="h-10 w-44 rounded-lg border border-slate-200 bg-slate-50 pl-8 pr-3 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>

              <SettlementAlertsToggle compact />

              <button
                type="button"
                disabled={refreshing}
                onClick={() => void loadLiveMatches(true)}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {refreshing ? 'Polling...' : 'Poll Live'}
              </button>
            </div>
          </div>
        </section>

        {errorMsg && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Loading Skeleton */}
        {loading && matches.length === 0 && (
          <div className="space-y-3" aria-busy="true">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={idx}
                className="tracker-shell apex-glass-card h-[104px] rounded-xl border border-slate-200 dark:border-slate-800"
              />
            ))}
          </div>
        )}

        {/* Matches List */}
        {!loading && filteredMatches.length > 0 && (
          <section className="tracker-shell apex-glass-card overflow-hidden rounded-xl border border-slate-200 divide-y divide-slate-100 dark:border-slate-800 dark:divide-slate-800">
            {filteredMatches.slice(0, visibleLimit).map((match) => {
              const isOpen = Boolean(expandedMatchIds[match.matchId]);
              const streams = (match.streams || []).filter((s) => isSafeHttpsUrl(s.url));
              const activeEmbed = openEmbedUrl[match.matchId] || null;
              const hasAnyStats =
                match.stats.possession.home !== null ||
                match.stats.shots.home !== null ||
                match.stats.corners.home !== null ||
                match.stats.cards.home !== null;

              return (
                <div key={match.matchId} className="p-4 sm:p-5 space-y-3">
                  {/* Top Row: Competition + Status + Scoreline + Controls */}
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                        {match.isFinished || match.outcomeReport?.isFinished ? (
                          <span className="inline-flex items-center rounded-md bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-bold tracking-tight text-white dark:bg-emerald-500/20 dark:text-emerald-300">
                            {match.outcomeReport?.statusLabel || 'FINAL (FT)'}
                          </span>
                        ) : match.outcomeReport?.isPostponedOrVoid ||
                          ['PST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED'].includes(
                            String(match.status || '').toUpperCase(),
                          ) ? (
                          <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            {match.outcomeReport?.statusLabel || 'POSTPONED / VOID'}
                          </span>
                        ) : match.status === 'PENDING_OUTCOME' || match.status === 'PENDING_RESULT' ? (
                          <span className="inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300">
                            {match.outcomeReport?.statusLabel || '⏳ AWAITING VERIFIED FINAL SCORE'}
                          </span>
                        ) : (
                          <span
                            className={`font-mono font-bold ${
                              match.isLive
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-slate-600 dark:text-slate-300'
                            }`}
                          >
                            {formatMinuteLabel(match)}
                          </span>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="font-medium text-slate-700 dark:text-slate-300">
                          {match.competition}
                        </span>
                        {match.country && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{match.country}</span>
                          </>
                        )}
                        {(match.kickoffCat || match.lastUpdatedCat) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{match.kickoffCat || match.lastUpdatedCat}</span>
                          </>
                        )}
                        {match.score.halftime && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>HT {match.score.halftime}</span>
                          </>
                        )}
                        {match.data_source && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono text-[10px]">{match.data_source}</span>
                          </>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2.5 text-base font-bold text-slate-950 dark:text-white">
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <TeamCrest
                            src={match.homeCrestUrl}
                            teamName={match.homeTeam}
                            size="sm"
                          />
                          <span className="truncate">{match.homeTeam}</span>
                        </span>
                        {match.outcomeReport?.isPostponedOrVoid ||
                        ['PST', 'POSTPONED', 'CANC', 'CANCELLED', 'ABD', 'ABANDONED'].includes(
                          String(match.status || '').toUpperCase(),
                        ) ? (
                          <span className="rounded-md bg-slate-100 px-2.5 py-0.5 font-mono text-xs font-bold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                            {String(match.status || 'VOID').toUpperCase()}
                          </span>
                        ) : match.status === 'PENDING_OUTCOME' || match.status === 'PENDING_RESULT' ? (
                          <span className="rounded-md bg-amber-50 px-2.5 py-0.5 font-mono text-xs font-bold text-amber-800 border border-amber-200 tabular-nums dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800/80">
                            {match.outcomeReport?.lastKnownStatus
                              ? `Last: ${match.score.home} - ${match.score.away}`
                              : 'Awaiting FT'}
                          </span>
                        ) : (
                          <span className="rounded-md bg-slate-100 px-2.5 py-0.5 font-mono text-sm font-bold text-slate-950 tabular-nums dark:bg-slate-800 dark:text-white">
                            {match.isFinished || match.outcomeReport?.isFinished ? 'FT: ' : ''}
                            {match.score.home} - {match.score.away}
                          </span>
                        )}
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <span className="truncate">{match.awayTeam}</span>
                          <TeamCrest
                            src={match.awayCrestUrl}
                            teamName={match.awayTeam}
                            size="sm"
                          />
                        </span>
                      </div>

                      {(match.outcomeReport?.winnerCallout ||
                        match.statusReason ||
                        match.outcomeReport?.statusReason ||
                        match.outcomeReport?.lastKnownStatus ||
                        (match.settledPredictions && match.settledPredictions.length > 0)) && (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {(match.outcomeReport?.winnerCallout ||
                            match.statusReason ||
                            match.outcomeReport?.statusReason ||
                            match.outcomeReport?.lastKnownStatus) && (
                            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                              {match.outcomeReport?.winnerCallout || ''}
                              {match.statusReason || match.outcomeReport?.statusReason
                                ? ` · ${match.statusReason || match.outcomeReport?.statusReason}`
                                : match.outcomeReport?.lastKnownStatus &&
                                    (match.status === 'PENDING_OUTCOME' || match.status === 'PENDING_RESULT')
                                  ? ` · Last-known: ${match.outcomeReport.lastKnownStatus}`
                                  : ''}
                            </span>
                          )}
                          {Array.isArray(match.settledPredictions) &&
                            match.settledPredictions.map((sp, spIdx) => {
                              const st = String(sp.status || '').toUpperCase();
                              const pillStyle =
                                st === 'WON'
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                                  : st === 'LOST'
                                    ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                                    : st === 'VOID'
                                      ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                      : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                              const badgeText =
                                sp.badge ||
                                (st === 'WON'
                                  ? '✅ WON'
                                  : st === 'LOST'
                                    ? '❌ LOST'
                                    : st === 'VOID'
                                      ? '⚪ VOID'
                                      : '⏳ PENDING');
                              return (
                                <span
                                  key={sp.predictionId || `${match.matchId}-sp-${spIdx}`}
                                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold tabular-nums ${pillStyle}`}
                                >
                                  <span>{badgeText}</span>
                                  <span>·</span>
                                  <span>
                                    {sp.selection}
                                    {sp.market ? ` (${sp.market})` : ''}
                                  </span>
                                </span>
                              );
                            })}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => toggleStats(match.matchId)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        Stats &amp; Events
                        {isOpen ? (
                          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>

                      {onInspectMatch && (
                        <button
                          type="button"
                          onClick={() =>
                            onInspectMatch(match.homeTeam, match.awayTeam, match.competition)
                          }
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-emerald-400 dark:hover:bg-slate-700"
                        >
                          Analyze
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Watch / Broadcaster Stream Dock */}
                  {streams.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5 text-xs dark:border-slate-800">
                      <span className="inline-flex items-center gap-1 font-medium text-slate-500 dark:text-slate-400">
                        <Tv className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                        Watch:
                      </span>
                      {streams.map((stream) =>
                        stream.type === 'embed' ? (
                          <button
                            key={stream.url}
                            type="button"
                            onClick={() =>
                              setOpenEmbedUrl((prev) => ({
                                ...prev,
                                [match.matchId]:
                                  prev[match.matchId] === stream.url ? null : stream.url,
                              }))
                            }
                            title={stream.note || stream.label}
                            className="inline-flex min-h-[32px] items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1 font-medium text-emerald-800 hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                          >
                            {stream.label}
                          </button>
                        ) : (
                          <a
                            key={stream.url}
                            href={stream.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={stream.note || stream.label}
                            className="inline-flex min-h-[32px] items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 font-medium text-slate-700 hover:border-emerald-600 hover:text-emerald-700 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                          >
                            {stream.label}
                            <ExternalLink className="h-3 w-3 opacity-70" aria-hidden="true" />
                          </a>
                        ),
                      )}
                      {streams[0]?.note && (
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">
                          {streams[0].note}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Optional Safe Sandboxed Embed Frame */}
                  {activeEmbed && isSafeHttpsUrl(activeEmbed) && (
                    <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-950 dark:border-slate-700">
                      <iframe
                        src={activeEmbed}
                        title={`${match.homeTeam} vs ${match.awayTeam} stream`}
                        sandbox="allow-scripts allow-same-origin allow-presentation"
                        referrerPolicy="no-referrer"
                        className="h-64 w-full"
                      />
                    </div>
                  )}

                  {/* Expandable In-Play Stats & Events Drawer */}
                  {isOpen && (
                    <div className="space-y-4 border-t border-slate-100 pt-3.5 dark:border-slate-800">
                      {hasAnyStats ? (
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <StatComparisonRow
                            label="Possession"
                            home={match.stats.possession.home}
                            away={match.stats.possession.away}
                            suffix="%"
                          />
                          <StatComparisonRow
                            label="Total Shots"
                            home={match.stats.shots.home}
                            away={match.stats.shots.away}
                          />
                          <StatComparisonRow
                            label="Shots on Target"
                            home={match.stats.shotsOnTarget.home}
                            away={match.stats.shotsOnTarget.away}
                          />
                          <StatComparisonRow
                            label="Corners"
                            home={match.stats.corners.home}
                            away={match.stats.corners.away}
                          />
                          <StatComparisonRow
                            label="Cards"
                            home={match.stats.cards.home}
                            away={match.stats.cards.away}
                          />
                          <StatComparisonRow
                            label="Live xG"
                            home={match.stats.xg.home}
                            away={match.stats.xg.away}
                          />
                        </div>
                      ) : (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Detailed box-score telemetry is pending from the active match feed.
                        </p>
                      )}

                      {match.momentum && (
                        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 tabular-nums dark:text-slate-300">
                          <span className="font-medium">
                            Momentum Pressure: {match.homeTeam} {match.momentum.homePressurePct}% vs{' '}
                            {match.awayTeam} {match.momentum.awayPressurePct}%
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>Total Corners {match.momentum.totalCorners}</span>
                          <span aria-hidden="true">·</span>
                          <span>Total Cards {match.momentum.totalCards}</span>
                        </div>
                      )}

                      {Array.isArray(match.events) && match.events.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                            Match Events
                          </div>
                          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-slate-700 dark:text-slate-300">
                            {match.events.map((ev, i) => (
                              <span key={i}>
                                <span className="font-mono font-semibold">
                                  {ev.minute !== null ? `${ev.minute}'` : ''}
                                </span>{' '}
                                {ev.type === 'goal'
                                  ? 'Goal'
                                  : ev.type === 'red_card'
                                    ? 'Red Card'
                                    : 'Yellow Card'}{' '}
                                · {ev.team}
                                {ev.player ? ` (${ev.player})` : ''}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {filteredMatches.length > visibleLimit && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs sm:px-5">
                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  Showing {Math.min(visibleLimit, filteredMatches.length)} of {filteredMatches.length} fixtures
                </span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((prev) => prev + 16)}
                    className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                  >
                    Show more ({Math.min(16, filteredMatches.length - visibleLimit)})
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit(filteredMatches.length)}
                    className="font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                  >
                    Show all
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Empty State */}
        {!loading && filteredMatches.length === 0 && (
          <div className="tracker-shell apex-glass-card rounded-xl border border-slate-200 p-8 text-center space-y-3 dark:border-slate-800">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              {matches.length === 0
                ? 'No live or recently completed matches are currently in play.'
                : 'No tracked fixtures match your current status or team filter.'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Apex 90 polls active fixtures automatically every 45 seconds when matches kick off, or every 10 minutes while idle.
            </p>
            <button
              type="button"
              onClick={() => {
                setStatusFilter('all');
                setQueryText('');
                void loadLiveMatches(true);
              }}
              className="inline-flex min-h-[40px] items-center rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              Poll Live Feeds Now
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
