import { useState } from 'react';
import { ArrowUpRight, Check, CheckCircle2, Copy, Download, Layers, ShieldAlert, TrendingUp } from 'lucide-react';
import type { FormResult, PredictionCardData, SearchSource } from '../types/chat';
import { MarkdownWithCitations } from './MarkdownWithCitations';
import { TeamCrest } from './TeamCrest';
import { TeamsPropsDrawer } from './TeamsPropsDrawer';
import { TeamPerformanceSparkline } from './TeamPerformanceSparkline';
import { WinProbabilityChart } from './WinProbabilityChart';
import { formatZambiaDateTimeCAT } from '../utils/zambiaTime';

interface PredictionCardProps {
  card: PredictionCardData;
  allSources?: SearchSource[];
  highlightedCitation?: number | null;
  onCitationHover?: (index: number | null) => void;
  onEvaluateTargetMarket?: (
    homeTeam: string,
    awayTeam: string,
    competition: string,
    targetMarket?: string,
  ) => void;
  onOpenMarketCatalog?: () => void;
}

function getSafeHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const RISK_TEXT_STYLES: Record<PredictionCardData['riskLevel'], string> = {
  Low: 'text-emerald-400',
  Medium: 'text-amber-300',
  High: 'text-rose-400',
};

const FORM_STYLES: Record<FormResult, string> = {
  W: 'bg-emerald-500 text-slate-950',
  D: 'bg-amber-400 text-slate-950',
  L: 'bg-rose-500 text-white',
};

function toFairOdds(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return '—';
  return (100 / percent).toFixed(2);
}

function formatLocalKickoff(kickoff: string): string {
  return formatZambiaDateTimeCAT(kickoff);
}

function escapeCsvCell(raw: string | number | boolean | null | undefined): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

function buildVerdictBrief(card: PredictionCardData): string {
  const kickoffCat = formatLocalKickoff(card.kickoff);
  const statusTag =
    card.dataStatus === 'NO_DATA' || card.dataStatus === 'UNVERIFIED' || card.verdictAction === 'PASS'
      ? `PASS (${card.dataStatus || 'UNVERIFIED'})`
      : card.decisionBadgeLabel || card.decision || 'REVIEW';
  const lines = [
    `${card.homeTeam.name} vs ${card.awayTeam.name}`,
    `${card.competition} · ${kickoffCat}`,
    `Decision: ${statusTag} · Volatility: ${card.riskLevel}`,
  ];
  if (card.picks?.primary) {
    lines.push(`Primary Pick: ${card.picks.primary.value} (${card.picks.primary.confidence})`);
  }
  if (card.topPick && (!card.picks?.primary || card.topPick.selection !== card.picks.primary.value)) {
    lines.push(`Top Catalog Pick: ${card.topPick.market} — ${card.topPick.selection} (${card.topPick.hitRate.toFixed(1)}%)`);
  }
  lines.push(`Verified Sources: ${card.sources.length}`);
  if (card.skipReason) {
    lines.push(`Note: ${card.skipReason}`);
  }
  return lines.join('\n');
}

function getVerdictTextStyle(verdict: string): string {
  const lower = verdict.toLowerCase();
  if (lower.includes('easiest') || lower.includes('safe alt')) {
    return 'text-teal-700 dark:text-cyan-300 font-semibold';
  }
  if (lower.includes('strong') || lower.includes('best')) {
    return 'text-emerald-700 dark:text-emerald-400 font-semibold';
  }
  if (lower.includes('lean') || lower.includes('runner')) {
    return 'text-blue-700 dark:text-blue-400 font-semibold';
  }
  if (lower.includes('skip') || lower.includes('pass') || lower.includes('avoid')) {
    return 'text-slate-400 dark:text-slate-500 font-medium';
  }
  return 'text-slate-700 dark:text-slate-300 font-medium';
}

function FormStrip({ form }: { form: FormResult[] }) {
  if (!form || form.length === 0) {
    return <span className="text-[11px] text-slate-400">Form unverified</span>;
  }

  return (
    <div className="flex items-center gap-1" title="Last 5 matches (oldest to newest)">
      {form.map((res, idx) => (
        <span
          key={`${res}-${idx}`}
          className={`inline-flex h-5 w-5 items-center justify-center rounded text-[10px] font-bold tabular-nums ${FORM_STYLES[res]}`}
        >
          {res}
        </span>
      ))}
    </div>
  );
}

