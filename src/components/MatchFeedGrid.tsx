import { useMemo, useState } from 'react';
import { Check, Plus, Radio, Search } from 'lucide-react';

export type SlipTier = 'STRICT' | 'FALLBACK' | 'BASELINE';

export interface MatchFeedLeg {
  canonicalMatchId?: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  marketKey: string;
  selectionKey: string;
  line?: number;
  referenceOdds: number;
  certaintyPct: number;
  weightedScore: number;
  tier: SlipTier;
  lowData?: boolean;
}

export interface MatchFeedItem extends MatchFeedLeg {
  id: string;
  status?: 'NS' | 'LIVE' | 'HT' | 'FT';
}

interface MatchFeedGridProps {
  matches: MatchFeedItem[];
  selectedLegIds?: string[];
  onAddLeg: (leg: MatchFeedLeg, id: string) => void;
  onRemoveLeg?: (id: string) => void;
  onOpenLive?: () => void;
  windowHours?: number;
  onWindowChange?: (hours: number) => void;
  timezone?: string;
  loading?: boolean;
}

type FeedFilter = 'ALL' | SlipTier | 'LIVE' | 'UPCOMING';

const FEED_FILTERS: ReadonlyArray<{ id: FeedFilter; label: string }> = [
  { id: 'ALL', label: 'All Tiers' },
  { id: 'STRICT', label: 'STRICT' },
  { id: 'FALLBACK', label: 'FALLBACK' },
  { id: 'BASELINE', label: 'BASELINE' },
  { id: 'LIVE', label: 'Live Now' },
  { id: 'UPCOMING', label: 'Upcoming' },
];

const WINDOW_CHOICES = [24, 48, 72, 120, 168] as const;

