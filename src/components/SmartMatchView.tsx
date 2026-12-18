import { useRef, useState } from 'react';
import {
  ArrowRight,
  Image as ImageIcon,
  Music2,
  Network,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { SmartMatchSearchResponse } from '../types/chat';

interface SmartMatchViewProps {
  onInspectMatch?: (homeTeam: string, awayTeam: string, competition?: string) => void;
}

const SAMPLE_SEMANTIC_PROMPTS = [
  'North London derby or Premier League clash with high goal volume',
  'Upcoming Champions League tie between European giants',
  'Live in-play match with corner pressure and momentum swing',
  'Safest double chance home advantage matchup',
];

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      resolve(res);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}

function formatCategoryLabel(category: string): string {
  switch (category) {
    case 'live':
      return 'Live Match';
    case 'upcoming':
      return 'Upcoming Fixture';
    case 'prediction':
      return 'Calibrated Pick';
    default:
      return 'Research Memory';
  }
}

export function SmartMatchView({ onInspectMatch }: SmartMatchViewProps) {
  const [queryText, setQueryText] = useState(
    'Premier League matchup with strong home attack and high expected goals',
  );
  const [scope, setScope] = useState<'all' | 'fixtures' | 'memory'>('all');
  const [mediaFileName, setMediaFileName] = useState<string | null>(null);
  const [mediaMimeType, setMediaMimeType] = useState<string>('');
  const [mediaBase64, setMediaBase64] = useState<string>('');
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SmartMatchSearchResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>, expectedKind: 'image' | 'audio') {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setErrorMsg('Please select an image or audio clip smaller than 5 MB.');
      return;
    }

    try {
      const dataUrl = await fileToBase64(file);
      setMediaFileName(file.name);
      setMediaMimeType(file.type || (expectedKind === 'audio' ? 'audio/mpeg' : 'image/jpeg'));
      setMediaBase64(dataUrl);
      setImagePreviewUrl(expectedKind === 'image' ? dataUrl : null);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to process media file.');
    } finally {
      e.target.value = '';
    }
  }

  function clearMedia() {
    setMediaFileName(null);
    setMediaMimeType('');
    setMediaBase64('');
    setImagePreviewUrl(null);
  }

  async function runSearch(customQuery?: string) {
    const activeText = (customQuery ?? queryText).trim();
    if (!activeText && !mediaBase64) return;

    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/smart-match/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          queryText: activeText || undefined,
          mediaBase64: mediaBase64 || undefined,
          mediaMimeType: mediaMimeType || undefined,
          scope,
          topK: 8,
        }),
      });
      const data = (await res.json()) as SmartMatchSearchResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Smart match search failed (HTTP ${res.status})`);
      }
      setResult(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to execute Smart Search & Match.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-4xl space-y-5">
        {/* Search & Multimodal Input Panel */}
        <section className="app-container apex-glass-card rounded-xl border border-slate-200 p-4 sm:p-5 dark:border-slate-800 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Network className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white sm:text-xl">
                  Smart Search &amp; Match
                </h1>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Multimodal semantic similarity across live fixtures, upcoming slates, and historical memory via server-side embeddings and cosine ranking.
              </p>
            </div>

            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-700 dark:bg-slate-800">
              {(['all', 'fixtures', 'memory'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setScope(tab)}
                  className={`min-h-[34px] rounded-md px-3 text-xs font-semibold capitalize transition-colors whitespace-nowrap ${
                    scope === tab
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  {tab === 'all' ? 'All Corpus' : tab === 'fixtures' ? 'Live & Upcoming' : 'Saved Memory'}
                </button>
              ))}
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch();
            }}
            className="space-y-3"
          >
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder="Describe teams, tactics, scoreline pattern, or upload match photo / audio..."
                aria-label="Semantic match search query"
                className="min-h-[42px] flex-1 rounded-lg border border-slate-200 bg-slate-50 px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500"
              />

              <div className="flex items-center gap-2 shrink-0">
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => void handleFileSelect(e, 'image')}
                />
                <input
                  ref={audioInputRef}
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={(e) => void handleFileSelect(e, 'audio')}
                />

                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  title="Attach fixture image, lineup sheet, or odds screenshot"
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <ImageIcon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  Image
                </button>

                <button
                  type="button"
                  onClick={() => audioInputRef.current?.click()}
                  title="Attach voice note or match audio clip"
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Music2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  Audio
                </button>

                <button
                  type="submit"
                  disabled={loading || (!queryText.trim() && !mediaBase64)}
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-lg bg-emerald-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {loading ? (
                    <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Search className="h-4 w-4" aria-hidden="true" />
                  )}
                  {loading ? 'Matching...' : 'Match'}
                </button>
              </div>
            </div>

            {/* Attached Multimodal File Badge / Preview */}
            {mediaFileName && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs dark:border-emerald-800/80 dark:bg-emerald-950/30">
                <div className="flex items-center gap-3 min-w-0">
                  {imagePreviewUrl ? (
                    <img
                      src={imagePreviewUrl}
                      alt={mediaFileName}
                      className="h-10 w-10 rounded object-cover border border-slate-200 dark:border-slate-700 shrink-0"
                    />
                  ) : (
                    <Music2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-hidden="true" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-slate-900 dark:text-white">
                      {mediaFileName}
                    </div>
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {mediaMimeType} · Multimodal embedding active
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={clearMedia}
                  aria-label="Remove attached media"
                  className="rounded p-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}

            {/* Quick Prompt Examples */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mr-1">
                Try:
              </span>
              {SAMPLE_SEMANTIC_PROMPTS.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  onClick={() => {
                    setQueryText(sample);
                    void runSearch(sample);
                  }}
                  className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:border-emerald-600 hover:text-emerald-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                >
                  {sample}
                </button>
              ))}
            </div>
          </form>
        </section>

        {errorMsg && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
            {errorMsg}
          </div>
        )}

        {/* Loading State */}
        {loading && (
          <div className="space-y-2.5" aria-busy="true">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={idx}
                className="app-container apex-glass-card h-[86px] rounded-xl border border-slate-200 dark:border-slate-800"
              />
            ))}
          </div>
        )}

        {/* Ranked Cosine Similarity Matches */}
        {!loading && result && (
          <section className="app-container apex-glass-card overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-2.5 text-xs dark:border-slate-800 tabular-nums">
              <div className="font-semibold text-slate-900 dark:text-white">
                Top {result.matches.length} Semantic Matches
              </div>
              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {result.vectorDimensions}d · {result.candidateCount} scanned · {result.latencyMs}ms
              </div>
            </div>

            {result.matches.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No indexed fixtures or historical records matched that query. Try fetching live fixtures or analyzing a match first.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {result.matches.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 tabular-nums dark:text-slate-400">
                        <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">
                          #{idx + 1}
                        </span>
                        <span className="font-medium text-emerald-700 dark:text-emerald-400">
                          {formatCategoryLabel(item.category)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{item.subtitle}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.statusLabel}</span>
                      </div>

                      <div className="text-sm font-semibold text-slate-950 dark:text-white">
                        {item.title}
                      </div>

                      <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                        {item.summaryText}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center justify-between gap-4 border-t border-slate-100 pt-2.5 sm:justify-end sm:border-t-0 sm:pt-0 dark:border-slate-800">
                      <div className="text-left sm:text-right">
                        <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Cosine Match
                        </div>
                        <div className="font-mono text-base font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
                          {item.matchPct.toFixed(1)}%
                        </div>
                        <div className="font-mono text-[10px] text-slate-500 tabular-nums dark:text-slate-400">
                          sim {item.similarity.toFixed(3)}
                        </div>
                      </div>

                      {onInspectMatch && item.homeTeam && item.awayTeam && (
                        <button
                          type="button"
                          onClick={() =>
                            onInspectMatch(item.homeTeam!, item.awayTeam!, item.competition)
                          }
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                        >
                          Predict
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Initial Ready State */}
        {!loading && !result && !errorMsg && (
          <div className="app-container apex-glass-card rounded-xl border border-slate-200 p-8 text-center space-y-2 dark:border-slate-800">
            <Network className="mx-auto h-6 w-6 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
              Multimodal Cosine Similarity Engine Ready
            </h2>
            <p className="mx-auto max-w-md text-xs text-slate-500 dark:text-slate-400">
              Enter a semantic description, attach a match image or audio clip, or pick a prompt above to rank matching fixtures and historical predictions.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
