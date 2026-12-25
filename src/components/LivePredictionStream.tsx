import { useEffect, useRef, useState, type FC } from 'react';
import { Loader2, Radar, Square } from 'lucide-react';
import { StreamedReplyText } from './StreamedReplyText';

export interface StreamedSlipResult {
  coverageStatus: 'FULL' | 'PARTIAL' | 'EMPTY';
  requestedLegs: number;
  generatedLegs: number;
  shortfallReason: string | null;
  windowHoursUsed: number;
  requestedWindowHours?: number;
  windowAutoWidened?: boolean;
  windowNotice?: string | null;
  fromCache?: boolean;
  legs: Array<{
    canonicalMatchId?: string;
    homeTeam: string;
    awayTeam: string;
    competition: string;
    kickoffUtc: string;
    marketKey: string;
    selectionKey: string;
    referenceOdds: number;
    certaintyPct: number;
    weightedScore: number;
    tier?: 'STRICT' | 'FALLBACK' | 'BASELINE';
    lowData?: boolean;
  }>;
  diagnostics: {
    discoveredTotal: number;
    upcomingEligible: number;
    excludedLiveOrFt: number;
    excludedByGate: number;
    quarantined: number;
  };
}

interface LivePredictionStreamProps {
  apiBaseUrl?: string;
  requestedLegs?: number;
  allowFallbackTier?: boolean;
  predictAllLeagues?: boolean;
  /** Optional override to skip typing animation on known cached slips. */
  defaultInstant?: boolean;
  onResult?: (slip: StreamedSlipResult, fromCache: boolean) => void;
}

export const LivePredictionStream: FC<LivePredictionStreamProps> = ({
  apiBaseUrl = '',
  requestedLegs = 5,
  allowFallbackTier = true,
  predictAllLeagues = true,
  defaultInstant = false,
  onResult,
}) => {
  const [stage, setStage] = useState<string>('');
  const [streamText, setStreamText] = useState<string>('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [fromCache, setFromCache] = useState<boolean>(defaultInstant);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const startStream = async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    let seenCacheHit = defaultInstant;
    setStreamText('');
    setStage('Connecting...');
    setError(null);
    setFromCache(defaultInstant);
    setIsStreaming(true);

    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/slips/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          requestedLegs,
          allowFallbackTier,
          predictAllLeagues,
        }),
      });

      if (!res.ok || !res.body) {
        throw new Error(`Stream failed (${res.status})`);
      }

      // Support servers signaling a cached response via header
      const cacheHeader = res.headers.get('X-Apex-Cache');
      if (cacheHeader && cacheHeader.toLowerCase() === 'hit') {
        seenCacheHit = true;
        setFromCache(true);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';

        for (const block of blocks) {
          if (block.startsWith(':')) continue;
          let eventName = 'message';
          let dataLine = '';

          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLine += line.slice(5).trim();
            }
          }

          if (!dataLine) continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(dataLine) as Record<string, unknown>;
          } catch {
            continue;
          }

          if (eventName === 'stage') {
            setStage(typeof payload.label === 'string' ? payload.label : '');
            if (payload.fromCache === true) {
              seenCacheHit = true;
              setFromCache(true);
            }
          } else if (eventName === 'sentence') {
            const incoming = String(payload.text ?? '').trim();
            if (!incoming) continue;
            setStreamText((prev) => (prev ? `${prev} ${incoming}` : incoming));
          } else if (eventName === 'result') {
            const slip = payload as unknown as StreamedSlipResult;
            const isCachedResult =
              Boolean(payload.fromCache) || seenCacheHit || defaultInstant;
            if (isCachedResult) {
              seenCacheHit = true;
              setFromCache(true);
            }
            onResult?.(slip, isCachedResult);
          } else if (eventName === 'error') {
            setError(
              typeof payload.message === 'string' && payload.message
                ? payload.message
                : 'Stream error'
            );
          }
        }
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : 'Connection lost');
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setIsStreaming(false);
        setStage('');
      }
    }
  };

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => void startStream()}
          disabled={isStreaming}
          className="inline-flex min-h-[34px] flex-1 items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 text-[11px] font-semibold text-sky-800 transition-colors hover:bg-sky-500/20 disabled:opacity-60 whitespace-nowrap dark:text-[#38BDF8]"
        >
          {isStreaming ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Radar className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{isStreaming ? 'Deep Searching...' : 'Run Live Deep Search'}</span>
        </button>

        {isStreaming && (
          <button
            type="button"
            onClick={() => abortRef.current?.abort()}
            className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap dark:border-slate-700/80 dark:bg-[#192338] dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Square className="h-3 w-3 fill-current" aria-hidden="true" />
            <span>Stop</span>
          </button>
        )}
      </div>

      {stage && (
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-sky-700 dark:text-[#38BDF8]">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500 animate-pulse dark:bg-[#38BDF8]"
            aria-hidden="true"
          />
          <span className="truncate">{stage}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] font-medium text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-[#EF4444]"
        >
          {error}
        </div>
      )}

      {(streamText || isStreaming) && (
        <div className="max-h-[140px] overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 dark:border-slate-800 dark:bg-[#080C14]/80">
          <StreamedReplyText
            text={streamText}
            isStreaming={isStreaming}
            instant={fromCache}
            className="text-[12px]"
          />
        </div>
      )}
    </div>
  );
};
