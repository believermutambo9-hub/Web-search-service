import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Layers,
  RefreshCw,
  Wallet,
} from 'lucide-react';
import type {
  BetSlipResponse,
  CatalogMarketItem,
  ResultsSummaryResponse,
  StagedZmwLeg,
  TrackedSlipGroup,
} from '../types/chat';
import { formatZambiaDateTimeCAT } from '../utils/zambiaTime';
import { MarketCatalogBrowser } from './MarketCatalogBrowser';
import { ZmwBankrollTracker } from './ZmwBankrollTracker';

interface BetSlipViewProps {
  onInspectMatch?: (homeTeam: string, awayTeam: string, competition?: string) => void;
  initialTargetMarket?: string | null;
  stagedZmwLegs?: StagedZmwLeg[];
  onUpdateStagedZmwLegs?: (legs: StagedZmwLeg[]) => void;
  onClearStagedZmwLegs?: () => void;
}

const MARKET_MODE_OPTIONS = [
  { value: 'safest_overall', label: 'Safest Overall' },
  { value: 'goals_only', label: 'Goals & BTTS (Quick)' },
  { value: 'double_chance_1x2', label: 'Double Chance & 1X2' },
  { value: 'corners_cards', label: 'Corners & Cards' },
  { value: 'match_result_dc', label: 'Cat 1: Result, 1UP/2UP & Double Chance (20)' },
  { value: 'goals_btts', label: 'Cat 2: Goals, O/U, BTTS & Clean Sheets (57)' },
  { value: 'halves_htft_cs', label: 'Cat 3: Halves, HT/FT & Correct Score (48)' },
  { value: 'corners_set_pieces', label: 'Cat 4: Corners, Goal Kicks & Throw-Ins (29)' },
  { value: 'shots_tackles_fouls', label: 'Cat 5: Shots, SOT, Tackles & Fouls (27)' },
  { value: 'cards_bookings', label: 'Cat 6: Cards, Bookings & Sending Offs (17)' },
  { value: 'player_props', label: 'Cat 7: Player Props (22)' },
  { value: 'double_chance', label: 'Double Chance Only' },
  { value: '1x2', label: 'Match Winner (1X2)' },
  { value: 'halves', label: '1st Half Goals' },
  { value: 'handicap', label: 'Asian Handicap' },
];

const MIN_HIT_RATE_OPTIONS = [
  { value: 0, label: 'All Odds (No Min)' },
  { value: 60, label: 'Min 60%' },
  { value: 70, label: 'Min 70%' },
  { value: 75, label: 'Min 75%' },
  { value: 80, label: 'Min 80%' },
  { value: 85, label: 'Min 85%' },
];

const SLIP_SIZE_PRESETS = [3, 5, 10, 15, 20];

function formatKickoffCompact(utcStr: string): string {
  return formatZambiaDateTimeCAT(utcStr);
}

function buildCopyText(slip: BetSlipResponse): string {
  const windowStr = slip.dailyWindow?.date
    ? `${slip.dailyWindow.date} (00:00–23:59 CAT)`
    : `${slip.targetDate} (CAT)`;
  const lines = [
    `${slip.brand} — ${slip.requestedSize}-Game High-Confidence Slip (${slip.slipId}) · ${windowStr}`,
    `Qualified: ${slip.qualifiedCount}/${slip.requestedSize} | Avg Hit: ${slip.averageLegHitRate}% | Combined Prob: ${slip.combinedEmpiricalProbability}%`,
    '---',
    ...slip.legs.map(
      (leg) =>
        `${leg.legNumber}. ${leg.match} (${leg.competition} · ${leg.kickoffCat || formatZambiaDateTimeCAT(leg.kickoffUtc)}) — ${leg.selection} [${leg.market}] (${leg.empiricalHitRate}% | Certainty ${leg.certaintyScore}/100)`,
    ),
  ];
  if (slip.shortfallNote) {
    lines.push('---', `Note: ${slip.shortfallNote}`);
  }
  return lines.join('\n');
}

