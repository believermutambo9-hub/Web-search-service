import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BookOpen,
  CheckCircle2,
  Database,
  Play,
  RefreshCw,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import type {
  EngineLedgerResponse,
  PredictionCardData,
  ResearchMemorySummaryResponse,
} from '../types/chat';
import { PredictionCard } from './PredictionCard';
import { loadLedgerCache, saveLedgerCache } from '../utils/offlineStorage';
import { formatZambiaDateTimeCAT } from '../utils/zambiaTime';

type DecisionFilter = 'ALL' | 'STRONG PICK' | 'LEAN' | 'NO PICK';

export function LedgerDashboardView() {
  const [data, setData] = useState<EngineLedgerResponse | null>(() => loadLedgerCache());
  const [memorySummary, setMemorySummary] = useState<ResearchMemorySummaryResponse | null>(null);
  const [gradingMemoryKey, setGradingMemoryKey] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(() => !loadLedgerCache());
  const [syncing, setSyncing] = useState(false);
  const [grading, setGrading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState<DecisionFilter>('ALL');
  const [visibleLimit, setVisibleLimit] = useState<number>(12);

  // Inline Calibrated Engine Quick Runner
  const [homeTeam, setHomeTeam] = useState('Arsenal');
  const [awayTeam, setAwayTeam] = useState('Chelsea');
  const [competition, setCompetition] = useState('Premier League');
  const [runningEngine, setRunningEngine] = useState(false);
  const [latestCard, setLatestCard] = useState<PredictionCardData | null>(null);

  const loadLedger = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ledgerRes, memoryRes] = await Promise.all([
        fetch('/api/engine/ledger'),
        fetch('/api/research/memory'),
      ]);
      if (!ledgerRes.ok) {
        throw new Error(`Unable to load prediction ledger (HTTP ${ledgerRes.status})`);
      }
      const json = (await ledgerRes.json()) as EngineLedgerResponse;
      setData(json);
      saveLedgerCache(json);
      if (memoryRes.ok) {
        const memJson = (await memoryRes.json()) as ResearchMemorySummaryResponse;
        setMemorySummary(memJson);
      }
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && !navigator.onLine;
      const cached = loadLedgerCache();
      if (offline || cached) {
        if (cached) setData(cached);
        setNotice('Offline — showing cached Calibration Ledger & engine accuracy.');
      } else {
        setError(err instanceof Error ? err.message : 'Failed to fetch accuracy ledger.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLedger();
  }, [loadLedger]);

  async function handleGradeResearchClaim(cacheKey: string, wasAccurate: boolean) {
    setGradingMemoryKey(cacheKey);
    try {
      const res = await fetch('/api/research/outcome', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cacheKey,
          wasAccurate,
          actualOutcome: wasAccurate ? 'Verified accurate' : 'Marked inaccurate',
        }),
      });
      if (res.ok) {
        await loadLedger();
      }
    } finally {
      setGradingMemoryKey(null);
    }
  }

  async function handleRunSync() {
    setSyncing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/engine/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCompletedBackfill: false }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.error || `Sync failed (HTTP ${res.status})`);
      }
      setNotice(
        `Synced ${json.sync?.upsertedCount ?? 0} normalized match records · Newly graded: ${json.grading?.newlyGraded ?? 0}.`,
      );
      await loadLedger();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ingestion sync failed.');
    } finally {
      setSyncing(false);
    }
  }

  async function handleRunGrade() {
    setGrading(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/engine/grade', { method: 'POST' });
      const json = (await res.json()) as EngineLedgerResponse;
      if (!res.ok) {
        throw new Error('Failed to grade completed matches.');
      }
      setData(json);
      setNotice(`Post-match grader checked completed fixtures · Newly graded: ${json.grading?.newlyGraded ?? 0}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Post-match grading failed.');
    } finally {
      setGrading(false);
    }
  }

  async function handleRunCalibratedPrediction(e: React.FormEvent) {
    e.preventDefault();
    if (!homeTeam.trim() || !awayTeam.trim() || runningEngine) return;
    setRunningEngine(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/engine/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          homeTeam: homeTeam.trim(),
          awayTeam: awayTeam.trim(),
          competition: competition.trim(),
          refreshLive: true,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json?.error || `Prediction engine error (HTTP ${res.status})`);
      }
      if (json.prediction?.predictionCard) {
        setLatestCard(json.prediction.predictionCard as PredictionCardData);
      }
      setNotice(
        `Logged #${json.prediction?.ledgerId ?? ''} (${json.prediction?.decisionBadgeLabel || json.prediction?.decision}) to persistent ledger.`,
      );
      await loadLedger();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Calibrated engine prediction failed.');
    } finally {
      setRunningEngine(false);
    }
  }

  const filteredRows = (data?.rows || []).filter((r) =>
    filter === 'ALL' ? true : r.decision === filter,
  );

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 space-y-6 sm:px-6">
      {/* Header & Pipeline Actions */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white">
            Prediction History &amp; Calibration Ledger
          </h1>
          <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
            Pre-kickoff predictions, automated post-match grading, avoided losses via Evidence Gate, and league/tier Brier accuracy.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleRunSync}
            disabled={syncing}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <Database className={`h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
            {syncing ? 'Syncing Data...' : 'Sync Match Data'}
          </button>

          <button
            type="button"
            onClick={handleRunGrade}
            disabled={grading}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${grading ? 'animate-spin' : ''}`} aria-hidden="true" />
            {grading ? 'Grading...' : 'Grade Results'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800">
          {error}
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-900">
          {notice}
        </div>
      )}

      {/* Quick Deterministic Engine Runner */}
      <section className="apex-glass-card rounded-2xl border border-slate-800 bg-slate-950/90 p-4 text-white sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-xl font-bold text-white">
              Calibrated Engine &amp; Evidence Gate Runner
            </h2>
            <p className="text-xs text-slate-400">
              Runs Elo + Dixon-Coles Poisson + walk-forward ensemble with Platt scaling and logs to PostgreSQL before kickoff.
            </p>
          </div>
          {data?.ingestionStats && (
            <span className="font-mono text-[11px] text-emerald-300 tabular-nums">
              DB Memory: {data.ingestionStats.finishedMatches} finished / {data.ingestionStats.totalMatches} matches ·{' '}
              {data.ingestionStats.totalTeams} teams
            </span>
          )}
        </div>

        <form
          onSubmit={handleRunCalibratedPrediction}
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_180px_auto]"
        >
          <input
            type="text"
            aria-label="Engine home team"
            value={homeTeam}
            onChange={(e) => setHomeTeam(e.target.value)}
            placeholder="Home team"
            className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <input
            type="text"
            aria-label="Engine away team"
            value={awayTeam}
            onChange={(e) => setAwayTeam(e.target.value)}
            placeholder="Away team"
            className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-900 px-3 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <input
            type="text"
            aria-label="Engine competition"
            value={competition}
            onChange={(e) => setCompetition(e.target.value)}
            placeholder="League (e.g. Premier League)"
            className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs text-slate-200 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={runningEngine || !homeTeam.trim() || !awayTeam.trim()}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-4 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-40 whitespace-nowrap"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            {runningEngine ? 'Evaluating...' : 'Evaluate & Log'}
          </button>
        </form>
      </section>

      {latestCard && (
        <div className="space-y-2">
          <div className="text-xs font-semibold text-slate-700">Latest Calibrated Engine Evaluation</div>
          <PredictionCard
            key={`${latestCard.homeTeam.name}-${latestCard.awayTeam.name}-${latestCard.ledgerId ?? latestCard.decision ?? ''}`}
            card={latestCard}
          />
        </div>
      )}

      {/* Top KPI Summary */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 tabular-nums">
        <div className="apex-glass-card rounded-xl border border-slate-200 p-4 dark:border-slate-800">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Logged Predictions</div>
          <div className="mt-1 font-display text-3xl font-bold text-slate-950 dark:text-white">
            {loading ? '—' : data?.summary.totalLogged ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {data?.summary.actionableLogged ?? 0} actionable · {data?.summary.noPickCount ?? 0} skipped
          </div>
        </div>

        <div className="apex-glass-card rounded-xl border border-slate-200 p-4 dark:border-slate-800">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Actionable Hit Rate</div>
          <div className="mt-1 font-display text-3xl font-bold text-emerald-700 dark:text-emerald-400">
            {data?.summary.overallHitRate !== null && data?.summary.overallHitRate !== undefined
              ? `${data.summary.overallHitRate}%`
              : 'Pending'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            {data?.summary.gradedActionable ?? 0} graded matches
          </div>
        </div>

        <div className="apex-glass-card rounded-xl border border-slate-200 p-4 dark:border-slate-800">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Mean Brier Score</div>
          <div className="mt-1 font-display text-3xl font-bold text-slate-950 dark:text-white">
            {data?.summary.meanBrierScore !== null && data?.summary.meanBrierScore !== undefined
              ? data.summary.meanBrierScore.toFixed(4)
              : '—'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">Lower is better (&lt; 0.22 calibrated)</div>
        </div>

        <div className="apex-glass-card rounded-xl border border-slate-200 p-4 dark:border-slate-800">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">Avoided Losses (NO PICK)</div>
          <div className="mt-1 font-display text-3xl font-bold text-amber-700 dark:text-amber-400">
            {data?.summary.avoidedLossesCount ?? 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">Bad leans blocked by Evidence Gate</div>
        </div>
      </div>

      {/* Breakdown by Confidence Tier & League */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
          <div className="border-b border-slate-200 px-4 py-3 flex items-center gap-2 dark:border-slate-800">
            <Activity className="h-4 w-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Accuracy by Confidence Tier</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs tabular-nums">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                  <th className="py-2 pl-4 pr-2 text-left font-medium">Decision Tier</th>
                  <th className="py-2 px-2 text-right font-medium">Logged</th>
                  <th className="py-2 px-2 text-right font-medium">Graded</th>
                  <th className="py-2 px-2 text-right font-medium">Hit / Saved</th>
                  <th className="py-2 pl-2 pr-4 text-right font-medium">Brier</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(data?.byTier || []).map((t) => (
                  <tr key={t.tier}>
                    <td className="py-2.5 pl-4 pr-2 font-mono font-semibold text-slate-900 dark:text-slate-100">{t.tier}</td>
                    <td className="py-2.5 px-2 text-right font-mono">{t.total}</td>
                    <td className="py-2.5 px-2 text-right font-mono">{t.graded}</td>
                    <td className="py-2.5 px-2 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                      {t.hitRate !== null ? `${t.hitRate}% (${t.hits}/${t.graded})` : 'Pending'}
                    </td>
                    <td className="py-2.5 pl-2 pr-4 text-right font-mono text-slate-600 dark:text-slate-400">
                      {t.meanBrier !== null ? t.meanBrier.toFixed(4) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
          <div className="border-b border-slate-200 px-4 py-3 flex items-center gap-2 dark:border-slate-800">
            <TrendingUp className="h-4 w-4 text-blue-700 dark:text-blue-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">Accuracy by Competition</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs tabular-nums">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400">
                  <th className="py-2 pl-4 pr-2 text-left font-medium">League</th>
                  <th className="py-2 px-2 text-right font-medium">Total</th>
                  <th className="py-2 px-2 text-right font-medium">Skipped</th>
                  <th className="py-2 pl-2 pr-4 text-right font-medium">Hit Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {(data?.byLeague || []).length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                      Run a fixture prediction to populate league calibration metrics.
                    </td>
                  </tr>
                ) : (
                  (data?.byLeague || []).map((l) => (
                    <tr key={l.league}>
                      <td className="py-2.5 pl-4 pr-2 font-semibold text-slate-900 dark:text-slate-100">{l.league}</td>
                      <td className="py-2.5 px-2 text-right font-mono">{l.total}</td>
                      <td className="py-2.5 px-2 text-right font-mono text-amber-700 dark:text-amber-400">{l.skipped}</td>
                      <td className="py-2.5 pl-2 pr-4 text-right font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                        {l.hitRate !== null ? `${l.hitRate}% (${l.hits}/${l.graded})` : 'Pending'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Ledger Table */}
      <section className="apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Persistent Predictions Ledger ({filteredRows.length})
          </h2>
          <div className="flex flex-wrap items-center gap-1.5">
            {(['ALL', 'STRONG PICK', 'LEAN', 'NO PICK'] as DecisionFilter[]).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`min-h-[34px] rounded-md border px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors ${
                  filter === tab
                    ? 'border-slate-900 bg-slate-900 text-white dark:border-cyan-400 dark:bg-cyan-500 dark:text-slate-950'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {filteredRows.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No predictions logged yet under this filter. Predict any match to log it into the pre-kickoff ledger.
            </div>
          ) : (
            filteredRows.slice(0, visibleLimit).map((row) => (
              <div key={row.id} className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-slate-950 dark:text-white">
                      {row.homeName} vs {row.awayName}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      {row.competition} · Kickoff {formatZambiaDateTimeCAT(row.kickoffUtc)} · Completeness{' '}
                      {row.statsCompleteness}/100
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`rounded-md border px-2 py-1 font-mono text-[11px] font-bold ${
                        row.decision === 'STRONG PICK'
                          ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : row.decision === 'LEAN'
                            ? 'border-blue-300 bg-blue-50 text-blue-800 dark:border-blue-700 dark:bg-blue-950/60 dark:text-blue-300'
                            : 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                      }`}
                    >
                      {row.decision}
                    </span>

                    {row.gradedAt ? (
                      row.decision === 'NO PICK' ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                          {row.avoidedLoss ? 'Avoided Loss' : 'Skipped Win'} ({row.actualOutcome})
                        </span>
                      ) : row.wasCorrect ? (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          WON ({row.actualOutcome})
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                          <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                          LOST ({row.actualOutcome})
                        </span>
                      )
                    ) : (
                      <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">Pending FT</span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs tabular-nums dark:bg-slate-950/60">
                  <div>
                    <span className="font-semibold text-slate-900 dark:text-white">{row.selectedSelection}</span>
                    <span className="ml-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      ({row.confidence.toFixed(1)}% · xG {row.expectedGoalsHome.toFixed(2)}-
                      {row.expectedGoalsAway.toFixed(2)})
                    </span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                    1X2: {row.probHome.toFixed(0)}% / {row.probDraw.toFixed(0)}% /{' '}
                    {row.probAway.toFixed(0)}% · BTTS {row.probBttsYes.toFixed(0)}% · O2.5{' '}
                    {row.probOver25.toFixed(0)}%
                  </div>
                </div>

                <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                  {row.skipReason || row.explanation}
                </p>
              </div>
            ))
          )}
          {filteredRows.length > visibleLimit && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Showing {Math.min(visibleLimit, filteredRows.length)} of {filteredRows.length} ledger rows
              </span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((prev) => prev + 12)}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                >
                  Show more ({Math.min(12, filteredRows.length - visibleLimit)})
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleLimit(filteredRows.length)}
                  className="font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Web Research Memory & Claim Accuracy Ledger */}
      <section className="apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
            <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
              Persistent Web Research Memory &amp; Claim Accuracy
            </h2>
          </div>
          {memorySummary && (
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-600 dark:text-slate-400 tabular-nums">
              <span>Cached: {memorySummary.summary.totalQueriesCached}</span>
              <span aria-hidden="true">·</span>
              <span>Hits Reused: {memorySummary.summary.totalHitsReuse}</span>
              <span aria-hidden="true">·</span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                Accuracy:{' '}
                {memorySummary.summary.accuracyRate !== null
                  ? `${memorySummary.summary.accuracyRate}% (${memorySummary.summary.gradedCount})`
                  : 'Pending'}
              </span>
            </div>
          )}
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {!memorySummary || memorySummary.rows.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
              No research queries persisted yet. Run searches or match predictions to build deduplicated memory recall.
            </div>
          ) : (
            memorySummary.rows.map((rec) => (
              <div
                key={rec.cacheKey}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="truncate font-semibold text-slate-900 dark:text-slate-100">
                    {rec.queryText}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                      {rec.decisionState}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>Confidence {rec.confidenceScore}%</span>
                    <span aria-hidden="true">·</span>
                    <span>Preset: {rec.searchPreset}</span>
                    <span aria-hidden="true">·</span>
                    <span>Reused {rec.hitCount}x</span>
                    {rec.actualOutcome && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{rec.actualOutcome}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={gradingMemoryKey === rec.cacheKey}
                    onClick={() => handleGradeResearchClaim(rec.cacheKey, true)}
                    className={`inline-flex min-h-[32px] items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                      rec.wasAccurate === true
                        ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-200'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300'
                    }`}
                  >
                    <ThumbsUp className="h-3 w-3" aria-hidden="true" />
                    Accurate
                  </button>
                  <button
                    type="button"
                    disabled={gradingMemoryKey === rec.cacheKey}
                    onClick={() => handleGradeResearchClaim(rec.cacheKey, false)}
                    className={`inline-flex min-h-[32px] items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                      rec.wasAccurate === false
                        ? 'border-rose-400 bg-rose-50 text-rose-800 dark:border-rose-700 dark:bg-rose-950/60 dark:text-rose-200'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300'
                    }`}
                  >
                    <ThumbsDown className="h-3 w-3" aria-hidden="true" />
                    Inaccurate
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
