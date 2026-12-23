/**
 * Canonical Team Crest Resolver (Apex 90)
 *
 * Normalizes real club crest/logo URLs from:
 * 1. Local cached crest assets under `/assets/crests/<teamId>.{png,svg,webp}`
 * 2. Authoritative provider APIs (`football-data.org`, `api-football`, `espn-soccer-api`)
 *
 * Never invents fake SVG/placeholder logos. When no verified crest exists,
 * returns `{ url: null, source: 'missing', verified: false }`.
 */

import fs from 'node:fs';
import path from 'node:path';

const CRESTS_PUBLIC_PREFIX = '/assets/crests/';
const CRESTS_DIR = path.resolve(process.cwd(), 'public', 'assets', 'crests');
const ALLOWED_LOCAL_EXTS = ['.png', '.svg', '.webp', '.jpg', '.jpeg'];

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[::1\]|::1)$/i;

/**
 * Validates that a remote crest URL uses `http:` or `https:` and does not target
 * private/loopback hosts or carry embedded credentials.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
export function sanitizeRemoteCrestUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || PRIVATE_HOST_RE.test(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Validates a local `/assets/crests/...` path and guarantees it resolves strictly
 * inside `public/assets/crests/` (blocking path traversal and unexpected extensions).
 *
 * @param {string | null | undefined} rawAssetPath
 * @returns {string | null}
 */
export function sanitizeLocalCrestPath(rawAssetPath) {
  if (typeof rawAssetPath !== 'string') return null;
  const trimmed = rawAssetPath.trim();
  if (!trimmed || !trimmed.startsWith(CRESTS_PUBLIC_PREFIX)) return null;
  const relName = trimmed.slice(CRESTS_PUBLIC_PREFIX.length);
  if (!relName || relName.includes('..') || relName.includes('\\') || relName.includes('\0')) {
    return null;
  }
  const ext = path.extname(relName).toLowerCase();
  if (!ALLOWED_LOCAL_EXTS.includes(ext)) return null;
  const absCandidate = path.resolve(CRESTS_DIR, relName);
  const boundary = CRESTS_DIR.endsWith(path.sep) ? CRESTS_DIR : `${CRESTS_DIR}${path.sep}`;
  if (!absCandidate.startsWith(boundary)) return null;
  return `${CRESTS_PUBLIC_PREFIX}${relName.replace(/^\/+/, '')}`;
}

/**
 * Sanitizes an external/internal team identifier for safe filename lookup.
 *
 * @param {string | number | null | undefined} teamId
 * @returns {string}
 */
export function sanitizeTeamIdToken(teamId) {
  if (teamId === null || teamId === undefined) return '';
  return String(teamId)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
}

/**
 * Checks if a verified cached crest file exists under `public/assets/crests/`.
 *
 * @param {string | number | null | undefined} teamId
 * @param {string | null | undefined} [provider]
 * @returns {string | null}
 */
export function resolveCachedCrestPath(teamId, provider = '') {
  const safeId = sanitizeTeamIdToken(teamId);
  if (!safeId) return null;
  if (!fs.existsSync(CRESTS_DIR)) return null;

  const safeProvider = sanitizeTeamIdToken(provider);
  const candidateStems = safeProvider ? [`${safeProvider}_${safeId}`, safeId] : [safeId];

  for (const stem of candidateStems) {
    for (const ext of ALLOWED_LOCAL_EXTS) {
      const publicPath = `${CRESTS_PUBLIC_PREFIX}${stem}${ext}`;
      const validated = sanitizeLocalCrestPath(publicPath);
      if (!validated) continue;
      const absPath = path.resolve(CRESTS_DIR, `${stem}${ext}`);
      try {
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          return validated;
        }
      } catch {
        // Ignore filesystem stat errors and fall through
      }
    }
  }
  return null;
}

/**
 * Normalizes real crest URLs from APIs + local cache.
 *
 * @param {object} params
 * @param {string | number | null} [params.teamId]
 * @param {string | null} [params.provider]
 * @param {string | null} [params.apiCrestUrl]
 * @param {string | null} [params.cachedAssetPath]
 * @returns {{ url: string | null, source: 'local_cache' | 'provider_api' | 'missing', verified: boolean }}
 */
export function resolveTeamCrest({
  teamId = null,
  provider = '',
  apiCrestUrl = null,
  cachedAssetPath = null,
} = {}) {
  const explicitLocal = sanitizeLocalCrestPath(cachedAssetPath);
  if (explicitLocal) {
    const relName = explicitLocal.slice(CRESTS_PUBLIC_PREFIX.length);
    const absPath = path.resolve(CRESTS_DIR, relName);
    const existsOnDisk = (() => {
      try {
        return fs.existsSync(absPath) && fs.statSync(absPath).isFile();
      } catch {
        return false;
      }
    })();
    if (existsOnDisk) {
      return { url: explicitLocal, source: 'local_cache', verified: true };
    }
  }

  const autoLocal = resolveCachedCrestPath(teamId, provider);
  if (autoLocal) {
    return { url: autoLocal, source: 'local_cache', verified: true };
  }

  const safeRemote = sanitizeRemoteCrestUrl(apiCrestUrl);
  if (safeRemote) {
    return { url: safeRemote, source: 'provider_api', verified: true };
  }

  return { url: null, source: 'missing', verified: false };
}

/**
 * Checks whether a cached/fetched timestamp is still fresh.
 *
 * @param {string | null | undefined} fetchedAt
 * @param {number} [maxAgeMs]
 * @returns {boolean}
 */
export function isDataFresh(fetchedAt, maxAgeMs = 15 * 60 * 1000) {
  if (!fetchedAt) return false;
  const ts = Date.parse(String(fetchedAt));
  if (!Number.isFinite(ts)) return false;
  return Date.now() - ts <= maxAgeMs;
}

/**
 * Computes explicit honesty status for match / fixture payloads.
 *
 * @param {object} params
 * @param {boolean} params.hasData
 * @param {string | null | undefined} [params.dataSource]
 * @param {string | null | undefined} [params.fetchedAt]
 * @param {number} [params.maxAgeMs]
 * @returns {'OK' | 'UNVERIFIED' | 'NO_DATA'}
 */
export function evaluateDataStatus({
  hasData,
  dataSource = '',
  fetchedAt = null,
  maxAgeMs = 6 * 60 * 60 * 1000,
} = {}) {
  if (!hasData) return 'NO_DATA';
  const src = String(dataSource || '').trim().toLowerCase();
  if (!src || src === 'none' || src === 'missing' || src === 'featured' || src === 'mock' || src === 'demo') {
    return 'UNVERIFIED';
  }
  if (fetchedAt && !isDataFresh(fetchedAt, maxAgeMs)) {
    return 'UNVERIFIED';
  }
  return 'OK';
}