export function BetSlipView({
  onInspectMatch,
  initialTargetMarket = null,
  stagedZmwLegs,
  onUpdateStagedZmwLegs,
  onClearStagedZmwLegs,
}: BetSlipViewProps) {
  const [localStagedLegs, setLocalStagedLegs] = useState<StagedZmwLeg[]>([]);
  const activeStagedLegs = stagedZmwLegs ?? localStagedLegs;
  const handleUpdateStaged = onUpdateStagedZmwLegs ?? setLocalStagedLegs;
  const handleClearStaged = onClearStagedZmwLegs ?? (() => setLocalStagedLegs([]));
  const [size, setSize] = useState<number>(5);
  const [marketMode, setMarketMode] = useState<string>('safest_overall');
  const normalizedInitialTarget =
    initialTargetMarket && !/^(auto|all|all_markets|none|default)$/i.test(initialTargetMarket.trim())
      ? initialTargetMarket.trim()
      : '';
  const [targetMarket, setTargetMarket] = useState<string>(normalizedInitialTarget);
  const [catalogOpen, setCatalogOpen] = useState<boolean>(false);
  const [minHitRate, setMinHitRate] = useState<number>(0);
  const [slip, setSlip] = useState<BetSlipResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [trackedSlips, setTrackedSlips] = useState<TrackedSlipGroup[]>([]);
  const [resultsDate, setResultsDate] = useState<string>('');
  const [settlingSlips, setSettlingSlips] = useState<boolean>(false);

  const loadTrackedSlips = useCallback(async (sweep = false) => {
    setSettlingSlips(true);
    try {
      const res = await fetch(sweep ? '/api/results?sweep=true' : '/api/results');
      const data = (await res.json()) as ResultsSummaryResponse;
      if (res.ok && data.ok) {
        const list = Array.isArray(data.latestSlips) && data.latestSlips.length > 0
          ? data.latestSlips
          : Array.isArray(data.settledSlips)
            ? data.settledSlips
            : [];
        setTrackedSlips(list);
        if (data.date) setResultsDate(data.date);
      }
    } catch {
      // Keep previous slips state on transient network error
    } finally {
      setSettlingSlips(false);
    }
  }, []);

  const generateSlip = useCallback(
    async (opts?: {
      size?: number;
      marketMode?: string;
      targetMarket?: string;
      minHitRate?: number;
      bypassCache?: boolean;
    }) => {
      const targetSize = opts?.size ?? size;
      const targetMode = opts?.marketMode ?? marketMode;
      const rawResolvedTarget = opts?.targetMarket !== undefined ? opts.targetMarket : targetMarket;
      const resolvedTarget =
        rawResolvedTarget && !/^(auto|all|all_markets|none|default)$/i.test(rawResolvedTarget.trim())
          ? rawResolvedTarget.trim()
          : '';
      const targetMin = opts?.minHitRate ?? minHitRate;

      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/slips/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            size: targetSize,
            marketMode: targetMode,
            targetMarket: resolvedTarget || null,
            minHitRate: targetMin,
            bypassCache: Boolean(opts?.bypassCache),
          }),
        });
        const data = (await res.json()) as BetSlipResponse & { error?: string };
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Request failed (${res.status})`);
        }
        setSlip(data);
        void loadTrackedSlips(false);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to generate bet slip.');
      } finally {
        setLoading(false);
      }
    },
    [loadTrackedSlips, marketMode, minHitRate, size, targetMarket],
  );

  useEffect(() => {
    const cleanInit =
      initialTargetMarket && !/^(auto|all|all_markets|none|default)$/i.test(initialTargetMarket.trim())
        ? initialTargetMarket.trim()
        : '';
    if (cleanInit) {
      setTargetMarket(cleanInit);
      void generateSlip({ size: 5, marketMode: 'safest_overall', targetMarket: cleanInit, minHitRate: 0 });
    } else {
      setTargetMarket('');
      void generateSlip({ size: 5, marketMode: 'safest_overall', targetMarket: '', minHitRate: 0 });
    }
    void loadTrackedSlips(false);
  }, [initialTargetMarket]); // reload on mount or when navigating with a target market

  async function handleCopy() {
    if (!slip) return;
    try {
      await navigator.clipboard.writeText(buildCopyText(slip));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Fallback ignored if clipboard permissions restricted
    }
  }

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-4xl space-y-5">
        <ZmwBankrollTracker
          stagedLegs={activeStagedLegs}
          onUpdateStagedLegs={handleUpdateStaged}
          onClearStagedLegs={handleClearStaged}
        />

        {/* Top Controls Header */}
        <section className="slip-card apex-glass-card rounded-xl border border-slate-200 p-4 sm:p-5 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
                  High-Confidence Bet Slip Builder
                </h1>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Unrestricted upcoming fixture scanner — pick any slip size and market mode in CAT (Africa/Lusaka).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
                {SLIP_SIZE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      setSize(preset);
                      void generateSlip({ size: preset });
                    }}
                    className={`min-h-[36px] rounded-md px-2.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                      size === preset
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                        : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                    }`}
                  >
                    {preset}G
                  </button>
                ))}
                <input
                  type="number"
                  min={1}
                  aria-label="Custom leg count"
                  value={size}
                  onChange={(e) => {
                    const next = Math.max(1, Number.parseInt(e.target.value, 10) || 1);
                    setSize(next);
                  }}
                  className="ml-1 h-8 w-14 rounded-md border border-slate-200 bg-white px-2 text-center font-mono text-xs font-semibold text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
                />
              </div>

              <select
                aria-label="Market filter"
                value={marketMode}
                onChange={(e) => {
                  const next = e.target.value;
                  setMarketMode(next);
                  setTargetMarket('');
                  void generateSlip({ marketMode: next, targetMarket: '' });
                }}
                className="h-10 max-w-[230px] rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {MARKET_MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setCatalogOpen((prev) => !prev)}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  catalogOpen || targetMarket
                    ? 'border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/50 dark:text-emerald-300'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                {targetMarket ? `Market: ${targetMarket}` : 'Auto — Best Stat-Backed Market'}
              </button>

              <select
                aria-label="Minimum empirical hit rate"
                value={minHitRate}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setMinHitRate(next);
                  void generateSlip({ minHitRate: next });
                }}
                className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-900 tabular-nums focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {MIN_HIT_RATE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={loading}
                onClick={() => void generateSlip({ bypassCache: true })}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
                {loading ? 'Scanning...' : 'Generate'}
              </button>

              <button
                type="button"
                disabled={!slip || slip.legs.length === 0}
                onClick={() => void handleCopy()}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy Slip
                  </>
                )}
              </button>
            </div>
          </div>

          {catalogOpen && (
            <div className="mt-4 border-t border-slate-200 pt-4 dark:border-slate-800">
              <MarketCatalogBrowser
                compact
                selectedMarketName={targetMarket || null}
                selectedCategoryId={marketMode}
                onSelectMarket={(mkt: CatalogMarketItem) => {
                  setTargetMarket(mkt.name);
                  setMarketMode(mkt.categoryId);
                  void generateSlip({
                    marketMode: mkt.categoryId,
                    targetMarket: mkt.name,
                    bypassCache: true,
                  });
                }}
                onSelectCategory={(catId: string) => {
                  const nextMode = catId === 'all' ? 'safest_overall' : catId;
                  setTargetMarket('');
                  setMarketMode(nextMode);
                  if (catId !== 'all') {
                    void generateSlip({
                      marketMode: nextMode,
                      targetMarket: '',
                      bypassCache: true,
                    });
                  }
                }}
                onClearSelection={() => {
                  setTargetMarket('');
                  setMarketMode('safest_overall');
                  void generateSlip({ marketMode: 'safest_overall', targetMarket: '', bypassCache: true });
                }}
              />
            </div>
          )}

          {/* Summary Metrics */}
          {slip && (
            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-100 pt-4 sm:grid-cols-4 dark:border-slate-800">
              <div>
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Qualified Legs
                </div>
                <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                  {slip.qualifiedCount} / {slip.requestedSize}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Avg Empirical Hit
                </div>
                <div className="mt-0.5 font-mono text-lg font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
                  {slip.averageLegHitRate}%
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Combined Prob.
                </div>
                <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                  {slip.combinedEmpiricalProbability}%
                </div>
              </div>
              <div>
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  Fair Acca Odds
                </div>
                <div className="mt-0.5 font-mono text-lg font-bold text-slate-950 tabular-nums dark:text-white">
                  {slip.combinedFairOdds > 0 ? slip.combinedFairOdds.toFixed(2) : '—'}
                </div>
              </div>
            </div>
          )}
        </section>

        {errorMsg && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Honest Shortfall Banner */}
        {slip?.shortfallNote && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/30 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <div className="space-y-0.5">
              <div className="font-semibold">Honest Certainty Gate Notice</div>
              <p className="leading-relaxed">{slip.shortfallNote}</p>
            </div>
          </div>
        )}

        {/* Loading Skeleton */}
        {loading && !slip && (
          <div className="space-y-2.5" aria-busy="true">
            {Array.from({ length: 5 }).map((_, idx) => (
              <div
                key={idx}
                className="slip-card apex-glass-card h-[88px] rounded-xl border border-slate-200 dark:border-slate-800"
              />
            ))}
          </div>
        )}

        {/* Slip Legs Table / Rows */}
        {slip && slip.legs.length > 0 && (
          <section className="slip-card apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800">
              <div className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                {slip.slipId}
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-slate-500 tabular-nums dark:text-slate-400">
                  {slip.dailyWindow?.date || slip.targetDate} (CAT · Africa/Lusaka) · Scanned {slip.evaluatedCandidates} upcoming fixtures
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const converted: StagedZmwLeg[] = slip.legs.map((leg) => ({
                      id: `${leg.homeTeam}-${leg.awayTeam}-${leg.market}-${leg.selection}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                      homeTeam: leg.homeTeam,
                      awayTeam: leg.awayTeam,
                      competition: leg.competition,
                      matchDateCat: leg.kickoffCat || formatKickoffCompact(leg.kickoffUtc),
                      market: leg.market,
                      selection: leg.selection,
                      certaintyScore: leg.certaintyScore,
                      odds: Number(Math.max(1.01, leg.fairOdds || 1.25).toFixed(2)),
                      source: 'slip_builder',
                    }));
                    handleUpdateStaged(converted);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                >
                  <Wallet className="h-3 w-3" aria-hidden="true" />
                  Stage in ZMW Tracker
                </button>
              </div>
            </div>

            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {slip.legs.map((leg) => (
                <div
                  key={leg.matchId}
                  className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                      <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                        #{leg.legNumber}
                      </span>
                      <span className="font-medium text-slate-700 dark:text-slate-300">
                        {leg.competition}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{leg.kickoffCat || formatKickoffCompact(leg.kickoffUtc)}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        Memory {leg.sampleDepth.homeMatches}g/{leg.sampleDepth.awayMatches}g
                        {leg.sampleDepth.h2hMeetings > 0 ? ` (${leg.sampleDepth.h2hMeetings} H2H)` : ''}
                      </span>
                    </div>

                    <div className="text-sm font-semibold text-slate-950 dark:text-white">
                      {leg.match}
                    </div>

                    <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      {leg.rationale}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center justify-between gap-4 border-t border-slate-100 pt-2.5 sm:justify-end sm:border-t-0 sm:pt-0 dark:border-slate-800">
                    <div className="text-left sm:text-right">
                      <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                        {leg.market}
                      </div>
                      <div className="text-sm font-bold text-slate-950 dark:text-white">
                        {leg.selection}
                      </div>
                      <div className="font-mono text-xs text-emerald-700 tabular-nums dark:text-emerald-400">
                        {leg.empiricalHitRate}% hit · Fair {leg.fairOdds.toFixed(2)} · Gate {leg.certaintyScore}/100
                      </div>
                    </div>

                    {onInspectMatch && (
                      <button
                        type="button"
                        onClick={() => onInspectMatch(leg.homeTeam, leg.awayTeam, leg.competition)}
                        title="Open full 4-pillar analysis in Chat"
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                      >
                        Inspect
                        <ArrowRight className="h-3 w-3" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Empty State */}
        {!loading && slip && slip.legs.length === 0 && (
          <div className="slip-card apex-glass-card rounded-xl border border-slate-200 p-8 text-center space-y-3 dark:border-slate-800">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              No qualifying upcoming picks matched your active threshold filters.
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Try switching to Safest Overall or All Odds (No Min) and regenerating.
            </p>
            <button
              type="button"
              onClick={() => {
                setMarketMode('safest_overall');
                setTargetMarket('');
                setMinHitRate(0);
                void generateSlip({ marketMode: 'safest_overall', targetMarket: '', minHitRate: 0, bypassCache: true });
              }}
              className="inline-flex min-h-[40px] items-center rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-700"
            >
              Reset to Safest Overall
            </button>
          </div>
        )}

        {/* Tracked Slips & Settled Outcomes */}
        <section className="slip-card apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h2 className="font-display text-sm font-bold tracking-tight text-slate-950 dark:text-white">
                  Tracked Slips &amp; Settled Outcomes
                </h2>
              </div>
              <p className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                Automatic 90-minute FT/AET/PEN verification &amp; ticket grading{resultsDate ? ` · ${resultsDate} CAT` : ' · Africa/Lusaka CAT'}
              </p>
            </div>

            <button
              type="button"
              disabled={settlingSlips}
              onClick={() => void loadTrackedSlips(true)}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${settlingSlips ? 'animate-spin' : ''}`} aria-hidden="true" />
              {settlingSlips ? 'Checking FT...' : 'Settle & Refresh Outcomes'}
            </button>
          </div>

          {trackedSlips.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
              Generated slips and tracked picks appear here automatically with live full-time outcome settlement.
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-slate-800">
              {trackedSlips.map((grp) => {
                const slipStatus = String(grp.status || 'PENDING').toUpperCase();
                const slipBadgeClass =
                  slipStatus === 'WON'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                    : slipStatus === 'LOST'
                      ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                      : slipStatus === 'VOID'
                        ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                const slipBadgeLabel =
                  slipStatus === 'WON'
                    ? '✅ WON'
                    : slipStatus === 'LOST'
                      ? '❌ LOST'
                      : slipStatus === 'VOID'
                        ? '⚪ VOID'
                        : '⏳ PENDING';

                return (
                  <div key={grp.slipId} className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-bold text-slate-900 dark:text-white">
                          {grp.slipId}
                        </span>
                        <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold ${slipBadgeClass}`}>
                          {slipBadgeLabel}
                        </span>
                        {grp.createdAt && (
                          <span className="text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                            {formatZambiaDateTimeCAT(grp.createdAt)}
                          </span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-slate-600 tabular-nums dark:text-slate-300">
                        {grp.won}W · {grp.lost}L · {grp.pending}P{grp.void > 0 ? ` · ${grp.void}V` : ''}
                      </div>
                    </div>

                    <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/60 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900/40">
                      {grp.legs.map((leg, legIdx) => {
                        const legStatus = String(leg.status || 'PENDING').toUpperCase();
                        const legPillClass =
                          legStatus === 'WON'
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-300'
                            : legStatus === 'LOST'
                              ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-800/80 dark:bg-rose-950/40 dark:text-rose-300'
                              : legStatus === 'VOID'
                                ? 'border-slate-200 bg-slate-100 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                                : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300';
                        const legBadge =
                          leg.badge ||
                          (legStatus === 'WON'
                            ? '✅ WON'
                            : legStatus === 'LOST'
                              ? '❌ LOST'
                              : legStatus === 'VOID'
                                ? '⚪ VOID'
                                : '⏳ PENDING');

                        return (
                          <div
                            key={leg.predictionId || `${grp.slipId}-${legIdx}`}
                            className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                                {leg.league && (
                                  <span className="font-medium text-slate-700 dark:text-slate-300">
                                    {leg.league}
                                  </span>
                                )}
                                {(leg.kickoffCat || leg.matchDate) && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>{leg.kickoffCat || `${leg.matchDate} CAT`}</span>
                                  </>
                                )}
                                {leg.outcomeReport?.finalScore ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white dark:bg-emerald-500/20 dark:text-emerald-300">
                                      {leg.outcomeReport.statusLabel || 'FINAL (FT)'}
                                    </span>
                                    <span className="font-mono font-bold text-slate-900 dark:text-white">
                                      FT: {leg.outcomeReport.finalScore}
                                    </span>
                                  </>
                                ) : leg.outcomeReport?.isPostponedOrVoid ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                      {leg.outcomeReport.statusLabel || 'POSTPONED / VOID'}
                                    </span>
                                  </>
                                ) : leg.outcomeReport?.normalizedStatus === 'PENDING_OUTCOME' ? (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-300">
                                      {leg.outcomeReport.statusLabel || '⏳ AWAITING VERIFIED FINAL SCORE'}
                                    </span>
                                  </>
                                ) : null}
                              </div>

                              <div className="text-xs font-semibold text-slate-950 dark:text-white">
                                {leg.homeTeam} vs {leg.awayTeam}
                              </div>

                              {(leg.outcomeReport?.winnerCallout ||
                                leg.outcomeReport?.statusReason ||
                                leg.outcomeReport?.lastKnownStatus) && (
                                <div className="text-[11px] text-slate-600 dark:text-slate-300">
                                  {leg.outcomeReport?.winnerCallout}
                                  {leg.outcomeReport?.htScore ? ` (HT: ${leg.outcomeReport.htScore})` : ''}
                                  {leg.outcomeReport?.statusReason
                                    ? ` · ${leg.outcomeReport.statusReason}`
                                    : leg.outcomeReport?.lastKnownStatus
                                      ? ` · Last-known: ${leg.outcomeReport.lastKnownStatus}`
                                      : ''}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                              <div className="text-left sm:text-right">
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {leg.market}
                                </div>
                                <div className="text-xs font-bold text-slate-950 dark:text-white">
                                  {leg.selection}
                                </div>
                              </div>
                              <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-bold whitespace-nowrap ${legPillClass}`}>
                                {legBadge}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
