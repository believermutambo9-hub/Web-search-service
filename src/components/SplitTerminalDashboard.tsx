import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { ApexStreamClient, type StreamFrame, type VerdictState } from '../lib/streamClient';
import {
  SUPPORTED_MARKET_KEYS,
  validateProductionFormInput,
  validateScreenshotUpload,
  validateStreamEvent,
  type MarketOddsDraft,
} from '../lib/validators';

type InputMode = 'structured' | 'screenshot';
type ConnectionState = 'idle' | 'streaming' | 'reconnecting' | 'complete' | 'aborted' | 'error';

function createOddsDraft(index: number): MarketOddsDraft {
  const preset = SUPPORTED_MARKET_KEYS[index % SUPPORTED_MARKET_KEYS.length];
  return {
    id: `line-${Date.now()}-${index}`,
    market_key: preset.key,
    line_value: String(preset.defaultLine),
    over_odds: '1.95',
    under_odds: '1.90',
    is_locked: false,
    provider_source: 'manual_input',
  };
}

const DEFAULT_ODDS_ROWS: MarketOddsDraft[] = [
  {
    id: 'init-goals',
    market_key: 'match_goals_ou',
    line_value: '2.5',
    over_odds: '1.95',
    under_odds: '1.90',
    is_locked: false,
    provider_source: 'manual_input',
  },
];

function getVerdictBannerStyle(verdict: VerdictState): string {
  switch (verdict) {
    case 'PUBLISH':
      return 'border-emerald-300 bg-emerald-50/85 text-emerald-950 dark:border-emerald-700/70 dark:bg-emerald-950/40 dark:text-emerald-100';
    case 'PASS':
      return 'border-amber-300 bg-amber-50/85 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-100';
    case 'ERROR':
      return 'border-rose-300 bg-rose-50/85 text-rose-950 dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-100';
    default:
      return 'border-slate-300 bg-slate-100/85 text-slate-900 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-100';
  }
}

