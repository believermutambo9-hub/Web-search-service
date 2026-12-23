import { useState } from 'react';
import { BarChart3, CheckCircle2, Database, Globe2, Layers, Sparkles } from 'lucide-react';
import { GlobalArchiveView } from './GlobalArchiveView';
import { HistoricalCoveragePanel } from './HistoricalCoveragePanel';
import { LedgerDashboardView } from './LedgerDashboardView';
import { SettlementAlertsToggle } from './SettlementAlertToast';
import { VerifiedArchivePanel } from './VerifiedArchivePanel';

type ArchiveSubTab = 'verified' | 'calibration' | 'history' | 'global';

interface ArchiveHubViewProps {
  onOpenPredict?: () => void;
  onOpenSlips?: () => void;
}

const ARCHIVE_TABS: Array<{
  id: ArchiveSubTab;
  label: string;
  description: string;
  icon: typeof CheckCircle2;
}> = [
  {
    id: 'verified',
    label: 'Verified Archive',
    description: 'Settled 4-check picks & win rates',
    icon: CheckCircle2,
  },
  {
    id: 'calibration',
    label: 'Calibration & Ledger',
    description: 'Engine Brier calibration & grading',
    icon: BarChart3,
  },
  {
    id: 'history',
    label: 'League History Data',
    description: 'SQLite league coverage & CSV import',
    icon: Database,
  },
  {
    id: 'global',
    label: 'Global Archive',
    description: 'PostgreSQL matches, H2H, quotas & sync',
    icon: Globe2,
  },
];

export function ArchiveHubView({ onOpenPredict, onOpenSlips }: ArchiveHubViewProps) {
  const [subTab, setSubTab] = useState<ArchiveSubTab>('verified');

  return (
    <div className="flex-1 px-4 py-5 sm:px-6 sm:py-6">
      <div className="mx-auto w-full max-w-5xl space-y-5">
        {/* Compact Unified Header */}
        <section className="rounded-xl border border-slate-200 bg-white/95 p-4 shadow-xs sm:p-5 dark:border-slate-800 dark:bg-slate-900/85">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-base font-bold tracking-tight text-slate-950 dark:text-white sm:text-lg">
                Archive &amp; Calibration Hub
              </h1>
              <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-400">
                Settled 4-check picks, empirical market calibration hit rates, and local league match history.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SettlementAlertsToggle />
              {onOpenSlips && (
                <button
                  type="button"
                  onClick={onOpenSlips}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
                >
                  <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  ZMW Slips
                </button>
              )}
              {onOpenPredict && (
                <button
                  type="button"
                  onClick={onOpenPredict}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700 whitespace-nowrap shrink-0"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  Predict Match
                </button>
              )}
            </div>
          </div>

          {/* Sub-Navigation */}
          <div className="mt-4 grid grid-cols-1 gap-1.5 rounded-lg bg-slate-100 p-1 sm:grid-cols-2 lg:grid-cols-4 dark:bg-slate-800/80">
            {ARCHIVE_TABS.map((tab) => {
              const Icon = tab.icon;
              const isActive = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`flex items-center gap-2 rounded-md px-3 py-2 text-left transition-colors ${
                    isActive
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'
                    }`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{tab.label}</div>
                    <div className="truncate text-[10px] text-slate-500 dark:text-slate-400">
                      {tab.description}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Active Sub-View */}
        {subTab === 'verified' && <VerifiedArchivePanel active={subTab === 'verified'} />}

        {subTab === 'calibration' && (
          <div className="-mx-4 sm:-mx-6">
            <LedgerDashboardView />
          </div>
        )}

        {subTab === 'history' && <HistoricalCoveragePanel active={subTab === 'history'} />}

        {subTab === 'global' && <GlobalArchiveView active={subTab === 'global'} />}
      </div>
    </div>
  );
}
