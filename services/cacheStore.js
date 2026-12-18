/**
 * Shared In-Memory TTL Cache with In-Flight Request Deduplication
 *
 * Tiered TTL presets:
 * - LIVE_SCORES: 2 minutes
 * - LIVE_NEWS: 3 minutes
 * - GENERAL_SEARCH: 15 minutes
 * - NEWS_INTEL: 30 minutes
 * - STANDINGS_H2H: 6 hours
 */

export const CACHE_TTLS = {
  LIVE_SCORES: 2 * 60 * 1000, // 2 minutes
  LIVE_NEWS: 3 * 60 * 1000, // 3 minutes
  GENERAL_SEARCH: 15 * 60 * 1000, // 15 minutes
  NEWS_INTEL: 30 * 60 * 1000, // 30 minutes
  STANDINGS_H2H: 6 * 60 * 60 * 1000, // 6 hours
};

export class InMemoryTTLCache {
  constructor({ defaultTtlMs = CACHE_TTLS.NEWS_INTEL, maxEntries = 400 } = {}) {
    this.defaultTtlMs = defaultTtlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
    this.inFlight = new Map();
    this.stats = { hits: 0, misses: 0 };
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return null;
    }

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.stats.misses += 1;
      return null;
    }

    // Refresh insertion order for lightweight LRU eviction
    this.store.delete(key);
    this.store.set(key, entry);
    this.stats.hits += 1;
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.store.size >= this.maxEntries) {
      const now = Date.now();
      for (const [k, entry] of this.store.entries()) {
        if (now > entry.expiresAt) {
          this.store.delete(k);
        }
      }
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  async getOrCompute(key, ttlMs, fn, { bypassCache = false } = {}) {
    if (!bypassCache) {
      const cached = this.get(key);
      if (cached !== null) {
        return { value: cached, cached: true };
      }
      if (this.inFlight.has(key)) {
        return this.inFlight.get(key);
      }
    }

    const promise = (async () => {
      try {
        const computed = await fn();
        if (computed !== undefined && computed !== null) {
          this.set(key, computed, ttlMs);
        }
        return { value: computed, cached: false };
      } finally {
        this.inFlight.delete(key);
      }
    })();

    if (!bypassCache) {
      this.inFlight.set(key, promise);
    }

    return promise;
  }

  clear() {
    this.store.clear();
  }

  getStats() {
    const now = Date.now();
    let activeEntries = 0;
    for (const [k, entry] of this.store.entries()) {
      if (now <= entry.expiresAt) {
        activeEntries += 1;
      } else {
        this.store.delete(k);
      }
    }
    return {
      activeEntries,
      hits: this.stats.hits,
      misses: this.stats.misses,
      defaultTtlMs: this.defaultTtlMs,
    };
  }
}
