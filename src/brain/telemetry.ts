import type {
  CircuitBreakerSnapshot,
  ModuleExecutionSample,
  ModuleLatencyMetric,
  SubmoduleKind,
  TelemetryRunSummary,
  TelemetrySnapshot,
} from './types.ts';

interface ModuleStatAccumulator {
  calls: number;
  totalMs: number;
  errors: number;
  recentMs: number[];
  samples: ModuleExecutionSample[];
  lastStatus?: ModuleLatencyMetric['lastStatus'];
}

/**
 * Advanced observability & performance tracker for GENESIS BRAIN.
 * Tracks per-task and per-engine P95 latency, circuit-breaker status,
 * cache hit ratio, fallback counts, estimated spend, and recent execution ledger.
 */
export class TelemetryMonitor {
  private totalTasks = 0;
  private totalLatencyMs = 0;
  private cacheHits = 0;
  private cacheMisses = 0;
  private fallbacksTriggered = 0;
  private totalEstimatedCostUsd = 0;
  private errorCount = 0;
  private readonly recentLatenciesMs: number[] = [];
  private readonly moduleStats = new Map<SubmoduleKind, ModuleStatAccumulator>();
  private readonly recentRuns: TelemetryRunSummary[] = [];

  recordCacheHit(): void {
    this.cacheHits += 1;
  }

  recordCacheMiss(): void {
    this.cacheMisses += 1;
  }

  recordFallback(): void {
    this.fallbacksTriggered += 1;
  }

  recordCost(estimatedUsd: number): void {
    if (Number.isFinite(estimatedUsd) && estimatedUsd > 0) {
      this.totalEstimatedCostUsd += estimatedUsd;
    }
  }

  recordModuleExecution(
    kind: SubmoduleKind,
    durationMs: number,
    hadError: boolean,
    status?: ModuleLatencyMetric['lastStatus']
  ): void {
    const clamped = Math.max(0, durationMs);
    const resolvedStatus: NonNullable<ModuleLatencyMetric['lastStatus']> =
      status ?? (hadError ? 'error' : 'completed');
    const curr = this.moduleStats.get(kind) ?? {
      calls: 0,
      totalMs: 0,
      errors: 0,
      recentMs: [],
      samples: [],
    };
    curr.calls += 1;
    curr.totalMs += clamped;
    curr.recentMs.push(clamped);
    if (curr.recentMs.length > 50) {
      curr.recentMs.shift();
    }
    curr.samples.push({
      timestamp: new Date().toISOString(),
      durationMs: Math.round(clamped),
      hadError,
      status: resolvedStatus,
    });
    if (curr.samples.length > 40) {
      curr.samples.shift();
    }
    if (hadError) curr.errors += 1;
    curr.lastStatus = resolvedStatus;
    this.moduleStats.set(kind, curr);
  }

  recordTaskComplete(durationMs: number, hadError: boolean): void {
    const clamped = Math.max(0, durationMs);
    this.totalTasks += 1;
    this.totalLatencyMs += clamped;
    this.recentLatenciesMs.push(clamped);
    if (this.recentLatenciesMs.length > 100) {
      this.recentLatenciesMs.shift();
    }
    if (hadError) {
      this.errorCount += 1;
    }
  }

  recordRunSummary(summary: TelemetryRunSummary): void {
    this.recentRuns.unshift(summary);
    if (this.recentRuns.length > 30) {
      this.recentRuns.length = 30;
    }
  }

  getSnapshot(circuitBreakers?: Partial<Record<SubmoduleKind, CircuitBreakerSnapshot>>): TelemetrySnapshot {
    const moduleLatenciesMs: TelemetrySnapshot['moduleLatenciesMs'] = {};
    for (const [kind, acc] of this.moduleStats.entries()) {
      const sorted = [...acc.recentMs].sort((a, b) => a - b);
      const p95Idx =
        sorted.length > 0 ? Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1))) : 0;
      moduleLatenciesMs[kind] = {
        calls: acc.calls,
        avgMs: acc.calls > 0 ? Math.round(acc.totalMs / acc.calls) : 0,
        p95Ms: sorted.length > 0 ? Math.round(sorted[p95Idx]) : 0,
        errors: acc.errors,
        lastStatus: acc.lastStatus,
        recentSamples: [...acc.samples],
      };
    }

    const sortedLatencies = [...this.recentLatenciesMs].sort((a, b) => a - b);
    const p95Index =
      sortedLatencies.length > 0
        ? Math.min(sortedLatencies.length - 1, Math.floor(0.95 * (sortedLatencies.length - 1)))
        : 0;
    const p95LatencyMs = sortedLatencies.length > 0 ? Math.round(sortedLatencies[p95Index]) : 0;

    const errorRate = this.totalTasks > 0 ? this.errorCount / this.totalTasks : 0;
    const successRatePct =
      this.totalTasks > 0 ? Number(((1 - errorRate) * 100).toFixed(2)) : 100;

    const totalCacheLookups = this.cacheHits + this.cacheMisses;
    const cacheHitRatePct =
      totalCacheLookups > 0 ? Number(((this.cacheHits / totalCacheLookups) * 100).toFixed(1)) : 0;

    return {
      totalTasks: this.totalTasks,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cacheHitRatePct,
      fallbacksTriggered: this.fallbacksTriggered,
      totalEstimatedCostUsd: Number(this.totalEstimatedCostUsd.toFixed(6)),
      avgLatencyMs: this.totalTasks > 0 ? Math.round(this.totalLatencyMs / this.totalTasks) : 0,
      p95LatencyMs,
      successRatePct,
      errorCount: this.errorCount,
      health: errorRate > 0.35 ? 'degraded' : 'healthy',
      moduleLatenciesMs,
      circuitBreakers,
      recentRuns: [...this.recentRuns],
    };
  }

  reset(): void {
    this.totalTasks = 0;
    this.totalLatencyMs = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.fallbacksTriggered = 0;
    this.totalEstimatedCostUsd = 0;
    this.errorCount = 0;
    this.recentLatenciesMs.length = 0;
    this.moduleStats.clear();
    this.recentRuns.length = 0;
  }
}
