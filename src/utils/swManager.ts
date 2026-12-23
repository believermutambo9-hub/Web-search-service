export interface SwUpdateState {
  updateAvailable: boolean;
  dismissed: boolean;
  isUpdating: boolean;
  waitingWorker: ServiceWorker | null;
}

type SwListener = (state: SwUpdateState) => void;

let state: SwUpdateState = {
  updateAvailable: false,
  dismissed: false,
  isUpdating: false,
  waitingWorker: null,
};

const listeners = new Set<SwListener>();
let initialized = false;
let swRegistration: ServiceWorkerRegistration | null = null;
let refreshing = false;

function notify() {
  for (const listener of listeners) {
    listener({ ...state });
  }
}

function setWaitingWorker(worker: ServiceWorker | null) {
  if (!worker) return;
  state = {
    ...state,
    updateAvailable: true,
    dismissed: false,
    waitingWorker: worker,
  };
  notify();
}

export function getSwUpdateState(): SwUpdateState {
  return { ...state };
}

export function subscribeSwUpdateState(listener: SwListener): () => void {
  listeners.add(listener);
  listener({ ...state });
  return () => {
    listeners.delete(listener);
  };
}

export function dismissSwUpdate(): void {
  state = { ...state, dismissed: true };
  notify();
}

export function applySwUpdate(): void {
  const waiting = state.waitingWorker || swRegistration?.waiting || null;
  if (!waiting) return;
  state = { ...state, isUpdating: true };
  notify();
  waiting.postMessage({ type: 'SKIP_WAITING' });
}

export function initServiceWorker(): void {
  if (initialized || typeof window === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  initialized = true;

  // Clean up legacy PitchIQ caches from earlier builds
  if ('caches' in window) {
    caches.delete('pitchiq-shell-v1').catch(() => undefined);
    caches.delete('pitchiq-shell-v2').catch(() => undefined);
    caches.delete('pitchiq-api-cache').catch(() => undefined);
  }

  const registerSw = () => {
    const hadController = Boolean(navigator.serviceWorker.controller);

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });

    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        swRegistration = registration;

        if (registration.waiting && navigator.serviceWorker.controller) {
          setWaitingWorker(registration.waiting);
        }

        registration.addEventListener('updatefound', () => {
          const newWorker = registration.installing;
          if (!newWorker) return;

          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              setWaitingWorker(newWorker);
            }
          });
        });

        registration.update().catch(() => undefined);
      })
      .catch((err) => {
        console.error('Apex 90 service worker registration failed:', err);
      });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && swRegistration) {
        swRegistration.update().catch(() => undefined);
      }
    });
  };

  if (document.readyState === 'complete') {
    registerSw();
  } else {
    window.addEventListener('load', registerSw, { once: true });
  }
}
