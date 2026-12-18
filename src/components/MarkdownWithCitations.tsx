import { Fragment } from 'react';
import type { SearchSource } from '../types/chat';

interface MarkdownWithCitationsProps {
  text: string;
  sources?: SearchSource[];
  onCitationHover?: (index: number | null) => void;
}

/**
 * Safely renders prose, bold/italic/inline-code spans, bullet lists, headings,
 * and interactive [1], [2] citation links without raw HTML injection.
 */
export function MarkdownWithCitations({
  text,
  sources = [],
  onCitationHover,
}: MarkdownWithCitationsProps) {
  const blocks = splitBlocks(text);

  return (
    <div className="space-y-3 text-[15px] leading-relaxed text-slate-800 dark:text-slate-200">
      {blocks.map((block, idx) => {
        if (block.type === 'code') {
          return (
            <pre
              key={idx}
              className="overflow-x-auto rounded-xl border border-slate-200 bg-slate-950 p-3.5 text-xs leading-relaxed text-slate-100 dark:border-slate-800"
            >
              <code>{block.content}</code>
            </pre>
          );
        }

        if (block.type === 'heading') {
          return (
            <h4
              key={idx}
              className="pt-1 text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              {renderInlineTokens(block.content, sources, onCitationHover)}
            </h4>
          );
        }

        if (block.type === 'list') {
          return (
            <ul key={idx} className="list-disc space-y-1.5 pl-5 text-slate-800 dark:text-slate-200">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="leading-relaxed">
                  {renderInlineTokens(item, sources, onCitationHover)}
                </li>
              ))}
            </ul>
          );
        }

        return (
          <p key={idx} className="leading-relaxed text-slate-800 dark:text-slate-200">
            {renderInlineTokens(block.content, sources, onCitationHover)}
          </p>
        );
      })}
    </div>
  );
}

type Block =
  | { type: 'code'; content: string }
  | { type: 'heading'; content: string }
  | { type: 'list'; items: string[] }
  | { type: 'paragraph'; content: string };

function splitBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim().startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({ type: 'code', content: codeLines.join('\n') });
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      blocks.push({ type: 'heading', content: headingMatch[1].trim() });
      i += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (
        i < lines.length &&
        (/^\s*[-*]\s+/.test(lines[i]) || /^\s*\d+\.\s+/.test(lines[i]))
      ) {
        items.push(lines[i].replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim());
        i += 1;
      }
      blocks.push({ type: 'list', items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', content: paraLines.join(' ') });
  }

  return blocks;
}

function renderInlineTokens(
  text: string,
  sources: SearchSource[],
  onCitationHover?: (index: number | null) => void,
) {
  // Match [1], `code`, or **bold**
  const tokenRegex = /(\[\d+\]|`[^`]+`|\*\*[^*]+\*\*)/g;
  const parts = text.split(tokenRegex);

  return parts.map((part, idx) => {
    if (!part) return null;

    const citationMatch = part.match(/^\[(\d+)\]$/);
    if (citationMatch) {
      const num = Number(citationMatch[1]);
      const targetSource = sources[num - 1];
      let safeHref: string | null = null;
      if (targetSource?.url) {
        try {
          const parsed = new URL(targetSource.url);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            safeHref = parsed.toString();
          }
        } catch {
          safeHref = null;
        }
      }

      if (safeHref) {
        return (
          <a
            key={idx}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            title={targetSource.title}
            onMouseEnter={() => onCitationHover?.(num)}
            onMouseLeave={() => onCitationHover?.(null)}
            className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-0.5 items-center justify-center rounded bg-blue-50 px-1 font-mono text-[11px] font-semibold text-blue-700 ring-1 ring-inset ring-blue-200 transition-colors hover:bg-blue-600 hover:text-white tabular-nums dark:bg-blue-950/60 dark:text-blue-300 dark:ring-blue-800"
          >
            {num}
          </a>
        );
      }

      return (
        <span
          key={idx}
          className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-0.5 items-center justify-center rounded bg-slate-100 px-1 font-mono text-[11px] font-medium text-slate-600 tabular-nums dark:bg-slate-800 dark:text-slate-300"
        >
          {num}
        </span>
      );
    }

    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code
          key={idx}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[13px] text-slate-900 dark:bg-slate-800 dark:text-slate-100"
        >
          {part.slice(1, -1)}
        </code>
      );
    }

    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={idx} className="font-semibold text-slate-900 dark:text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }

    return <Fragment key={idx}>{part}</Fragment>;
  });
}
