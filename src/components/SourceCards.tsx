import { useState } from 'react';
import { ArrowUpRight, Globe, ShieldCheck } from 'lucide-react';
import type { SearchSource } from '../types/chat';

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

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

function deriveAuthorityBadge(source: SearchSource): string {
  if (source.authorityLabel) return source.authorityLabel;
  const host = getHostname(source.url).toLowerCase();
  if (
    host.endsWith('.edu') ||
    host.endsWith('.gov') ||
    /arxiv\.org|nature\.com|ieee\.org|acm\.org|pubmed|ncbi|scholar\.google|sciencedirect/.test(host)
  ) {
    return 'Academic / Peer-Reviewed';
  }
  if (/github\.com|developer\.mozilla\.org|react\.dev|nodejs\.org|typescriptlang\.org|docs\.|stackoverflow\.com/.test(host)) {
    return 'Official Docs / Code';
  }
  if (/fbref\.com|sofascore\.com|footystats\.org|ourworldindata\.org|worldbank\.org|statista\.com|espn\.com|transfermarkt/.test(host)) {
    return 'Structured Stats Feed';
  }
  if (source.verified || /reuters\.com|apnews\.com|bbc\.|ft\.com|bloomberg\.com|theguardian\.com|nytimes\.com/.test(host)) {
    return 'Verified Press';
  }
  return 'Web Source';
}

function formatPublishedAt(raw?: string | null): string | null {
  if (!raw) return null;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  try {
    return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return raw;
  }
}

function SourceFavicon({ favicon, title }: { favicon: string; title: string }) {
  const [failed, setFailed] = useState(false);
  const safeSrc = favicon ? getSafeHref(favicon) : null;

  if (!safeSrc || failed) {
    return (
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400">
        <Globe className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    );
  }

  return (
    <img
      src={safeSrc}
      alt={`${title} favicon`}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="h-5 w-5 shrink-0 rounded bg-slate-100 object-contain dark:bg-slate-800"
    />
  );
}

interface SourceCardsProps {
  sources: SearchSource[];
  highlightedIndex?: number | null;
}

export function SourceCards({ sources, highlightedIndex }: SourceCardsProps) {
  if (!sources.length) return null;

  return (
    <div className="mt-5 pt-4 border-t border-slate-200/80 dark:border-slate-800">
      <div className="mb-3 flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
        <span>Referenced sources &amp; feeds</span>
        <span className="tabular-nums">{sources.length} sources</span>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {sources.map((source, idx) => {
          const citationNum = idx + 1;
          const safeHref = getSafeHref(source.url);
          const isHighlighted = highlightedIndex === citationNum;
          const authority = deriveAuthorityBadge(source);
          const dateLabel = formatPublishedAt(source.publishedAt);

          if (!safeHref) return null;

          return (
            <a
              key={`${source.url}-${citationNum}`}
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              className={`group flex flex-col justify-between rounded-xl border p-3.5 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                isHighlighted
                  ? 'border-blue-600 bg-blue-50/40 dark:bg-blue-950/30'
                  : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-slate-700'
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded bg-slate-900 px-1.5 font-mono text-[11px] font-medium text-white tabular-nums dark:bg-emerald-500 dark:text-slate-950">
                      {citationNum}
                    </span>
                    <SourceFavicon favicon={source.favicon} title={source.title} />
                    <span className="truncate text-xs text-slate-500 dark:text-slate-400">
                      {getHostname(source.url)}
                    </span>
                  </div>
                  <ArrowUpRight
                    className="h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-slate-700 dark:group-hover:text-slate-200"
                    aria-hidden="true"
                  />
                </div>
                <h4 className="mt-2 line-clamp-2 text-sm font-semibold leading-snug text-slate-900 group-hover:text-blue-700 dark:text-slate-100 dark:group-hover:text-emerald-400">
                  {source.title}
                </h4>
              </div>

              <div className="mt-2 space-y-1.5">
                {source.snippet && (
                  <p className="line-clamp-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                    {source.snippet}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                    {source.verified && <ShieldCheck className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />}
                    {authority}
                  </span>
                  {dateLabel && (
                    <span className="font-mono text-[10px] tabular-nums">{dateLabel}</span>
                  )}
                  {source.provider && (
                    <span className="capitalize text-slate-400">via {source.provider}</span>
                  )}
                </div>
              </div>
            </a>
          );
        })}
      </div>
    </div>
  );
}
