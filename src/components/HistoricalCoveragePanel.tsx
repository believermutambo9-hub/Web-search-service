import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Database,
  Download,
  FileSpreadsheet,
  RefreshCw,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import type {
  HistoricalImportResult,
  LeagueHistoryCoverageResponse,
} from '../types/chat';
import { loadCoverageCache, saveCoverageCache } from '../utils/offlineStorage';

interface HistoricalCoveragePanelProps {
  active: boolean;
}

const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const LEAGUE_OPTIONS = [
  { key: 'AUTO', label: 'Auto (Read from CSV / JSON)' },
  { key: 'PL', label: 'PL — English Premier League' },
  { key: 'ELC', label: 'ELC — English Championship' },
  { key: 'PD', label: 'PD — Spanish La Liga' },
  { key: 'SA', label: 'SA — Italian Serie A' },
  { key: 'BL1', label: 'BL1 — German Bundesliga' },
  { key: 'FL1', label: 'FL1 — French Ligue 1' },
  { key: 'MX1', label: 'MX1 — Mexican Liga BBVA MX' },
  { key: 'KR1', label: 'KR1 — South Korean K League 1' },
] as const;

const CSV_TEMPLATE_CONTENT = [
  'Date,League,Season,HomeTeam,AwayTeam,FTHG,FTAG,HTHG,HTAG,HC,AC,HS,AS,HST,AST,HF,AF,HY,AY,HR,AR',
  '15/03/2026,PL,2026,Arsenal,Chelsea,2,1,1,0,7,4,15,9,6,3,11,13,2,3,0,0',
  '16/03/2026,MX1,2026,Club America,Guadalajara,1,1,0,1,5,6,12,10,4,5,14,12,3,2,0,1',
].join('\n');

