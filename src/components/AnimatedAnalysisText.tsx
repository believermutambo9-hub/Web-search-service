import type { FC } from "react";
import { useSentenceStreamer } from "../hooks/useSentenceStreamer";

interface AnimatedAnalysisTextProps {
  text: string;
  animate?: boolean;
  sentenceDelayMs?: number;
  className?: string;
}

export const AnimatedAnalysisText: FC<AnimatedAnalysisTextProps> = ({
  text,
  animate = true,
  sentenceDelayMs = 260,
  className = "",
}) => {
  const { visibleSentences, isDone } = useSentenceStreamer(text, {
    enabled: animate,
    sentenceDelayMs,
  });

  if (!text) return null;

  return (
    <div
      className={`text-[13px] leading-[1.55] text-slate-700 dark:text-slate-200 ${className}`}
      aria-live="polite"
    >
      {visibleSentences.map((sentence, idx) => (
        <span key={`${idx}-${sentence.slice(0, 12)}`} className="apex-stream-sentence">
          {sentence}{" "}
        </span>
      ))}
      {!isDone && <span className="apex-stream-cursor" aria-hidden="true" />}
    </div>
  );
};
