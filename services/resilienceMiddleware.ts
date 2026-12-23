import type { NextFunction, Request, Response } from 'express';

/**
 * Sets baseline browser security headers without interfering with iframe embedding
 * inside the AI Studio preview environment.
 */
export function securityHeadersMiddleware(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  next();
}

interface RateBucket {
  timestamps: number[];
}

/**
 * Lightweight bounded sliding-window per-IP rate limiter (zero external dependencies).
 * Caps tracked IPs at 2,000 entries to prevent unbounded memory growth.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 180,
  label = 'API',
  skipPaths = [] as string[],
}: {
  windowMs?: number;
  max?: number;
  label?: string;
  skipPaths?: string[];
} = {}) {
  const buckets = new Map<string, RateBucket>();
  let lastPruneAt = Date.now();

  return (req: Request, res: Response, next: NextFunction) => {
    const reqPath = req.path || '';
    if (skipPaths.some((p) => reqPath === p || reqPath.startsWith(`${p}/`))) {
      return next();
    }

    const now = Date.now();
    if (now - lastPruneAt > windowMs) {
      lastPruneAt = now;
      for (const [key, bucket] of buckets) {
        const fresh = bucket.timestamps.filter((ts) => now - ts < windowMs);
        if (fresh.length === 0) buckets.delete(key);
        else bucket.timestamps = fresh;
      }
      if (buckets.size > 2000) {
        const overflow = buckets.size - 1500;
        let removed = 0;
        for (const key of buckets.keys()) {
          buckets.delete(key);
          removed += 1;
          if (removed >= overflow) break;
        }
      }
    }

    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const clientKey = fwd || req.ip || req.socket.remoteAddress || 'unknown';
    const existing = buckets.get(clientKey);
    const active = existing ? existing.timestamps.filter((ts) => now - ts < windowMs) : [];

    if (active.length >= max) {
      const oldest = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        ok: false,
        error: `${label} rate limit reached. Please retry in ${retryAfterSec}s.`,
      });
    }

    active.push(now);
    buckets.set(clientKey, { timestamps: active });
    next();
  };
}

/**
 * Returns clean JSON 404 for unknown `/api/*` paths instead of falling through to SPA HTML.
 */
export function jsonApiNotFoundHandler(req: Request, res: Response) {
  return res.status(404).json({
    ok: false,
    error: `API endpoint not found: ${req.method} ${req.originalUrl.split('?')[0]}`,
  });
}

/**
 * Terminal Express error boundary preventing unhandled route errors from hanging
 * requests or leaking internal stack traces.
 */
export function globalApiErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  if (res.headersSent) {
    return next(err);
  }
  const e = err as { type?: string; status?: number; statusCode?: number; message?: string };
  const status = e?.status ?? e?.statusCode ?? 500;

  if (e?.type === 'entity.too.large' || status === 413) {
    return res.status(413).json({
      ok: false,
      error: 'Request payload is too large. Please upload a smaller file or batch.',
    });
  }
  if (e?.type === 'entity.parse.failed' || status === 400) {
    return res.status(400).json({
      ok: false,
      error: 'Malformed JSON or request body.',
    });
  }

  console.error('[express-error-boundary]', e?.message || String(err));
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    ok: false,
    error: 'An unexpected server error occurred. Please retry in a moment.',
  });
}