export function HistoricalCoveragePanel({ active }: HistoricalCoveragePanelProps) {
  const [coverage, setCoverage] = useState<LeagueHistoryCoverageResponse | null>(
    () => loadCoverageCache(),
  );
  const [loadingCoverage, setLoadingCoverage] = useState(false);
  const [coverageError, setCoverageError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [leagueOverride, setLeagueOverride] = useState<string>('AUTO');
  const [seasonOverride, setSeasonOverride] = useState<string>('');
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<HistoricalImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [templateDownloaded, setTemplateDownloaded] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchCoverage = useCallback(async () => {
    setLoadingCoverage(true);
    setCoverageError(null);
    try {
      const res = await fetch('/api/archive/history-coverage');
      if (!res.ok) {
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          setCoverageError('Offline mode — showing saved league coverage.');
        } else {
          setCoverageError(`Unable to load league coverage (HTTP ${res.status}).`);
        }
        return;
      }
      const data = (await res.json()) as LeagueHistoryCoverageResponse;
      setCoverage(data);
      saveCoverageCache(data);
    } catch (err) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setCoverageError('Offline mode — showing saved league coverage.');
      } else {
        setCoverageError(
          err instanceof Error ? err.message : 'Failed to load league history coverage.',
        );
      }
    } finally {
      setLoadingCoverage(false);
    }
  }, []);

  // Lazy load ONLY when Advanced Controls & Diagnostics drawer is expanded
  useEffect(() => {
    if (!active) return;
    void fetchCoverage();
  }, [active, fetchCoverage]);

  const acceptCandidateFile = useCallback((file: File | null) => {
    setImportError(null);
    setImportResult(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith('.csv') && !lowerName.endsWith('.json')) {
      setSelectedFile(null);
      setImportError('Only .csv or .json files are supported.');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setSelectedFile(null);
      setImportError('File exceeds the 15 MB upload limit.');
      return;
    }
    setSelectedFile(file);
  }, []);

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] || null;
    acceptCandidateFile(f);
    e.target.value = '';
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const f = e.dataTransfer?.files?.[0] || null;
    acceptCandidateFile(f);
  };

  const handleImportSubmit = async () => {
    if (!selectedFile || importing) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setImportError('Offline mode — importing into SQLite requires connection to the local server.');
      return;
    }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    setErrorsExpanded(false);

    try {
      const formData = new FormData();
      formData.append('file', selectedFile, selectedFile.name);
      if (leagueOverride && leagueOverride !== 'AUTO') {
        formData.append('leagueKeyOverride', leagueOverride);
      }
      if (seasonOverride.trim()) {
        formData.append('seasonOverride', seasonOverride.trim());
      }

      const res = await fetch('/api/archive/import-history', {
        method: 'POST',
        body: formData,
      });
      const data = (await res.json()) as HistoricalImportResult;
      if (!res.ok || !data.ok) {
        setImportError(data?.error || `Import failed (HTTP ${res.status}).`);
        return;
      }

      setImportResult(data);
      setSelectedFile(null);
      await fetchCoverage();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to import historical dataset.');
    } finally {
      setImporting(false);
    }
  };

  const handleDownloadTemplate = () => {
    const blob = new Blob([CSV_TEMPLATE_CONTENT], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'apex90-history-template.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setTemplateDownloaded(true);
    window.setTimeout(() => setTemplateDownloaded(false), 2200);
  };

  const leagues = coverage?.leagues ?? [];
  const totals = coverage?.totals;

  return (
    <div className="pt-3.5 space-y-3">
      {/* Header + Meta Line */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
            <Database className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span>Historical Match &amp; Stat Coverage</span>
          </div>
          <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {totals
              ? `${totals.leaguesCount} Leagues · ${totals.totalMatches} Matches · Last Synced: ${coverage?.lastSyncedAtCat || 'Not synced yet'}`
              : loadingCoverage
                ? 'Loading league SQLite coverage...'
                : 'SQLite local history status'}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleDownloadTemplate}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700/70"
          >
            {templateDownloaded ? (
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            ) : (
              <Download className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            )}
            {templateDownloaded ? 'Template downloaded ✓' : 'Download CSV Template'}
          </button>

          <button
            type="button"
            onClick={() => void fetchCoverage()}
            disabled={loadingCoverage}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 hover:underline disabled:opacity-50 dark:text-emerald-400"
          >
            <RefreshCw
              className={`h-3 w-3 ${loadingCoverage ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {loadingCoverage ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Zero-Quota CSV / JSON Drag-and-Drop Uploader */}
      <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50 space-y-2.5">
        <div
          role="button"
          tabIndex={0}
          onClick={() => fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          aria-label="Drop CSV or JSON historical match file to import"
          className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-3 py-3 text-center transition-colors ${
            isDragging
              ? 'border-emerald-600 bg-emerald-50/60 dark:border-emerald-400 dark:bg-emerald-950/30'
              : 'border-slate-300 bg-white/80 hover:border-emerald-600 dark:border-slate-700 dark:bg-slate-800/70 dark:hover:border-emerald-500'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            onChange={handleFileInputChange}
            className="hidden"
          />
          <div className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
            <FileSpreadsheet className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            {selectedFile ? (
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                {selectedFile.name} ({Math.max(1, Math.round(selectedFile.size / 1024))} KB)
              </span>
            ) : (
              <span>Drop CSV or JSON history file here, or click to browse (max 15 MB · 0 API quota)</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="hist-league-override" className="font-medium text-slate-600 dark:text-slate-300">
              League:
            </label>
            <select
              id="hist-league-override"
              value={leagueOverride}
              onChange={(e) => setLeagueOverride(e.target.value)}
              className="h-7 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-800 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            >
              {LEAGUE_OPTIONS.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.label}
                </option>
              ))}
            </select>

            <label htmlFor="hist-season-override" className="font-medium text-slate-600 dark:text-slate-300">
              Season:
            </label>
            <input
              id="hist-season-override"
              type="text"
              value={seasonOverride}
              onChange={(e) => setSeasonOverride(e.target.value)}
              placeholder="Auto (e.g. 2026)"
              className="h-7 w-28 rounded-md border border-slate-200 bg-white px-2 text-[11px] text-slate-800 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
            />
          </div>

          <button
            type="button"
            disabled={!selectedFile || importing}
            onClick={() => void handleImportSubmit()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-emerald-600 px-3 text-[11px] font-semibold text-white transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Upload className="h-3 w-3" aria-hidden="true" />
            {importing ? 'Importing...' : 'Import to SQLite'}
          </button>
        </div>

        <p className="text-[10px] text-slate-500 dark:text-slate-400">
          Required: <span className="font-mono">Date, League, HomeTeam, AwayTeam, FTHG, FTAG</span> · Optional stats (leave blank if unavailable):{' '}
          <span className="font-mono">HTHG/HTAG, HC/AC (Corners), HS/AS/HST/AST (Shots), HF/AF (Fouls), HY/AY/HR/AR (Cards)</span>
        </p>

        {importError && (
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-rose-700 dark:text-rose-400">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{importError}</span>
          </div>
        )}

        {importResult && importResult.ok && (
          <div className="rounded-md border border-emerald-200 bg-emerald-50/70 px-2.5 py-2 text-[11px] text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200 space-y-1">
            <div className="font-mono tabular-nums font-semibold">
              Imported {importResult.importedNew} new · {importResult.skippedDuplicates} duplicates skipped · {importResult.statsUpgraded} stats upgraded · API quota used: {importResult.apiQuotaUsed}
            </div>
            <div className="text-[10px] font-mono tabular-nums text-emerald-800 dark:text-emerald-300">
              Verified feeds added — Cards: {importResult.withCardStats} · Corners: {importResult.withCornerStats} · Shots: {importResult.withShotStats}
              {importResult.rejectedCount > 0 ? ` · Rejected: ${importResult.rejectedCount}` : ''}
            </div>

            {importResult.aliasAudit && (
              <div className="border-t border-emerald-200/80 pt-1 text-[10px] font-mono tabular-nums dark:border-emerald-900/50 space-y-1">
                <div>
                  Team Alias Validation — Mapped by Alias: {importResult.aliasAudit.mappedByAlias} · Already Canonical: {importResult.aliasAudit.alreadyCanonical} · Unmapped Suspicious:{' '}
                  <span
                    className={
                      importResult.aliasAudit.unmappedCount > 0
                        ? 'font-semibold text-amber-800 dark:text-amber-300'
                        : ''
                    }
                  >
                    {importResult.aliasAudit.unmappedCount}
                  </span>
                </div>
                {importResult.aliasAudit.unmappedSamples &&
                  importResult.aliasAudit.unmappedSamples.length > 0 && (
                    <div className="text-amber-900 dark:text-amber-200">
                      Review:{' '}
                      {importResult.aliasAudit.unmappedSamples
                        .slice(0, 8)
                        .map((s) => `[${s.league}] ${s.raw} (×${s.count})`)
                        .join(' · ')}
                      {importResult.aliasAudit.unmappedSamples.length > 8
                        ? ` · +${importResult.aliasAudit.unmappedSamples.length - 8} more`
                        : ''}
                    </div>
                  )}
              </div>
            )}

            {importResult.rejectedCount > 0 && importResult.sampleErrors.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setErrorsExpanded((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-[10px] font-semibold underline"
                >
                  {errorsExpanded ? (
                    <ChevronUp className="h-3 w-3" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3 w-3" aria-hidden="true" />
                  )}
                  {errorsExpanded ? 'Hide rejected row reasons' : `Inspect ${importResult.sampleErrors.length} rejected row sample(s)`}
                </button>
                {errorsExpanded && (
                  <ul className="mt-1 space-y-0.5 pl-4 list-disc text-[10px] text-rose-700 dark:text-rose-300">
                    {importResult.sampleErrors.map((errLine, idx) => (
                      <li key={idx}>{errLine}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {coverageError && (
        <div className="text-xs text-rose-700 dark:text-rose-400">{coverageError}</div>
      )}

      {/* Horizontally Scrollable League Coverage Table */}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/70">
        <table className="w-full min-w-[660px] text-left text-[11px]">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/90 text-[10px] uppercase tracking-wide text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
              <th className="px-2.5 py-2 font-semibold">League</th>
              <th className="px-2 py-2 font-semibold text-right">Matches</th>
              <th className="px-2 py-2 font-semibold text-right">Goals / HT</th>
              <th className="px-2 py-2 font-semibold text-right">Corners</th>
              <th className="px-2 py-2 font-semibold text-right">Shots</th>
              <th className="px-2 py-2 font-semibold text-right">Cards / Bookings</th>
              <th className="px-2.5 py-2 font-semibold text-right">Latest Match (CAT)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80 font-mono tabular-nums">
            {leagues.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-4 text-center font-sans text-slate-500 dark:text-slate-400">
                  {loadingCoverage ? 'Loading SQLite league history...' : 'No leagues recorded yet.'}
                </td>
              </tr>
            ) : (
              leagues.map((row) => {
                const isZero = row.totalMatches === 0;
                return (
                  <tr
                    key={row.leagueKey}
                    className={
                      isZero
                        ? 'bg-rose-50/40 dark:bg-rose-950/15'
                        : 'hover:bg-slate-50/80 dark:hover:bg-slate-800/40'
                    }
                  >
                    <td className="px-2.5 py-1.5 font-sans">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        {row.leagueName}
                      </div>
                      <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400">
                        {row.leagueKey} · {row.country}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 text-right font-semibold text-slate-900 dark:text-white">
                      {row.totalMatches}
                    </td>
                    <td className="px-2 py-1.5 text-right text-slate-700 dark:text-slate-300">
                      {row.goalsReady} / {row.htReady}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <span
                        className={
                          row.cornersUnlocked
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                        }
                      >
                        {row.cornersNonNull}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 text-right text-slate-700 dark:text-slate-300">
                      {row.shotsNonNull}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <span
                        className={
                          row.bookingsUnlocked
                            ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                            : 'text-amber-700 dark:text-amber-400'
                        }
                      >
                        {row.cardsNonNull} · {row.bookingsUnlocked ? '✅ Ready' : '⛔ Low'}
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 text-right text-slate-500 dark:text-slate-400">
                      {row.latestMatchDateCat || '—'}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
