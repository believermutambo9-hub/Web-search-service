import { useEffect, useState } from 'react';
import {
  Bookmark,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Layers,
  ShieldAlert,
  Square,
  Wallet,
} from 'lucide-react';
import type {
  PredictionCardData,
  ScreenshotFixtureGateResult,
  ScreenshotPredictResponse,
  ScreenshotQueueItem,
  ScreenshotQueueItemStatus,
  ScreenshotType,
  SearchSource,
  StagedZmwLeg,
} from '../types/chat';
import { PredictionCard } from './PredictionCard';
import { TeamCrest } from './TeamCrest';

interface ScreenshotResultCardProps {
  report: ScreenshotPredictResponse;
  previewUrl?: string;
  fileName?: string;
  allSources?: SearchSource[];
  highlightedCitation?: number | null;
  onCitationHover?: (index: number | null) => void;
  onSavePrediction?: (card: PredictionCardData) => void;
  saving?: boolean;
  saved?: boolean;
  userSignedIn?: boolean;
  onEvaluateTargetMarket?: (
    homeTeam: string,
    awayTeam: string,
    competition: string,
    targetMarket?: string,
  ) => void;
  onOpenMarketCatalog?: () => void;
  onCancelQueue?: () => void;
  onAddToZmwSlip?: (legs: StagedZmwLeg[]) => void;
}

const CHECK_GATE_ITEMS: Array<{
  key: 'historical' | 'webNews' | 'footballApi' | 'aiReasoning';
  step: string;
  label: string;
}> = [
  { key: 'historical', step: '1', label: 'Historical Data' },
  { key: 'webNews', step: '2', label: 'Web News' },
  { key: 'footballApi', step: '3', label: 'Football API' },
  { key: 'aiReasoning', step: '4', label: 'AI Reasoning' },
];

const SCREENSHOT_TYPE_LABELS: Record<ScreenshotType, string> = {
  single_match: 'Single Match',
  fixture_list: 'Fixture List',
  bet_slip: 'Bet Slip',
  unreadable: 'Unreadable',
};

const QUEUE_STATUS_META: Record<
  ScreenshotQueueItemStatus,
  { label: string; className: string }
> = {
  queued: {
    label: '⏳ Queued',
    className: 'text-slate-500 dark:text-slate-400',
  },
  checking: {
    label: '🔄 Checking 4/4',
    className: 'text-sky-700 dark:text-sky-300',
  },
  predicted: {
    label: '✅ Predicted',
    className: 'text-emerald-700 dark:text-emerald-400',
  },
  not_predictable: {
    label: '⛔ NOT PREDICTABLE',
    className: 'text-amber-700 dark:text-amber-300',
  },
  cancelled: {
    label: '⏹ Cancelled',
    className: 'text-slate-500 dark:text-slate-400',
  },
};

function formatVisionConfidence(raw: number | undefined): string {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return '—';
  const pct = raw > 0 && raw <= 1 ? Math.round(raw * 100) : Math.round(raw);
  return `${Math.max(0, Math.min(100, pct))}%`;
}

