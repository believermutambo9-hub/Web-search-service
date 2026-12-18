import { useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  History,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
} from 'lucide-react';
import type { EvidenceGateEvaluation, HistoricalRecallData, SearchSource } from '../types/chat';

interface EvidenceInspectorPanelProps {
  answerText: string;
  sources?: SearchSource[];
  evidenceGate?: EvidenceGateEvaluation | null;
  historicalRecall?: HistoricalRecallData | null;
  cacheKey?: string;
  defaultExpanded?: boolean;
  compact?: boolean;
}

export function EvidenceInspectorPanel({
  answerText,
  sources = [],
  evidenceGate,
  historicalRecall,
  cacheKey,
  defaultExpanded = false,
  compact = false,
}: EvidenceInspectorPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const [gradingStatus, setGradingStatus] = useState<'idle' | 'saving' | 'accurate' | 'inaccurate'>('idle');
  const [gradeError, setGradeError] = useState<string | null>(null);

  if (!evidenceGate && sources.length === 0) {
    return null;
  }

  const gateState = evidenceGate?.state || 'MODERATE / LEAN';
  const isStrong = gateState.startsWith('HIGH CONFIDENCE');
  const isInsufficient = gateState.startsWith('INSUFFICIENT EVIDENCE');

  const gateStyles = isStrong
    ? 'border-emerald-300 bg-emerald-50/80 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
    : isInsufficient
      ? 'border-amber-300 bg-amber-50/80 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
      : 'border-blue-300 bg-blue-50/80 text-blue-950 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200';

  async function handleCopyMarkdown() {
    const citationsBlock =
      sources.length > 0
        ? '\n\n### Sources\n' +
          sources
            .map(
              (s, idx) =>
                `[${idx + 1}] **${s.title}** (${s.authorityLabel || 'Web Source'}) — ${s.url}`,
            )
            .join('\n')
        : '';

    const gateHeader = evidenceGate
      ? `> **Evidence Gate:** ${evidenceGate.state} (${evidenceGate.confidenceScore}% · ${evidenceGate.sourceCount} sources across ${evidenceGate.uniqueDomains} domains)\n\n`
      : '';

    const fullMarkdown = `${gateHeader}${answerText.trim()}${citationsBlock}`;
    try {
      await navigator.clipboard.writeText(fullMarkdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  }

  async function handleGradeOutcome(wasAccurate: boolean) {
    const targetKey = cacheKey || evidenceGate?.cacheKey;
    if (!targetKey) return;
    setGradingStatus('saving');
    setGradeError(null);
    try {
      const res = await fetch('/api/research/outcome', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cacheKey: targetKey,
          wasAccurate,
          actualOutcome: wasAccurate ? 'User verified accurate' : 'User flagged inaccurate',
        }),
      });
      if (!res.ok) {
        throw new Error('Failed to record verification outcome.');
      }
      setGradingStatus(wasAccurate ? 'accurate' : 'inaccurate');
    } catch (err) {
      setGradeError(err instanceof Error ? err.message : 'Unable to save outcome.');
      setGradingStatus('idle');
    }
  }

  return (
    <div className="mt-3 space-y-2.5">
      {/* Explicit Evidence Gate Readout */}
      {evidenceGate && (
        <div className={`rounded-xl border px-3.5 py-2.5 text-xs ${gateStyles}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-mono font-bold">
              {isStrong ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              ) : isInsufficient ? (
                <ShieldAlert className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0" aria-hidden="true" />
              ) : (
                <TrendingUp className="h-4 w-4 text-blue-700 dark:text-blue-400 shrink-0" aria-hidden="true" />
              )}
              <span>{evidenceGate.state}</span>
            </div>

            <div className="flex items-center gap-2.5 font-mono text-[11px] tabular-nums">
              <span>Confidence {evidenceGate.confidenceScore}%</span>
              <span aria-hidden="true">·</span>
              <span>
                {evidenceGate.sourceCount} sources / {evidenceGate.uniqueDomains} domains
              </span>
            </div>
          </div>

          <p className="mt-1.5 leading-relaxed opacity-90">{evidenceGate.rationale}</p>
        </div>
      )}

      {/* Compact Action Strip: Expand Inspector + Copy Citation / Markdown + Grade Outcome */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                Hide Evidence Inspector
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                Evidence Inspector ({evidenceGate?.extractedFacts.length ?? sources.length})
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleCopyMarkdown}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                Copied Citation Markdown
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                Copy Citation / Markdown
              </>
            )}
          </button>
        </div>

        {(cacheKey || evidenceGate?.cacheKey) && (
          <div className="flex items-center gap-1.5 text-[11px]">
            <span className="text-slate-400">Grade claim:</span>
            <button
              type="button"
              disabled={gradingStatus === 'saving'}
              onClick={() => handleGradeOutcome(true)}
              aria-label="Verify answer accurate"
              className={`inline-flex min-h-[32px] items-center gap-1 rounded-md border px-2 py-1 font-medium transition-colors ${
                gradingStatus === 'accurate'
                  ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:border-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-200'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
              }`}
            >
              <ThumbsUp className="h-3 w-3" aria-hidden="true" />
              Accurate
            </button>
            <button
              type="button"
              disabled={gradingStatus === 'saving'}
              onClick={() => handleGradeOutcome(false)}
              aria-label="Mark answer inaccurate"
              className={`inline-flex min-h-[32px] items-center gap-1 rounded-md border px-2 py-1 font-medium transition-colors ${
                gradingStatus === 'inaccurate'
                  ? 'border-rose-400 bg-rose-50 text-rose-800 dark:border-rose-700 dark:bg-rose-950/60 dark:text-rose-200'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
              }`}
            >
              <ThumbsDown className="h-3 w-3" aria-hidden="true" />
              Inaccurate
            </button>
          </div>
        )}
      </div>

      {gradeError && (
        <div className="text-xs text-rose-600 dark:text-rose-400">{gradeError}</div>
      )}

      {/* Expanded Inspector Drawer Details */}
      {expanded && (
        <div
          className={`rounded-xl border border-slate-200 bg-slate-50/70 text-xs dark:border-slate-800 dark:bg-slate-900/70 ${
            compact ? 'p-3 space-y-3' : 'p-4 space-y-3.5'
          }`}
        >
          {/* Extracted Key Facts */}
          {evidenceGate && evidenceGate.extractedFacts.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between font-semibold text-slate-800 dark:text-slate-200">
                <span>Extracted Key Facts &amp; Supporting Claims</span>
                <span className="font-mono text-[10px] text-slate-500 tabular-nums">
                  {evidenceGate.extractedFacts.length}
                </span>
              </div>
              <ul className="space-y-1 text-slate-700 dark:text-slate-300">
                {evidenceGate.extractedFacts.map((fact, idx) => (
                  <li key={idx} className="leading-relaxed">
                    • {fact}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Historical Memory Recall */}
          {historicalRecall &&
            (historicalRecall.recalledRecords.length > 0 ||
              historicalRecall.historicalAccuracyPct !== null) && (
              <div className="border-t border-slate-200 pt-3 space-y-1.5 dark:border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
                    <History className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                    Historical Memory Recall
                  </span>
                  {historicalRecall.historicalAccuracyPct !== null && (
                    <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400 tabular-nums">
                      Prior accuracy: {historicalRecall.historicalAccuracyPct}% (
                      {historicalRecall.gradedSampleCount} graded)
                    </span>
                  )}
                </div>
                <div className="space-y-1.5">
                  {historicalRecall.recalledRecords.map((rec) => (
                    <div
                      key={rec.cacheKey}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-[11px] dark:border-slate-800 dark:bg-slate-950"
                    >
                      <div className="font-medium text-slate-900 dark:text-slate-100">
                        {rec.queryText}
                      </div>
                      <div className="text-slate-500 dark:text-slate-400">
                        {rec.decisionState} · {rec.confidenceScore}%
                        {rec.wasAccurate !== null
                          ? rec.wasAccurate
                            ? ' · Verified accurate'
                            : ' · Marked inaccurate'
                          : ''}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

          {/* Retrieved Source Inventory */}
          {sources.length > 0 && (
            <div className="border-t border-slate-200 pt-3 space-y-1.5 dark:border-slate-800">
              <div className="font-semibold text-slate-800 dark:text-slate-200">
                Retrieved Source Authority Matrix ({sources.length})
              </div>
              <div className="space-y-1">
                {sources.map((s, idx) => (
                  <div
                    key={`${s.url}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2.5 py-1.5 dark:border-slate-800 dark:bg-slate-950"
                  >
                    <a
                      href={s.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-w-0 flex-1 truncate font-medium text-blue-700 hover:underline dark:text-emerald-400"
                    >
                      [{idx + 1}] {s.title}
                    </a>
                    <span className="shrink-0 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {s.authorityLabel || (s.verified ? 'Verified' : 'Web Source')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
