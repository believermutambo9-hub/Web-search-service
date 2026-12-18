import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Brain,
  Check,
  Database,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TrendingUp,
  Wrench,
  X,
} from 'lucide-react';
import type {
  CortexisDispatchResponse,
  CortexisForecastRecord,
  CortexisMemoryRecord,
  CortexisStatusResponse,
} from '../types/chat';

type BrainPanelTab = 'orchestrator' | 'memory' | 'oracle' | 'tools';

interface ApprovalItem {
  id: string;
  toolName: string;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
}

const PRESET_TASKS = [
  {
    label: 'Latency Trend & Risk Forecast',
    intent: 'Analyze checkout latency trends, run a risk forecast, and prepare a fix.',
    series: '180, 210, 245, 290, 340',
    mode: 'xhigh' as const,
    liveSearch: false,
  },
  {
    label: 'Grounded Web Intelligence',
    intent: 'Research the latest breakthroughs in TypeScript 7 / Node.js server performance and verify key claims.',
    series: '',
    mode: 'balanced' as const,
    liveSearch: true,
  },
  {
    label: 'Football Tactical & Market Audit',
    intent: 'Evaluate tactical mismatch risk and expected goals reliability for Arsenal vs Chelsea.',
    series: '',
    mode: 'high' as const,
    liveSearch: true,
  },
];

