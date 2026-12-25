import { useEffect, useRef, useState } from 'react';

export interface UseReplyStreamOptions {
  /** Target text (grows live during SSE, or stays static for replay). */
  text: string;
  /** True while the network stream is still open. */
  isStreaming?: boolean;
  /** Base characters revealed per tick (~60fps/18ms cadence). */
  charsPerTick?: number;
  /** Tick interval in ms. Default: 18 */
  tickMs?: number;
  /** Jump straight to full text (e.g., cached reload or reduced motion). */
  instant?: boolean;
}

export function useReplyStream({
  text,
  isStreaming = false,
  charsPerTick = 3,
  tickMs = 18,
  instant = false,
}: UseReplyStreamOptions) {
  const [shownLength, setShownLength] = useState(instant ? text.length : 0);
  const textRef = useRef(text);
  textRef.current = text;

  // Reset only when the incoming text is completely replaced (not appended)
  const prevTextRef = useRef(text);
  useEffect(() => {
    const prev = prevTextRef.current;
    prevTextRef.current = text;

    if (instant) {
      setShownLength(text.length);
      return;
    }

    if (!text.startsWith(prev) && !prev.startsWith(text)) {
      setShownLength(0);
    }
  }, [text, instant]);

  useEffect(() => {
    if (instant) {
      setShownLength(textRef.current.length);
      return;
    }

    let timer: number | undefined;

    const advance = () => {
      const targetLen = textRef.current.length;
      let nextLen = targetLen;

      setShownLength((curr) => {
        if (curr >= targetLen) {
          nextLen = curr;
          return curr;
        }

        const backlog = targetLen - curr;
        // Catch up smoothly when SSE bursts arrive, stay silky on short deltas
        const step =
          backlog > 180
            ? Math.max(charsPerTick * 4, Math.ceil(backlog / 12))
            : backlog > 60
              ? charsPerTick * 2
              : charsPerTick;

        nextLen = Math.min(targetLen, curr + step);
        return nextLen;
      });

      if (isStreaming || nextLen < targetLen) {
        timer = window.setTimeout(advance, tickMs);
      }
    };

    timer = window.setTimeout(advance, tickMs);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [charsPerTick, tickMs, instant, text, isStreaming]);

  const visibleText = instant ? text : text.slice(0, shownLength);
  const isTyping = !instant && (isStreaming || shownLength < text.length);

  return { visibleText, isTyping };
}
