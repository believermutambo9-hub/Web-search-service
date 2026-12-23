import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  isChunkError: boolean;
}

async function hardReloadAndClearCache() {
  try {
    if ('caches' in window) {
      const keys = await window.caches.keys();
      await Promise.all(keys.map((k) => window.caches.delete(k)));
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => undefined)));
    }
  } catch {
    // Proceed with reload even if cache cleanup is unavailable
  }
  window.location.reload();
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '', isChunkError: false };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const msg = error?.message || 'An unexpected application error occurred.';
    const isChunkError = /dynamically imported module|loading chunk|failed to fetch/i.test(msg);
    return {
      hasError: true,
      errorMessage: msg,
      isChunkError,
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('ErrorBoundary caught error:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-slate-950 p-6 text-slate-100">
          <div className="max-w-md w-full rounded-2xl border border-rose-800/80 bg-slate-900 p-6 space-y-4 shadow-xl">
            <h1 className="text-lg font-bold text-white">
              {this.state.isChunkError ? 'App Update Ready' : 'Something went wrong'}
            </h1>
            <p className="text-xs leading-relaxed text-slate-300 break-words">
              {this.state.isChunkError
                ? 'A newer version of Apex 90 is available. Reload once to refresh cached assets.'
                : this.state.errorMessage}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => this.setState({ hasError: false, errorMessage: '', isChunkError: false })}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Try Again
              </button>
              <button
                type="button"
                onClick={() => {
                  void hardReloadAndClearCache();
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
              >
                Reload &amp; Clear Cache
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
