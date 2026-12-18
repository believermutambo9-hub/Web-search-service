import { useEffect, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { useServiceWorkerUpdate } from '../hooks/useServiceWorkerUpdate';

interface PWAUpdateBannerProps {
  queueRunning?: boolean;
}

export function PWAUpdateBanner({ queueRunning = false }: PWAUpdateBannerProps) {
  const { updateAvailable, isUpdating, applyUpdate, dismissUpdate } = useServiceWorkerUpdate();
  const [confirmingQueueInterrupt, setConfirmingQueueInterrupt] = useState(false);

  useEffect(() => {
    if (!queueRunning) {
      setConfirmingQueueInterrupt(false);
    }
  }, [queueRunning]);

  if (!updateAvailable) {
    return null;
  }

  const handlePrimaryClick = () => {
    if (isUpdating) return;
    if (queueRunning && !confirmingQueueInterrupt) {
      setConfirmingQueueInterrupt(true);
      return;
    }
    applyUpdate();
  };

  return (
    <div
      role="region"
      aria-label="Application update notification"
      className="fixed bottom-3 left-1/2 z-40 w-[calc(100%-1.5rem)] max-w-md -translate-x-1/2 pb-safe"
    >
      <div className="flex flex-col gap-2 rounded-xl border border-emerald-500/30 bg-slate-950/95 px-3.5 py-2.5 text-xs text-slate-100 shadow-lg dark:border-emerald-400/30">
        {confirmingQueueInterrupt ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-amber-200">
              Queue in progress — reload anyway?
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmingQueueInterrupt(false)}
                className="min-h-[32px] rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-opacity hover:opacity-90 whitespace-nowrap"
              >
                Keep Checking
              </button>
              <button
                type="button"
                onClick={applyUpdate}
                disabled={isUpdating}
                className="min-h-[32px] rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 transition-opacity hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
              >
                {isUpdating ? 'Reloading...' : 'Reload Now'}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <RefreshCw
                className={`h-3.5 w-3.5 shrink-0 text-emerald-400 ${isUpdating ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span className="truncate font-medium text-slate-100">
                A new version of Apex 90 is ready.
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handlePrimaryClick}
                disabled={isUpdating}
                className="min-h-[32px] rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {isUpdating ? 'Updating...' : 'Update & Reload'}
              </button>
              <button
                type="button"
                onClick={dismissUpdate}
                aria-label="Dismiss update notification"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-opacity hover:text-white"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
