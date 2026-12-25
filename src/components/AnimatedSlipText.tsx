import { Fragment, useEffect, useMemo, useState, type FC } from 'react';

export type RevealMode = 'sentence' | 'word';

export interface AnimatedSlipTextProps {
  text: string;
  /** Choose "sentence" for analysis streams or "word" for odds/booking code reveals. */
  mode?: RevealMode;
  /** Delay between chunks in ms (scaled gently by length in sentence mode). */
  paceMs?: number;
  /** Adds a brief emerald glow pulse on each revealed word (great for odds/codes). */
  shimmer?: boolean;
  /** Show the blinking cursor while still revealing or streaming. */
  showCursor?: boolean;
  /** Set true while an SSE stream is actively appending new text. */
  isStreaming?: boolean;
  /** Skip animation for instant display. */
  instant?: boolean;
  className?: string;
}

function splitChunks(input: string, mode: RevealMode): string[] {
  const cleaned = input.trim();
  if (!cleaned) return [];
  if (mode === 'word') {
    return cleaned.split(/\s+/).filter(Boolean);
  }
  const parts = cleaned.match(/[^.!?]+(?:[.!?]+|$)/g);
  return parts ? parts.map((p) => p.trim()).filter(Boolean) : [cleaned];
}

export const AnimatedSlipText: FC<AnimatedSlipTextProps> = ({
  text,
  mode = 'sentence',
  paceMs,
  shimmer = false,
  showCursor = true,
  isStreaming = false,
  instant = false,
  className = '',
}) => {
  const defaultPace = mode === 'word' ? 75 : 280;
  const effectivePace = paceMs ?? defaultPace;

  const chunks = useMemo(() => splitChunks(text, mode), [text, mode]);
  const [revealedCount, setRevealedCount] = useState(0);

  useEffect(() => {
    if (chunks.length === 0) {
      setRevealedCount(0);
      return;
    }

    if (instant) {
      setRevealedCount(chunks.length);
      return;
    }

    let idx = 0;
    setRevealedCount(0);
    let timerId: number | undefined;

    const step = () => {
      idx += 1;
      setRevealedCount(idx);

      if (idx < chunks.length) {
        const prevLen = chunks[idx - 1]?.length ?? 0;
        const delay =
          mode === 'word'
            ? Math.min(180, effectivePace + prevLen * 3)
            : Math.min(720, effectivePace + prevLen * 5);
        timerId = window.setTimeout(step, delay);
      }
    };

    timerId = window.setTimeout(step, mode === 'word' ? 40 : 90);
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [chunks, mode, effectivePace, instant]);

  if (chunks.length === 0) return null;

  const isAnimating = isStreaming || revealedCount < chunks.length;
  const chunkClass =
    mode === 'word'
      ? shimmer
        ? 'apex-anim-text__word apex-anim-text__word--shimmer'
        : 'apex-anim-text__word'
      : 'apex-anim-text__sentence';

  return (
    <span className={`apex-anim-text ${className}`.trim()} aria-live="polite">
      {chunks.slice(0, revealedCount).map((chunk, i) => (
        <Fragment key={`${mode}-${i}-${chunk.slice(0, 12)}`}>
          <span className={chunkClass}>{chunk}</span>
          {i < revealedCount - 1 ? ' ' : ''}
        </Fragment>
      ))}
      {showCursor && isAnimating && (
        <span className="apex-anim-text__cursor" aria-hidden="true" />
      )}
    </span>
  );
};
