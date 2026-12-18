import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Download,
  MoreVertical,
  PlusSquare,
  Share,
  Smartphone,
  WifiOff,
  X,
} from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { usePWAInstall } from '../hooks/usePWAInstall';

type InstallPlatformTab = 'ios' | 'android';

function InstallInstructionsTabs({
  initialTab,
  canNativeInstall,
  onNativeInstall,
}: {
  initialTab: InstallPlatformTab;
  canNativeInstall: boolean;
  onNativeInstall: () => void;
}) {
  const [platformTab, setPlatformTab] = useState<InstallPlatformTab>(initialTab);

  useEffect(() => {
    setPlatformTab(initialTab);
  }, [initialTab]);

  return (
    <div className="space-y-3">
      {/* Platform Segmented Control */}
      <div
        role="tablist"
        aria-label="Choose device installation instructions"
        className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800"
      >
        <button
          type="button"
          role="tab"
          aria-selected={platformTab === 'ios'}
          onClick={() => setPlatformTab('ios')}
          className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
            platformTab === 'ios'
              ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
              : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
          }`}
        >
          iOS Safari
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={platformTab === 'android'}
          onClick={() => setPlatformTab('android')}
          className={`min-h-[36px] rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
            platformTab === 'android'
              ? 'bg-white text-slate-950 shadow-xs dark:bg-slate-950 dark:text-white'
              : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-white'
          }`}
        >
          Android Chrome
        </button>
      </div>

      {platformTab === 'ios' ? (
        <ol className="space-y-2.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
          <li className="flex items-start gap-2.5">
            <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
              01.
            </span>
            <span>
              Open Apex 90 in <strong className="font-semibold text-slate-950 dark:text-white">Safari</strong> on your iPhone or iPad (iOS home-screen install requires Safari).
            </span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
              02.
            </span>
            <span>
              Tap the{' '}
              <span className="inline-flex items-center gap-1 font-semibold text-slate-950 dark:text-white">
                <Share className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                Share
              </span>{' '}
              button in the Safari toolbar.
            </span>
          </li>
          <li className="flex items-start gap-2.5">
            <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
              03.
            </span>
            <span>
              Scroll down and tap{' '}
              <span className="inline-flex items-center gap-1 font-semibold text-slate-950 dark:text-white">
                <PlusSquare className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                Add to Home Screen
              </span>
              , then confirm <strong className="font-semibold text-slate-950 dark:text-white">Add</strong>.
            </span>
          </li>
        </ol>
      ) : (
        <div className="space-y-2.5">
          <ol className="space-y-2.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
            <li className="flex items-start gap-2.5">
              <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
                01.
              </span>
              <span>
                Open Apex 90 in <strong className="font-semibold text-slate-950 dark:text-white">Chrome</strong> or <strong className="font-semibold text-slate-950 dark:text-white">Edge</strong> on Android.
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
                02.
              </span>
              <span>
                {canNativeInstall ? (
                  <>
                    Tap <strong className="font-semibold text-slate-950 dark:text-white">Install App Now</strong> below for one-tap setup, or tap the browser{' '}
                    <span className="inline-flex items-center gap-0.5 font-semibold text-slate-950 dark:text-white">
                      <MoreVertical className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      Menu
                    </span>
                    .
                  </>
                ) : (
                  <>
                    Tap the browser{' '}
                    <span className="inline-flex items-center gap-0.5 font-semibold text-slate-950 dark:text-white">
                      <MoreVertical className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      Menu
                    </span>{' '}
                    in the top-right corner.
                  </>
                )}
              </span>
            </li>
            <li className="flex items-start gap-2.5">
              <span className="font-mono text-[11px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0 pt-0.5 tabular-nums">
                03.
              </span>
              <span>
                Select <strong className="font-semibold text-slate-950 dark:text-white">Install app</strong> or <strong className="font-semibold text-slate-950 dark:text-white">Add to Home screen</strong> and confirm <strong className="font-semibold text-slate-950 dark:text-white">Install</strong>.
              </span>
            </li>
          </ol>

          {canNativeInstall && (
            <button
              type="button"
              onClick={onNativeInstall}
              className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              Install App Now
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function PWAOfflineBanner() {
  const isOnline = useOnlineStatus();

  if (isOnline) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="px-safe border-b border-slate-200/70 bg-white/75 px-4 py-1 text-[11px] font-mono text-slate-600 dark:border-slate-800/70 dark:bg-slate-950/75 dark:text-slate-400"
      >
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-2 sm:px-2">
          <span className="inline-flex items-center gap-1.5">
            <span className="text-emerald-600 dark:text-emerald-400" aria-hidden="true">
              ●
            </span>
            <span>Online</span>
          </span>
          <span className="hidden sm:inline text-slate-500 dark:text-slate-500">
            Africa/Lusaka (CAT) · 4-Check Live Gate Ready
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="px-safe border-b border-amber-400/25 bg-slate-950 px-4 py-1.5 text-xs font-medium text-amber-200"
    >
      <div className="mx-auto flex max-w-4xl items-center justify-center gap-2">
        <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
        <span>
          <span aria-hidden="true">○ </span>
          Offline — Showing Saved Data · Live 4-check predictions paused
        </span>
      </div>
    </div>
  );
}

export function PWAInstallHeaderButton() {
  const { canNativeInstall, isIOS, isInstalled, triggerInstall } = usePWAInstall();
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    if (!guideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setGuideOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [guideOpen]);

  if (isInstalled) {
    return null;
  }

  const handleHeaderClick = async () => {
    if (canNativeInstall) {
      const accepted = await triggerInstall();
      if (!accepted) {
        setGuideOpen(true);
      }
      return;
    }
    setGuideOpen(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleHeaderClick()}
        aria-label="Install Apex 90 app"
        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-emerald-600/35 bg-emerald-50/80 px-2.5 sm:px-3 text-xs font-semibold text-emerald-800 transition-colors hover:bg-emerald-100 whitespace-nowrap shrink-0 dark:border-emerald-500/35 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
      >
        <Download className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
        <span className="sm:hidden">Install</span>
        <span className="hidden sm:inline">Install App</span>
      </button>

      {guideOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Install Apex 90 on your device"
          onClick={() => setGuideOpen(false)}
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center overscroll-y-contain bg-slate-950/60 p-0 sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-slate-200 bg-white p-5 pb-safe space-y-4 shadow-xl dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
                  <Smartphone className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-slate-950 dark:text-white">
                    Install Apex 90 App
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Standalone fullscreen launcher with offline saved picks
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setGuideOpen(false)}
                aria-label="Close install instructions"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <InstallInstructionsTabs
              initialTab={isIOS ? 'ios' : 'android'}
              canNativeInstall={canNativeInstall}
              onNativeInstall={() => {
                void triggerInstall().then((accepted) => {
                  if (accepted) setGuideOpen(false);
                });
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}

export function PWAInstallBanner({ variant = 'drawer' }: { variant?: 'inline' | 'drawer' }) {
  const {
    canNativeInstall,
    isIOS,
    isInstalled,
    dismissed,
    triggerInstall,
    dismissBanner,
  } = usePWAInstall();
  const [stepsOpen, setStepsOpen] = useState(false);

  if (isInstalled || dismissed) {
    return null;
  }

  const handleOneTapInstall = async () => {
    if (canNativeInstall) {
      const accepted = await triggerInstall();
      if (!accepted) {
        setStepsOpen(true);
      }
      return;
    }
    setStepsOpen((prev) => !prev);
  };

  const outerClass =
    variant === 'inline'
      ? 'apex-glass-card rounded-xl border border-slate-200 p-4 space-y-3 dark:border-slate-800'
      : 'space-y-3 border-t border-slate-200 pt-5 dark:border-slate-800';

  return (
    <section aria-label="Install Apex 90 app" className={outerClass}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
            <Smartphone className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h3 className="text-xs font-bold text-slate-950 dark:text-white">
              Install Apex 90
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {canNativeInstall
                ? 'One-tap install · Offline archive & instant launch'
                : 'Add to Home Screen · Offline archive & instant launch'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {canNativeInstall ? (
            <>
              <button
                type="button"
                onClick={() => void handleOneTapInstall()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Install App
              </button>
              <button
                type="button"
                onClick={() => setStepsOpen((prev) => !prev)}
                aria-expanded={stepsOpen}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <span>Steps</span>
                {stepsOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleOneTapInstall()}
              aria-expanded={stepsOpen}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Install App</span>
              {stepsOpen ? (
                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}

          <button
            type="button"
            onClick={dismissBanner}
            aria-label="Dismiss install banner"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {stepsOpen && (
        <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
          <InstallInstructionsTabs
            initialTab={isIOS ? 'ios' : 'android'}
            canNativeInstall={canNativeInstall}
            onNativeInstall={() => void triggerInstall()}
          />
        </div>
      )}
    </section>
  );
}
