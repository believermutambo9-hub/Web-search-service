/**
 * Apex 90 Shared Request Pacer (`services/providerPacer.js`)
 *
 * Enforces deterministic 150-300ms spacing between outbound external API calls
 * per provider and across multi-match batch runs so search engines and sports APIs
 * never experience burst rate limits (`429` / `432` / `RESOURCE_EXHAUSTED`).
 */

import { logger } from './logger.js';

const DEFAULT_MIN_GAP_MS = 200;
const providerQueues = new Map();
const lastCallAt = new Map();

export function sleepMs(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration === 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, duration));
}

/**
 * Serializes and paces calls sharing the same `providerKey` so consecutive
 * outbound requests are separated by at least `minGapMs` (clamped 150-300ms
 * when positive, or custom).
 */
export function paceProviderCall(providerKey = 'default', minGapMs = DEFAULT_MIN_GAP_MS) {
  const key = String(providerKey || 'default').trim().toLowerCase();
  const gapMs = Math.max(0, Number(minGapMs) || 0);
  if (gapMs === 0) return Promise.resolve(0);

  const prev = providerQueues.get(key) || Promise.resolve();
  let waitedMs = 0;

  const next = prev
    .catch(() => {})
    .then(async () => {
      const now = Date.now();
      const last = lastCallAt.get(key) || 0;
      const elapsed = now - last;
      if (last > 0 && elapsed < gapMs) {
        waitedMs = gapMs - elapsed;
        await sleepMs(waitedMs);
      }
      lastCallAt.set(key, Date.now());
      return waitedMs;
    });

  providerQueues.set(
    key,
    next.catch(() => 0),
  );
  return next;
}

/**
 * Runs an async worker list sequentially or with small concurrency + 150-300ms
 * inter-item stagger so batch/accumulator/slip flows never fire sudden API bursts.
 */
export async function runPacedBatch(items = [], worker, { staggerMs = 220, label = 'batch' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const delayMs = Math.max(150, Math.min(300, Number(staggerMs) || 220));
  const results = [];

  for (let i = 0; i < list.length; i += 1) {
    if (i > 0) {
      await sleepMs(delayMs);
    }
    try {
      const res = await worker(list[i], i);
      results.push({ status: 'fulfilled', value: res });
    } catch (err) {
      logger.warn(`Paced batch item ${i + 1}/${list.length} (${label}) error`, err instanceof Error ? err.message : String(err));
      results.push({ status: 'rejected', reason: err });
    }
  }

  return results;
}

export function resetProviderPacer() {
  providerQueues.clear();
  lastCallAt.clear();
}
