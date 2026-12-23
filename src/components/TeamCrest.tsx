import { useEffect, useState } from 'react';

interface TeamCrestProps {
  src?: string | null;
  teamName: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_STYLES: Record<NonNullable<TeamCrestProps['size']>, string> = {
  xs: 'h-5 w-5',
  sm: 'h-7 w-7',
  md: 'h-10 w-10',
  lg: 'h-12 w-12',
};

function isSafeCrestSrc(raw: string | null | undefined): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/assets/crests/')) {
    return !trimmed.includes('..') && !trimmed.includes('\\');
  }
  return /^https?:\/\//i.test(trimmed);
}

export function TeamCrest({
  src,
  teamName,
  size = 'md',
  className = '',
}: TeamCrestProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const validSrc = isSafeCrestSrc(src) && !failed ? src.trim() : null;
  const sizeClass = SIZE_STYLES[size];

  if (!validSrc) {
    return (
      <span
        data-missing="1"
        title={`${teamName} — Crest pending`}
        aria-label={`${teamName} — Crest pending`}
        className={`inline-flex ${sizeClass} shrink-0 items-center justify-center overflow-hidden rounded-lg border border-dashed border-slate-300 bg-slate-100/80 px-0.5 text-center font-mono text-[8px] leading-[1.05] font-medium text-slate-500 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-400 ${className}`}
      >
        {size === 'xs' || size === 'sm' ? '—' : 'Crest pending'}
      </span>
    );
  }

  return (
    <img
      className={`team-crest ${sizeClass} shrink-0 rounded-lg object-contain bg-white/90 p-0.5 dark:bg-slate-900/60 ${className}`}
      src={validSrc}
      alt={`${teamName} club crest`}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
