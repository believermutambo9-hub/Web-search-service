import { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Play,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import type {
  ArchiveAccuracyMetrics,
  ArchiveSettlementStatus,
  ArchiveSettlementSummary,
  SettlementSchedulerStatus,
  VerifiedArchiveRecord,
} from '../types/chat';
import { loadArchiveCache, saveArchiveCache } from '../utils/offlineStorage';

interface VerifiedArchivePanelProps {
  active: boolean;
}

const STATUS_BADGE_MAP: Record<
  ArchiveSettlementStatus,
  { label: string; className: string }
> = {
  PENDING: {
    label: '⏳ PENDING',
    className: 'text-amber-700 dark:text-amber-300',
  },
  WON: {
    label: '✅ WON',
    className: 'text-emerald-700 dark:text-emerald-400',
  },
  LOST: {
    label: '❌ LOST',
    className: 'text-rose-700 dark:text-rose-400',
  },
  VOID: {
    label: '⚪ VOID',
    className: 'text-slate-600 dark:text-slate-400',
  },
  UNSUPPORTED_AUTO: {
    label: '🔎 MANUAL REVIEW',
    className: 'text-amber-800 dark:text-amber-200',
  },
};

function formatNextCheckLabel(status: SettlementSchedulerStatus | null): string {
  if (!status || !status.enabled) return 'Paused / Disabled';
  if (status.isRunning) return 'Checking now...';
  if (!status.nextRunAtCat) return 'Scheduled';
  if (typeof status.nextRunAtMs === 'number') {
    const diffMin = Math.max(0, Math.round((status.nextRunAtMs - Date.now()) / 60_000));
    if (diffMin <= 1) return `${status.nextRunAtCat} (<1m)`;
    return `${status.nextRunAtCat} (in ${diffMin}m)`;
  }
  return status.nextRunAtCat;
}

export function VerifiedArchivePanel({ active }: VerifiedArchivePanelProps) {
  const initialCache = loadArchiveCache();
  const [records, setRecords] = useState<VerifiedArchiveRecord[]>(
    () => initialCache?.records || [],
  );
  const [accuracy, setAccuracy] = useState<ArchiveAccuracyMetrics | null>(
    () => initialCache?.accuracy || null,
  );
  const [scheduler, setScheduler] = useState<SettlementSchedulerStatus | null>(
    () => initialCache?.scheduler || null,
  );
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [visibleLimit, setVisibleLimit] = useState<number>(10);

  const [loading, setLoading] = useState(false);
  const [settlingNow, setSettlingNow] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [expandedRowIds, setExpandedRowIds] = useState<Record<number, boolean>>({});
  const [manualScoreById, setManualScoreById] = useState<Record<number, string>>({});
  const [manualBusyId, setManualBusyId] = useState<number | null>(null);

  const loadArchiveData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams({ limit: '50' });
      if (statusFilter !== 'ALL') {
        qs.set('status', statusFilter);
      }

      const [schedRes, listRes, accRes] = await Promise.all([
        fetch('/api/archive/scheduler-status'),
        fetch(`/api/archive/verified?${qs.toString()}`),
        fetch('/api/archive/accuracy'),
      ]);

      let nextScheduler = scheduler;
      let nextRecords = records;
      let nextAccuracy = accuracy;

      if (schedRes.ok) {
        const sData = (await schedRes.json()) as SettlementSchedulerStatus;
        nextScheduler = sData;
        setScheduler(sData);
      }

      if (listRes.ok) {
        const lData = (await listRes.json()) as {
          ok?: boolean;
          records?: VerifiedArchiveRecord[];
        };
        nextRecords = Array.isArray(lData.records) ? lData.records : [];
        setRecords(nextRecords);
      } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setNotice('Offline mode — showing saved verified picks from device cache.');
      } else {
        setErrorMsg(`Unable to load verified archive (HTTP ${listRes.status}).`);
      }

      if (accRes.ok) {
        const aData = (await accRes.json()) as ArchiveAccuracyMetrics & {
          scheduler?: SettlementSchedulerStatus;
        };
        nextAccuracy = aData;
        setAccuracy(aData);
        if (aData.scheduler) {
          nextScheduler = aData.scheduler;
          setScheduler(aData.scheduler);
        }
      }

      if (listRes.ok || accRes.ok) {
        saveArchiveCache({
          records: nextRecords,
          accuracy: nextAccuracy,
          scheduler: nextScheduler,
          statusFilter,
          savedAtCat: new Date().toISOString(),
        });
      }
    } catch (err) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setNotice('Offline mode — showing saved verified picks from device cache.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load verified archive.');
      }
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    if (!active) return;
    void loadArchiveData();
  }, [active, loadArchiveData]);

  async function handleRunNow() {
    if (settlingNow || scheduler?.isRunning) return;
    setSettlingNow(true);
    setErrorMsg(null);
    setNotice(null);

    try {
      const res = await fetch('/api/archive/settle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        busy?: boolean;
        error?: string;
        summary?: ArchiveSettlementSummary;
        accuracy?: ArchiveAccuracyMetrics;
        scheduler?: SettlementSchedulerStatus;
      };

      if (res.status === 409 || data.busy) {
        setNotice(data.error || 'Settlement cycle already in progress — please wait.');
        if (data.scheduler) setScheduler(data.scheduler);
        return;
      }

      if (!res.ok) {
        setErrorMsg(data.error || `Settlement failed (HTTP ${res.status}).`);
        return;
      }

      if (data.accuracy) setAccuracy(data.accuracy);
      if (data.scheduler) setScheduler(data.scheduler);

      const s = data.summary;
      if (s?.skippedZeroEligible) {
        setNotice('0 eligible pending matches older than threshold (0 API calls).');
      } else if (s?.skippedCooldown) {
        setNotice('Skipped external lookups — Football API provider cooldown is active.');
      } else if (s) {
        setNotice(
          `Settled cycle complete: ${s.won ?? 0}W · ${s.lost ?? 0}L · ${s.stillPending ?? 0} still pending${
            s.void ? ` · ${s.void} void` : ''
          }.`,
        );
      }

      await loadArchiveData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to trigger settlement cycle.');
    } finally {
      setSettlingNow(false);
    }
  }

  async function handleManualSettle(rowId: number, status: 'WON' | 'LOST' | 'VOID') {
    setManualBusyId(rowId);
    setErrorMsg(null);
    setNotice(null);

    try {
      const actualFtScore = (manualScoreById[rowId] || '').trim() || null;
      const res = await fetch(`/api/archive/settle/${rowId}/manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, actualFtScore }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        record?: VerifiedArchiveRecord;
        accuracy?: ArchiveAccuracyMetrics;
      };

      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || `Manual settlement failed (HTTP ${res.status}).`);
        return;
      }

      if (data.accuracy) setAccuracy(data.accuracy);
      if (data.record) {
        setRecords((prev) =>
          prev.map((r) => (r.id === rowId ? data.record! : r)),
        );
      } else {
        await loadArchiveData();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Manual settlement failed.');
    } finally {
      setManualBusyId(null);
    }
  }

  const isCheckingNow = settlingNow || Boolean(scheduler?.isRunning);
  const totals = accuracy?.totals;
  const accuracyDisplay =
    totals && totals.accuracyPct !== null && totals.accuracyPct !== undefined
      ? `${totals.accuracyPct.toFixed(1)}%`
      : '—';

  return (
    <div className="pt-3.5 space-y-3 text-xs">
      {/* Compact Scheduler Status & Run Now Strip */}
      <div className="rounded-lg border border-slate-200 bg-slate-50/75 px-3 py-2.5 space-y-2 dark:border-slate-800 dark:bg-slate-900/60">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-white">
              <Clock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              Auto-Settle Scheduler
            </span>
            <span
              className={`font-mono text-[11px] font-bold ${
                isCheckingNow
                  ? 'text-sky-700 dark:text-sky-300'
                  : scheduler?.enabled
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {isCheckingNow
                ? '🔄 Running...'
                : scheduler?.enabled
                  ? '● Active'
                  : '○ Paused / Disabled'}
            </span>
            {scheduler && (
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Every {scheduler.intervalMinutes}m · Min Age {scheduler.minMatchAgeHours}h
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void loadArchiveData()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => void handleRunNow()}
              disabled={isCheckingNow}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              <Play className="h-3 w-3" aria-hidden="true" />
              {isCheckingNow ? 'Running...' : 'Run Now'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
          <span>
            Last Run: {scheduler?.lastRunAtCat || 'Never'} ({scheduler?.lastResultSummary || 'No runs yet'})
          </span>
          <span aria-hidden="true">·</span>
          <span>Next Check: {formatNextCheckLabel(scheduler)}</span>
        </div>

        {scheduler?.cooldownActive && (
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              Football API provider cooldown active (
              {scheduler.cooldownProviders?.map((c) => c.provider).join(', ') || 'external feed'}
              ) — external calls skipped safely.
            </span>
          </div>
        )}
      </div>

      {/* Saved Verified History Header & Overall Win-Rate Strip */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-white">
              <Database className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              Saved Verified History
            </span>
            {totals && (
              <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                Win Rate: <strong className="text-slate-950 dark:text-white">{accuracyDisplay}</strong>{' '}
                ({totals.won}W · {totals.lost}L · {totals.pending} Pending
                {totals.void > 0 ? ` · ${totals.void} Void` : ''}
                {totals.unsupportedAuto > 0 ? ` · ${totals.unsupportedAuto} Manual` : ''})
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Filter saved verified predictions by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-7 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <option value="ALL">All Statuses</option>
              <option value="PENDING">Pending</option>
              <option value="WON">Won</option>
              <option value="LOST">Lost</option>
              <option value="VOID">Void</option>
              <option value="UNSUPPORTED_AUTO">Manual Review</option>
            </select>

            <button
              type="button"
              onClick={() => void handleRunNow()}
              disabled={isCheckingNow}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:bg-slate-800 dark:text-emerald-300 dark:hover:bg-slate-700"
            >
              Settle Results
            </button>

            {accuracy && (accuracy.byCategory.length > 0 || accuracy.byCertaintyBand.length > 0) && (
              <button
                type="button"
                onClick={() => setBreakdownOpen((prev) => !prev)}
                className="inline-flex h-7 items-center gap-1 text-[11px] font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
              >
                {breakdownOpen ? 'Hide Stats' : 'Market Stats'}
                {breakdownOpen ? (
                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-300">
            {notice}
          </div>
        )}
        {errorMsg && (
          <div className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Expandable Accuracy Breakdown by Category & Certainty Band */}
        {breakdownOpen && accuracy && (
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-2 dark:border-slate-800 dark:bg-slate-900/50">
            <div className="space-y-1">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                By Market Category
              </div>
              {accuracy.byCategory.length === 0 ? (
                <div className="text-[11px] text-slate-500">No archived categories yet.</div>
              ) : (
                <div className="space-y-1 font-mono text-[11px] tabular-nums">
                  {accuracy.byCategory.slice(0, 7).map((cat) => (
                    <div key={cat.category} className="flex items-center justify-between gap-2">
                      <span className="truncate text-slate-700 dark:text-slate-300">{cat.category}</span>
                      <span className="shrink-0 text-slate-900 dark:text-white">
                        {cat.won}W-{cat.lost}L ({cat.accuracyPct !== null ? `${cat.accuracyPct}%` : '—'})
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-1">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                By Certainty Band
              </div>
              <div className="space-y-1 font-mono text-[11px] tabular-nums">
                {accuracy.byCertaintyBand.map((band) => (
                  <div key={band.band} className="flex items-center justify-between gap-2">
                    <span className="text-slate-700 dark:text-slate-300">{band.band}% certainty</span>
                    <span className="text-slate-900 dark:text-white">
                      {band.won}W-{band.lost}L ({band.accuracyPct !== null ? `${band.accuracyPct}%` : '—'}) ·{' '}
                      {band.pending}P
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Paginated Archived Verified Rows (Natural Document Scroll) */}
      {loading && records.length === 0 ? (
        <div className="text-xs text-slate-500 dark:text-slate-400">Loading verified archive...</div>
      ) : records.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
          No verified predictions archived yet. Run a screenshot queue where matches pass all 4 verification checks (`100/100 · 4/4`) to archive and track post-match accuracy automatically.
        </div>
      ) : (
        <div className="rounded-lg border border-slate-200 bg-white/90 divide-y divide-slate-200 dark:border-slate-800 dark:bg-slate-900/60 dark:divide-slate-800">
          {records.slice(0, visibleLimit).map((rec) => {
            const stMeta = STATUS_BADGE_MAP[rec.settlementStatus] || STATUS_BADGE_MAP.PENDING;
            const isExpanded = Boolean(expandedRowIds[rec.id]);
            const canManualSettle =
              rec.settlementStatus === 'PENDING' || rec.settlementStatus === 'UNSUPPORTED_AUTO';

            return (
              <div key={rec.id} className="px-3 py-2.5 space-y-2">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-semibold text-slate-950 dark:text-white">
                        {rec.homeTeam} vs {rec.awayTeam}
                      </span>
                      <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {rec.competition} · {rec.matchDateCat}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-700 dark:text-slate-200 tabular-nums">
                      <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                        {rec.selectedMarket}: {rec.singleOutcome}
                      </span>{' '}
                      · {rec.certaintyScore}% certainty · 100/100
                    </div>
                    {(rec.actualFtScore || rec.settlementNote) && (
                      <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {rec.actualFtScore ? `FT ${rec.actualFtScore}` : ''}
                        {rec.actualHtScore ? ` (HT ${rec.actualHtScore})` : ''}
                        {rec.actualFtScore && rec.settlementNote ? ' · ' : ''}
                        {rec.settlementNote || ''}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className={`font-mono text-[11px] font-bold tabular-nums ${stMeta.className}`}>
                      {stMeta.label}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedRowIds((prev) => ({ ...prev, [rec.id]: !prev[rec.id] }))
                      }
                      aria-expanded={isExpanded}
                      className="text-[11px] font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      {isExpanded ? 'Hide 4-Check' : '4-Check Audit'}
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50/80 p-2.5 text-[11px] dark:border-slate-800 dark:bg-slate-950/50">
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 font-mono">
                      {(
                        [
                          ['1. Historical Data', rec.checkAudit.historical],
                          ['2. Web News', rec.checkAudit.webNews],
                          ['3. Football API', rec.checkAudit.footballApi],
                          ['4. AI Reasoning', rec.checkAudit.aiReasoning],
                        ] as const
                      ).map(([label, audit]) => (
                        <div key={label} className="truncate text-slate-600 dark:text-slate-300">
                          <span className="font-semibold text-slate-800 dark:text-slate-100">
                            {label}:
                          </span>{' '}
                          {audit?.ok ? 'OK' : 'FAILED'}
                          {audit?.provider ? ` · ${audit.provider}` : ''}
                          {typeof audit?.sampleCount === 'number'
                            ? ` · ${audit.sampleCount} samples`
                            : ''}
                          {audit?.cacheHit ? ' · cached' : ''}
                        </div>
                      ))}
                    </div>

                    <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                      Saved: {rec.savedAtCat} · Category: {rec.targetMarketCategory}
                      {rec.settledAtCat ? ` · Settled: ${rec.settledAtCat} (${rec.settlementSource})` : ''}
                    </div>

                    {canManualSettle && (
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-200 pt-2 dark:border-slate-800">
                        <input
                          type="text"
                          value={manualScoreById[rec.id] || ''}
                          onChange={(e) =>
                            setManualScoreById((prev) => ({
                              ...prev,
                              [rec.id]: e.target.value,
                            }))
                          }
                          placeholder="FT score (e.g. 2-1)"
                          aria-label={`Optional final score for ${rec.homeTeam} vs ${rec.awayTeam}`}
                          className="h-7 w-32 rounded-md border border-slate-200 bg-white px-2 font-mono text-[11px] text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          disabled={manualBusyId === rec.id}
                          onClick={() => void handleManualSettle(rec.id, 'WON')}
                          className="h-7 rounded-md border border-emerald-200 bg-white px-2 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50 dark:border-emerald-800 dark:bg-slate-800 dark:text-emerald-300"
                        >
                          Mark Won
                        </button>
                        <button
                          type="button"
                          disabled={manualBusyId === rec.id}
                          onClick={() => void handleManualSettle(rec.id, 'LOST')}
                          className="h-7 rounded-md border border-rose-200 bg-white px-2 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:bg-slate-800 dark:text-rose-300"
                        >
                          Mark Lost
                        </button>
                        <button
                          type="button"
                          disabled={manualBusyId === rec.id}
                          onClick={() => void handleManualSettle(rec.id, 'VOID')}
                          className="h-7 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                        >
                          Void
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {records.length > visibleLimit && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Showing {Math.min(visibleLimit, records.length)} of {records.length} archived picks
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((prev) => prev + 10)}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                >
                  Show more ({Math.min(10, records.length - visibleLimit)})
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleLimit(records.length)}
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
  );
}