export function CortexisBrainView() {
  const [panelTab, setPanelTab] = useState<BrainPanelTab>('orchestrator');
  const [status, setStatus] = useState<CortexisStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);

  // Orchestrator state
  const [intent, setIntent] = useState(PRESET_TASKS[0].intent);
  const [seriesInput, setSeriesInput] = useState(PRESET_TASKS[0].series);
  const [thinkingMode, setThinkingMode] = useState<'fast' | 'balanced' | 'high' | 'xhigh'>('balanced');
  const [verifyIndependently, setVerifyIndependently] = useState(true);
  const [includeLiveSearch, setIncludeLiveSearch] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchResult, setDispatchResult] = useState<CortexisDispatchResponse | null>(null);
  const [dispatchError, setDispatchError] = useState<string | null>(null);

  // Memory state
  const [memories, setMemories] = useState<CortexisMemoryRecord[]>([]);
  const [memCategory, setMemCategory] = useState<
    'knowledge' | 'preference' | 'project' | 'episodic' | 'procedural'
  >('knowledge');
  const [memContent, setMemContent] = useState('');
  const [savingMem, setSavingMem] = useState(false);

  // Oracle Forecasts & Approvals state
  const [forecasts, setForecasts] = useState<CortexisForecastRecord[]>([]);
  const [calibration, setCalibration] = useState<{
    totalForecasts: number;
    resolvedCount: number;
    meanBrierScore: number | null;
    calibrationStatus: string;
  } | null>(null);
  const [forecastStatement, setForecastStatement] = useState('');
  const [forecastSeries, setForecastSeries] = useState('42, 48, 53, 61, 67');
  const [forecastProb, setForecastProb] = useState('0.65');
  const [runningForecast, setRunningForecast] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);

  const loadAll = useCallback(async () => {
    setLoadingStatus(true);
    try {
      const [statusRes, memRes, fcRes, appRes] = await Promise.all([
        fetch('/api/brain/status'),
        fetch('/api/brain/memory'),
        fetch('/api/brain/forecasts'),
        fetch('/api/brain/approvals'),
      ]);

      if (statusRes.ok) {
        setStatus((await statusRes.json()) as CortexisStatusResponse);
      }
      if (memRes.ok) {
        const m = await memRes.json();
        setMemories(Array.isArray(m.memories) ? m.memories : []);
      }
      if (fcRes.ok) {
        const f = await fcRes.json();
        setForecasts(Array.isArray(f.forecasts) ? f.forecasts : []);
        setCalibration(f.calibration || null);
      }
      if (appRes.ok) {
        const a = await appRes.json();
        setApprovals(Array.isArray(a.approvals) ? a.approvals : []);
      }
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleDispatchTask() {
    if (!intent.trim() || dispatching) return;
    setDispatching(true);
    setDispatchError(null);

    const parsedSeries = seriesInput
      .split(/[\s,]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));

    try {
      const res = await fetch('/api/brain/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          intent: intent.trim(),
          payload: parsedSeries.length >= 2 ? { historicSeries: parsedSeries } : undefined,
          mode: thinkingMode,
          maxRefinementCycles: thinkingMode === 'xhigh' ? 2 : 1,
          verifyIndependently,
          includeLiveSearch,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Cortexis dispatch failed.');
      }
      setDispatchResult(data as CortexisDispatchResponse);
      await loadAll();
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Unable to execute Brain task.');
    } finally {
      setDispatching(false);
    }
  }

  async function handleStoreMemory() {
    if (!memContent.trim() || savingMem) return;
    setSavingMem(true);
    try {
      const res = await fetch('/api/brain/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: memCategory,
          content: memContent.trim(),
          importance: 0.8,
        }),
      });
      if (res.ok) {
        setMemContent('');
        await loadAll();
      }
    } finally {
      setSavingMem(false);
    }
  }

  async function handleDeleteMemory(id: string) {
    await fetch(`/api/brain/memory/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadAll();
  }

  async function handleRunForecast() {
    if (!forecastStatement.trim() || runningForecast) return;
    setRunningForecast(true);
    try {
      const series = forecastSeries
        .split(/[\s,]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n));
      await fetch('/api/brain/forecasts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          statement: forecastStatement.trim(),
          numericSeries: series.length >= 3 ? series : undefined,
          baselineProbability: Number(forecastProb) || 0.6,
        }),
      });
      setForecastStatement('');
      await loadAll();
    } finally {
      setRunningForecast(false);
    }
  }

  async function handleResolveForecast(forecastId: string, actualOccurred: boolean) {
    await fetch('/api/brain/forecasts/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forecastId, actualOccurred }),
    });
    await loadAll();
  }

  async function handleResolveApproval(id: string, decision: 'approve' | 'reject') {
    await fetch(`/api/brain/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    await loadAll();
  }

  return (
    <div className="relative z-[1] mx-auto w-full max-w-6xl px-6 py-8 space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-slate-200 dark:border-slate-800 pb-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-white text-balance">
            Cortexis GENESIS Brain Module
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            15-engine cognitive orchestrator wired directly to live web search, live news, football
            intelligence, Monte Carlo forecasting, verification, and persistent memory.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
          <span>
            Engines:{' '}
            <strong className="font-semibold text-slate-900 dark:text-white">
              {status?.counts.submodules ?? 15}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Tools:{' '}
            <strong className="font-semibold text-slate-900 dark:text-white">{status?.counts.tools ?? 0}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Memories:{' '}
            <strong className="font-semibold text-slate-900 dark:text-white">
              {status?.counts.memories ?? memories.length}
            </strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            Forecasts:{' '}
            <strong className="font-semibold text-slate-900 dark:text-white">
              {status?.counts.forecasts ?? forecasts.length}
            </strong>
          </span>
          <button
            type="button"
            onClick={loadAll}
            disabled={loadingStatus}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loadingStatus ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1">
        <button
          type="button"
          onClick={() => setPanelTab('orchestrator')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            panelTab === 'orchestrator'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Brain className="h-3.5 w-3.5" aria-hidden="true" />
          Cognitive Dispatch
        </button>
        <button
          type="button"
          onClick={() => setPanelTab('oracle')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            panelTab === 'oracle'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
          Oracle Forecasts ({forecasts.length})
        </button>
        <button
          type="button"
          onClick={() => setPanelTab('memory')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            panelTab === 'memory'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Database className="h-3.5 w-3.5" aria-hidden="true" />
          Persistent Memory ({memories.length})
        </button>
        <button
          type="button"
          onClick={() => setPanelTab('tools')}
          className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
            panelTab === 'tools'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
          Bound Tools &amp; Modules
        </button>
      </div>

      {/* PANEL 1: COGNITIVE DISPATCH */}
      {panelTab === 'orchestrator' && (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5 space-y-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap gap-1.5">
                {PRESET_TASKS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setIntent(preset.intent);
                      setSeriesInput(preset.series);
                      setThinkingMode(preset.mode);
                      setIncludeLiveSearch(preset.liveSearch);
                    }}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div>
                <label
                  htmlFor="cortexis-intent"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Task Intent
                </label>
                <textarea
                  id="cortexis-intent"
                  rows={4}
                  value={intent}
                  onChange={(e) => setIntent(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="cortexis-series"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Optional Numeric Series (for Monte Carlo &amp; OLS Trend)
                </label>
                <input
                  id="cortexis-series"
                  type="text"
                  value={seriesInput}
                  onChange={(e) => setSeriesInput(e.target.value)}
                  placeholder="e.g. 180, 210, 245, 290, 340"
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="thinking-mode"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Thinking Mode
                  </label>
                  <select
                    id="thinking-mode"
                    value={thinkingMode}
                    onChange={(e) =>
                      setThinkingMode(e.target.value as 'fast' | 'balanced' | 'high' | 'xhigh')
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                  >
                    <option value="fast">Fast</option>
                    <option value="balanced">Balanced</option>
                    <option value="high">High</option>
                    <option value="xhigh">X-High (Deepest)</option>
                  </select>
                </div>

                <div className="flex flex-col justify-end gap-2 pb-1">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700 select-none">
                    <input
                      type="checkbox"
                      checked={includeLiveSearch}
                      onChange={(e) => setIncludeLiveSearch(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                    />
                    Live web grounding
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-700 select-none">
                    <input
                      type="checkbox"
                      checked={verifyIndependently}
                      onChange={(e) => setVerifyIndependently(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                    />
                    Independent verify
                  </label>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDispatchTask}
                disabled={dispatching || !intent.trim()}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:opacity-50"
              >
                {dispatching ? (
                  <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="h-4 w-4" aria-hidden="true" />
                )}
                {dispatching ? 'Running 15-Engine Pipeline...' : 'Process with Cortexis Brain'}
              </button>
            </div>
          </div>

          <div className="lg:col-span-7 space-y-4">
            {dispatchError && (
              <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                {dispatchError}
              </div>
            )}

            {!dispatchResult ? (
              <div className="flex min-h-[340px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
                <Brain className="h-6 w-6 text-slate-400" aria-hidden="true" />
                <h2 className="mt-3 text-base font-semibold text-slate-900">
                  Cortexis GENESIS Brain Ready
                </h2>
                <p className="mt-1 max-w-md text-sm text-slate-500">
                  Run a task to execute multi-engine reasoning, epistemic verification, Monte Carlo
                  simulation, and live web/football tool grounding.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {/* Summary Telemetry */}
                <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 text-xs text-slate-600 tabular-nums">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900">
                        {dispatchResult.modelUsed}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="capitalize">{dispatchResult.mode} mode</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        Verify:{' '}
                        <strong className="text-slate-900">
                          {Math.round(dispatchResult.verification.overallScore * 100)}%
                        </strong>{' '}
                        ({dispatchResult.verification.logicalConsistency.replace(/_/g, ' ')})
                      </span>
                    </div>
                    {dispatchResult.routing && (
                      <span className="font-mono text-slate-500">
                        {dispatchResult.routing.totalLatencyMs} ms
                      </span>
                    )}
                  </div>

                  <div className="whitespace-pre-wrap text-sm leading-relaxed text-slate-800">
                    {dispatchResult.output}
                  </div>
                </div>

                {/* Oracle Details & Verification Grid */}
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  {dispatchResult.oracleDetails && (
                    <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5 text-xs tabular-nums">
                      <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                        <TrendingUp className="h-3.5 w-3.5 text-blue-600" aria-hidden="true" />
                        Oracle Quantitative Details
                      </div>
                      {dispatchResult.oracleDetails.timeSeriesTrend && (
                        <div className="text-slate-600">
                          Trend:{' '}
                          <strong className="capitalize text-slate-900">
                            {dispatchResult.oracleDetails.timeSeriesTrend.direction}
                          </strong>{' '}
                          (slope {dispatchResult.oracleDetails.timeSeriesTrend.slope.toFixed(2)},
                          next {dispatchResult.oracleDetails.timeSeriesTrend.nextEstimate.toFixed(1)})
                        </div>
                      )}
                      {dispatchResult.oracleDetails.monteCarlo && (
                        <div className="text-slate-600">
                          Monte Carlo ({dispatchResult.oracleDetails.monteCarlo.trials} trials): P50{' '}
                          <strong className="text-slate-900">
                            {dispatchResult.oracleDetails.monteCarlo.p50.toFixed(2)}
                          </strong>{' '}
                          · P90 {dispatchResult.oracleDetails.monteCarlo.p90.toFixed(2)} · P95{' '}
                          {dispatchResult.oracleDetails.monteCarlo.p95.toFixed(2)}
                        </div>
                      )}
                      <div className="space-y-1 pt-1 border-t border-slate-100">
                        {dispatchResult.oracleDetails.scenarios.slice(0, 3).map((s, idx) => (
                          <div key={idx} className="flex justify-between gap-2 text-slate-700">
                            <span className="truncate">{s.outcome}</span>
                            <span className="font-mono font-semibold text-slate-900 shrink-0">
                              {Math.round(s.probability * 100)}%
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2.5 text-xs">
                    <div className="flex items-center gap-1.5 font-semibold text-slate-900">
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                      Epistemic &amp; Capability Audit
                    </div>
                    <div className="text-slate-600 tabular-nums">
                      Math checks: {dispatchResult.verification.mathChecksPassed}/
                      {dispatchResult.verification.mathChecksRun} passed
                    </div>
                    {dispatchResult.capabilityAudit && (
                      <div className="space-y-1 text-slate-600">
                        <div>
                          Executed:{' '}
                          <span className="font-mono text-slate-900">
                            {dispatchResult.capabilityAudit.directExecuted.join(', ') || 'core'}
                          </span>
                        </div>
                        {dispatchResult.capabilityAudit.externalToolsRequired.length > 0 && (
                          <div>
                            External needed:{' '}
                            <span className="font-mono text-amber-700">
                              {dispatchResult.capabilityAudit.externalToolsRequired.join(', ')}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                    {dispatchResult.liveGrounding?.didSearch && (
                      <div className="pt-1 border-t border-slate-100 text-slate-600">
                        Live web sources: {dispatchResult.liveGrounding.sourcesCount} via{' '}
                        {dispatchResult.liveGrounding.provider}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* PANEL 2: ORACLE FORECASTS & APPROVALS */}
      {panelTab === 'oracle' && (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5 space-y-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <h2 className="text-sm font-semibold text-slate-900">
                Record Calibrated Oracle Forecast
              </h2>
              <div>
                <label
                  htmlFor="forecast-stmt"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Forecast Statement
                </label>
                <input
                  id="forecast-stmt"
                  type="text"
                  value={forecastStatement}
                  onChange={(e) => setForecastStatement(e.target.value)}
                  placeholder="e.g. Q1 p95 latency stays below 400ms"
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="forecast-prob"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Probability (0.05–0.95)
                  </label>
                  <input
                    id="forecast-prob"
                    type="text"
                    value={forecastProb}
                    onChange={(e) => setForecastProb(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs focus:border-blue-600 focus:outline-none"
                  />
                </div>
                <div>
                  <label
                    htmlFor="forecast-series"
                    className="block text-xs font-semibold text-slate-700 mb-1"
                  >
                    Numeric Series (optional)
                  </label>
                  <input
                    id="forecast-series"
                    type="text"
                    value={forecastSeries}
                    onChange={(e) => setForecastSeries(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={handleRunForecast}
                disabled={runningForecast || !forecastStatement.trim()}
                className="w-full rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {runningForecast ? 'Simulating...' : 'Run Monte Carlo & Save Forecast'}
              </button>
            </div>

            {approvals.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
                <h2 className="text-sm font-semibold text-slate-900">
                  Human-in-the-Loop Approvals ({approvals.length})
                </h2>
                <div className="divide-y divide-slate-100">
                  {approvals.map((app) => (
                    <div key={app.id} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="text-xs">
                        <div className="font-mono font-semibold text-slate-900">
                          {app.toolName}
                        </div>
                        <div className="text-slate-500">{app.reason}</div>
                      </div>
                      {app.status === 'pending' ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleResolveApproval(app.id, 'approve')}
                            className="rounded border border-emerald-200 bg-emerald-50 p-1.5 text-emerald-700 hover:bg-emerald-100"
                            aria-label="Approve"
                          >
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleResolveApproval(app.id, 'reject')}
                            className="rounded border border-red-200 bg-red-50 p-1.5 text-red-700 hover:bg-red-100"
                            aria-label="Reject"
                          >
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      ) : (
                        <span className="text-[11px] font-medium capitalize text-slate-500">
                          {app.status}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="lg:col-span-7 space-y-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 tabular-nums">
                <span className="font-semibold text-slate-900">
                  Forecast Ledger ({forecasts.length})
                </span>
                <span>
                  Resolved: {calibration?.resolvedCount ?? 0} · Mean Brier:{' '}
                  {calibration?.meanBrierScore !== null && calibration?.meanBrierScore !== undefined
                    ? calibration.meanBrierScore.toFixed(4)
                    : '—'}
                </span>
              </div>

              {forecasts.length === 0 ? (
                <p className="text-sm text-slate-500 py-6 text-center">
                  No forecasts recorded yet. Create one on the left to track Brier calibration.
                </p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {forecasts.map((f) => (
                    <div key={f.id} className="py-3 flex items-center justify-between gap-4 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-900">{f.statement}</div>
                        <div className="mt-0.5 text-slate-500 tabular-nums">
                          Predicted: {Math.round(f.predictedProbability * 100)}% (95% CI{' '}
                          {Math.round(f.confidenceInterval[0] * 100)}–
                          {Math.round(f.confidenceInterval[1] * 100)}%)
                          {f.resolved && f.brierScore !== undefined
                            ? ` · Brier ${f.brierScore.toFixed(4)} (${f.actualOccurred ? 'Occurred' : 'Did not occur'})`
                            : ''}
                        </div>
                      </div>
                      {!f.resolved && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleResolveForecast(f.id, true)}
                            className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Occurred
                          </button>
                          <button
                            type="button"
                            onClick={() => handleResolveForecast(f.id, false)}
                            className="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Missed
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* PANEL 3: PERSISTENT MEMORY */}
      {panelTab === 'memory' && (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
              <h2 className="text-sm font-semibold text-slate-900">Store Persistent Memory</h2>
              <div>
                <label
                  htmlFor="mem-cat"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Category
                </label>
                <select
                  id="mem-cat"
                  value={memCategory}
                  onChange={(e) =>
                    setMemCategory(
                      e.target.value as
                        | 'knowledge'
                        | 'preference'
                        | 'project'
                        | 'episodic'
                        | 'procedural',
                    )
                  }
                  className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800"
                >
                  <option value="knowledge">Knowledge</option>
                  <option value="preference">Preference</option>
                  <option value="project">Project</option>
                  <option value="episodic">Episodic</option>
                  <option value="procedural">Procedural</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="mem-content"
                  className="block text-xs font-semibold text-slate-700 mb-1"
                >
                  Memory Content
                </label>
                <textarea
                  id="mem-content"
                  rows={3}
                  value={memContent}
                  onChange={(e) => setMemContent(e.target.value)}
                  placeholder="Save team preference, research fact, or operational constraint..."
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-600 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={handleStoreMemory}
                disabled={savingMem || !memContent.trim()}
                className="w-full rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
              >
                {savingMem ? 'Saving...' : 'Save to .brain-data/memory.json'}
              </button>
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white">
              {memories.length === 0 ? (
                <div className="p-8 text-center text-sm text-slate-500">
                  No memories stored yet.
                </div>
              ) : (
                memories.map((m) => (
                  <div key={m.id} className="flex items-start justify-between gap-4 p-4 text-xs">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-slate-500">
                        <span className="font-semibold uppercase text-slate-800">{m.category}</span>
                        <span aria-hidden="true">·</span>
                        <span>{new Date(m.createdAt).toLocaleDateString()}</span>
                      </div>
                      <p className="text-sm text-slate-900">{m.content}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteMemory(m.id)}
                      aria-label="Delete memory"
                      className="rounded p-1.5 text-slate-400 hover:bg-slate-100 hover:text-red-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* PANEL 4: BOUND TOOLS & SUBMODULES */}
      {panelTab === 'tools' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Wrench className="h-4 w-4 text-blue-600" aria-hidden="true" />
              Bound Host &amp; Action Tools ({status?.boundTools.length ?? 0})
            </div>
            <div className="divide-y divide-slate-100">
              {(status?.boundTools ?? []).map((tool) => (
                <div key={tool.name} className="py-2.5 text-xs space-y-0.5">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-slate-900">{tool.name}</span>
                    <span className="text-slate-500">
                      {tool.domain}
                      {tool.requiresApproval ? ' · approval-gated' : ''}
                      {tool.sandboxed ? ' · sandboxed' : ''}
                    </span>
                  </div>
                  <p className="text-slate-600">{tool.description}</p>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Activity className="h-4 w-4 text-emerald-600" aria-hidden="true" />
              Active Cognitive Engines ({status?.submodules.length ?? 0})
            </div>
            <div className="divide-y divide-slate-100">
              {(status?.submodules ?? []).map((mod) => (
                <div key={mod.kind} className="py-2 flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-900">{mod.name}</span>
                  <span className="font-mono text-slate-500">
                    {mod.kind} · v{mod.version}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