function formatByteSize(bytes: number | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatNowCatTimestamp(): string {
  return `${new Intl.DateTimeFormat('en-ZM', {
    timeZone: 'Africa/Lusaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(new Date())
    .replace(/^24:/, '00:')} CAT`;
}

function formatFileStampCat(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lusaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const pick = (t: string) => parts.find((p) => p.type === t)?.value || '00';
  return `${pick('year')}-${pick('month')}-${pick('day')}_${pick('hour')}${pick('minute')}-CAT`;
}

export function isStrictVerifiedResult(result: ScreenshotFixtureGateResult | null | undefined): boolean {
  if (!result || typeof result !== 'object') return false;
  if (result.predictable !== true) return false;
  if (result.isCompleteCheck !== true) return false;
  if (Number(result.completenessPct ?? 0) !== 100) return false;

  const sources = result.checkStatus?.sources as
    | Record<string, { ok?: boolean } | undefined>
    | undefined;
  if (!sources || typeof sources !== 'object') return false;
  const allFourPassed = (['historical', 'webNews', 'footballApi', 'aiReasoning'] as const).every(
    (k) => Boolean(sources[k]?.ok === true),
  );
  if (!allFourPassed) return false;

  const outcome = result.singleOutcome;
  if (!outcome || typeof outcome !== 'object') return false;
  const market = String(outcome.market || '').trim();
  const selection = String(outcome.selection || '').trim();
  const confidence = Number(outcome.confidence);
  if (!market || !selection || !Number.isFinite(confidence)) return false;

  const verdict = String(result.verdictBadge || '').trim();
  const blockedRegex = /\b(not predictable|blocked|no pick|pass|skip|incomplete)\b/i;
  if (blockedRegex.test(verdict) || blockedRegex.test(selection) || blockedRegex.test(market)) {
    return false;
  }

  return true;
}

function formatVerifiedSummaryText(
  verifiedResults: ScreenshotFixtureGateResult[],
  meta: { totalScanned: number; checkedAtCat: string; sourceLabel: string },
): string {
  const lines: string[] = [
    'Apex 90 (APEX90) — Verified-Only Predictions Summary',
    `Generated: ${meta.checkedAtCat} (Africa/Lusaka, en-ZM) | Currency: ZMW`,
    `Source: ${meta.sourceLabel} | Verified Picks: ${verifiedResults.length} of ${meta.totalScanned} scanned | Completeness: 100/100 · 4/4 Checks`,
    '----------------------------------------------------------------',
  ];

  verifiedResults.forEach((r, idx) => {
    const o = r.singleOutcome!;
    const fairStr =
      typeof o.fairOdds === 'number' && o.fairOdds > 0
        ? ` | Fair Odds: ${o.fairOdds.toFixed(2)}`
        : '';
    const kickoff = r.kickoffCat || r.extractedFixture?.matchDateCat || 'CAT (UTC+2)';
    const comp = r.competition || r.extractedFixture?.competition || 'Unspecified Competition';

    lines.push(
      `${idx + 1}. ${r.homeTeam} vs ${r.awayTeam} (${comp} · ${kickoff})`,
      `   Pick: ${o.market} — ${o.selection}`,
      `   Certainty: ${o.confidence}%${fairStr} | Gate: 100/100 · 4/4`,
    );
    if (o.reasoning && String(o.reasoning).trim()) {
      lines.push(`   Evidence: ${String(o.reasoning).trim()}`);
    }
    lines.push('');
  });

  return lines.join('\n').trim();
}

function formatVerifiedSummaryMarkdown(
  verifiedResults: ScreenshotFixtureGateResult[],
  meta: { totalScanned: number; checkedAtCat: string; sourceLabel: string },
): string {
  const lines: string[] = [
    '# Apex 90 (APEX90) — Verified-Only Predictions',
    `- **Generated:** ${meta.checkedAtCat} (\`Africa/Lusaka\` · \`en-ZM\` · \`ZMW\`)`,
    `- **Source:** ${meta.sourceLabel}`,
    `- **Verified Picks:** ${verifiedResults.length} / ${meta.totalScanned} scanned (Completeness: \`100/100 · 4/4\`)`,
    '',
  ];

  verifiedResults.forEach((r, idx) => {
    const o = r.singleOutcome!;
    const fairStr =
      typeof o.fairOdds === 'number' && o.fairOdds > 0
        ? ` · Fair Odds ${o.fairOdds.toFixed(2)}`
        : '';
    const kickoff = r.kickoffCat || r.extractedFixture?.matchDateCat || 'CAT (UTC+2)';
    const comp = r.competition || r.extractedFixture?.competition || 'Unspecified Competition';

    lines.push(
      `### ${idx + 1}. ${r.homeTeam} vs ${r.awayTeam}`,
      `- **Competition & Kickoff:** ${comp} · ${kickoff}`,
      `- **Single Outcome:** **${o.market} — ${o.selection}**`,
      `- **Metrics:** ${o.confidence}% certainty${fairStr} · \`100/100 · 4/4\``,
    );
    if (o.reasoning && String(o.reasoning).trim()) {
      lines.push(`- **Evidence:** ${String(o.reasoning).trim()}`);
    }
    lines.push('');
  });

  return lines.join('\n').trim();
}

async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below for restricted iframe contexts
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.className = 'fixed -left-[9999px] top-0 opacity-0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function triggerSummaryDownload(content: string, ext: 'txt' | 'md') {
  if (!content || typeof document === 'undefined') return;
  const mime = ext === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `apex90-verified-${formatFileStampCat()}.${ext}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toStagedZmwLeg(r: ScreenshotFixtureGateResult): StagedZmwLeg {
  const o = r.singleOutcome!;
  const fair = typeof o.fairOdds === 'number' && o.fairOdds > 1 ? o.fairOdds : 100 / Math.max(10, o.confidence || 76);
  return {
    id: `${r.homeTeam}-${r.awayTeam}-${o.market}-${o.selection}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    homeTeam: r.homeTeam,
    awayTeam: r.awayTeam,
    competition: r.competition || r.extractedFixture?.competition || 'Global Football',
    matchDateCat: r.kickoffCat || r.extractedFixture?.matchDateCat || 'CAT (UTC+2)',
    market: o.market,
    selection: o.selection,
    certaintyScore: Number(o.confidence) || 76,
    odds: Number(Math.max(1.01, fair).toFixed(2)),
    source: 'screenshot_queue',
  };
}

