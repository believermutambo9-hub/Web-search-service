import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Database,
  GitMerge,
  Globe2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Upload,
} from 'lucide-react';

interface ProviderQuotaInfo {
  provider: string;
  label: string;
  kind: string;
  configured: boolean;
  envVarName: string;
  rateLimitNote: string;
  freeTierQuota: string;
  historicalCoverage: string;
  licensingNote: string;
  supportsEvents: boolean;
  supportsStats: boolean;
  supportsLive: boolean;
  statusNote: string;
}

interface ArchiveOverview {
  engine: string;
  timezoneStandard: string;
  partitioningMigration: string;
  adaptiveLivePollMs: number;
  counts: Record<string, number>;
  providers: ProviderQuotaInfo[];
}

interface ArchiveMatchItem {
  matchId: string;
  kickoffUtc: string;
  status: string;
  homeTeamName: string;
  awayTeamName: string;
  competitionName: string;
  competitionCategory: string;
  homeGoals: number | null;
  awayGoals: number | null;
  statsCompleteness: number;
  primaryProvider: string;
}

interface CheckpointItem {
  checkpointKey: string;
  provider: string;
  competitionId: string;
  seasonLabel: string;
  workerMode: string;
  cursor: string;
  status: string;
  recordsIngested: number;
  recordsSkipped: number;
  recordsQuarantined: number;
  circuitState: string;
  lastError: string;
  updatedAt: string;
}

interface QuarantineItem {
  quarantineId: number;
  provider: string;
  entityType: string;
  externalKey: string;
  errorCode: string;
  errorReason: string;
  retryCount: number;
  status: string;
  createdAt: string;
}

interface AliasItem {
  id: number;
  entityType: string;
  aliasRaw: string;
  canonicalId: string;
  countryHint: string;
  notes: string;
}

interface H2HResult {
  teamA: string;
  teamB: string;
  meetings: number;
  summary: { teamAWins: number; draws: number; teamBWins: number };
}

type PanelSection = 'overview' | 'search' | 'import' | 'ops';

const SAMPLE_CSV = `date,competition,season,home_team,away_team,fthg,ftag,hs,as,hst,ast,hc,ac,hf,af
2025-04-12,Premier League,2024-25,Arsenal,Brentford,1,1,14,9,5,3,8,4,9,11`;

