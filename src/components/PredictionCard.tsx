import { ArrowUpRight } from 'lucide-react';
import type { FormResult, PredictionCardData, SearchSource } from '../types/chat';
import { MarkdownWithCitations } from './MarkdownWithCitations';

interface PredictionCardProps {
  card: PredictionCardData;
  allSources?: SearchSource[];
  highlightedCitation?: number | null;
  onCitationHover?: (index: number | null) => void;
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

const RISK_STYLES: Record<PredictionCardData['riskLevel'], string> = {
  Low: 'bg-emerald-50 text-emerald-700',
  Medium: 'bg-amber-50 text-amber-800',
  High: 'bg-red-50 text-red-700',
};

const FORM_STYLES: Record<FormResult, string> = {
  W: 'bg-emerald-600 text-white',
  D: 'bg-amber-400 text-slate-950',
  L: 'bg-red-600 text-white',
};

function getVerdictTextStyle(verdict: string): string {
  const lower = verdict.toLowerCase();
  if (lower.includes('best')) return 'text-emerald-700 font-semibold';
  if (lower.includes('runner')) return 'text-blue-700 font-semibold';
  if (lower.includes('pass') || lower.includes('avoid')) return 'text-slate-400 font-medium';
  return 'text-slate-700 font-medium';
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

  const marketList = [card.picks.primary, card.picks.btts, card.picks.goals];
  const mismatch = card.mismatchSummary;
  const hasMismatch = Boolean(
    mismatch &&
      (mismatch.homeStrong.length > 0 ||
        mismatch.homeWeak.length > 0 ||
        mismatch.awayStrong.length > 0 ||
        mismatch.awayWeak.length > 0),
  );
  const analyzedMarkets = card.allAnalyzedMarkets ?? [];

  return (
    <section
      aria-label={`${card.homeTeam.name} vs ${card.awayTeam.name} Prediction Card`}
      className="overflow-hidden rounded-xl border border-slate-200 bg-white divide-y divide-slate-200"
    >
      {/* Header: Competition & Risk */}
      <div className="flex items-center justify-between gap-4 bg-slate-50 px-4 py-3">
        <span className="truncate text-xs font-semibold text-slate-900">{card.competition}</span>
        <span
          className={`shrink-0 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-semibold ${RISK_STYLES[card.riskLevel]}`}
        >
          {card.riskLevel} Risk
        </span>
      </div>

      {/* Matchup & Last 5 Form */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 py-5 text-center">
        <div className="flex flex-col items-center gap-2 min-w-0">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-slate-200 bg-slate-100 font-mono text-xs font-bold text-slate-900">
            {card.homeTeam.short}
          </div>
          <div className="w-full truncate text-sm font-bold text-slate-900">
            {card.homeTeam.name}
          </div>
          <FormStrip form={card.homeTeam.form} />
        </div>

        <div className="flex flex-col items-center gap-1 px-2">
          <span className="text-xs font-bold tracking-wider text-slate-400">VS</span>
          <span className="text-[11px] font-medium text-slate-500 tabular-nums whitespace-nowrap">
            {card.kickoff}
          </span>
        </div>

        <div className="flex flex-col items-center gap-2 min-w-0">
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-slate-200 bg-slate-100 font-mono text-xs font-bold text-slate-900">
            {card.awayTeam.short}
          </div>
          <div className="w-full truncate text-sm font-bold text-slate-900">
            {card.awayTeam.name}
          </div>
          <FormStrip form={card.awayTeam.form} />
        </div>
      </div>

      {/* 1X2 Win Probability Bar */}
      <div className="px-4 py-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span className="font-semibold text-slate-700">AI Win Probability (1X2)</span>
          <span className="tabular-nums">100% Model Split</span>
        </div>

        <div className="flex items-center justify-between text-xs font-semibold text-slate-900 tabular-nums">
          <span>
            {card.homeTeam.short}{' '}
            <span className="font-medium text-blue-700">{card.probabilities.home}%</span>
          </span>
          <span>
            Draw <span className="font-medium text-slate-600">{card.probabilities.draw}%</span>
          </span>
          <span>
            {card.awayTeam.short}{' '}
            <span className="font-medium text-violet-700">{card.probabilities.away}%</span>
          </span>
        </div>

        <div
          className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full bg-slate-100"
          role="img"
          aria-label={`Win probabilities: ${card.homeTeam.name} ${card.probabilities.home}%, Draw ${card.probabilities.draw}%, ${card.awayTeam.name} ${card.probabilities.away}%`}
        >
          <div
            className="h-full bg-blue-600 transition-[opacity] duration-150"
            style={{ width: `${card.probabilities.home}%` }}
          />
          <div
            className="h-full bg-slate-400 transition-[opacity] duration-150"
            style={{ width: `${card.probabilities.draw}%` }}
          />
          <div
            className="h-full bg-violet-600 transition-[opacity] duration-150"
            style={{ width: `${card.probabilities.away}%` }}
          />
        </div>
      </div>

      {/* #1 Best Evidence Pick */}
      {card.bestEvidencePick && (
        <div className="bg-emerald-50/50 px-4 py-4 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-emerald-900">
              #1 Best Evidence Pick · {card.bestEvidencePick.marketCategory}
            </span>
            <span className="font-mono font-semibold text-emerald-700 tabular-nums">
              {card.bestEvidencePick.confidence}
            </span>
          </div>
          <div className="text-base font-bold text-slate-900">
            {card.bestEvidencePick.selection}
          </div>
          {card.bestEvidencePick.evidenceRationale && (
            <div className="text-xs leading-relaxed text-slate-700">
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
        <div className="px-4 py-4 space-y-2.5">
          <span className="block text-xs font-semibold text-slate-700">
            Strong vs. Weak Mismatch Profile
          </span>
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-slate-50/50 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <div className="p-3.5 space-y-2.5 text-xs">
              <div className="font-semibold text-slate-900">{card.homeTeam.name} (Home)</div>
              {mismatch.homeStrong.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
                    Strong
                  </div>
                  <ul className="space-y-1 text-slate-700">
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
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-red-700">
                    Weak
                  </div>
                  <ul className="space-y-1 text-slate-700">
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
              <div className="font-semibold text-slate-900">{card.awayTeam.name} (Away)</div>
              {mismatch.awayStrong.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-700">
                    Strong
                  </div>
                  <ul className="space-y-1 text-slate-700">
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
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-red-700">
                    Weak
                  </div>
                  <ul className="space-y-1 text-slate-700">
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

      {/* Multi-Market Evaluation Matrix or Legacy 3-Column Picks */}
      <div className="px-4 py-4 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-700">
            {analyzedMarkets.length > 0 ? 'All Analyzed Markets' : 'Recommended Markets'}
          </span>
          {analyzedMarkets.length > 0 && (
            <span className="text-slate-500 tabular-nums">
              {analyzedMarkets.length} markets scanned
            </span>
          )}
        </div>

        {analyzedMarkets.length > 0 ? (
          <div className="overflow-hidden rounded-xl border border-slate-200">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
                  <th className="py-2 pl-3 pr-2 text-left font-medium">Category</th>
                  <th className="py-2 px-2 text-left font-medium">Selection</th>
                  <th className="py-2 px-2 text-right font-medium">Conf</th>
                  <th className="py-2 pl-2 pr-3 text-right font-medium">Verdict</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 tabular-nums">
                {analyzedMarkets.map((mkt, idx) => (
                  <tr key={`${mkt.category}-${mkt.selection}-${idx}`} className="hover:bg-slate-50/70">
                    <td className="py-2 pl-3 pr-2 text-slate-500">{mkt.category}</td>
                    <td className="py-2 px-2 font-semibold text-slate-900">{mkt.selection}</td>
                    <td className="py-2 px-2 text-right font-mono text-[11px] text-slate-600">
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
        ) : (
          <div className="grid grid-cols-1 divide-y divide-slate-200 rounded-xl border border-slate-200 bg-slate-50/70 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {marketList.map((pick) => (
              <div key={pick.label} className="px-3 py-2.5 text-center">
                <div className="text-[11px] font-medium text-slate-500">{pick.label}</div>
                <div className="mt-0.5 text-xs font-bold text-emerald-700">{pick.value}</div>
                <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                  Conf: {pick.confidence}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* AI Tactical Breakdown */}
      <div className="px-4 py-4 space-y-2">
        <span className="block text-xs font-semibold text-slate-700">AI Tactical Breakdown</span>
        <div className="rounded-xl bg-slate-50 p-3.5 text-sm leading-relaxed text-slate-700">
          <MarkdownWithCitations
            text={card.analysis}
            sources={citationSources}
            onCitationHover={onCitationHover}
          />
        </div>
      </div>

      {/* Verified Data Sources */}
      {card.sources.length > 0 && (
        <div className="px-4 py-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span className="font-semibold text-slate-700">Verified Data Sources</span>
            <span className="tabular-nums">{card.sources.length} sources</span>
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
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                    isHighlighted
                      ? 'border-blue-600 bg-blue-50 text-blue-900'
                      : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded bg-slate-900 px-1 font-mono text-[10px] font-semibold text-white tabular-nums">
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
    </section>
  );
}