function FixtureGateSection({
  result,
  index,
  totalFixtures,
  compactHeader = false,
  allSources,
  highlightedCitation,
  onCitationHover,
  onSavePrediction,
  saving,
  saved,
  userSignedIn,
  onEvaluateTargetMarket,
  onOpenMarketCatalog,
  onAddToZmwSlip,
}: {
  result: ScreenshotFixtureGateResult;
  index: number;
  totalFixtures: number;
  compactHeader?: boolean;
  allSources?: SearchSource[];
  highlightedCitation?: number | null;
  onCitationHover?: (index: number | null) => void;
  onSavePrediction?: (card: PredictionCardData) => void;
  saving?: boolean;
  saved?: boolean;
  userSignedIn?: boolean;
  onEvaluateTargetMarket?: (
    homeTeam: string,
    awayTeam: string,
    competition: string,
    targetMarket?: string,
  ) => void;
  onOpenMarketCatalog?: () => void;
  onAddToZmwSlip?: (legs: StagedZmwLeg[]) => void;
}) {
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [headlinesOpen, setHeadlinesOpen] = useState(false);

  const sourcesMap = (result.checkStatus?.sources || {}) as Record<
    string,
    { status?: string; ok?: boolean; detail?: string; reason?: string } | undefined
  >;

  const isUnverifiedData =
    result.dataStatus === 'NO_DATA' || result.dataStatus === 'UNVERIFIED';
  const hasOutcome = Boolean(result.predictable && result.singleOutcome && !isUnverifiedData);
  const outcome = result.singleOutcome;
  const completedChecks = result.checkStatus?.completedCount ?? 0;
  const totalChecks = result.checkStatus?.totalChecks ?? 4;
  const researchLog = result.deepResearchLog || null;

  const blockingDetail = isUnverifiedData
    ? `Stage 4 PASS (${result.dataStatus}): Verified source data is missing or stale. No pick issued.`
    : !result.isCompleteCheck
      ? result.diagnosticReport ||
        `Incomplete 4-Check Verification Gate (${completedChecks}/${totalChecks} checks passed).`
      : result.predictionCard?.skipReason ||
        'No market across the full 220-market catalog met the 76% Apex 90 certainty gate.';

  return (
    <div className={compactHeader ? 'pt-3 space-y-3.5' : 'px-4 py-4 sm:px-5 space-y-4'}>
      {!compactHeader && (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums">
              {totalFixtures > 1 && (
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  Fixture {index + 1}
                </span>
              )}
              {totalFixtures > 1 && <span aria-hidden="true">·</span>}
              <span>
                {result.competition ||
                  result.extractedFixture.competition ||
                  'Unspecified Competition'}
              </span>
              <span aria-hidden="true">·</span>
              <span>{result.kickoffCat || result.extractedFixture.matchDateCat || 'CAT (UTC+2)'}</span>
            </div>
            <h3 className="flex flex-wrap items-center gap-2 font-display text-2xl font-bold tracking-tight text-slate-950 dark:text-white">
              <TeamCrest
                src={result.homeCrestUrl ?? result.predictionCard?.homeTeam?.crestUrl}
                teamName={result.homeTeam}
                size="sm"
              />
              <span>{result.homeTeam}</span>
              <span className="text-slate-400 font-normal">vs</span>
              <span>{result.awayTeam}</span>
              <TeamCrest
                src={result.awayCrestUrl ?? result.predictionCard?.awayTeam?.crestUrl}
                teamName={result.awayTeam}
                size="sm"
              />
            </h3>
          </div>

          <div className="text-right font-mono text-xs tabular-nums">
            <div
              className={`inline-flex items-center gap-1.5 font-bold ${
                hasOutcome
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-amber-700 dark:text-amber-300'
              }`}
            >
              {hasOutcome ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              ) : (
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <span>
                {hasOutcome
                  ? '✅ Predicted'
                  : isUnverifiedData
                    ? `⛔ PASS (${result.dataStatus})`
                    : result.isCompleteCheck
                      ? '⛔ NOT PREDICTABLE'
                      : '⛔ BLOCKED (INCOMPLETE GATE)'}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {result.marketMode === 'AUTO'
                ? `AUTO · ${result.evaluatedCatalogCount || result.catalogTotalMarkets || 220} markets scanned`
                : `Locked: ${result.lockedMarket || result.marketMode}`}
            </div>
          </div>
        </div>
      )}

      {/* Extracted Screenshot Context Lines */}
      {(result.extractedFixture.visibleMarketsOrOdds.length > 0 ||
        result.extractedFixture.extractedStats.length > 0) && (
        <div className="space-y-1 border-y border-slate-100 py-2 text-xs text-slate-600 dark:border-slate-800/80 dark:text-slate-300">
          {result.extractedFixture.visibleMarketsOrOdds.length > 0 && (
            <div>
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                Visible Lines / Odds:{' '}
              </span>
              <span className="font-mono text-[11px] tabular-nums">
                {result.extractedFixture.visibleMarketsOrOdds.join(' · ')}
              </span>
            </div>
          )}
          {result.extractedFixture.extractedStats.length > 0 && (
            <div>
              <span className="font-semibold text-slate-800 dark:text-slate-100">
                Visible Stats:{' '}
              </span>
              <span className="font-mono text-[11px] tabular-nums">
                {result.extractedFixture.extractedStats.join(' · ')}
              </span>
            </div>
          )}
        </div>
      )}

      {/* 4-Check Verification Gate Status Bar */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
          <span className="font-semibold text-slate-700 dark:text-slate-200">
            4-Check Verification Gate ({completedChecks}/{totalChecks} passed)
          </span>
          {result.availabilityCounts && (
            <span className="font-mono tabular-nums">
              Eligible: {result.availabilityCounts.eligible} · Low Sample:{' '}
              {result.availabilityCounts.low_sample_count} · Missing Feed:{' '}
              {result.availabilityCounts.missing_stat_data}
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 divide-y sm:grid-cols-4 sm:divide-y-0 sm:divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50/70 dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-900/60">
          {CHECK_GATE_ITEMS.map((item) => {
            const entry = sourcesMap[item.key];
            const ok = Boolean(entry?.ok);
            const statusText = ok
              ? 'OK'
              : entry?.status === 'timeout'
                ? 'TIMEOUT'
                : 'FAILED';
            const detailText =
              entry?.detail || entry?.reason || (ok ? 'Verified' : 'Unavailable');

            return (
              <div key={item.key} className="px-3 py-2 space-y-0.5 min-w-0">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate">
                    {item.step}. {item.label}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 font-mono text-[10px] font-bold shrink-0 ${
                      ok
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-rose-700 dark:text-rose-400'
                    }`}
                  >
                    {ok ? (
                      <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                    ) : (
                      <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                    )}
                    {statusText}
                  </span>
                </div>
                <p
                  className="truncate text-[10px] text-slate-500 dark:text-slate-400"
                  title={detailText}
                >
                  {detailText}
                </p>
              </div>
            );
          })}
        </div>
      </div>

      {/* Deep Research Audit Log */}
      {researchLog && (
        <div className="rounded-lg border border-slate-200/90 bg-slate-50/50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-300 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
              Deep Research Audit
            </span>
            <span className="font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
              SQLite: {researchLog.sqliteCounts.homeGames}H / {researchLog.sqliteCounts.awayGames}A /{' '}
              {researchLog.sqliteCounts.h2hGames} H2H · Web: {researchLog.webNews.articlesCount}{' '}
              ({researchLog.webNews.provider}) · API: {researchLog.footballApi.status}
              {result.data_source ? ` · Source: ${result.data_source}` : ''}
              {result.fetched_at ? ` · Fetched: ${result.fetched_at}` : ''}
            </span>
          </div>

          {(researchLog.nameResolution.homeMatchedByAlias ||
            researchLog.nameResolution.awayMatchedByAlias) && (
            <div className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
              Normalized Clubs:{' '}
              {researchLog.nameResolution.homeMatchedByAlias
                ? `${researchLog.nameResolution.rawHome} -> ${researchLog.nameResolution.canonicalHome}`
                : researchLog.nameResolution.canonicalHome}
              {' vs '}
              {researchLog.nameResolution.awayMatchedByAlias
                ? `${researchLog.nameResolution.rawAway} -> ${researchLog.nameResolution.canonicalAway}`
                : researchLog.nameResolution.canonicalAway}
            </div>
          )}

          {researchLog.webNews.topTitles && researchLog.webNews.topTitles.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setHeadlinesOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[10px] font-semibold text-slate-700 hover:underline dark:text-slate-300"
              >
                {headlinesOpen ? (
                  <ChevronUp className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                )}
                {headlinesOpen
                  ? 'Hide retrieved web headlines'
                  : `Inspect ${researchLog.webNews.topTitles.length} retrieved web headline(s)`}
              </button>
              {headlinesOpen && (
                <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[10px] text-slate-600 dark:text-slate-400">
                  {researchLog.webNews.topTitles.map((title, idx) => (
                    <li key={idx}>{title}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {/* Single Reasoned Outcome or Explicit Blocking Reason */}
      {hasOutcome && outcome ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/75 px-3.5 py-3 space-y-2 dark:border-emerald-800/70 dark:bg-emerald-950/35">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                Single Reasoned Outcome · {outcome.market}
              </div>
              <div className="font-display text-xl font-bold text-slate-950 dark:text-white">
                {outcome.selection}
              </div>
            </div>

            <div className="flex items-baseline gap-3 font-mono text-xs tabular-nums">
              <span className="font-bold text-emerald-700 dark:text-emerald-300">
                {outcome.confidence}% certainty
              </span>
              {typeof outcome.fairOdds === 'number' && outcome.fairOdds > 0 && (
                <span className="text-slate-600 dark:text-slate-300">
                  Fair {outcome.fairOdds.toFixed(2)}
                </span>
              )}
              {typeof outcome.infoSupportScore === 'number' && (
                <span className="text-slate-600 dark:text-slate-400">
                  Support {outcome.infoSupportScore}
                </span>
              )}
              {typeof outcome.cushionScore === 'number' && (
                <span className="text-slate-600 dark:text-slate-400">
                  Cushion {outcome.cushionScore}
                </span>
              )}
            </div>
          </div>

          {outcome.reasoning && (
            <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-200">
              {outcome.reasoning}
            </p>
          )}
        </div>
      ) : (
        <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3.5 py-3 space-y-1.5 text-xs dark:border-amber-800/70 dark:bg-amber-950/35">
          <div className="font-mono font-bold text-amber-900 dark:text-amber-200">
            ⛔ NOT PREDICTABLE — Blocking Reasons
          </div>
          <p className="whitespace-pre-line leading-relaxed text-amber-900 dark:text-amber-100">
            {blockingDetail}
          </p>
        </div>
      )}

      {/* Actions & Collapsible Full Breakdown */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          onClick={() => setBreakdownOpen((prev) => !prev)}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
        >
          <Layers className="h-3.5 w-3.5" aria-hidden="true" />
          {breakdownOpen ? (
            <>
              Hide Full Match &amp; 220-Market Breakdown
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            </>
          ) : (
            <>
              View Full Match &amp; {result.catalogTotalMarkets || 220}-Market Breakdown
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </>
          )}
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {isStrictVerifiedResult(result) && onAddToZmwSlip && (
            <button
              type="button"
              onClick={() => onAddToZmwSlip([toStagedZmwLeg(result)])}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100 whitespace-nowrap dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
            >
              <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
              Add to ZMW Slip
            </button>
          )}

          {hasOutcome && onSavePrediction && result.predictionCard && (
            <button
              type="button"
              disabled={saving}
              onClick={() => onSavePrediction(result.predictionCard)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                saved
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
              {saving ? 'Saving...' : saved ? 'Saved' : userSignedIn ? 'Save Pick' : 'Sign in to Save'}
            </button>
          )}
        </div>
      </div>

      {breakdownOpen && result.predictionCard && (
        <div className="pt-2">
          <PredictionCard
            card={result.predictionCard}
            allSources={
              result.sources && result.sources.length > 0 ? result.sources : allSources
            }
            highlightedCitation={highlightedCitation}
            onCitationHover={onCitationHover}
            onEvaluateTargetMarket={onEvaluateTargetMarket}
            onOpenMarketCatalog={onOpenMarketCatalog}
          />
        </div>
      )}
    </div>
  );
}

function ExpandableQueueRow({
  item,
  defaultExpanded,
  totalFixtures,
  allSources,
  highlightedCitation,
  onCitationHover,
  onSavePrediction,
  saving,
  saved,
  userSignedIn,
  onEvaluateTargetMarket,
  onOpenMarketCatalog,
  onAddToZmwSlip,
}: {
  item: ScreenshotQueueItem;
  defaultExpanded: boolean;
  totalFixtures: number;
  allSources?: SearchSource[];
  highlightedCitation?: number | null;
  onCitationHover?: (index: number | null) => void;
  onSavePrediction?: (card: PredictionCardData) => void;
  saving?: boolean;
  saved?: boolean;
  userSignedIn?: boolean;
  onEvaluateTargetMarket?: (
    homeTeam: string,
    awayTeam: string,
    competition: string,
    targetMarket?: string,
  ) => void;
  onOpenMarketCatalog?: () => void;
  onAddToZmwSlip?: (legs: StagedZmwLeg[]) => void;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const statusMeta = QUEUE_STATUS_META[item.status] || QUEUE_STATUS_META.queued;
  const fx = item.extractedFixture;
  const res = item.result || null;
  const home = res?.homeTeam || fx.homeTeam;
  const away = res?.awayTeam || fx.awayTeam;
  const comp = res?.competition || fx.competition || 'Unspecified Competition';
  const catTime = res?.kickoffCat || fx.matchDateCat || 'CAT (UTC+2)';
  const outcome = res?.predictable ? res.singleOutcome : null;
  const isInteractive = Boolean(res);

  return (
    <div className="px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <button
          type="button"
          disabled={!isInteractive}
          onClick={() => isInteractive && setExpanded((prev) => !prev)}
          aria-expanded={isInteractive ? expanded : undefined}
          className={`flex min-w-0 flex-1 items-start justify-between gap-3 text-left ${
            isInteractive ? 'cursor-pointer' : 'cursor-default'
          }`}
        >
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-mono text-xs font-semibold text-slate-400 tabular-nums">
                #{item.queuePos}
              </span>
              <TeamCrest
                src={res?.homeCrestUrl ?? res?.predictionCard?.homeTeam?.crestUrl}
                teamName={home}
                size="xs"
              />
              <span className="font-display text-base font-bold text-slate-950 dark:text-white truncate">
                {home} vs {away}
              </span>
              <TeamCrest
                src={res?.awayCrestUrl ?? res?.predictionCard?.awayTeam?.crestUrl}
                teamName={away}
                size="xs"
              />
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <span>{comp}</span>
              <span aria-hidden="true">·</span>
              <span>{catTime}</span>
              {outcome && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                    {outcome.market}: {outcome.selection} ({outcome.confidence}%)
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className={`font-mono text-xs font-bold tabular-nums ${statusMeta.className}`}>
              {statusMeta.label}
            </span>
            {isInteractive && (
              <span className="text-slate-400">
                {expanded ? (
                  <ChevronUp className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                )}
              </span>
            )}
          </div>
        </button>
      </div>

      {expanded && res && (
        <FixtureGateSection
          result={res}
          index={item.queuePos - 1}
          totalFixtures={totalFixtures}
          compactHeader
          allSources={allSources}
          highlightedCitation={highlightedCitation}
          onCitationHover={onCitationHover}
          onSavePrediction={onSavePrediction}
          saving={saving}
          saved={saved}
          userSignedIn={userSignedIn}
          onEvaluateTargetMarket={onEvaluateTargetMarket}
          onOpenMarketCatalog={onOpenMarketCatalog}
          onAddToZmwSlip={onAddToZmwSlip}
        />
      )}
    </div>
  );
}

export function ScreenshotResultCard({
  report,
  previewUrl,
  fileName,
  allSources,
  highlightedCitation,
  onCitationHover,
  onSavePrediction,
  saving,
  saved,
  userSignedIn,
  onEvaluateTargetMarket,
  onOpenMarketCatalog,
  onCancelQueue,
  onAddToZmwSlip,
}: ScreenshotResultCardProps) {
  const displayName = fileName || report.extraction?.fileName || 'Match Screenshot';
  const sizeLabel = formatByteSize(report.extraction?.byteSize);
  const confLabel = formatVisionConfidence(report.extraction?.confidence);
  const detectedCount =
    report.totalDetected ?? report.extraction?.totalDetected ?? report.extraction?.fixtures?.length ?? 0;
  const screenshotType: ScreenshotType =
    report.screenshotType ||
    report.extraction?.screenshotType ||
    (detectedCount > 1 ? 'fixture_list' : detectedCount === 1 ? 'single_match' : 'unreadable');
  const typeLabel = SCREENSHOT_TYPE_LABELS[screenshotType] || 'Match Screenshot';

  const [copiedVerified, setCopiedVerified] = useState(false);
  const [copyStatusNote, setCopyStatusNote] = useState<string | null>(null);
  const [visibleQueueCount, setVisibleQueueCount] = useState(10);

  useEffect(() => {
    if (!copiedVerified) return;
    const t = setTimeout(() => setCopiedVerified(false), 2200);
    return () => clearTimeout(t);
  }, [copiedVerified]);

  const queueItems = Array.isArray(report.queueItems) ? report.queueItems : [];
  const isQueueActive =
    report.queueStatus === 'extracting' || report.queueStatus === 'running';
  const isExtracting = report.queueStatus === 'extracting';
  const completedCount = queueItems.filter(
    (item) => item.status === 'predicted' || item.status === 'not_predictable',
  ).length;
  const queueTotal = report.activeQueueTotal || queueItems.length || detectedCount;
  const progressPct =
    queueTotal > 0 ? Math.min(100, Math.round((completedCount / queueTotal) * 100)) : 0;

  const verifiedResults = (() => {
    const fromQueue = queueItems
      .map((item) => item.result)
      .filter((r): r is ScreenshotFixtureGateResult => isStrictVerifiedResult(r));
    if (fromQueue.length > 0) return fromQueue;
    return (Array.isArray(report.results) ? report.results : []).filter((r) =>
      isStrictVerifiedResult(r),
    );
  })();
  const verifiedExportCount = verifiedResults.length;
  const exportMeta = {
    totalScanned: report.summary?.totalScanned ?? (report.results?.length || queueItems.length || 0),
    checkedAtCat: report.summary?.checkedAtCat || formatNowCatTimestamp(),
    sourceLabel: displayName,
  };

  async function handleCopyVerifiedSummary() {
    if (verifiedExportCount === 0) return;
    setCopyStatusNote(null);
    const text = formatVerifiedSummaryText(verifiedResults, exportMeta);
    const ok = await copyTextSafely(text);
    if (ok) {
      setCopiedVerified(true);
    } else {
      setCopyStatusNote('Clipboard blocked — use .txt or .md download.');
    }
  }

  function handleDownloadSummary(ext: 'txt' | 'md') {
    if (verifiedExportCount === 0) return;
    const content =
      ext === 'md'
        ? formatVerifiedSummaryMarkdown(verifiedResults, exportMeta)
        : formatVerifiedSummaryText(verifiedResults, exportMeta);
    triggerSummaryDownload(content, ext);
  }

  return (
    <section
      aria-label="Screenshot Prediction Analysis"
      className="apex-glass-card overflow-hidden rounded-xl border border-slate-200 divide-y divide-slate-200 dark:border-slate-800 dark:divide-slate-800/80"
    >
      {/* Top Preview Thumbnail & Vision Extraction Summary */}
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-5">
        <div className="shrink-0">
          {previewUrl ? (
            <img
              src={previewUrl}
              alt={displayName}
              referrerPolicy="no-referrer"
              className="h-24 w-36 rounded-lg border border-slate-200 object-cover bg-slate-900 dark:border-slate-700"
            />
          ) : (
            <div className="flex h-24 w-36 flex-col items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-100 text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400">
              <Camera className="h-5 w-5" aria-hidden="true" />
              <span className="text-[10px] font-mono">Screenshot</span>
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
            <span className="font-bold tracking-wide uppercase">Vision Extraction</span>
            <span aria-hidden="true">·</span>
            <span>{typeLabel}</span>
            {!isExtracting && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">Confidence {confLabel}</span>
              </>
            )}
            {report.extraction?.model && (
              <>
                <span aria-hidden="true">·</span>
                <span>{report.extraction.model}</span>
              </>
            )}
            {typeof report.extraction?.latencyMs === 'number' && report.extraction.latencyMs > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{report.extraction.latencyMs} ms</span>
              </>
            )}
          </div>

          <div className="truncate text-sm font-semibold text-slate-950 dark:text-white">
            {displayName}
            {sizeLabel ? (
              <span className="ml-2 font-mono text-xs font-normal text-slate-500 dark:text-slate-400 tabular-nums">
                ({sizeLabel})
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            <span>
              {isExtracting
                ? 'Scanning image for fixtures...'
                : `${detectedCount} fixture${detectedCount === 1 ? '' : 's'} detected`}
            </span>
            <span aria-hidden="true">·</span>
            <span>Africa/Lusaka (CAT, UTC+2)</span>
            <span aria-hidden="true">·</span>
            <span>
              {report.lockedMarket ? `Target: ${report.lockedMarket}` : 'AUTO Full-Catalog Gate'}
            </span>
            {report.extraction?.truncatedCount && report.extraction.truncatedCount > 0 ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-amber-700 dark:text-amber-300">
                  +{report.extraction.truncatedCount} extra skipped (max 20 per upload)
                </span>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {/* Live Sequential Queue Progress Banner */}
      {isQueueActive && (
        <div className="bg-slate-50/80 px-4 py-3 sm:px-5 space-y-2 dark:bg-slate-900/60">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="font-mono text-xs font-bold text-slate-900 dark:text-white tabular-nums">
                {isExtracting
                  ? '🔄 Extracting fixtures with Gemini Vision OCR...'
                  : `🔄 Checking match ${report.activeQueuePos || 1} of ${queueTotal}...`}
              </div>
              {report.activeMatchLabel && !isExtracting && (
                <div className="truncate text-xs text-slate-600 dark:text-slate-300">
                  {report.activeMatchLabel} · 4-Check Verification Gate (sequential 750ms pacing)
                </div>
              )}
            </div>

            {onCancelQueue && (
              <button
                type="button"
                onClick={onCancelQueue}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-50 dark:border-rose-800/80 dark:bg-slate-800 dark:text-rose-300 dark:hover:bg-rose-950/50"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                Stop / Cancel Queue
              </button>
            )}
          </div>

          {!isExtracting && queueTotal > 1 && (
            <progress
              value={completedCount}
              max={queueTotal}
              aria-label={`Checked ${completedCount} of ${queueTotal} matches (${progressPct}%)`}
              className="block h-1.5 w-full overflow-hidden rounded-full accent-emerald-600 [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-slate-200 dark:[&::-webkit-progress-bar]:bg-slate-800 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-emerald-600 [&::-moz-progress-bar]:bg-emerald-600"
            />
          )}
        </div>
      )}

      {/* Compact Queue Summary Banner (after queue runs/finishes or cancels) */}
      {report.summary && !isQueueActive && report.readable && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 text-xs sm:px-5 ${
            report.summary.cancelled
              ? 'bg-slate-100/80 text-slate-700 dark:bg-slate-900/70 dark:text-slate-200'
              : 'bg-emerald-50/60 text-emerald-950 dark:bg-emerald-950/25 dark:text-emerald-100'
          }`}
        >
          <div className="min-w-0 space-y-0.5">
            <div className="font-mono font-semibold tabular-nums">
              {report.summary.summaryText}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <span>Checked {report.summary.checkedAtCat}</span>
              {typeof report.archiveSavedCount === 'number' && report.archiveSavedCount > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-700 dark:text-emerald-400">
                    Archived {report.archiveSavedCount} verified
                  </span>
                </>
              )}
              {copyStatusNote && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700 dark:text-amber-300">{copyStatusNote}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={verifiedExportCount === 0}
              onClick={() => void handleCopyVerifiedSummary()}
              title={
                verifiedExportCount === 0
                  ? '0 Verified Picks to Export (blocked or incomplete 4-check matches are excluded)'
                  : `Copy ${verifiedExportCount} verified prediction${verifiedExportCount === 1 ? '' : 's'} (CAT summary)`
              }
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors tabular-nums ${
                verifiedExportCount === 0
                  ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-500'
                  : copiedVerified
                    ? 'border-emerald-300 bg-emerald-600 text-white dark:border-emerald-700'
                    : 'border-emerald-200 bg-white text-emerald-800 hover:bg-emerald-50 dark:border-emerald-800/80 dark:bg-slate-800 dark:text-emerald-300 dark:hover:bg-slate-700'
              }`}
            >
              {copiedVerified ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {verifiedExportCount === 0
                ? '0 Verified Picks to Export'
                : copiedVerified
                  ? 'Copied ✓'
                  : `Copy Verified (${verifiedExportCount})`}
            </button>

            {verifiedExportCount > 0 && (
              <>
                {onAddToZmwSlip && (
                  <button
                    type="button"
                    onClick={() => onAddToZmwSlip(verifiedResults.map(toStagedZmwLeg))}
                    title="Send verified picks directly into the ZMW Bet Slip & ROI tracker"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap tabular-nums"
                  >
                    <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                    Send to ZMW Slip ({verifiedExportCount})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleDownloadSummary('txt')}
                  title="Download Verified Summary (.txt)"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Download className="h-3 w-3" aria-hidden="true" />
                  .txt
                </button>
                <button
                  type="button"
                  onClick={() => handleDownloadSummary('md')}
                  title="Download Verified Summary (.md)"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 font-mono text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Download className="h-3 w-3" aria-hidden="true" />
                  .md
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Body: Extracting Placeholder / Unreadable or Error / Queue List / Single-Match Card */}
      {isExtracting ? (
        <div className="px-4 py-4 sm:px-5 text-xs text-slate-600 dark:text-slate-300">
          Reading teams, competitions, CAT kickoff times, and visible betting lines...
        </div>
      ) : report.queueStatus === 'error' || (!report.readable && !isQueueActive) ? (
        <div className="px-4 py-4 sm:px-5">
          <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-4 py-3 space-y-1.5 text-xs dark:border-amber-800/70 dark:bg-amber-950/35">
            <div className="flex items-center gap-2 font-mono font-bold text-amber-900 dark:text-amber-200">
              <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {report.queueStatus === 'error'
                  ? '⛔ SCREENSHOT ANALYSIS FAILED'
                  : '⛔ UNREADABLE SCREENSHOT'}
              </span>
            </div>
            <p className="leading-relaxed text-amber-900 dark:text-amber-100">
              {report.error ||
                report.unreadableReason ||
                report.extraction?.unreadableReason ||
                'No legible football fixture was found in the uploaded image.'}
            </p>
            <p className="text-[11px] text-amber-800/80 dark:text-amber-200/80">
              Tip: Crop tightly around the match title or bet slip and paste with Ctrl+V / Cmd+V or upload a sharp PNG, JPEG, WEBP, or HEIC screenshot.
            </p>
          </div>
        </div>
      ) : queueItems.length > 1 ? (
        <div className="divide-y divide-slate-200 dark:divide-slate-800/80">
          {queueItems.slice(0, visibleQueueCount).map((item) => (
            <ExpandableQueueRow
              key={`${item.queuePos}-${item.extractedFixture.homeTeam}-${item.extractedFixture.awayTeam}`}
              item={item}
              defaultExpanded={false}
              totalFixtures={queueItems.length}
              allSources={allSources}
              highlightedCitation={highlightedCitation}
              onCitationHover={onCitationHover}
              onSavePrediction={onSavePrediction}
              saving={saving}
              saved={saved}
              userSignedIn={userSignedIn}
              onEvaluateTargetMarket={onEvaluateTargetMarket}
              onOpenMarketCatalog={onOpenMarketCatalog}
              onAddToZmwSlip={onAddToZmwSlip}
            />
          ))}
          {queueItems.length > visibleQueueCount && (
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 text-xs sm:px-5">
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                Showing {Math.min(visibleQueueCount, queueItems.length)} of {queueItems.length} matches
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setVisibleQueueCount((prev) => prev + 10)}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                >
                  Show more ({Math.min(10, queueItems.length - visibleQueueCount)})
                </button>
                <button
                  type="button"
                  onClick={() => setVisibleQueueCount(queueItems.length)}
                  className="font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                >
                  Show all
                </button>
              </div>
            </div>
          )}
        </div>
      ) : report.results.length === 1 ? (
        <FixtureGateSection
          result={report.results[0]}
          index={0}
          totalFixtures={1}
          allSources={allSources}
          highlightedCitation={highlightedCitation}
          onCitationHover={onCitationHover}
          onSavePrediction={onSavePrediction}
          saving={saving}
          saved={saved}
          userSignedIn={userSignedIn}
          onEvaluateTargetMarket={onEvaluateTargetMarket}
          onOpenMarketCatalog={onOpenMarketCatalog}
          onAddToZmwSlip={onAddToZmwSlip}
        />
      ) : queueItems.length === 1 ? (
        <div className="divide-y divide-slate-200 dark:divide-slate-800/80">
          <ExpandableQueueRow
            item={queueItems[0]}
            defaultExpanded
            totalFixtures={1}
            allSources={allSources}
            highlightedCitation={highlightedCitation}
            onCitationHover={onCitationHover}
            onSavePrediction={onSavePrediction}
            saving={saving}
            saved={saved}
            userSignedIn={userSignedIn}
            onEvaluateTargetMarket={onEvaluateTargetMarket}
            onOpenMarketCatalog={onOpenMarketCatalog}
            onAddToZmwSlip={onAddToZmwSlip}
          />
        </div>
      ) : null}
    </section>
  );
}