export function PredictionCard({
  card,
  allSources,
  highlightedCitation,
  onCitationHover,
  onEvaluateTargetMarket,
  onOpenMarketCatalog,
}: PredictionCardProps) {
  const citationSources: SearchSource[] =
    allSources && allSources.length > 0
      ? allSources
      : card.sources.map((s) => ({
          title: s.title,
          url: s.url,
          snippet: '',
          favicon: s.favicon || '',
          provider: s.provider,
        }));

  const marketList = [card.picks.primary, card.picks.btts, card.picks.goals].filter(
    (p): p is NonNullable<typeof p> => Boolean(p),
  );
  const mismatch = card.mismatchSummary;
  const hasMismatch = Boolean(
    mismatch &&
      (mismatch.homeStrong.length > 0 ||
        mismatch.homeWeak.length > 0 ||
        mismatch.awayStrong.length > 0 ||
        mismatch.awayWeak.length > 0),
  );
  const analyzedMarkets = card.allAnalyzedMarkets ?? [];
  const catalogBreakdown = card.catalogBreakdown ?? [];
  const categoryCoverage = card.categoryCoverage ?? [];
  const totalCatalogCount = card.evaluatedCatalogCount || card.catalogTotalMarkets || 220;
  const requestedEvalList =
    card.requestedMarketEvaluations && card.requestedMarketEvaluations.length > 0
      ? card.requestedMarketEvaluations
      : card.requestedMarketEvaluation
        ? [card.requestedMarketEvaluation]
        : [];
  const [showAllScanned, setShowAllScanned] = useState(false);
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>('all');
  const [marketTableScope, setMarketTableScope] = useState<'eligible' | 'full_catalog'>('eligible');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const [activeCardTab, setActiveCardTab] = useState<'overview' | 'teams'>('overview');

  const safeFixtureId = (() => {
    const datePart = String(card.kickoff || '').slice(0, 10).replace(/[^0-9-]/g, '') || 'tbc';
    const hSlug = card.homeTeam.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'home';
    const aSlug = card.awayTeam.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'away';
    return `${datePart}__${hSlug}__vs__${aSlug}`;
  })();

  const handleCopyBrief = async () => {
    try {
      await navigator.clipboard.writeText(buildVerdictBrief(card));
      setCopyState('copied');
      window.setTimeout(() => setCopyState('idle'), 2000);
    } catch {
      setCopyState('error');
      window.setTimeout(() => setCopyState('idle'), 2500);
    }
  };

  const handleDownloadCsv = () => {
    const header = [
      'Category',
      'Market',
      'Selection',
      'Probability/Confidence',
      'Fair Odds',
      'Status/Rating',
      'Sample Found',
      'Sample Required',
    ];
    let rows: (string | number | null | undefined)[][] = [];
    if (catalogBreakdown.length > 0) {
      rows = catalogBreakdown.map((r) => [
        r.categoryName,
        r.marketName,
        r.selection || '—',
        r.probability !== null && Number.isFinite(r.probability) ? `${r.probability.toFixed(1)}%` : '—',
        r.probability !== null && Number.isFinite(r.probability) && r.probability > 0 ? toFairOdds(r.probability) : '—',
        r.availabilityStatus,
        r.foundCount,
        r.requiredCount,
      ]);
    } else if (analyzedMarkets.length > 0) {
      rows = analyzedMarkets.map((m) => [
        m.category,
        m.marketCategory || m.category,
        m.selection,
        m.confidence,
        '—',
        m.verdict,
        m.foundCount ?? '',
        m.requiredCount ?? '',
      ]);
    } else {
      rows = marketList.map((p) => [p.label, p.label, p.value, p.confidence, '—', card.decision || 'REVIEW', '', '']);
    }

    const csv = [header, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const slug = `${card.homeTeam.name}-vs-${card.awayTeam.name}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    link.href = url;
    link.download = `apex90-${slug || 'match'}-markets.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };
  const visibleAnalyzedMarkets = showAllScanned ? analyzedMarkets : analyzedMarkets.slice(0, 8);
  const filteredCatalogRows = catalogBreakdown.filter((row) => {
    if (selectedCategoryFilter !== 'all' && row.categoryId !== selectedCategoryFilter) return false;
    if (marketTableScope === 'eligible' && !row.predictable) return false;
    return true;
  });
  const visibleCatalogRows = showAllScanned ? filteredCatalogRows : filteredCatalogRows.slice(0, 12);
  const decision = card.decision;
  const isUnverifiedData =
    card.dataStatus === 'NO_DATA' ||
    card.dataStatus === 'UNVERIFIED' ||
    card.verdictAction === 'PASS';
  const decisionLabel = isUnverifiedData
    ? `PASS (${card.dataStatus || 'UNVERIFIED'})`
    : card.decisionBadgeLabel ||
      (decision === 'NO PICK' ? 'NO PICK (Insufficient Evidence)' : decision);

  const decisionBannerStyle = isUnverifiedData
    ? 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-100'
    : decision === 'STRONG PICK'
      ? 'border-emerald-300 bg-emerald-50 text-emerald-950 dark:border-emerald-700/70 dark:bg-emerald-950/50 dark:text-emerald-100'
      : decision === 'LEAN'
        ? 'border-blue-300 bg-blue-50 text-blue-950 dark:border-blue-700/70 dark:bg-blue-950/50 dark:text-blue-100'
        : 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-700/70 dark:bg-amber-950/50 dark:text-amber-100';

  const verdictToneClass =
    isUnverifiedData || card.predictable === false || decision === 'NO PICK'
      ? 'apex-verdict-skip'
      : decision === 'LEAN'
        ? 'apex-verdict-lean'
        : 'apex-verdict-strong';

  return (
    <section
      aria-label={`${card.homeTeam.name} vs ${card.awayTeam.name} Prediction Card`}
      className={`apex-glass-card apex-prediction-card animate-prediction-enter ${verdictToneClass} overflow-hidden rounded-xl border border-slate-200 divide-y divide-slate-200 dark:border-slate-800 dark:divide-slate-800/80`}
    >
      {/* Broadcast Matchday Header */}
      <div className="relative overflow-hidden bg-slate-950 text-white">
        <svg
          aria-hidden="true"
          viewBox="0 0 600 180"
          className="pointer-events-none absolute inset-0 h-full w-full opacity-[0.08]"
          preserveAspectRatio="xMidYMid slice"
        >
          <line x1="300" y1="0" x2="300" y2="180" stroke="#10b981" strokeWidth="1.5" />
          <circle cx="300" cy="90" r="42" fill="none" stroke="#10b981" strokeWidth="1.5" />
          <circle cx="300" cy="90" r="3" fill="#10b981" />
          <rect x="0" y="36" width="56" height="108" fill="none" stroke="#10b981" strokeWidth="1.2" />
          <rect x="544" y="36" width="56" height="108" fill="none" stroke="#10b981" strokeWidth="1.2" />
        </svg>

        <div className="relative flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5 text-xs sm:px-5">
          <div className="flex flex-wrap items-center gap-2 min-w-0 text-slate-300">
            <span className="truncate font-semibold text-white">{card.competition}</span>
            <span aria-hidden="true" className="text-slate-600">
              ·
            </span>
            <span className="tabular-nums text-slate-300">{formatLocalKickoff(card.kickoff)}</span>
          </div>
          <span
            className={`shrink-0 whitespace-nowrap font-mono text-[11px] font-semibold ${RISK_TEXT_STYLES[card.riskLevel]}`}
          >
            {card.riskLevel} Volatility
          </span>
        </div>

        <div className="relative grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 py-5 text-center sm:gap-4 sm:px-5 sm:py-6">
          <div className="flex flex-col items-center gap-2 min-w-0">
            <TeamCrest
              src={card.homeTeam.crestUrl}
              teamName={card.homeTeam.name}
              size="lg"
            />
            <div className="w-full truncate font-display text-xl font-bold tracking-tight text-white sm:text-[28px]">
              {card.homeTeam.name}
            </div>
            <div className="text-[11px] text-slate-400">Home</div>
            <FormStrip form={card.homeTeam.form} />
          </div>

          <div className="flex flex-col items-center gap-1 px-1 sm:px-2">
            <span className="font-display text-lg font-bold tracking-widest text-emerald-400 sm:text-xl">
              VS
            </span>
            <span className="font-mono text-[10px] text-slate-400 tabular-nums">
              {card.calibratedMarkets ? 'CALIBRATED' : '1X2 MODEL'}
            </span>
          </div>

          <div className="flex flex-col items-center gap-2 min-w-0">
            <TeamCrest
              src={card.awayTeam.crestUrl}
              teamName={card.awayTeam.name}
              size="lg"
            />
            <div className="w-full truncate font-display text-xl font-bold tracking-tight text-white sm:text-[28px]">
              {card.awayTeam.name}
            </div>
            <div className="text-[11px] text-slate-400">Away</div>
            <FormStrip form={card.awayTeam.form} />
          </div>
        </div>
      </div>

      {/* Match Card Tabs: Overview | Teams (27) */}
      <div className="flex items-center gap-4 border-b border-slate-200 bg-white/90 px-4 sm:px-5 dark:border-slate-800 dark:bg-slate-900/70" role="tablist" aria-label="Match detail sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeCardTab === 'overview'}
          onClick={() => setActiveCardTab('overview')}
          className={`border-b-2 py-2.5 text-xs font-semibold transition-colors ${
            activeCardTab === 'overview'
              ? 'border-emerald-600 text-emerald-700 dark:border-emerald-400 dark:text-emerald-300'
              : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
          }`}
        >
          Overview
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeCardTab === 'teams'}
          onClick={() => setActiveCardTab('teams')}
          className={`border-b-2 py-2.5 text-xs font-semibold transition-colors ${
            activeCardTab === 'teams'
              ? 'border-emerald-600 text-emerald-700 dark:border-emerald-400 dark:text-emerald-300'
              : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
          }`}
        >
          Teams (27)
        </button>
      </div>

      {activeCardTab === 'teams' ? (
        <TeamsPropsDrawer
          fixtureId={safeFixtureId}
          homeTeam={card.homeTeam.name}
          awayTeam={card.awayTeam.name}
          homeCrestUrl={card.homeTeam.crestUrl}
          awayCrestUrl={card.awayTeam.crestUrl}
          onSelectMarketKey={
            onEvaluateTargetMarket
              ? (marketKey) =>
                  onEvaluateTargetMarket(
                    card.homeTeam.name,
                    card.awayTeam.name,
                    card.competition,
                    marketKey,
                  )
              : undefined
          }
        />
      ) : (
        <>
      {/* Calibrated Evidence Gate Decision Strip */}
      {decisionLabel && (
        <div className="px-4 py-3.5 sm:px-5">
          <div
            className={`animate-verdict-strip-pulse rounded-lg border px-3.5 py-2.5 text-xs ${decisionBannerStyle}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono font-bold tracking-wide">
                {!isUnverifiedData && decision === 'STRONG PICK' ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                ) : !isUnverifiedData && decision === 'LEAN' ? (
                  <TrendingUp className="h-4 w-4 text-blue-700 dark:text-blue-400 shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
                )}
                <span>DECISION: {decisionLabel}</span>
              </div>
              {card.calibratedMarkets && (
                <span className="font-mono text-[11px] opacity-85 tabular-nums">
                  Completeness {card.calibratedMarkets.statsCompleteness}/100 · xG{' '}
                  {card.calibratedMarkets.expectedGoalsHome.toFixed(2)} -{' '}
                  {card.calibratedMarkets.expectedGoalsAway.toFixed(2)}
                </span>
              )}
            </div>
            {(card.dataSource || card.fetchedAt || card.dataStatus) && (
              <div className="mt-1 font-mono text-[10px] opacity-80 tabular-nums">
                {card.dataStatus ? `Status: ${card.dataStatus}` : null}
                {card.dataSource ? `${card.dataStatus ? ' · ' : ''}Source: ${card.dataSource}` : null}
                {card.fetchedAt
                  ? `${card.dataStatus || card.dataSource ? ' · ' : ''}Fetched: ${formatLocalKickoff(card.fetchedAt)}`
                  : null}
              </div>
            )}
            {isUnverifiedData && (
              <p className="mt-1.5 leading-relaxed text-amber-900 dark:text-amber-200">
                <strong className="font-semibold">Stage 4 PASS Enforced:</strong> Verified fixture data is missing or stale ({card.dataStatus || 'UNVERIFIED'}). No pick is issued.
              </p>
            )}
            {card.isCompleteCheck === false && card.checkStatus && (
              <p className="mt-1.5 leading-relaxed text-amber-900 dark:text-amber-200">
                <strong className="font-semibold">⏳ Incomplete Check:</strong> Missing{' '}
                {card.checkStatus.missingSources.join(', ') || 'pending sources'} (
                {card.checkStatus.completedCount}/{card.checkStatus.totalChecks} checks done). Do not treat as final.
              </p>
            )}
            {card.skipReason && (
              <p className="mt-1.5 leading-relaxed text-amber-900 dark:text-amber-200">
                <strong className="font-semibold">Why skipped:</strong> {card.skipReason}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Requested Target Market Evaluation(s) */}
      {requestedEvalList.length > 0 && (
        <div className="px-4 py-3.5 sm:px-5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <span>
              Requested Target Market ({requestedEvalList.length} of {totalCatalogCount} catalog markets)
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {onEvaluateTargetMarket && (
                <button
                  type="button"
                  onClick={() =>
                    onEvaluateTargetMarket(card.homeTeam.name, card.awayTeam.name, card.competition)
                  }
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                >
                  Scan All {totalCatalogCount} Markets (Auto)
                </button>
              )}
              {onOpenMarketCatalog && (
                <button
                  type="button"
                  onClick={onOpenMarketCatalog}
                  className="font-semibold text-blue-700 hover:underline dark:text-cyan-300"
                >
                  Browse All {totalCatalogCount}
                </button>
              )}
            </div>
          </div>

          {requestedEvalList.map((reqEval) => (
            <div
              key={reqEval.marketId || reqEval.marketName}
              className={`rounded-xl border px-3.5 py-3 text-xs space-y-2 ${
                reqEval.predictable
                  ? 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-800/70 dark:bg-emerald-950/35'
                  : 'border-amber-200 bg-amber-50/70 dark:border-amber-800/70 dark:bg-amber-950/35'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-slate-900 dark:text-white">
                  Target Market: {reqEval.marketName}
                  <span className="font-normal text-slate-500 dark:text-slate-400">
                    {' · '}
                    {reqEval.categoryName}
                  </span>
                </div>
                <span
                  className={`font-mono text-[11px] font-bold ${
                    reqEval.predictable
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-800 dark:text-amber-300'
                  }`}
                >
                  {reqEval.badge}
                </span>
              </div>

              {(reqEval.statDomain || reqEval.availabilityStatus) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-slate-600 dark:text-slate-300 tabular-nums">
                  {reqEval.statDomain && <span>Stat Feed: {reqEval.statDomain}</span>}
                  {reqEval.availabilityStatus && <span>Audit: {reqEval.availabilityStatus}</span>}
                  {typeof reqEval.foundCount === 'number' && typeof reqEval.requiredCount === 'number' && (
                    <span>
                      Records: {reqEval.foundCount} found / {reqEval.requiredCount} req
                    </span>
                  )}
                </div>
              )}

              {!reqEval.predictable ? (
                <p className="leading-relaxed text-amber-900 dark:text-amber-200">
                  {reqEval.reason}
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {reqEval.options.slice(0, 3).map((opt) => (
                    <div
                      key={opt.selection}
                      className="rounded-lg border border-emerald-200/80 bg-white/80 px-2.5 py-2 tabular-nums dark:border-emerald-800/60 dark:bg-slate-900/70"
                    >
                      <div className="font-semibold text-slate-900 dark:text-white truncate">
                        {opt.selection}
                      </div>
                      <div className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                        {opt.probability}% · Fair {opt.fairOdds}
                      </div>
                      <div className="mt-0.5 text-[10px] leading-snug text-slate-600 dark:text-slate-400">
                        {opt.rationale}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Calibrated 1X2, BTTS & Over/Under Probabilities */}
      <div className="px-4 py-4 space-y-3 sm:px-5">
        <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span className="font-semibold text-slate-800 dark:text-slate-100">
            Calibrated Probabilities &amp; Fair Implied Odds
          </span>
          <span className="font-mono text-[11px] tabular-nums">100% Normalized Split</span>
        </div>

        <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50/70 tabular-nums dark:divide-slate-700/80 dark:border-slate-700/80 dark:bg-slate-900/60">
          <div className="px-2.5 py-2.5 text-center sm:px-3">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
              1 · {card.homeTeam.short}
            </div>
            <div className="mt-0.5 font-display text-xl font-bold text-blue-700 dark:text-cyan-400">
              {card.probabilities.home}%
            </div>
            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              Fair {toFairOdds(card.probabilities.home)}
            </div>
          </div>

          <div className="px-2.5 py-2.5 text-center sm:px-3">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">X · Draw</div>
            <div className="mt-0.5 font-display text-xl font-bold text-slate-700 dark:text-slate-200">
              {card.probabilities.draw}%
            </div>
            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              Fair {toFairOdds(card.probabilities.draw)}
            </div>
          </div>

          <div className="px-2.5 py-2.5 text-center sm:px-3">
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
              2 · {card.awayTeam.short}
            </div>
            <div className="mt-0.5 font-display text-xl font-bold text-violet-700 dark:text-amber-300">
              {card.probabilities.away}%
            </div>
            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              Fair {toFairOdds(card.probabilities.away)}
            </div>
          </div>
        </div>

        <WinProbabilityChart
          homeTeam={card.homeTeam}
          awayTeam={card.awayTeam}
          probabilities={card.probabilities}
          calibratedMarkets={card.calibratedMarkets}
        />

        {card.calibratedMarkets && (
          <div className="grid grid-cols-2 gap-2.5 pt-1 text-xs tabular-nums">
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 flex items-center justify-between gap-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <span className="font-medium text-slate-600 dark:text-slate-400">BTTS Yes / No</span>
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {card.calibratedMarkets.bttsYes.toFixed(0)}% /{' '}
                {card.calibratedMarkets.bttsNo.toFixed(0)}%
              </span>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2 flex items-center justify-between gap-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <span className="font-medium text-slate-600 dark:text-slate-400">Over / Under 2.5</span>
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {card.calibratedMarkets.over25.toFixed(0)}% /{' '}
                {card.calibratedMarkets.under25.toFixed(0)}%
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Key Supporting Engine Metrics */}
      {card.supportingMetrics && card.supportingMetrics.length > 0 && (
        <div className="px-4 py-3.5 space-y-2 sm:px-5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800 dark:text-slate-100">Key Supporting Engine Metrics</span>
            {card.calibrationMetrics && (
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Walk-forward: {card.calibrationMetrics.walkForwardMatches} matches
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {card.supportingMetrics.map((m) => (
              <div
                key={m.label}
                className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2 tabular-nums dark:border-slate-700/80 dark:bg-slate-900/60"
              >
                <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">{m.label}</div>
                <div className="mt-0.5 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {m.value}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Historical Performance Trend Sparkline */}
      <TeamPerformanceSparkline homeTeam={card.homeTeam} awayTeam={card.awayTeam} />

      {/* 4-Pillar Intelligence Fusion */}
      {card.intelligencePillars && (
        <div className="px-4 py-3.5 space-y-2 sm:px-5">
          <span className="block text-xs font-semibold text-slate-800 dark:text-slate-100">
            4-Pillar Intelligence Fusion
          </span>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-xs">
            <div className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">Brain Engine</div>
              <div className="mt-0.5 font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                {card.intelligencePillars.brain}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">Historical Archive</div>
              <div className="mt-0.5 font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                {card.intelligencePillars.historical}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">Football API</div>
              <div className="mt-0.5 font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                {card.intelligencePillars.footballApi}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50/50 px-2.5 py-2 dark:border-slate-700/80 dark:bg-slate-900/60">
              <div className="text-[10px] font-medium text-slate-500 dark:text-slate-400">Live Web Search</div>
              <div className="mt-0.5 font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                {card.intelligencePillars.webSearch}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Easiest Outcome Across All Markets */}
      {card.easiestOutcome && (
        <div className="bg-teal-50/80 dark:bg-cyan-950/35 px-4 py-4 space-y-2 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-teal-900 dark:text-cyan-300">
              Easiest Outcome (All Markets) · {card.easiestOutcome.marketCategory}
            </span>
            <span className="font-mono font-semibold tabular-nums text-teal-800 dark:text-cyan-200">
              {card.easiestOutcome.confidence}
              {card.easiestOutcome.fairOdds ? ` · Fair ${card.easiestOutcome.fairOdds}` : ''}
            </span>
          </div>
          <div className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {card.easiestOutcome.selection}
          </div>
          {card.easiestOutcome.reason && (
            <div className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              <MarkdownWithCitations
                text={card.easiestOutcome.reason}
                sources={citationSources}
                onCitationHover={onCitationHover}
              />
            </div>
          )}
          {card.easyAlternatives && card.easyAlternatives.length > 0 && (
            <div className="pt-1.5 border-t border-teal-200/70 dark:border-cyan-800/50 grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              {card.easyAlternatives.map((alt) => (
                <div
                  key={`${alt.marketCategory}-${alt.selection}`}
                  className="rounded-lg border border-teal-200/80 bg-white/70 px-2.5 py-1.5 text-[11px] tabular-nums dark:border-cyan-800/60 dark:bg-slate-900/70"
                >
                  <div className="text-[10px] font-medium text-teal-700 dark:text-cyan-300">{alt.marketCategory}</div>
                  <div className="font-semibold text-slate-900 dark:text-white truncate">{alt.selection}</div>
                  <div className="font-mono text-[10px] text-slate-600 dark:text-slate-300">
                    {alt.probability}%{alt.fairOdds ? ` · Fair ${alt.fairOdds}` : ''}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* #1 Best Evidence Pick Ticket */}
      {card.bestEvidencePick && (
        <div
          className={`px-4 py-4 space-y-1.5 sm:px-5 ${
            decision === 'NO PICK'
              ? 'bg-amber-50/50 dark:bg-amber-950/25'
              : 'bg-emerald-50/70 dark:bg-emerald-950/30'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span
              className={`font-semibold ${
                decision === 'NO PICK'
                  ? 'text-amber-900 dark:text-amber-300'
                  : 'text-emerald-900 dark:text-emerald-300'
              }`}
            >
              Best Evidence Pick · {card.bestEvidencePick.marketCategory}
            </span>
            <span
              className={`font-mono font-semibold tabular-nums ${
                decision === 'NO PICK'
                  ? 'text-amber-800 dark:text-amber-200'
                  : 'text-emerald-700 dark:text-emerald-300'
              }`}
            >
              Confidence {card.bestEvidencePick.confidence}
            </span>
          </div>
          <div className="font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            {card.bestEvidencePick.selection}
          </div>
          {card.bestEvidencePick.evidenceRationale && (
            <div className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              <MarkdownWithCitations
                text={card.bestEvidencePick.evidenceRationale}
                sources={citationSources}
                onCitationHover={onCitationHover}
              />
            </div>
          )}
        </div>
      )}

      {/* Strong vs. Weak Team Mismatch Matrix */}
      {hasMismatch && mismatch && (
        <div className="px-4 py-4 space-y-2.5 sm:px-5">
          <span className="block text-xs font-semibold text-slate-800 dark:text-slate-100">
            Tactical Edge &amp; Mismatch Profile
          </span>
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-slate-50/50 sm:grid-cols-2 sm:divide-x sm:divide-y-0 dark:divide-slate-700/80 dark:border-slate-700/80 dark:bg-slate-900/50">
            <div className="p-3.5 space-y-2.5 text-xs">
              <div className="font-semibold text-slate-900 dark:text-white">{card.homeTeam.name} (Home)</div>
              {mismatch.homeStrong.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">Strengths</div>
                  <ul className="space-y-1 text-slate-700 dark:text-slate-300">
                    {mismatch.homeStrong.map((item, i) => (
                      <li key={i} className="leading-snug">
                        <MarkdownWithCitations
                          text={`• ${item}`}
                          sources={citationSources}
                          onCitationHover={onCitationHover}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {mismatch.homeWeak.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">Vulnerabilities</div>
                  <ul className="space-y-1 text-slate-700 dark:text-slate-300">
                    {mismatch.homeWeak.map((item, i) => (
                      <li key={i} className="leading-snug">
                        <MarkdownWithCitations
                          text={`• ${item}`}
                          sources={citationSources}
                          onCitationHover={onCitationHover}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="p-3.5 space-y-2.5 text-xs">
              <div className="font-semibold text-slate-900 dark:text-white">{card.awayTeam.name} (Away)</div>
              {mismatch.awayStrong.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">Strengths</div>
                  <ul className="space-y-1 text-slate-700 dark:text-slate-300">
                    {mismatch.awayStrong.map((item, i) => (
                      <li key={i} className="leading-snug">
                        <MarkdownWithCitations
                          text={`• ${item}`}
                          sources={citationSources}
                          onCitationHover={onCitationHover}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {mismatch.awayWeak.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">Vulnerabilities</div>
                  <ul className="space-y-1 text-slate-700 dark:text-slate-300">
                    {mismatch.awayWeak.map((item, i) => (
                      <li key={i} className="leading-snug">
                        <MarkdownWithCitations
                          text={`• ${item}`}
                          sources={citationSources}
                          onCitationHover={onCitationHover}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Full 220-Market Catalog Audit & Multi-Market Matrix */}
      <div className="px-4 py-4 space-y-3 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <span className="font-semibold text-slate-800 dark:text-slate-100">
              {categoryCoverage.length > 0
                ? `Full Catalog Scan (${totalCatalogCount} Markets · 7 Categories)`
                : analyzedMarkets.length > 0
                  ? 'Scanned Betting Markets'
                  : 'Key Market Projections'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
            {card.availabilityCounts ? (
              <span>
                {card.availabilityCounts.eligible} eligible · {card.availabilityCounts.low_sample_count} low sample ·{' '}
                {card.availabilityCounts.missing_stat_data} missing feed
              </span>
            ) : analyzedMarkets.length > 0 ? (
              <span>{analyzedMarkets.length} markets</span>
            ) : null}
            {onOpenMarketCatalog && (
              <button
                type="button"
                onClick={onOpenMarketCatalog}
                className="font-sans font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
              >
                All {totalCatalogCount}
              </button>
            )}
          </div>
        </div>

        {/* 7-Category Stat-Availability Grid */}
        {categoryCoverage.length > 0 && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {categoryCoverage.map((cat) => {
              const isSelectedCat = selectedCategoryFilter === cat.categoryId;
              const hasEligible = cat.eligibleCount > 0;
              return (
                <button
                  key={cat.categoryId}
                  type="button"
                  onClick={() => {
                    const next = isSelectedCat ? 'all' : cat.categoryId;
                    setSelectedCategoryFilter(next);
                    if (next !== 'all') {
                      setMarketTableScope('full_catalog');
                      setShowAllScanned(false);
                    }
                  }}
                  className={`rounded-lg border px-2.5 py-2 text-left text-[11px] transition-colors tabular-nums ${
                    isSelectedCat
                      ? 'border-emerald-600 bg-emerald-50/80 dark:border-emerald-500 dark:bg-emerald-950/40'
                      : 'border-slate-200 bg-slate-50/60 hover:border-slate-300 dark:border-slate-700/80 dark:bg-slate-900/60 dark:hover:border-slate-600'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {cat.categoryShortName}
                    </span>
                    <span
                      className={`font-mono text-[10px] font-semibold shrink-0 ${
                        hasEligible
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {cat.eligibleCount}/{cat.totalMarkets} ready
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[10px] text-slate-500 dark:text-slate-400">
                    {cat.topEligibleMarket
                      ? `Top: ${cat.topEligibleMarket.selection} (${cat.topEligibleMarket.probability}%)`
                      : cat.lowSampleCount > 0
                        ? `${cat.lowSampleCount} low sample · ${cat.missingStatDataCount} missing feed`
                        : `${cat.missingStatDataCount} missing stat feed`}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {catalogBreakdown.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setMarketTableScope('eligible');
                    setSelectedCategoryFilter('all');
                    setShowAllScanned(false);
                  }}
                  className={`rounded-md border px-2 py-1 font-semibold transition-colors ${
                    marketTableScope === 'eligible' && selectedCategoryFilter === 'all'
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                  }`}
                >
                  Eligible ({card.availabilityCounts?.eligible ?? analyzedMarkets.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMarketTableScope('full_catalog');
                    setShowAllScanned(false);
                  }}
                  className={`rounded-md border px-2 py-1 font-semibold transition-colors ${
                    marketTableScope === 'full_catalog'
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                  }`}
                >
                  All {totalCatalogCount} Catalog Markets
                </button>
                {selectedCategoryFilter !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setSelectedCategoryFilter('all')}
                    className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                  >
                    Clear Category
                  </button>
                )}
              </div>
              <span className="font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                Showing {visibleCatalogRows.length} of {filteredCatalogRows.length}
              </span>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700/80">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-400">
                    <th className="py-2 pl-3 pr-2 text-left font-medium">Market</th>
                    <th className="py-2 px-2 text-left font-medium">Projection / Stat Feed</th>
                    <th className="py-2 px-2 text-right font-medium">Prob</th>
                    <th className="py-2 pl-2 pr-3 text-right font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 tabular-nums dark:divide-slate-800/80">
                  {visibleCatalogRows.map((row) => (
                    <tr key={row.marketId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-2 pl-3 pr-2">
                        <div className="font-medium text-slate-800 dark:text-slate-200">{row.marketName}</div>
                        <div className="text-[10px] text-slate-400">{row.categoryName}</div>
                      </td>
                      <td className="py-2 px-2">
                        {row.predictable && row.selection ? (
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {row.selection}
                          </span>
                        ) : (
                          <span className="font-mono text-[11px] text-amber-800 dark:text-amber-300">
                            {row.statDomain} ({row.foundCount}/{row.requiredCount} logs)
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2 text-right font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {row.probability !== null ? `${row.probability}%` : '—'}
                      </td>
                      <td className="py-2 pl-2 pr-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <span
                            className={`text-[11px] font-semibold ${
                              row.predictable
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {row.predictable ? 'Eligible' : row.availabilityStatus}
                          </span>
                          {onEvaluateTargetMarket && (
                            <button
                              type="button"
                              onClick={() =>
                                onEvaluateTargetMarket(
                                  card.homeTeam.name,
                                  card.awayTeam.name,
                                  card.competition,
                                  row.marketName,
                                )
                              }
                              className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:border-emerald-600 hover:text-emerald-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-emerald-400"
                            >
                              Target
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {filteredCatalogRows.length > 12 && (
              <button
                type="button"
                onClick={() => setShowAllScanned((prev) => !prev)}
                className="text-xs font-medium text-blue-700 hover:underline dark:text-cyan-300"
              >
                {showAllScanned
                  ? 'Show top 12 markets'
                  : `Show all ${filteredCatalogRows.length} matching markets`}
              </button>
            )}
          </div>
        ) : analyzedMarkets.length > 0 ? (
          <div className="space-y-2">
            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700/80">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-400">
                    <th className="py-2 pl-3 pr-2 text-left font-medium">Market</th>
                    <th className="py-2 px-2 text-left font-medium">Projection</th>
                    <th className="py-2 px-2 text-right font-medium">Confidence</th>
                    <th className="py-2 pl-2 pr-3 text-right font-medium">Rating</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 tabular-nums dark:divide-slate-800/80">
                  {visibleAnalyzedMarkets.map((mkt, idx) => (
                    <tr key={`${mkt.category}-${mkt.selection}-${idx}`} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="py-2 pl-3 pr-2 text-slate-500 dark:text-slate-400">{mkt.category}</td>
                      <td className="py-2 px-2 font-semibold text-slate-900 dark:text-slate-100">{mkt.selection}</td>
                      <td className="py-2 px-2 text-right font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {mkt.confidence}
                      </td>
                      <td className={`py-2 pl-2 pr-3 text-right text-[11px] ${getVerdictTextStyle(mkt.verdict)}`}>
                        {mkt.verdict}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {analyzedMarkets.length > 8 && (
              <button
                type="button"
                onClick={() => setShowAllScanned((prev) => !prev)}
                className="text-xs font-medium text-blue-700 hover:underline dark:text-cyan-300"
              >
                {showAllScanned
                  ? 'Show top 8 scanned markets'
                  : `Show all ${analyzedMarkets.length} scanned markets`}
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-slate-50/70 sm:grid-cols-3 sm:divide-x sm:divide-y-0 dark:divide-slate-700/80 dark:border-slate-700/80 dark:bg-slate-900/60">
            {marketList.map((pick) => (
              <div key={pick.label} className="px-3 py-2.5 text-center">
                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">{pick.label}</div>
                <div className="mt-0.5 text-xs font-bold text-emerald-700 dark:text-emerald-400">{pick.value}</div>
                <div className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {pick.confidence}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Tactical Match Verdict */}
      <div className="px-4 py-4 space-y-3 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">Analyst &amp; Evidence Gate Explanation</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopyBrief}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {copyState === 'copied' ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{copyState === 'error' ? 'Copy failed' : 'Copy Brief'}</span>
                </>
              )}
            </button>
            <button
              type="button"
              onClick={handleDownloadCsv}
              className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>
        <div className="rounded-xl bg-slate-50 p-3.5 text-sm leading-relaxed text-slate-700 dark:bg-slate-900/70 dark:text-slate-300">
          <MarkdownWithCitations
            text={card.analysis}
            sources={citationSources}
            onCitationHover={onCitationHover}
          />
        </div>
      </div>

      {/* Verified Match Sources */}
      {card.sources.length > 0 && (
        <div className="px-4 py-4 space-y-2.5 sm:px-5">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-semibold text-slate-800 dark:text-slate-100">Verified Match Sources</span>
            <span className="font-mono text-[11px] tabular-nums">{card.sources.length} sources</span>
          </div>
          <div className="flex flex-wrap gap-2">
            {card.sources.map((src, idx) => {
              const safeHref = getSafeHref(src.url);
              if (!safeHref) return null;
              const num = src.index ?? idx + 1;
              const isHighlighted = highlightedCitation === num;
              return (
                <a
                  key={`${safeHref}-${num}`}
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={src.title}
                  className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                    isHighlighted
                      ? 'border-blue-600 bg-blue-50 text-blue-900 dark:border-cyan-400 dark:bg-cyan-950/60 dark:text-cyan-100'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-200 dark:hover:border-slate-600'
                  }`}
                >
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded bg-slate-900 px-1 font-mono text-[10px] font-semibold text-white tabular-nums dark:bg-cyan-500 dark:text-slate-950">
                    {num}
                  </span>
                  <span className="max-w-[140px] truncate font-medium">{src.domain}</span>
                  <ArrowUpRight className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                </a>
              );
            })}
          </div>
        </div>
      )}
        </>
      )}
    </section>
  );
}