function formatKickoff(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return date.toLocaleString([], {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleString([], {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

function tierTopBorderClass(tier: SlipTier): string {
  switch (tier) {
    case 'STRICT':
      return 'border-t-[3px] border-t-[#22C55E]';
    case 'FALLBACK':
      return 'border-t-[3px] border-t-[#F59E0B]';
    case 'BASELINE':
      return 'border-t-[3px] border-t-[#38BDF8]';
  }
}

function tierTextClass(tier: SlipTier): string {
  switch (tier) {
    case 'STRICT':
      return 'text-emerald-700 dark:text-[#22C55E]';
    case 'FALLBACK':
      return 'text-amber-700 dark:text-[#F59E0B]';
    case 'BASELINE':
      return 'text-sky-700 dark:text-[#38BDF8]';
  }
}

function filterActiveClass(filter: FeedFilter): string {
  switch (filter) {
    case 'STRICT':
      return 'border-emerald-600 bg-emerald-600/12 text-emerald-800 dark:border-[#22C55E]/70 dark:bg-[#22C55E]/15 dark:text-[#86efac]';
    case 'FALLBACK':
      return 'border-amber-600 bg-amber-500/12 text-amber-800 dark:border-[#F59E0B]/70 dark:bg-[#F59E0B]/15 dark:text-[#fcd34d]';
    case 'BASELINE':
      return 'border-sky-600 bg-sky-500/12 text-sky-800 dark:border-[#38BDF8]/70 dark:bg-[#38BDF8]/15 dark:text-[#7dd3fc]';
    case 'LIVE':
      return 'border-rose-600 bg-rose-500/12 text-rose-800 dark:border-[#EF4444]/70 dark:bg-[#EF4444]/15 dark:text-[#fca5a5]';
    default:
      return 'border-slate-900 bg-slate-900 text-white dark:border-slate-200 dark:bg-slate-100 dark:text-[#090D16]';
  }
}

export function MatchFeedGrid({
  matches,
  selectedLegIds = [],
  onAddLeg,
  onRemoveLeg,
  onOpenLive,
  windowHours,
  onWindowChange,
  timezone = 'Africa/Lusaka',
  loading = false,
}: MatchFeedGridProps) {
  const [query, setQuery] = useState('');
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('ALL');

  const selectedSet = useMemo(() => new Set(selectedLegIds), [selectedLegIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return matches.filter((m) => {
      if (feedFilter === 'STRICT' || feedFilter === 'FALLBACK' || feedFilter === 'BASELINE') {
        if (m.tier !== feedFilter) return false;
      } else if (feedFilter === 'LIVE') {
        if (m.status !== 'LIVE' && m.status !== 'HT') return false;
      } else if (feedFilter === 'UPCOMING') {
        if (m.status && m.status !== 'NS') return false;
      }

      if (!q) return true;
      return (
        m.homeTeam.toLowerCase().includes(q) ||
        m.awayTeam.toLowerCase().includes(q) ||
        m.competition.toLowerCase().includes(q)
      );
    });
  }, [matches, query, feedFilter]);

  const handleToggleLeg = (match: MatchFeedItem) => {
    const isAdded = selectedSet.has(match.id);
    if (isAdded && onRemoveLeg) {
      onRemoveLeg(match.id);
      return;
    }
    if (!isAdded) {
      const { id, status: _status, ...leg } = match;
      onAddLeg(leg, id);
    }
  };

  const resetFilters = () => {
    setQuery('');
    setFeedFilter('ALL');
  };

  return (
    <section
      aria-label="Apex 90 Match Predictions"
      className="space-y-4 p-4 pb-[calc(88px+env(safe-area-inset-bottom,0px))] md:p-5"
    >
      {/* Top Search + Window + Horizontal Filter Toolbar */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search team or league..."
              aria-label="Search team or league"
              className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-white pl-9 pr-3 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#22C55E] focus:outline-none sm:min-h-[40px] sm:text-sm dark:border-[rgba(148,163,184,0.12)] dark:bg-[#192338] dark:text-[#F8FAFC] dark:placeholder:text-slate-400"
            />
          </div>

          {onWindowChange && typeof windowHours === 'number' && (
            <select
              value={windowHours}
              onChange={(e) => onWindowChange(Number(e.target.value))}
              aria-label="Lookahead window"
              className="min-h-[44px] shrink-0 rounded-xl border border-slate-200 bg-white px-3 font-mono text-base font-semibold text-slate-900 tabular-nums focus:border-[#22C55E] focus:outline-none sm:min-h-[40px] sm:text-xs dark:border-[rgba(148,163,184,0.12)] dark:bg-[#192338] dark:text-[#F8FAFC]"
            >
              {WINDOW_CHOICES.map((hrs) => (
                <option key={hrs} value={hrs}>
                  {hrs === 168 ? '168h' : `${hrs}h`}
                </option>
              ))}
            </select>
          )}
        </div>

        <div
          role="group"
          aria-label="Filter predictions by confidence tier or status"
          className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {FEED_FILTERS.map((item) => {
            const active = feedFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFeedFilter(item.id)}
                className={`min-h-[38px] shrink-0 rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap sm:min-h-[34px] ${
                  active
                    ? filterActiveClass(item.id)
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-[rgba(148,163,184,0.12)] dark:bg-[#192338] dark:text-slate-300 dark:hover:bg-[#22304a]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Cards Grid */}
      {loading ? (
        <div
          aria-busy="true"
          className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3"
        >
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="h-[190px] animate-pulse rounded-xl border border-slate-200 bg-slate-100 dark:border-[rgba(148,163,184,0.12)] dark:bg-[#101725]"
            />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-300 px-4 py-12 text-center dark:border-[rgba(148,163,184,0.2)] dark:bg-[#101725]/70">
          <p className="max-w-md text-sm text-slate-600 dark:text-slate-300">
            {feedFilter === 'LIVE'
              ? 'No in-play matches are inside this pre-match prediction window.'
              : 'No matches match the current search or filter.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {(query.trim() || feedFilter !== 'ALL') && (
              <button
                type="button"
                onClick={resetFilters}
                className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap dark:border-[rgba(148,163,184,0.16)] dark:bg-[#192338] dark:text-[#F8FAFC] dark:hover:bg-[#22304a]"
              >
                Reset Filters
              </button>
            )}
            {feedFilter === 'LIVE' && onOpenLive && (
              <button
                type="button"
                onClick={onOpenLive}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-[#22C55E] px-4 text-xs font-bold text-[#052e16] hover:bg-emerald-400 whitespace-nowrap"
              >
                <Radio className="h-3.5 w-3.5" aria-hidden="true" />
                Open Live Tracker
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((match) => {
            const isAdded = selectedSet.has(match.id);
            const isLive = match.status === 'LIVE' || match.status === 'HT';
            return (
              <article
                key={match.id}
                className={`flex flex-col justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 transition-transform duration-150 hover:-translate-y-0.5 dark:border-[rgba(148,163,184,0.12)] dark:bg-[#101725] ${tierTopBorderClass(match.tier)}`}
              >
                {/* Quiet Unboxed Metadata Header */}
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span
                    title={match.competition}
                    className="min-w-0 truncate font-semibold text-slate-500 dark:text-slate-400"
                  >
                    {match.competition}
                  </span>
                  <span
                    className={`shrink-0 font-mono text-[10px] font-bold tracking-wide whitespace-nowrap ${tierTextClass(match.tier)}`}
                  >
                    {match.tier}
                    {match.lowData ? ' · LOW DATA' : ''}
                  </span>
                </div>

                {/* Teams + CAT Kickoff */}
                <div className="space-y-1">
                  <h3 className="text-[15px] font-bold leading-snug text-slate-950 dark:text-[#F8FAFC]">
                    {match.homeTeam} vs {match.awayTeam}
                  </h3>
                  <div className="flex items-center gap-1.5 text-xs text-slate-500 tabular-nums dark:text-slate-400">
                    <span>{formatKickoff(match.kickoffUtc, timezone)} CAT</span>
                    {isLive && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-bold text-rose-600 dark:text-[#EF4444]">
                          <span className="h-1.5 w-1.5 rounded-full bg-[#EF4444] animate-pulse" aria-hidden="true" />
                          {match.status}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* Recommended Pick & Odds */}
                <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2.5 text-xs dark:bg-[#080C14]/85">
                  <span className="min-w-0 truncate text-slate-800 dark:text-slate-200">
                    <strong className="font-semibold">{match.marketKey}</strong> · {match.selectionKey}
                    {typeof match.line === 'number' ? ` (${match.line})` : ''}
                  </span>
                  <span className="shrink-0 font-mono text-sm font-bold text-emerald-700 tabular-nums dark:text-[#22C55E]">
                    @{match.referenceOdds.toFixed(2)}
                  </span>
                </div>

                {/* Certainty Metrics + One-Tap Slip Action */}
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <div className="font-mono text-xs text-slate-600 tabular-nums dark:text-slate-400">
                    {match.certaintyPct.toFixed(0)}%
                    <span className="mx-1.5 text-slate-300 dark:text-slate-600" aria-hidden="true">
                      /
                    </span>
                    w {match.weightedScore.toFixed(1)}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleToggleLeg(match)}
                    className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border px-3.5 text-xs font-bold transition-colors whitespace-nowrap shrink-0 sm:min-h-[38px] ${
                      isAdded
                        ? 'border-slate-300 bg-slate-100 text-slate-800 hover:bg-slate-200 dark:border-[rgba(148,163,184,0.26)] dark:bg-[#192338] dark:text-slate-100 dark:hover:bg-[#22304a]'
                        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-[#22C55E]/45 dark:bg-[#22C55E]/15 dark:text-[#86efac] dark:hover:bg-[#22C55E]/25'
                    }`}
                  >
                    {isAdded ? (
                      <>
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        Added
                      </>
                    ) : (
                      <>
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add
                      </>
                    )}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