export function SplitTerminalDashboard() {
  const [inputMode, setInputMode] = useState<InputMode>('structured');
  const [fixtureId, setFixtureId] = useState<string>('2026-12-20__arsenal__vs__chelsea');
  const [homeTeam, setHomeTeam] = useState<string>('Arsenal');
  const [awayTeam, setAwayTeam] = useState<string>('Chelsea');
  const [edgeThresholdPct, setEdgeThresholdPct] = useState<string>('4');
  const [oddsRows, setOddsRows] = useState<MarketOddsDraft[]>(DEFAULT_ODDS_ROWS);

  const [screenshotFile, setScreenshotFile] = useState<File | null>(null);
  const [screenshotNote, setScreenshotNote] = useState<string | null>(null);
  const [extractingScreenshot, setExtractingScreenshot] = useState<boolean>(false);

  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [statusNote, setStatusNote] = useState<string>('Ready to validate payload and stream SSE verdict.');
  const [frames, setFrames] = useState<StreamFrame[]>([]);

  const clientRef = useRef<ApexStreamClient | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stopStream = useCallback(() => {
    clientRef.current?.abort('Stream cancelled by operator.');
    setConnectionState((prev) => (prev === 'streaming' || prev === 'reconnecting' ? 'aborted' : prev));
    setStatusNote('Stream aborted.');
  }, []);

  useEffect(() => {
    return () => {
      clientRef.current?.abort('Split Terminal unmounted.');
    };
  }, []);

  const addOddsRow = () => {
    setOddsRows((prev) => [...prev, createOddsDraft(prev.length)]);
  };

  const updateOddsRow = (id: string, patch: Partial<MarketOddsDraft>) => {
    setOddsRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const removeOddsRow = (id: string) => {
    setOddsRows((prev) => prev.filter((row) => row.id !== id));
  };

  const handleReset = () => {
    stopStream();
    setFixtureId('2026-12-20__arsenal__vs__chelsea');
    setHomeTeam('Arsenal');
    setAwayTeam('Chelsea');
    setEdgeThresholdPct('4');
    setOddsRows(DEFAULT_ODDS_ROWS);
    setScreenshotFile(null);
    setScreenshotNote(null);
    setValidationErrors([]);
    setFrames([]);
    setConnectionState('idle');
    setStatusNote('Ready to validate payload and stream SSE verdict.');
  };

  const handleRunStream = useCallback(async () => {
    const check = validateProductionFormInput({
      fixtureId,
      homeTeam,
      awayTeam,
      edgeThresholdPct,
      oddsRows,
    });

    if (!check.ok || !check.value) {
      setValidationErrors([...check.errors]);
      return;
    }

    setValidationErrors([]);
    clientRef.current?.abort('Starting new evaluation stream.');

    const client = new ApexStreamClient();
    clientRef.current = client;
    setFrames([]);
    setConnectionState('streaming');
    setStatusNote('Opening SSE stream to Production Engine...');

    try {
      for await (const frame of client.stream({
        url: '/api/production-engine/stream',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(check.value),
        validateEvent: validateStreamEvent,
        maxRetries: 3,
        onOpen: () => {
          setConnectionState('streaming');
          setStatusNote('Connected · receiving validated SSE frames...');
        },
        onReconnect: (attempt, delayMs, reason) => {
          setConnectionState('reconnecting');
          setStatusNote(`Reconnecting (${attempt}) in ${delayMs}ms: ${reason}`);
        },
        onError: (errFrame) => {
          if (!errFrame.retryable) {
            setConnectionState('error');
            setStatusNote(errFrame.rationale);
          }
        },
      })) {
        setFrames((prev) => [...prev, frame]);
        if (frame.stage === 'verdict') {
          if (frame.verdict === 'ERROR') {
            setConnectionState('error');
            setStatusNote(frame.rationale);
          } else {
            setConnectionState('complete');
            setStatusNote(`Completed with verdict: ${frame.verdict}`);
          }
        }
      }
    } finally {
      if (clientRef.current === client) {
        clientRef.current = null;
      }
    }
  }, [fixtureId, homeTeam, awayTeam, edgeThresholdPct, oddsRows]);

  const handleScreenshotSelect = async (file: File | null) => {
    const check = validateScreenshotUpload(file);
    if (!check.ok) {
      setScreenshotFile(null);
      setScreenshotNote(null);
      setValidationErrors([check.reason]);
      return;
    }

    setValidationErrors([]);
    setScreenshotFile(check.value);
    setScreenshotNote('Extracting fixture metadata from screenshot...');
    setExtractingScreenshot(true);

    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            resolve(reader.result);
          } else {
            reject(new Error('Could not read image data.'));
          }
        };
        reader.onerror = () => reject(new Error('Failed to read image file.'));
        reader.readAsDataURL(check.value);
      });
      const base64Data = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;

      const res = await fetch('/api/predict-screenshot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          imageBase64: base64Data,
          mimeType: check.value.type,
          fileName: check.value.name,
        }),
      });
      const payload = (await res.json()) as {
        ok?: boolean;
        readable?: boolean;
        unreadableReason?: string | null;
        extraction?: {
          fixtures?: Array<{ homeTeam?: string; awayTeam?: string; matchDateCat?: string }>;
        };
        results?: Array<{ homeTeam?: string; awayTeam?: string }>;
        error?: string;
      };
      const first =
        payload.extraction?.fixtures?.[0] ||
        payload.results?.[0];
      if (!res.ok || !payload.ok || !first?.homeTeam || !first?.awayTeam) {
        setScreenshotNote(
          payload.unreadableReason ||
            payload.error ||
            'No legible fixture detected in screenshot. Switch to Fixture & Odds to enter manually.',
        );
      } else {
        const slug = `${String(first.homeTeam).toLowerCase().replace(/[^a-z0-9]+/g, '-')}` +
          `__vs__${String(first.awayTeam).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        setFixtureId(slug);
        setHomeTeam(first.homeTeam);
        setAwayTeam(first.awayTeam);
        setScreenshotNote(`Loaded "${first.homeTeam} vs ${first.awayTeam}" into the input terminal. Add odds lines or stream directly for auto-PASS.`);
        setInputMode('structured');
      }
    } catch {
      setScreenshotNote('Network error while reading screenshot.');
    } finally {
      setExtractingScreenshot(false);
    }
  };

  const terminalVerdict = useMemo(() => {
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      const f = frames[i];
      if (f.stage === 'verdict') return f;
    }
    return null;
  }, [frames]);

  const processingFrames = useMemo(() => frames.filter((f) => f.stage === 'processing'), [frames]);
  const baselineFrames = useMemo(() => frames.filter((f) => f.stage === 'baseline_comparison'), [frames]);
  const edgeFrames = useMemo(() => frames.filter((f) => f.stage === 'edge_calculation'), [frames]);

  const isActive = connectionState === 'streaming' || connectionState === 'reconnecting';

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-4 px-3 py-4 sm:px-5 lg:px-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-800">
        <div>
          <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
            Apex 90 Split Production Terminal
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Strict payload validation, real SQLite stage-1 baselines, 1 / Odds variance gating, and live SSE streaming.
          </p>
        </div>
        <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
          <span
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-semibold ${
              isActive
                ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                : connectionState === 'error'
                  ? 'border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                  : 'border-slate-200 bg-white text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            <Activity className={`h-3.5 w-3.5 ${isActive ? 'animate-pulse' : ''}`} aria-hidden="true" />
            <span className="uppercase">{connectionState}</span>
          </span>
          <span className="text-slate-500 dark:text-slate-400">{frames.length} frames</span>
        </div>
      </div>

      {/* Split Pane Grid */}
      <div className="grid flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
        {/* LEFT INPUT TERMINAL */}
        <section
          aria-label="Left Input Terminal"
          className="flex flex-col gap-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900/75 lg:col-span-5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
              Input Terminal
            </span>
            <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800/80">
              <button
                type="button"
                onClick={() => setInputMode('structured')}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  inputMode === 'structured'
                    ? 'bg-white text-slate-950 shadow-sm dark:bg-slate-900 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                Fixture &amp; Odds
              </button>
              <button
                type="button"
                onClick={() => setInputMode('screenshot')}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                  inputMode === 'screenshot'
                    ? 'bg-white text-slate-950 shadow-sm dark:bg-slate-900 dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                Screenshot
              </button>
            </div>
          </div>

          {inputMode === 'screenshot' ? (
            <div className="space-y-3">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="sr-only"
                onChange={(e) => void handleScreenshotSelect(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={extractingScreenshot}
                className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/70 px-4 py-8 text-center transition-colors hover:border-emerald-500 hover:bg-emerald-50/40 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950/40 dark:hover:border-emerald-500/70"
              >
                <Upload className="h-6 w-6 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <div className="text-xs font-semibold text-slate-900 dark:text-white">
                  {extractingScreenshot ? 'Extracting fixture...' : 'Upload match screenshot (PNG, JPEG, WebP)'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Validated client-side · max 10 MB
                </div>
              </button>
              {screenshotFile && (
                <div className="font-mono text-[11px] text-slate-600 dark:text-slate-300">
                  File: {screenshotFile.name} ({Math.round(screenshotFile.size / 1024)} KB)
                </div>
              )}
              {screenshotNote && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200">
                  {screenshotNote}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">Fixture ID</span>
                  <input
                    type="text"
                    value={fixtureId}
                    onChange={(e) => setFixtureId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">Edge Gate (%)</span>
                  <input
                    type="number"
                    min={1}
                    max={25}
                    step={0.5}
                    value={edgeThresholdPct}
                    onChange={(e) => setEdgeThresholdPct(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 tabular-nums focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">Home Team</span>
                  <input
                    type="text"
                    value={homeTeam}
                    onChange={(e) => setHomeTeam(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-slate-600 dark:text-slate-300">Away Team</span>
                  <input
                    type="text"
                    value={awayTeam}
                    onChange={(e) => setAwayTeam(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                  />
                </label>
              </div>

              <div className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    Market Odds Lines ({oddsRows.length})
                  </span>
                  <button
                    type="button"
                    onClick={addOddsRow}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                  >
                    <Plus className="h-3 w-3" aria-hidden="true" />
                    Add Line
                  </button>
                </div>

                {oddsRows.length === 0 ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                    No odds lines added. Running the stream now triggers Rule 1 automatic PASS with zero calculations.
                  </div>
                ) : (
                  <div className="max-h-60 space-y-2 overflow-y-auto pr-0.5">
                    {oddsRows.map((row) => (
                      <div
                        key={row.id}
                        className="grid grid-cols-12 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50/70 p-2 dark:border-slate-800 dark:bg-slate-950/40"
                      >
                        <select
                          aria-label="Market key"
                          value={row.market_key}
                          onChange={(e) => {
                            const found = SUPPORTED_MARKET_KEYS.find((m) => m.key === e.target.value);
                            updateOddsRow(row.id, {
                              market_key: e.target.value,
                              line_value: found ? String(found.defaultLine) : row.line_value,
                            });
                          }}
                          className="col-span-5 rounded border border-slate-200 bg-white px-1.5 py-1 text-[11px] text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        >
                          {SUPPORTED_MARKET_KEYS.map((m) => (
                            <option key={m.key} value={m.key}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          step="0.5"
                          aria-label="Line value"
                          placeholder="Line"
                          value={row.line_value}
                          onChange={(e) => updateOddsRow(row.id, { line_value: e.target.value })}
                          className="col-span-2 rounded border border-slate-200 bg-white px-1.5 py-1 font-mono text-[11px] tabular-nums text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                        <input
                          type="number"
                          step="0.01"
                          aria-label="Over odds"
                          placeholder="Over"
                          value={row.over_odds}
                          onChange={(e) => updateOddsRow(row.id, { over_odds: e.target.value })}
                          className="col-span-2 rounded border border-slate-200 bg-white px-1.5 py-1 font-mono text-[11px] tabular-nums text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                        <input
                          type="number"
                          step="0.01"
                          aria-label="Under odds"
                          placeholder="Under"
                          value={row.under_odds}
                          onChange={(e) => updateOddsRow(row.id, { under_odds: e.target.value })}
                          className="col-span-2 rounded border border-slate-200 bg-white px-1.5 py-1 font-mono text-[11px] tabular-nums text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          aria-label="Remove line"
                          onClick={() => removeOddsRow(row.id)}
                          className="col-span-1 flex items-center justify-center rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/50"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {validationErrors.length > 0 && (
            <div className="space-y-1 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/40 dark:text-rose-200">
              {validationErrors.map((err, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{err}</span>
                </div>
              ))}
            </div>
          )}

          <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
            <button
              type="button"
              onClick={() => (isActive ? stopStream() : void handleRunStream())}
              className={`inline-flex flex-1 min-h-[38px] items-center justify-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold text-white transition-colors ${
                isActive
                  ? 'bg-rose-600 hover:bg-rose-700'
                  : 'bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:text-slate-950 dark:hover:bg-emerald-400'
              }`}
            >
              {isActive ? (
                <>
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Abort Stream</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Run Live Stream</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleReset}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Reset
            </button>
          </div>
        </section>

        {/* RIGHT LIVE TERMINAL */}
        <section
          aria-label="Right Live Terminal"
          className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900/75 lg:col-span-7"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5 dark:border-slate-800">
            <span className="font-mono text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200">
              Live SSE Verdict Terminal
            </span>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">{statusNote}</span>
          </div>

          {terminalVerdict && (
            <div className={`rounded-xl border px-3.5 py-3 space-y-2 ${getVerdictBannerStyle(terminalVerdict.verdict)}`}>
              <div className="flex items-start gap-2">
                {terminalVerdict.verdict === 'PUBLISH' ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                )}
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-wide opacity-75">
                    Terminal Verdict · {terminalVerdict.verdict}
                  </div>
                  <div className="mt-0.5 font-mono text-xs font-bold break-words">
                    {terminalVerdict.rationale}
                  </div>
                </div>
              </div>
              {'metrics' in terminalVerdict && terminalVerdict.metrics && (
                <div className="flex flex-wrap gap-2 font-mono text-[10px] tabular-nums">
                  {Object.entries(terminalVerdict.metrics).map(([k, v]) => (
                    <span
                      key={k}
                      className="rounded border border-current/15 bg-white/60 px-2 py-0.5 dark:bg-slate-900/50"
                    >
                      {k}: <strong>{String(v)}</strong>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {frames.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50/50 py-14 text-center dark:border-slate-800 dark:bg-slate-950/30">
              <div className="font-mono text-xs font-semibold text-slate-600 dark:text-slate-300">
                Awaiting SSE stream
              </div>
              <div className="mt-1 max-w-sm text-[11px] text-slate-500 dark:text-slate-400">
                Submit a fixture on the left to stream validated processing, baseline_comparison, edge_calculation, and verdict frames in real time.
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 overflow-y-auto">
              {processingFrames.length > 0 && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <div className="mb-1.5 font-mono text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400">
                    Stage 1 · Processing ({processingFrames.length})
                  </div>
                  <div className="space-y-1 font-mono text-[11px]">
                    {processingFrames.map((f, i) => (
                      <div key={f.id || i} className="flex flex-wrap justify-between gap-2 text-slate-700 dark:text-slate-200">
                        <span className="font-semibold text-slate-900 dark:text-white">{f.step}</span>
                        <span className="text-right text-slate-600 dark:text-slate-300">{f.message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {baselineFrames.length > 0 && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <div className="mb-1.5 font-mono text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400">
                    Stage 2 · Baseline Comparison ({baselineFrames.length})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left font-mono text-[11px] tabular-nums">
                      <thead>
                        <tr className="border-b border-slate-200 text-[10px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                          <th className="py-1 pr-2 font-medium">Metric</th>
                          <th className="py-1 px-2 text-right font-medium">Baseline</th>
                          <th className="py-1 px-2 text-right font-medium">Implied (1/Odds)</th>
                          <th className="py-1 pl-2 text-right font-medium">Delta</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/70 dark:divide-slate-800/70">
                        {baselineFrames.map((f, i) => (
                          <tr key={f.id || i}>
                            <td className="py-1 pr-2 font-sans font-medium text-slate-800 dark:text-slate-100">
                              {f.metric}
                            </td>
                            <td className="py-1 px-2 text-right">
                              {f.baselineValue.toFixed(2)}
                              {f.unit || ''}
                            </td>
                            <td className="py-1 px-2 text-right">
                              {f.currentValue.toFixed(2)}
                              {f.unit || ''}
                            </td>
                            <td
                              className={`py-1 pl-2 text-right font-bold ${
                                f.delta >= 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-rose-700 dark:text-rose-400'
                              }`}
                            >
                              {f.delta >= 0 ? '+' : ''}
                              {f.delta.toFixed(2)}
                              {f.unit || ''}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {edgeFrames.length > 0 && (
                <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/40">
                  <div className="mb-1.5 font-mono text-[10px] font-bold uppercase text-slate-500 dark:text-slate-400">
                    Stage 3 · Edge Gate Evaluation ({edgeFrames.length})
                  </div>
                  <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
                    {edgeFrames.map((f, i) => (
                      <div key={f.id || i} className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-sans font-medium text-slate-800 dark:text-slate-100">{f.label}</span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                            f.exceedsThreshold
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                              : 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                          }`}
                        >
                          {f.edgeValue >= 0 ? '+' : ''}
                          {f.edgeValue.toFixed(2)}% / ≥{f.threshold}%
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
