const SW_VERSION = 'apex90-v7';
const SHELL_CACHE = `${SW_VERSION}-shell`;
const API_CACHE = `${SW_VERSION}-api`;
const FONT_CACHE = `${SW_VERSION}-fonts`;

const ACTIVE_CACHES = new Set([SHELL_CACHE, API_CACHE, FONT_CACHE]);
const NETWORK_TIMEOUT_MS = 4000;

const SHELL_PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/manifest.json',
  '/css/apex-theme.css',
  '/css/apex-background.css',
  '/js/apex-animated-bg.js',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/assets/aistudio/IMG_1650_9e6138ca.jpeg',
];

const STATIC_EXT_REGEX = /\.(?:css|js|mjs|woff2?|ttf|png|jpg|jpeg|webp|svg|ico|webmanifest|json)$/i;

function isViteDevAsset(pathname, search) {
  return (
    pathname.startsWith('/@vite') ||
    pathname.startsWith('/@react-refresh') ||
    pathname.startsWith('/@id/') ||
    pathname.startsWith('/@fs/') ||
    pathname.startsWith('/src/') ||
    pathname.startsWith('/node_modules/') ||
    search.includes('t=') ||
    search.includes('v=')
  );
}

function isLivePredictionOrMutationPath(pathname) {
  return (
    pathname.startsWith('/api/chat') ||
    pathname.startsWith('/api/predict-screenshot') ||
    pathname.startsWith('/api/predict') ||
    pathname.startsWith('/api/export-verified') ||
    pathname.startsWith('/api/archive/settle') ||
    pathname.startsWith('/api/archive/import-history') ||
    pathname.startsWith('/api/brain/dispatch') ||
    pathname.startsWith('/api/production-engine') ||
    pathname.startsWith('/api/fixtures/') ||
    pathname.startsWith('/api/global-archive') ||
    pathname.startsWith('/api/booking-codes') ||
    pathname.startsWith('/api/v1/slips')
  );
}

function isCacheableReadOnlyApi(pathname) {
  return (
    pathname.startsWith('/api/archive/verified') ||
    pathname.startsWith('/api/archive/runs') ||
    pathname.startsWith('/api/archive/accuracy') ||
    pathname.startsWith('/api/archive/history-coverage') ||
    pathname.startsWith('/api/archive/scheduler-status') ||
    pathname.startsWith('/api/archive/zmw-slips') ||
    pathname.startsWith('/api/engine/ledger') ||
    pathname.startsWith('/api/research/memory') ||
    pathname.startsWith('/api/search/status') ||
    pathname.startsWith('/api/status') ||
    pathname.startsWith('/api/markets') ||
    pathname.startsWith('/api/football/fixtures') ||
    pathname.startsWith('/api/football/upcoming') ||
    pathname === '/health'
  );
}

function fetchWithTimeout(request, timeoutMs = NETWORK_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

function offlineJsonResponse(message) {
  return new Response(
    JSON.stringify({
      ok: false,
      offline: true,
      error:
        message ||
        'Offline mode: live 4-check verification requires an active internet connection. Your staged text and screenshot remain preserved.',
    }),
    {
      status: 503,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    },
  );
}

self.addEventListener('install', (event) => {
  // Pre-cache core app shell assets + built bundle references from /index.html.
  // Intentionally do NOT call self.skipWaiting() here so users control reload timing via Update Banner.
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const discoveredAssetUrls = new Set(SHELL_PRECACHE_URLS);

      try {
        const htmlRes = await fetch(new Request('/index.html', { cache: 'reload' }));
        if (htmlRes.ok) {
          await cache.put('/index.html', htmlRes.clone());
          const htmlText = await htmlRes.text();
          const assetMatches = htmlText.matchAll(/(?:src|href)=["'](\/(?:assets|css|js)\/[^"']+)["']/gi);
          for (const match of assetMatches) {
            if (match[1]) discoveredAssetUrls.add(match[1]);
          }
        }
      } catch {
        // Ignore if index.html discovery fails during offline install
      }

      await Promise.allSettled(
        Array.from(discoveredAssetUrls).map(async (url) => {
          try {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (res.ok) {
              await cache.put(url, res);
            }
          } catch {
            // Skip any optional asset unavailable during install
          }
        }),
      );
    }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => !ACTIVE_CACHES.has(key)).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Google Fonts: Cache-First with network fallback
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    if (req.method !== 'GET') return;
    event.respondWith(
      caches.open(FONT_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const res = await fetch(req);
          if (res.ok) {
            cache.put(req, res.clone()).catch(() => undefined);
          }
          return res;
        } catch {
          return cached || Response.error();
        }
      }),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Never intercept Vite dev modules or SSE live stream
  if (
    isViteDevAsset(url.pathname, url.search) ||
    url.pathname === '/api/live/stream' ||
    (req.headers.get('accept') || '').includes('text/event-stream')
  ) {
    return;
  }

  // Network-Only for all mutations & live AI / 4-check prediction endpoints
  if (req.method !== 'GET' || isLivePredictionOrMutationPath(url.pathname)) {
    event.respondWith(
      fetch(req).catch(() =>
        offlineJsonResponse(
          'You are currently offline. Live 4-Check verification requires an active internet connection — your staged text and screenshot remain saved.',
        ),
      ),
    );
    return;
  }

  // Network-First (4s timeout, cache fallback) for read-only archive, coverage, ledger & fixtures
  if (url.pathname.startsWith('/api/') || url.pathname === '/health') {
    if (isCacheableReadOnlyApi(url.pathname)) {
      event.respondWith(
        fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches
                .open(API_CACHE)
                .then((cache) => cache.put(req, copy))
                .catch(() => undefined);
            }
            return res;
          })
          .catch(async () => {
            const cached = await caches.match(req);
            if (cached) return cached;
            return offlineJsonResponse('Offline: no cached data saved for this view yet.');
          }),
      );
      return;
    }

    // Other GET /api/* routes: Network-Only with clean offline JSON error
    event.respondWith(
      fetch(req).catch(() => offlineJsonResponse('Offline: live API endpoint unreachable.')),
    );
    return;
  }

  // Navigation requests: Network-First (4s timeout), falling back to cached shell HTML
  if (req.mode === 'navigate') {
    event.respondWith(
      fetchWithTimeout(new Request(req, { cache: 'no-cache' }), NETWORK_TIMEOUT_MS)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches
              .open(SHELL_CACHE)
              .then((cache) => cache.put('/index.html', copy))
              .catch(() => undefined);
          }
          return res;
        })
        .catch(async () => {
          return (
            (await caches.match(req)) ||
            (await caches.match('/index.html')) ||
            (await caches.match('/')) ||
            Response.error()
          );
        }),
    );
    return;
  }

  // Cache-First for static shell assets (CSS, JS bundles, icons, manifest, images)
  if (
    STATIC_EXT_REGEX.test(url.pathname) ||
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/css/') ||
    url.pathname.startsWith('/js/')
  ) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const res = await fetch(req);
          if (res.ok) {
            cache.put(req, res.clone()).catch(() => undefined);
          }
          return res;
        } catch {
          return Response.error();
        }
      }),
    );
    return;
  }

  // Default GET fallback: Network-First then cache
  event.respondWith(
    fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches
            .open(SHELL_CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => undefined);
        }
        return res;
      })
      .catch(async () => (await caches.match(req)) || Response.error()),
  );
});
