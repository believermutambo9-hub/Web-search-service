import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Coins,
  RefreshCw,
  Trash2,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import type {
  StagedZmwLeg,
  ZmwBankrollSummary,
  ZmwSlipRecord,
  ZmwSlipsResponse,
} from '../types/chat';
import { loadZmwSlipsCache, saveZmwSlipsCache } from '../utils/offlineStorage';

interface ZmwBankrollTrackerProps {
  stagedLegs: StagedZmwLeg[];
  onUpdateStagedLegs: (legs: StagedZmwLeg[]) => void;
  onClearStagedLegs: () => void;
  onZmwSummaryUpdated?: (slips: ZmwSlipRecord[]) => void;
}

const BANKROLL_STORAGE_KEY = 'apex90_zmw_bankroll';

function formatZmw(amount: number, showSign = false): string {
  const n = Number(amount) || 0;
  const absFormatted = Math.abs(n).toLocaleString('en-ZM', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (!showSign) return `ZMW ${absFormatted}`;
  if (n > 0) return `+ZMW ${absFormatted}`;
  if (n < 0) return `-ZMW ${absFormatted}`;
  return `ZMW ${absFormatted}`;
}

function computeRecommendedStakeZmw(
  bankroll: number,
  legs: StagedZmwLeg[],
  slipType: 'multi' | 'singles',
): number {
  if (!Number.isFinite(bankroll) || bankroll <= 0 || legs.length === 0) return 50;

  if (slipType === 'multi') {
    const avgCertainty =
      legs.reduce((acc, l) => acc + Math.max(50, Math.min(98, l.certaintyScore || 76)), 0) /
      legs.length;
    const pAcca = legs.reduce(
      (acc, l) => acc * Math.max(0.5, Math.min(0.96, (l.certaintyScore || 76) / 100)),
      1,
    );
    const totalOdds = legs.reduce((acc, l) => acc * Math.max(1.01, l.odds || 1.2), 1);
    const b = Math.max(0.05, totalOdds - 1);
    const rawKelly = Math.max(0, (pAcca * b - (1 - pAcca)) / b);
    const basePct = rawKelly > 0 ? Math.min(0.06, rawKelly * 0.25) : Math.max(0.01, (avgCertainty - 65) / 1000);
    const rawZmw = bankroll * Math.max(0.01, Math.min(0.06, basePct));
    return Math.max(10, Math.round(rawZmw / 5) * 5);
  }

  const perLegSum = legs.reduce((acc, l) => {
    const p = Math.max(0.5, Math.min(0.96, (l.certaintyScore || 76) / 100));
    const b = Math.max(0.05, (l.odds || 1.25) - 1);
    const rawKelly = Math.max(0.01, (p * b - (1 - p)) / b);
    const pct = Math.min(0.05, Math.max(0.015, rawKelly * 0.25));
    return acc + bankroll * pct;
  }, 0);

  return Math.max(10, Math.round(perLegSum / 5) * 5);
}

export function ZmwBankrollTracker({
  stagedLegs,
  onUpdateStagedLegs,
  onClearStagedLegs,
  onZmwSummaryUpdated,
}: ZmwBankrollTrackerProps) {
  const [bankrollZmw, setBankrollZmw] = useState<number>(() => {
    if (typeof window === 'undefined') return 1000;
    const saved = Number(window.localStorage.getItem(BANKROLL_STORAGE_KEY));
    return Number.isFinite(saved) && saved > 0 ? saved : 1000;
  });

  const [slipType, setSlipType] = useState<'multi' | 'singles'>('multi');
  const [stakeMode, setStakeMode] = useState<'confidence' | 'flat'>('confidence');
  const [stakeInput, setStakeInput] = useState<string>('50');
  const [slipTitle, setSlipTitle] = useState<string>('');
  const [savingSlip, setSavingSlip] = useState(false);

  const [slips, setSlips] = useState<ZmwSlipRecord[]>(() => loadZmwSlipsCache()?.slips || []);
  const [summary, setSummary] = useState<ZmwBankrollSummary | null>(
    () => loadZmwSlipsCache()?.summary || null,
  );
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [visibleLimit, setVisibleLimit] = useState<number>(8);
  const [loading, setLoading] = useState(false);
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined' && Number.isFinite(bankrollZmw) && bankrollZmw > 0) {
      window.localStorage.setItem(BANKROLL_STORAGE_KEY, String(bankrollZmw));
    }
  }, [bankrollZmw]);

  const recommendedStake = useMemo(
    () => computeRecommendedStakeZmw(bankrollZmw, stagedLegs, slipType),
    [bankrollZmw, slipType, stagedLegs],
  );

  useEffect(() => {
    if (stakeMode === 'confidence' && stagedLegs.length > 0) {
      setStakeInput(String(recommendedStake));
    }
  }, [recommendedStake, stakeMode, stagedLegs.length]);

  const loadSlips = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/archive/zmw-slips');
      const data = (await res.json()) as ZmwSlipsResponse & { error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Failed to load ZMW slips (${res.status})`);
      }
      const nextSlips = Array.isArray(data.slips) ? data.slips : [];
      const nextSummary = data.summary || null;
      setSlips(nextSlips);
      setSummary(nextSummary);
      saveZmwSlipsCache({ slips: nextSlips, summary: nextSummary });
      onZmwSummaryUpdated?.(nextSlips);
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && !navigator.onLine;
      const cached = loadZmwSlipsCache();
      if (offline || cached) {
        if (cached) {
          setSlips(cached.slips);
          setSummary(cached.summary);
        }
        setNotice('Offline — showing saved ZMW slips and ROI summary.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load ZMW bankroll history.');
      }
    } finally {
      setLoading(false);
    }
  }, [onZmwSummaryUpdated]);

  useEffect(() => {
    void loadSlips();
  }, [loadSlips]);

  const combinedOdds = useMemo(() => {
    if (stagedLegs.length === 0) return 0;
    if (slipType === 'multi') {
      return Number(
        stagedLegs.reduce((acc, l) => acc * Math.max(1.01, l.odds || 1.25), 1).toFixed(2),
      );
    }
    return Number(
      (
        stagedLegs.reduce((acc, l) => acc + Math.max(1.01, l.odds || 1.25), 0) /
        stagedLegs.length
      ).toFixed(2),
    );
  }, [slipType, stagedLegs]);

  const parsedStake = Math.max(0, Number.parseFloat(stakeInput) || 0);
  const potentialReturn = useMemo(() => {
    if (stagedLegs.length === 0 || parsedStake <= 0) return 0;
    if (slipType === 'multi') {
      return Number((parsedStake * combinedOdds).toFixed(2));
    }
    const perLeg = parsedStake / stagedLegs.length;
    return Number(
      stagedLegs.reduce((acc, l) => acc + perLeg * Math.max(1.01, l.odds || 1.25), 0).toFixed(2),
    );
  }, [combinedOdds, parsedStake, slipType, stagedLegs]);

  async function handleSaveZmwSlip() {
    if (stagedLegs.length === 0 || parsedStake <= 0) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorMsg(
        'Offline mode: saving new ZMW slips to the server requires an internet connection. Your staged legs remain saved locally.',
      );
      return;
    }
    setSavingSlip(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await fetch('/api/archive/zmw-slips', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: slipTitle.trim(),
          slipType,
          stakeZmw: parsedStake,
          sourceType: stagedLegs[0]?.source || 'screenshot_queue',
          legs: stagedLegs.map((l) => ({
            homeTeam: l.homeTeam,
            awayTeam: l.awayTeam,
            competition: l.competition,
            matchDateCat: l.matchDateCat,
            market: l.market,
            selection: l.selection,
            certaintyScore: l.certaintyScore,
            odds: l.odds,
          })),
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        slip?: ZmwSlipRecord;
        slips?: ZmwSlipRecord[];
        summary?: ZmwBankrollSummary;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Failed to save slip (${res.status})`);
      }
      if (Array.isArray(data.slips)) {
        setSlips(data.slips);
        saveZmwSlipsCache({
          slips: data.slips,
          summary: data.summary || summary,
        });
      }
      if (data.summary) setSummary(data.summary);
      setSlipTitle('');
      onClearStagedLegs();
      setNotice(
        `Saved ${data.slip?.slipUuid || 'ZMW Slip'} · Stake ${formatZmw(parsedStake)} @ ${combinedOdds.toFixed(2)}`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save ZMW bet slip.');
    } finally {
      setSavingSlip(false);
    }
  }

  async function handleManualSettle(slipId: number, status: 'WON' | 'LOST' | 'VOID') {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorMsg('Offline mode: settling slips requires an internet connection.');
      return;
    }
    setActionBusyId(slipId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/archive/zmw-slips/${slipId}/settle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = (await res.json()) as ZmwSlipsResponse & { error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Settlement failed (${res.status})`);
      }
      const nextSlips = data.slips || [];
      const nextSummary = data.summary || null;
      setSlips(nextSlips);
      setSummary(nextSummary);
      saveZmwSlipsCache({ slips: nextSlips, summary: nextSummary });
      onZmwSummaryUpdated?.(nextSlips);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update slip status.');
    } finally {
      setActionBusyId(null);
    }
  }

  async function handleDeleteSlip(slipId: number) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setErrorMsg('Offline mode: deleting slips requires an internet connection.');
      return;
    }
    setActionBusyId(slipId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/archive/zmw-slips/${slipId}`, {
        method: 'DELETE',
      });
      const data = (await res.json()) as ZmwSlipsResponse & { error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Delete failed (${res.status})`);
      }
      const nextSlips = data.slips || [];
      const nextSummary = data.summary || null;
      setSlips(nextSlips);
      setSummary(nextSummary);
      saveZmwSlipsCache({ slips: nextSlips, summary: nextSummary });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete slip.');
    } finally {
      setActionBusyId(null);
    }
  }

  const visibleSlips = slips.filter(
    (s) => statusFilter === 'ALL' || s.status === statusFilter,
  );

  return (
    <section
      aria-label="ZMW Bet Slip and Bankroll ROI Tracker"
      className="slip-card apex-glass-card overflow-hidden rounded-xl border border-slate-200 divide-y divide-slate-200 dark:border-slate-800 dark:divide-slate-800"
    >
      {/* Header & Bankroll Input */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <h2 className="font-display text-base font-bold tracking-tight text-slate-950 dark:text-white">
              ZMW Staking &amp; Bankroll ROI
            </h2>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Track verified screenshot queues &amp; slip returns in ZMW (CAT · auto-synced with Archive)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-800/80">
            <Coins className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-medium text-slate-600 dark:text-slate-300">Bankroll ZMW</span>
            <input
              type="number"
              min={10}
              step={50}
              aria-label="Bankroll in ZMW"
              value={bankrollZmw}
              onChange={(e) => setBankrollZmw(Math.max(10, Number(e.target.value) || 100))}
              className="w-20 bg-transparent text-right font-mono font-bold text-slate-950 focus:outline-none tabular-nums dark:text-white"
            />
          </label>

          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSlips()}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Sync Outcomes
          </button>
        </div>
      </div>

      {/* Bankroll KPIs */}
      {summary && (
        <div className="grid grid-cols-2 divide-y sm:grid-cols-4 sm:divide-y-0 sm:divide-x divide-slate-200 bg-slate-50/60 tabular-nums dark:divide-slate-800 dark:bg-slate-900/50">
          <div className="px-4 py-3">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Total Staked</div>
            <div className="mt-0.5 font-mono text-sm font-bold text-slate-950 dark:text-white">
              {formatZmw(summary.totalStakedZmw)}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Net Profit / Loss</div>
            <div
              className={`mt-0.5 font-mono text-sm font-bold ${
                summary.netProfitZmw > 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : summary.netProfitZmw < 0
                    ? 'text-rose-700 dark:text-rose-400'
                    : 'text-slate-800 dark:text-slate-200'
              }`}
            >
              {formatZmw(summary.netProfitZmw, true)}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Settled ROI</div>
            <div
              className={`mt-0.5 font-mono text-sm font-bold ${
                (summary.roiPct ?? 0) > 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : (summary.roiPct ?? 0) < 0
                    ? 'text-rose-700 dark:text-rose-400'
                    : 'text-slate-800 dark:text-slate-200'
              }`}
            >
              {summary.roiPct !== null ? `${summary.roiPct > 0 ? '+' : ''}${summary.roiPct}%` : '—'}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Tracked Slips</div>
            <div className="mt-0.5 font-mono text-sm font-bold text-slate-950 dark:text-white">
              {summary.wonSlips}W · {summary.lostSlips}L · {summary.pendingSlips}P
            </div>
          </div>
        </div>
      )}

      {/* Staged ZMW Slip Composer */}
      {stagedLegs.length > 0 && (
        <div className="bg-emerald-50/45 p-4 sm:p-5 space-y-3.5 dark:bg-emerald-950/15">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <TrendingUp className="h-4 w-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
              <h3 className="text-xs font-bold text-slate-950 dark:text-white">
                Staged ZMW Ticket ({stagedLegs.length} verified leg{stagedLegs.length === 1 ? '' : 's'})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900">
                <button
                  type="button"
                  onClick={() => setSlipType('multi')}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    slipType === 'multi'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  Accumulator
                </button>
                <button
                  type="button"
                  onClick={() => setSlipType('singles')}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    slipType === 'singles'
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  Singles
                </button>
              </div>

              <button
                type="button"
                onClick={onClearStagedLegs}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
              >
                Clear
              </button>
            </div>
          </div>

          {/* Staged Legs Table */}
          <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900">
            {stagedLegs.map((leg) => (
              <div
                key={leg.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-semibold text-slate-950 dark:text-white">
                    {leg.homeTeam} vs {leg.awayTeam}
                  </div>
                  <div className="truncate text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    {leg.market} · <strong className="text-emerald-700 dark:text-emerald-400">{leg.selection}</strong> ({leg.certaintyScore}%)
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <label className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                    <span>Odds</span>
                    <input
                      type="number"
                      step="0.01"
                      min="1.01"
                      aria-label={`Odds for ${leg.homeTeam} vs ${leg.awayTeam}`}
                      value={leg.odds}
                      onChange={(e) => {
                        const val = Math.max(1.01, Number.parseFloat(e.target.value) || 1.01);
                        onUpdateStagedLegs(
                          stagedLegs.map((item) =>
                            item.id === leg.id ? { ...item, odds: Number(val.toFixed(2)) } : item,
                          ),
                        );
                      }}
                      className="h-8 w-16 rounded border border-slate-200 bg-slate-50 px-1.5 text-right font-mono text-xs font-bold text-slate-950 focus:border-emerald-600 focus:outline-none tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </label>

                  <button
                    type="button"
                    aria-label={`Remove ${leg.homeTeam} vs ${leg.awayTeam}`}
                    onClick={() => onUpdateStagedLegs(stagedLegs.filter((x) => x.id !== leg.id))}
                    className="inline-flex h-8 w-8 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-rose-600 dark:hover:bg-slate-800"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* Stake Controls & Potential Return */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12 sm:items-end">
            <div className="sm:col-span-4">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                Ticket Label (optional)
              </label>
              <input
                type="text"
                value={slipTitle}
                onChange={(e) => setSlipTitle(e.target.value)}
                placeholder="e.g. Saturday UCL Acca"
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-950 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              />
            </div>

            <div className="sm:col-span-4">
              <div className="flex items-center justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
                <span>Stake (ZMW)</span>
                <button
                  type="button"
                  onClick={() => {
                    const nextMode = stakeMode === 'confidence' ? 'flat' : 'confidence';
                    setStakeMode(nextMode);
                    if (nextMode === 'confidence') setStakeInput(String(recommendedStake));
                  }}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                >
                  {stakeMode === 'confidence'
                    ? `Quarter-Kelly (${formatZmw(recommendedStake)})`
                    : 'Use Kelly Suggestion'}
                </button>
              </div>
              <input
                type="number"
                min={1}
                step={5}
                aria-label="Stake amount in ZMW"
                value={stakeInput}
                onChange={(e) => {
                  setStakeMode('flat');
                  setStakeInput(e.target.value);
                }}
                className="mt-1 h-9 w-full rounded-lg border border-slate-200 bg-white px-2.5 font-mono text-xs font-bold text-slate-950 focus:border-emerald-600 focus:outline-none tabular-nums dark:border-slate-700 dark:bg-slate-900 dark:text-white"
              />
            </div>

            <div className="sm:col-span-4 flex items-center justify-between gap-2 sm:justify-end">
              <div className="text-left sm:text-right font-mono tabular-nums">
                <div className="text-[10px] text-slate-500 dark:text-slate-400">
                  {slipType === 'multi' ? `Total Odds ${combinedOdds.toFixed(2)}` : `Avg Odds ${combinedOdds.toFixed(2)}`}
                </div>
                <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                  Return {formatZmw(potentialReturn)}
                </div>
              </div>

              <button
                type="button"
                disabled={savingSlip || parsedStake <= 0}
                onClick={() => void handleSaveZmwSlip()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                {savingSlip ? 'Saving...' : 'Save ZMW Slip'}
              </button>
            </div>
          </div>
        </div>
      )}

      {(notice || errorMsg) && (
        <div
          className={`px-4 py-2.5 text-xs sm:px-5 ${
            errorMsg
              ? 'bg-rose-50 text-rose-800 dark:bg-rose-950/35 dark:text-rose-200'
              : 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/35 dark:text-emerald-200'
          }`}
        >
          {errorMsg || notice}
        </div>
      )}

      {/* Tracked Slips Filter & List */}
      <div className="p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            {(['ALL', 'PENDING', 'WON', 'LOST', 'VOID'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  statusFilter === st
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
            {visibleSlips.length} slip{visibleSlips.length === 1 ? '' : 's'}
          </span>
        </div>

        {visibleSlips.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 px-4 py-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
            No tracked ZMW slips yet. Run a screenshot queue and click &ldquo;Send to ZMW Slip&rdquo;, or stage any generated slip above.
          </div>
        ) : (
          <div className="space-y-2.5">
            {visibleSlips.slice(0, visibleLimit).map((s) => {
              const busy = actionBusyId === s.id;
              const stClass =
                s.status === 'WON'
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : s.status === 'LOST'
                    ? 'text-rose-700 dark:text-rose-400'
                    : s.status === 'VOID'
                      ? 'text-slate-500 dark:text-slate-400'
                      : 'text-amber-700 dark:text-amber-300';

              return (
                <div
                  key={s.id}
                  className="rounded-lg border border-slate-200 bg-slate-50/50 p-3 space-y-2 dark:border-slate-800 dark:bg-slate-900/50"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-bold text-slate-900 dark:text-white">
                          {s.slipUuid}
                        </span>
                        <span className={`font-mono text-[11px] font-bold ${stClass}`}>
                          {s.status === 'WON'
                            ? '✅ WON'
                            : s.status === 'LOST'
                              ? '❌ LOST'
                              : s.status === 'VOID'
                                ? '⚪ VOID'
                                : '⏳ PENDING'}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {s.createdAtCat}
                        </span>
                      </div>
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {s.title}
                      </div>
                    </div>

                    <div className="text-right font-mono text-xs tabular-nums">
                      <div className="font-bold text-slate-950 dark:text-white">
                        Stake {formatZmw(s.stakeZmw)} @ {s.combinedOdds.toFixed(2)}
                      </div>
                      <div
                        className={`text-[11px] font-bold ${
                          s.status === 'WON'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : s.status === 'LOST'
                              ? 'text-rose-700 dark:text-rose-400'
                              : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {s.status === 'PENDING'
                          ? `Est. Return ${formatZmw(s.potentialReturnZmw)}`
                          : `Net ${formatZmw(s.netProfitZmw, true)} (Out ${formatZmw(s.payoutZmw)})`}
                      </div>
                    </div>
                  </div>

                  {/* Legs summary */}
                  <div className="divide-y divide-slate-200/70 rounded border border-slate-200 bg-white text-[11px] dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950/60">
                    {s.legs.map((leg) => (
                      <div
                        key={leg.id}
                        className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {leg.homeTeam} vs {leg.awayTeam}
                          </span>
                          <span className="text-slate-500 dark:text-slate-400">
                            {' · '}
                            {leg.market}: <strong>{leg.selection}</strong>
                          </span>
                        </div>
                        <div className="font-mono text-[10px] font-semibold tabular-nums text-slate-600 dark:text-slate-300">
                          @{leg.odds.toFixed(2)}
                          {leg.actualFtScore ? ` · FT ${leg.actualFtScore}` : ''}
                          {' · '}
                          <span
                            className={
                              leg.legStatus === 'WON'
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : leg.legStatus === 'LOST'
                                  ? 'text-rose-700 dark:text-rose-400'
                                  : 'text-amber-700 dark:text-amber-300'
                            }
                          >
                            {leg.legStatus}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Actions */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    {s.status === 'PENDING' ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleManualSettle(s.id, 'WON')}
                          className="rounded border border-emerald-200 bg-white px-2 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-40 dark:border-emerald-800 dark:bg-slate-800 dark:text-emerald-300"
                        >
                          Mark WON
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleManualSettle(s.id, 'LOST')}
                          className="rounded border border-rose-200 bg-white px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-40 dark:border-rose-800 dark:bg-slate-800 dark:text-rose-300"
                        >
                          Mark LOST
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleManualSettle(s.id, 'VOID')}
                          className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        >
                          Void
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {s.settledAtCat ? `Settled ${s.settledAtCat}` : ''}
                      </span>
                    )}

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteSlip(s.id)}
                      aria-label={`Delete slip ${s.slipUuid}`}
                      className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-rose-600 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}

            {visibleSlips.length > visibleLimit && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs">
                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  Showing {Math.min(visibleLimit, visibleSlips.length)} of {visibleSlips.length} tracked slips
                </span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((prev) => prev + 8)}
                    className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                  >
                    Show more ({Math.min(8, visibleSlips.length - visibleLimit)})
                  </button>
                  <button
                    type="button"
                    onClick={() => setVisibleLimit(visibleSlips.length)}
                    className="font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                  >
                    Show all
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
