import { useState, type FC, type ReactNode } from 'react';

interface Apex90WorkspaceProps {
  slipCount: number;
  matchesContent: ReactNode;
  betSlipContent: ReactNode;
}

/**
 * Responsive two-column workspace replacing the floating bottom Bet Slip bar:
 * - Mobile (< 1024px): top segmented switcher (Matches | Bet Slip) showing only the active view
 * - Desktop (>= 1024px): side-by-side grid with an inline sticky 380px Bet Slip column
 */
export const Apex90Workspace: FC<Apex90WorkspaceProps> = ({
  slipCount,
  matchesContent,
  betSlipContent,
}) => {
  const [mobileView, setMobileView] = useState<'matches' | 'slip'>('matches');

  return (
    <div
      className="mx-auto grid w-full max-w-[1440px] grid-cols-1 gap-4 px-3 py-4 sm:px-4 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start lg:gap-5 lg:px-5"
      data-mobile-view={mobileView}
    >
      {/* Mobile-only top switcher (replaces floating bottom bar) */}
      <nav
        aria-label="Workspace view"
        className="grid grid-cols-2 gap-1.5 rounded-xl border border-slate-200 bg-white p-1 shadow-xs lg:hidden dark:border-[rgba(148,163,184,0.14)] dark:bg-[#101725]"
      >
        <button
          type="button"
          aria-pressed={mobileView === 'matches'}
          onClick={() => setMobileView('matches')}
          className={`min-h-[42px] rounded-[9px] text-[13px] font-bold transition-colors whitespace-nowrap ${
            mobileView === 'matches'
              ? 'bg-slate-900 text-white dark:bg-[#192338] dark:text-[#F8FAFC]'
              : 'bg-transparent text-slate-600 hover:bg-slate-100 dark:text-[#94A3B8] dark:hover:bg-[#192338]/50'
          }`}
        >
          Matches
        </button>
        <button
          type="button"
          aria-pressed={mobileView === 'slip'}
          onClick={() => setMobileView('slip')}
          className={`inline-flex min-h-[42px] items-center justify-center rounded-[9px] text-[13px] font-bold transition-colors whitespace-nowrap ${
            mobileView === 'slip'
              ? 'bg-slate-900 text-white dark:bg-[#192338] dark:text-[#F8FAFC]'
              : 'bg-transparent text-slate-600 hover:bg-slate-100 dark:text-[#94A3B8] dark:hover:bg-[#192338]/50'
          }`}
        >
          <span>Bet Slip</span>
          {slipCount > 0 && (
            <span className="ml-1.5 inline-block rounded-full bg-[#22C55E] px-[7px] py-[1px] text-[11px] font-extrabold text-[#052E16] tabular-nums">
              {slipCount}
            </span>
          )}
        </button>
      </nav>

      {/* Left Column: Match Feed */}
      <div className={`min-w-0 ${mobileView === 'slip' ? 'hidden lg:block' : 'block'}`}>
        {matchesContent}
      </div>

      {/* Right Column: Inline Sticky Bet Slip */}
      <aside
        aria-label="Bet Slip"
        className={`flex flex-col lg:sticky lg:top-[73px] lg:max-h-[calc(100dvh-89px)] ${
          mobileView === 'matches' ? 'hidden lg:flex' : 'flex'
        }`}
      >
        <div className="flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs lg:max-h-[calc(100dvh-89px)] dark:border-[rgba(148,163,184,0.14)] dark:bg-[#101725]">
          {betSlipContent}
        </div>
      </aside>
    </div>
  );
};