export function GlobalArchiveView({ active }: { active: boolean }) {
  const [section, setSection] = useState<PanelSection>('overview');
  const [overview, setOverview] = useState<ArchiveOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveStatus, setLiveStatus] = useState<string>('Connecting to live stream...');

  // Search state
  const [teamQuery, setTeamQuery] = useState('');
  const [seasonQuery, setSeasonQuery] = useState('');
  const [fromQuery, setFromQuery] = useState('');
  const [toQuery, setToQuery] = useState('');
  const [matches, setMatches] = useState<ArchiveMatchItem[]>([]);
  const [matchTotal, setMatchTotal] = useState(0);
  const [h2hA, setH2hA] = useState('');
  const [h2hB, setH2hB] = useState('');
  const [h2hResult, setH2hResult] = useState<H2HResult | null>(null);

  // Import state
  const [importFormat, setImportFormat] = useState<'csv' | 'json' | 'statsbomb' | 'ndjson'>('csv');
  const [importPayload, setImportPayload] = useState(SAMPLE_CSV);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  // Ops state
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [quarantine, setQuarantine] = useState<QuarantineItem[]>([]);
  const [aliases, setAliases] = useState<AliasItem[]>([]);
  const [aliasRaw, setAliasRaw] = useState('');
  const [aliasCanonicalId, setAliasCanonicalId] = useState('');
  const [backfillComp, setBackfillComp] = useState('PL');
  const [opsMsg, setOpsMsg] = useState<string | null>(null);

  const safeJsonFetch = useCallback(async (url: string, init?: RequestInit) => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new Error(`Unexpected response (HTTP ${res.status}). Please retry.`);
      }
      const data = await res.json();
      return { res, data };
    } finally {
      window.clearTimeout(timer);
    }
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const { res, data } = await safeJsonFetch('/api/global-archive/overview');
      if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to load archive overview');
      setOverview(data as ArchiveOverview);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to reach global archive');
    } finally {
      setLoading(false);
    }
  }, [safeJsonFetch]);

  const loadOps = useCallback(async () => {
    try {
      const [cp, q, al] = await Promise.all([
        safeJsonFetch('/api/global-archive/checkpoints'),
        safeJsonFetch('/api/global-archive/quarantine'),
        safeJsonFetch('/api/global-archive/aliases'),
      ]);
      if (cp.data.ok) setCheckpoints(cp.data.items || []);
      if (q.data.ok) setQuarantine(q.data.items || []);
      if (al.data.ok) setAliases(al.data.items || []);
    } catch {
      // Non-fatal; ops banner handles action feedback
    }
  }, [safeJsonFetch]);

  const runMatchSearch = useCallback(async () => {
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (teamQuery.trim()) qs.set('team', teamQuery.trim());
      if (seasonQuery.trim()) qs.set('season', seasonQuery.trim());
      if (fromQuery.trim()) qs.set('from', fromQuery.trim());
      if (toQuery.trim()) qs.set('to', toQuery.trim());
      qs.set('limit', '30');
      const { res, data } = await safeJsonFetch(`/api/global-archive/matches?${qs.toString()}`);
      if (!res.ok || !data.ok) throw new Error(data.error || 'Match query failed');
      setMatches(data.items || []);
      setMatchTotal(data.total || 0);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Match query failed');
    }
  }, [teamQuery, seasonQuery, fromQuery, toQuery, safeJsonFetch]);

  const runH2hLookup = useCallback(async () => {
    if (!h2hA.trim() || !h2hB.trim()) return;
    setError(null);
    try {
      const qs = new URLSearchParams({ teamA: h2hA.trim(), teamB: h2hB.trim() });
      const { res, data } = await safeJsonFetch(`/api/global-archive/h2h?${qs.toString()}`);
      if (!res.ok || !data.ok) throw new Error(data.error || 'H2H lookup failed');
      setH2hResult(data as H2HResult);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'H2H lookup failed');
    }
  }, [h2hA, h2hB, safeJsonFetch]);

  useEffect(() => {
    if (!active) return;
    void loadOverview();
    void loadOps();
  }, [active, loadOverview, loadOps]);

  useEffect(() => {
    if (!active) return;
    const source = new EventSource('/api/global-archive/live/stream');
    source.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type?: string; summary?: string };
        if (msg.type === 'upsert') {
          setLiveStatus(msg.summary || 'Live sync upsert received');
          void loadOverview();
        } else if (msg.summary && msg.summary !== 'ping') {
          setLiveStatus('Live sync ready (adaptive cadence)');
        }
      } catch {
        // Ignore malformed SSE ping
      }
    };
    source.onerror = () => {
      setLiveStatus('Live stream reconnecting...');
    };
    return () => source.close();
  }, [active, loadOverview]);

  const handleImportSubmit = async () => {
    setImporting(true);
    setImportMsg(null);
    try {
      const { res, data } = await safeJsonFetch('/api/global-archive/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: importFormat, data: importPayload }),
      });
      if (!res.ok || !data.ok) throw new Error(data.error || 'Import failed');
      setImportMsg(
        `Committed (${data.checkpointKey}): ${data.ingested} upserted, ${data.skipped} deduped, ${data.quarantined} quarantined.`
      );
      void loadOverview();
      void loadOps();
    } catch (e) {
      setImportMsg(e instanceof Error ? e.message : 'Import error');
    } finally {
      setImporting(false);
    }
  };

  const handleAddAlias = async () => {
    if (!aliasRaw.trim() || !aliasCanonicalId.trim()) return;
    setOpsMsg(null);
    try {
      const { data } = await safeJsonFetch('/api/global-archive/aliases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entityType: 'team',
          aliasRaw: aliasRaw.trim(),
          canonicalId: aliasCanonicalId.trim(),
        }),
      });
      if (data.ok) {
        setOpsMsg(`Alias saved: "${aliasRaw.trim()}" → ${aliasCanonicalId.trim()}`);
        setAliasRaw('');
        setAliasCanonicalId('');
        void loadOps();
        void loadOverview();
      } else {
        setOpsMsg(data.error || 'Failed to save alias');
      }
    } catch (e) {
      setOpsMsg(e instanceof Error ? e.message : 'Failed to save alias');
    }
  };

  const handleBackfillStep = async () => {
    setOpsMsg(null);
    try {
      const { data } = await safeJsonFetch('/api/global-archive/backfill/step', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'football_data_org', competitionCode: backfillComp, workerMode: 'backfill' }),
      });
      if (data.ok) {
        setOpsMsg(`Backfill step (${data.status}): ${data.ingested} upserted, ${data.skipped} skipped, cursor=${data.nextCursor ?? 'done'}`);
      } else {
        setOpsMsg(data.message || data.error || `Status: ${data.status}`);
      }
      void loadOps();
      void loadOverview();
    } catch (e) {
      setOpsMsg(e instanceof Error ? e.message : 'Backfill step failed');
    }
  };

  const handleReplay = async (id: number) => {
    setOpsMsg(null);
    try {
      const { data } = await safeJsonFetch(`/api/global-archive/quarantine/${id}/replay`, { method: 'POST' });
      setOpsMsg(data.ok ? `Replayed quarantine #${id} successfully.` : `Replay failed: ${data.error}`);
      void loadOps();
      void loadOverview();
    } catch (e) {
      setOpsMsg(e instanceof Error ? e.message : `Replay failed for #${id}`);
    }
  };

  const c = overview?.counts || {};

  return (
    <div className="space-y-4">
      {/* Header & Section Switcher */}
      <div className="rounded-xl border border-slate-200 bg-white/95 p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900/85">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Globe2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-bold text-slate-950 dark:text-white">
                Global PostgreSQL Match Archive
              </h2>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                UTC TIMESTAMPTZ canonical store · Multi-API deduplication · Adaptive poll:{' '}
                {overview ? `${Math.round(overview.adaptiveLivePollMs / 1000)}s` : '—'} · {liveStatus}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadOverview();
              void loadOps();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-3 dark:border-slate-800">
          {([
            ['overview', 'Overview & Quotas', Database],
            ['search', 'Matches & H2H', Search],
            ['import', 'CSV / JSON / StatsBomb Import', Upload],
            ['ops', 'Checkpoints, Quarantine & Aliases', ShieldCheck],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSection(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                section === id
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
              }`}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-200">
            {error}
          </div>
        )}
      </div>

      {/* Section: Overview & Provider Quotas */}
      {section === 'overview' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-6">
            {[
              ['Confederations', c.confederations ?? 0],
              ['Competitions', c.competitions ?? 0],
              ['Teams', c.teams ?? 0],
              ['Matches', c.matches ?? 0],
              ['Events', c.events ?? 0],
              ['Team Stats', c.stats ?? 0],
              ['External Maps', c.externalIdMappings ?? 0],
              ['Alias Overrides', c.aliasOverrides ?? 0],
              ['Raw Payloads', c.rawPayloads ?? 0],
              ['Quarantine Pending', c.quarantinePending ?? 0],
              ['Live Matches', c.liveMatches ?? 0],
              ['Kickoff < 2h', c.upcomingWithin2h ?? 0],
            ].map(([label, val]) => (
              <div
                key={String(label)}
                className="rounded-xl border border-slate-200 bg-white/95 p-3 dark:border-slate-800 dark:bg-slate-900/80"
              >
                <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {label}
                </div>
                <div className="mt-1 text-lg font-bold tabular-nums text-slate-950 dark:text-white">
                  {Number(val).toLocaleString()}
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
            <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
              Provider Adapters, API Quotas &amp; Licensing Notes
            </h3>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              No single free API covers 100% of all-time matches worldwide. Combine open CSV/StatsBomb archives with live APIs for full coverage. Partitioned DDL migration:{' '}
              <code className="rounded bg-slate-100 px-1 py-0.5 text-[10px] dark:bg-slate-800">
                /db/migrations/canonical_global_archive.sql
              </code>
            </p>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[680px] text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[10px] uppercase tracking-wide text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    <th className="py-2 pr-3">Provider</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">Rate Limit / Quota</th>
                    <th className="py-2 pr-3">Historical Coverage</th>
                    <th className="py-2">Licensing</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {(overview?.providers || []).map((p) => (
                    <tr key={p.provider} className="align-top">
                      <td className="py-2.5 pr-3">
                        <div className="font-semibold text-slate-900 dark:text-white">{p.label}</div>
                        <div className="text-[10px] text-slate-500">{p.envVarName}</div>
                      </td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            p.configured
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          }`}
                        >
                          {p.configured ? 'Configured' : 'Optional / Unconfigured'}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-[11px] text-slate-600 dark:text-slate-300">
                        <div>{p.rateLimitNote}</div>
                        <div className="text-slate-400">{p.freeTierQuota}</div>
                      </td>
                      <td className="py-2.5 pr-3 text-[11px] text-slate-600 dark:text-slate-300">
                        {p.historicalCoverage}
                      </td>
                      <td className="py-2.5 text-[11px] text-slate-600 dark:text-slate-300">
                        {p.licensingNote}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Section: Fast Matches & H2H Search */}
      {section === 'search' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
            <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
              Query Matches (Team / Season / Date Range)
            </h3>
            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-5">
              <input
                value={teamQuery}
                onChange={(e) => setTeamQuery(e.target.value)}
                placeholder="Team name or ID"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <input
                value={seasonQuery}
                onChange={(e) => setSeasonQuery(e.target.value)}
                placeholder="Season (e.g. 2024-25)"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <input
                type="date"
                value={fromQuery}
                onChange={(e) => setFromQuery(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <input
                type="date"
                value={toQuery}
                onChange={(e) => setToQuery(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <button
                type="button"
                onClick={runMatchSearch}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                Search Archive
              </button>
            </div>
            <div className="mt-3 text-[11px] text-slate-500">
              {matchTotal} matching record(s) found.
            </div>
            {matches.length > 0 && (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[600px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-[10px] uppercase text-slate-500 dark:border-slate-800">
                      <th className="py-1.5 pr-2">Kickoff (UTC)</th>
                      <th className="py-1.5 pr-2">Competition</th>
                      <th className="py-1.5 pr-2">Fixture</th>
                      <th className="py-1.5 pr-2">Score</th>
                      <th className="py-1.5 pr-2">Completeness</th>
                      <th className="py-1.5">Provider</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {matches.map((m) => (
                      <tr key={m.matchId}>
                        <td className="py-2 pr-2 font-mono text-[11px]">{m.kickoffUtc.slice(0, 16).replace('T', ' ')}</td>
                        <td className="py-2 pr-2">{m.competitionName}</td>
                        <td className="py-2 pr-2 font-semibold">{m.homeTeamName} vs {m.awayTeamName}</td>
                        <td className="py-2 pr-2 tabular-nums">
                          {m.homeGoals ?? '—'} - {m.awayGoals ?? '—'}
                        </td>
                        <td className="py-2 pr-2">{m.statsCompleteness}%</td>
                        <td className="py-2 text-[10px] text-slate-500">{m.primaryProvider}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
              <GitMerge className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
              Head-to-Head History
            </h3>
            <div className="mt-2.5 flex flex-wrap gap-2">
              <input
                value={h2hA}
                onChange={(e) => setH2hA(e.target.value)}
                placeholder="Team A"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <input
                value={h2hB}
                onChange={(e) => setH2hB(e.target.value)}
                placeholder="Team B"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              />
              <button
                type="button"
                onClick={runH2hLookup}
                className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-emerald-600"
              >
                Lookup H2H
              </button>
            </div>
            {h2hResult && (
              <div className="mt-3 rounded-lg bg-slate-50 p-3 text-xs dark:bg-slate-800/60">
                <div className="font-semibold">
                  {h2hResult.teamA} vs {h2hResult.teamB} · {h2hResult.meetings} meeting(s)
                </div>
                <div className="mt-1 text-slate-600 dark:text-slate-300">
                  Wins: {h2hResult.summary.teamAWins} · Draws: {h2hResult.summary.draws} · Losses: {h2hResult.summary.teamBWins}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Section: Batch Importer */}
      {section === 'import' && (
        <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
          <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
            Idempotent Batch Importer (CSV / JSON / NDJSON / StatsBomb)
          </h3>
          <p className="mt-1 text-[11px] text-slate-500">
            Valid rows deduplicate and upsert cleanly with SHA-256 raw payload archiving. Malformed rows are isolated in dead-letter quarantine for review and replay.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {(['csv', 'json', 'statsbomb', 'ndjson'] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                onClick={() => setImportFormat(fmt)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-semibold uppercase ${
                  importFormat === fmt
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {fmt}
              </button>
            ))}
          </div>
          <textarea
            value={importPayload}
            onChange={(e) => setImportPayload(e.target.value)}
            rows={8}
            className="mt-3 w-full rounded-lg border border-slate-300 bg-slate-50 p-2.5 font-mono text-[11px] text-slate-900 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={importing}
              onClick={handleImportSubmit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              {importing ? 'Ingesting...' : 'Run Idempotent Import'}
            </button>
            {importMsg && <span className="text-xs text-slate-700 dark:text-slate-300">{importMsg}</span>}
          </div>
        </div>
      )}

      {/* Section: Checkpoints, Quarantine & Manual Alias Overrides */}
      {section === 'ops' && (
        <div className="space-y-4">
          {opsMsg && (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-200">
              {opsMsg}
            </div>
          )}

          {/* Backfill Step Runner & Alias Override */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
              <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                <Activity className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                Run Single Checkpointed Backfill Step
              </h3>
              <div className="mt-2.5 flex gap-2">
                <input
                  value={backfillComp}
                  onChange={(e) => setBackfillComp(e.target.value.toUpperCase())}
                  placeholder="Comp code (PL, PD, CL...)"
                  className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
                <button
                  type="button"
                  onClick={handleBackfillStep}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Step
                </button>
              </div>
              <div className="mt-3 max-h-48 space-y-1.5 overflow-y-auto">
                {checkpoints.length === 0 ? (
                  <p className="text-[11px] text-slate-500">No checkpoints recorded yet.</p>
                ) : (
                  checkpoints.map((cp) => (
                    <div
                      key={cp.checkpointKey}
                      className="rounded-lg border border-slate-200 p-2 text-[11px] dark:border-slate-800"
                    >
                      <div className="flex items-center justify-between font-semibold">
                        <span className="truncate">{cp.checkpointKey}</span>
                        <span className="text-[10px] uppercase text-emerald-600 dark:text-emerald-400">
                          {cp.status} · cb:{cp.circuitState}
                        </span>
                      </div>
                      <div className="text-slate-500">
                        in:{cp.recordsIngested} · skip:{cp.recordsSkipped} · q:{cp.recordsQuarantined} · cursor:{cp.cursor || 'done'}
                      </div>
                      {cp.lastError && <div className="text-rose-600">{cp.lastError}</div>}
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
              <h3 className="text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
                Manual Team Alias Override
              </h3>
              <div className="mt-2.5 flex flex-wrap gap-2">
                <input
                  value={aliasRaw}
                  onChange={(e) => setAliasRaw(e.target.value)}
                  placeholder="Raw alias (e.g. Man Utd)"
                  className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
                <input
                  value={aliasCanonicalId}
                  onChange={(e) => setAliasCanonicalId(e.target.value)}
                  placeholder="Canonical ID (team:club-manchester-united)"
                  className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                />
                <button
                  type="button"
                  onClick={handleAddAlias}
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-emerald-600"
                >
                  Save
                </button>
              </div>
              <div className="mt-3 max-h-48 space-y-1.5 overflow-y-auto">
                {aliases.length === 0 ? (
                  <p className="text-[11px] text-slate-500">No manual overrides configured.</p>
                ) : (
                  aliases.map((al) => (
                    <div key={al.id} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] dark:border-slate-800">
                      <span className="font-semibold">{al.aliasRaw}</span> → <code className="text-[10px]">{al.canonicalId}</code>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Dead-Letter Quarantine */}
          <div className="rounded-xl border border-slate-200 bg-white/95 p-4 dark:border-slate-800 dark:bg-slate-900/85">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700 dark:text-slate-300">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
              Dead-Letter Quarantine Payloads ({quarantine.length})
            </h3>
            {quarantine.length === 0 ? (
              <p className="mt-2 text-[11px] text-slate-500">Quarantine queue is empty.</p>
            ) : (
              <div className="mt-2 space-y-1.5">
                {quarantine.map((q) => (
                  <div
                    key={q.quarantineId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/50 p-2.5 text-[11px] dark:border-amber-900/50 dark:bg-amber-950/20"
                  >
                    <div>
                      <div className="font-semibold text-slate-900 dark:text-white">
                        #{q.quarantineId} · {q.provider} · {q.errorCode} ({q.status})
                      </div>
                      <div className="text-slate-600 dark:text-slate-300">
                        key={q.externalKey} — {q.errorReason}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleReplay(q.quarantineId)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      <RotateCcw className="h-3 w-3" aria-hidden="true" />
                      Replay
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
