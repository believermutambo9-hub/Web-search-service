import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellOff, CheckCircle2, ShieldAlert, Wallet, X } from 'lucide-react';
import type {
  VerifiedArchiveRecord,
  ZmwSlipRecord,
  ZmwSlipsResponse,
} from '../types/chat';

const ALERTS_STORAGE_KEY = 'apex90_alerts_enabled';
const POLL_INTERVAL_MS = 90_000;

export interface SettlementToastItem {
  id: string;
  kind: 'archive' | 'zmw_slip';
  title: string;
  subtitle: string;
  status: 'WON' | 'LOST' | 'VOID';
  detail: string;
  createdAtMs: number;
}

function readAlertsPreference(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(ALERTS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeAlertsPreference(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ALERTS_STORAGE_KEY, enabled ? 'true' : 'false');
    window.dispatchEvent(new CustomEvent('apex90:alerts-pref-changed', { detail: enabled }));
  } catch {
    // Ignore storage errors
  }
}

export function SettlementAlertsToggle({ compact = false }: { compact?: boolean }) {
  const [enabled, setEnabled] = useState<boolean>(() => readAlertsPreference());
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
    return Notification.permission;
  });

  useEffect(() => {
    const sync = (event: Event) => {
      const custom = event as CustomEvent<boolean>;
      if (typeof custom.detail === 'boolean') {
        setEnabled(custom.detail);
      } else {
        setEnabled(readAlertsPreference());
      }
      if (typeof Notification !== 'undefined') {
        setPermission(Notification.permission);
      }
    };
    window.addEventListener('apex90:alerts-pref-changed', sync);
    return () => window.removeEventListener('apex90:alerts-pref-changed', sync);
  }, []);

  async function handleToggle() {
    if (enabled) {
      setEnabled(false);
      writeAlertsPreference(false);
      return;
    }

    if (typeof Notification === 'undefined') {
      setEnabled(true);
      writeAlertsPreference(true);
      return;
    }

    if (Notification.permission === 'granted') {
      setPermission('granted');
      setEnabled(true);
      writeAlertsPreference(true);
      return;
    }

    if (Notification.permission === 'denied') {
      setPermission('denied');
      // Still enable in-app settlement toast alerts cleanly
      setEnabled(true);
      writeAlertsPreference(true);
      return;
    }

    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      setEnabled(true);
      writeAlertsPreference(true);
    } catch {
      setEnabled(true);
      writeAlertsPreference(true);
    }
  }

  const label =
    enabled && permission === 'granted'
      ? 'Alerts On'
      : enabled
        ? 'In-App Alerts On'
        : permission === 'denied'
          ? 'Browser Blocked · Enable In-App'
          : compact
            ? 'Alerts'
            : 'Enable Settlement Alerts';

  return (
    <button
      type="button"
      onClick={() => void handleToggle()}
      title={
        permission === 'denied'
          ? 'Browser push notifications are blocked in site settings; click to toggle in-app settlement toasts'
          : 'Toggle in-app and browser alerts when pending picks or ZMW slips settle'
      }
      className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
        enabled
          ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700/70 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-950/80'
          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700'
      }`}
    >
      {enabled ? (
        <Bell className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
      ) : (
        <BellOff className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
      )}
      <span>{label}</span>
    </button>
  );
}

interface SettlementAlertToastProps {
  onOpenArchive?: () => void;
  onOpenSlips?: () => void;
}

export function SettlementAlertToast({
  onOpenArchive,
  onOpenSlips,
}: SettlementAlertToastProps) {
  const [toasts, setToasts] = useState<SettlementToastItem[]>([]);
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => readAlertsPreference());

  const initializedRef = useRef(false);
  const checkingRef = useRef(false);
  const pendingArchiveIdsRef = useRef<Set<number>>(new Set());
  const pendingSlipIdsRef = useRef<Set<number>>(new Set());
  const notifiedKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const onPrefChange = (event: Event) => {
      const custom = event as CustomEvent<boolean>;
      if (typeof custom.detail === 'boolean') {
        setAlertsEnabled(custom.detail);
      } else {
        setAlertsEnabled(readAlertsPreference());
      }
    };
    window.addEventListener('apex90:alerts-pref-changed', onPrefChange);
    return () => window.removeEventListener('apex90:alerts-pref-changed', onPrefChange);
  }, []);

  const fireBrowserNotification = useCallback(
    (item: SettlementToastItem) => {
      if (!alertsEnabled) return;
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      try {
        new Notification(`Apex 90 · ${item.status}: ${item.title}`, {
          body: `${item.subtitle} · ${item.detail}`,
          icon: '/icons/icon-192.png',
          tag: item.id,
        });
      } catch {
        // Ignore browser notification restrictions
      }
    },
    [alertsEnabled],
  );

  const pollSettlements = useCallback(async () => {
    if (checkingRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

    checkingRef.current = true;
    try {
      const [archiveRes, slipsRes] = await Promise.all([
        fetch('/api/archive/verified?limit=30'),
        fetch('/api/archive/zmw-slips?limit=20'),
      ]);

      const archiveRows: VerifiedArchiveRecord[] = archiveRes.ok
        ? ((await archiveRes.json()) as { predictions?: VerifiedArchiveRecord[] }).predictions || []
        : [];
      const slipRows: ZmwSlipRecord[] = slipsRes.ok
        ? ((await slipsRes.json()) as ZmwSlipsResponse).slips || []
        : [];

      if (!initializedRef.current) {
        archiveRows.forEach((row) => {
          if (row.settlementStatus === 'PENDING') {
            pendingArchiveIdsRef.current.add(row.id);
          }
        });
        slipRows.forEach((slip) => {
          if (slip.status === 'PENDING') {
            pendingSlipIdsRef.current.add(slip.id);
          }
        });
        initializedRef.current = true;
        return;
      }

      const newlySettled: SettlementToastItem[] = [];

      archiveRows.forEach((row) => {
        if (row.settlementStatus === 'PENDING') {
          pendingArchiveIdsRef.current.add(row.id);
          return;
        }
        if (
          pendingArchiveIdsRef.current.has(row.id) &&
          (row.settlementStatus === 'WON' ||
            row.settlementStatus === 'LOST' ||
            row.settlementStatus === 'VOID')
        ) {
          pendingArchiveIdsRef.current.delete(row.id);
          const toastKey = `archive-${row.id}-${row.settlementStatus}`;
          if (!notifiedKeysRef.current.has(toastKey)) {
            notifiedKeysRef.current.add(toastKey);
            newlySettled.push({
              id: toastKey,
              kind: 'archive',
              title: `${row.homeTeam} vs ${row.awayTeam}`,
              subtitle: `${row.singleOutcome} (${row.selectedMarket})`,
              status: row.settlementStatus,
              detail: row.actualFtScore ? `FT ${row.actualFtScore}` : row.settlementNote || row.settlementStatus,
              createdAtMs: Date.now(),
            });
          }
        }
      });

      slipRows.forEach((slip) => {
        if (slip.status === 'PENDING') {
          pendingSlipIdsRef.current.add(slip.id);
          return;
        }
        if (
          pendingSlipIdsRef.current.has(slip.id) &&
          (slip.status === 'WON' || slip.status === 'LOST' || slip.status === 'VOID')
        ) {
          pendingSlipIdsRef.current.delete(slip.id);
          const toastKey = `slip-${slip.id}-${slip.status}`;
          if (!notifiedKeysRef.current.has(toastKey)) {
            notifiedKeysRef.current.add(toastKey);
            const profitSign = slip.netProfitZmw >= 0 ? '+' : '';
            newlySettled.push({
              id: toastKey,
              kind: 'zmw_slip',
              title: slip.title,
              subtitle: `${slip.legs.length} leg${slip.legs.length === 1 ? '' : 's'} · K ${slip.stakeZmw.toFixed(2)} stake`,
              status: slip.status,
              detail:
                slip.status === 'WON'
                  ? `Payout K ${slip.payoutZmw.toFixed(2)} (${profitSign}K ${slip.netProfitZmw.toFixed(2)})`
                  : slip.status === 'VOID'
                    ? `Refunded K ${slip.payoutZmw.toFixed(2)}`
                    : `Net -K ${Math.abs(slip.netProfitZmw).toFixed(2)}`,
              createdAtMs: Date.now(),
            });
          }
        }
      });

      if (newlySettled.length > 0) {
        newlySettled.forEach(fireBrowserNotification);
        setToasts((prev) => [...newlySettled, ...prev].slice(0, 3));
      }
    } catch {
      // Silent background poll failure
    } finally {
      checkingRef.current = false;
    }
  }, [fireBrowserNotification]);

  useEffect(() => {
    const initialTimer = window.setTimeout(() => {
      void pollSettlements();
    }, 4500);

    const interval = window.setInterval(() => {
      void pollSettlements();
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void pollSettlements();
      }
    };
    const onManualTrigger = () => {
      void pollSettlements();
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('apex90:settlement-updated', onManualTrigger);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('apex90:settlement-updated', onManualTrigger);
    };
  }, [pollSettlements]);

  if (toasts.length === 0) return null;

  return (
    <aside
      aria-live="polite"
      aria-label="Settlement alerts"
      className="fixed bottom-16 right-3 z-40 flex w-[min(22rem,calc(100vw-1.5rem))] flex-col gap-2 md:bottom-4 md:right-5"
    >
      {toasts.map((item) => {
        const isWon = item.status === 'WON';
        const isLost = item.status === 'LOST';
        return (
          <div
            key={item.id}
            className="rounded-xl border border-slate-200 bg-white/95 p-3 shadow-lg backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                {item.kind === 'zmw_slip' ? (
                  <Wallet
                    className={`h-4 w-4 shrink-0 ${
                      isWon
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : isLost
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-slate-500'
                    }`}
                    aria-hidden="true"
                  />
                ) : isWon ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                ) : (
                  <ShieldAlert
                    className={`h-4 w-4 shrink-0 ${isLost ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500'}`}
                    aria-hidden="true"
                  />
                )}
                <span
                  className={`font-mono text-[11px] font-bold uppercase ${
                    isWon
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : isLost
                        ? 'text-rose-700 dark:text-rose-400'
                        : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {item.status} · {item.kind === 'zmw_slip' ? 'ZMW Slip' : 'Verified Pick'}
                </span>
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setToasts((prev) => prev.filter((t) => t.id !== item.id))}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-1 text-xs font-semibold text-slate-900 dark:text-white truncate">
              {item.title}
            </div>
            <div className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
              {item.subtitle}
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] tabular-nums">
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-200">
                {item.detail}
              </span>
              {item.kind === 'zmw_slip' && onOpenSlips ? (
                <button
                  type="button"
                  onClick={() => {
                    onOpenSlips();
                    setToasts((prev) => prev.filter((t) => t.id !== item.id));
                  }}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400 shrink-0"
                >
                  Open Slips →
                </button>
              ) : item.kind === 'archive' && onOpenArchive ? (
                <button
                  type="button"
                  onClick={() => {
                    onOpenArchive();
                    setToasts((prev) => prev.filter((t) => t.id !== item.id));
                  }}
                  className="font-semibold text-emerald-700 hover:underline dark:text-emerald-400 shrink-0"
                >
                  Open Archive →
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </aside>
  );
}
