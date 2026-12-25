import type { FC, ReactNode } from 'react';
import { useReplyStream } from '../hooks/useReplyStream';

export interface StreamedReplyTextProps {
  text: string;
  isStreaming?: boolean;
  instant?: boolean;
  className?: string;
  /** Optional hook if you later swap in a Markdown renderer. */
  renderBody?: (visibleText: string) => ReactNode;
}

export const StreamedReplyText: FC<StreamedReplyTextProps> = ({
  text,
  isStreaming = false,
  instant = false,
  className = '',
  renderBody,
}) => {
  const { visibleText, isTyping } = useReplyStream({
    text,
    isStreaming,
    instant,
  });

  if (!visibleText && !isTyping) return null;

  const splitAt = Math.max(0, visibleText.length - 12);
  const head = visibleText.slice(0, splitAt);
  const tail = visibleText.slice(splitAt);

  return (
    <div
      className={`apex-reply text-slate-700 dark:text-[#E2E8F0] ${
        isTyping ? 'apex-reply--streaming' : ''
      } ${className}`.trim()}
      aria-live="polite"
    >
      {renderBody ? (
        renderBody(visibleText)
      ) : (
        <>
          <span>{head}</span>
          <span className="apex-reply__tail">{tail}</span>
        </>
      )}
      {isTyping && <span className="apex-reply__caret" aria-hidden="true" />}
    </div>
  );
};
