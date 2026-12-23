import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { AuthProvider } from './contexts/AuthContext.tsx';
import { initServiceWorker } from './utils/swManager.ts';
import './index.css';

// Auto-recover once if a newly deployed build invalidates a lazy-loaded JS chunk
window.addEventListener('vite:preloadError', (event) => {
  const key = 'apex90_chunk_reload_once';
  if (!sessionStorage.getItem(key)) {
    sessionStorage.setItem(key, '1');
    event.preventDefault();
    window.location.reload();
  }
});

// Capture stray unhandled promise rejections cleanly for diagnostics
window.addEventListener('unhandledrejection', (event) => {
  console.warn('[Apex 90] Handled unexpected async error:', event.reason);
});

initServiceWorker();

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <AuthProvider>
      <App />
    </AuthProvider>
  </ErrorBoundary>,
);
