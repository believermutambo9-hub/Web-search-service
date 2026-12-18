/**
 * Apex 90 Quota-Safe Background Settlement Scheduler (`services/settlementScheduler.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Uses non-overlapping recursive `setTimeout` + an in-process mutex (`isRunning`)
 * to settle eligible `verified_prediction_archive` rows without burning Football API quota:
 *   - Early zero-waste exit when 0 rows meet `AUTO_SETTLE_MIN_MATCH_AGE_HOURS`
 *   - Respects `provider_cooldowns` & `provider_lookup_cache`
 *   - Graceful shutdown via `stopSettlementScheduler()` (`SIGINT` / `SIGTERM`)
 */

import { logger } from './logger.js';
import { formatArchiveTimestampCat } from './predictionArchive.js';
import {
  getFootballProviderCooldownState,
  listEligiblePendingArchiveRows,
  settlePendingPredictions,
} from './settlementService.js';

function parseBoolEnv(raw, defaultValue = true) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  return !/^(false|0|no|off)$/i.test(String(raw).trim());
}

function parseNumberEnv(raw, defaultValue, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return defaultValue;
  return Math.max(min, Math.min(max, num));
}

const schedulerState = {
  enabled: parseBoolEnv(process.env.AUTO_SETTLE_ENABLED, true),
  intervalMs: Math.round(
    parseNumberEnv(process.env.AUTO_SETTLE_INTERVAL_MS, 30 * 60 * 1000, 60_000, 24 * 3600_000),
  ),
  minMatchAgeHours: parseNumberEnv(process.env.AUTO_SETTLE_MIN_MATCH_AGE_HOURS, 2.5, 0, 72),
  maxBatch: Math.round(parseNumberEnv(process.env.AUTO_SETTLE_MAX_BATCH, 10, 1, 50)),
  started: false,
  isRunning: false,
  timer: null,
  lastRunAtCat: null,
  lastRunAtMs: null,
  nextRunAtMs: null,
  nextRunAtCat: null,
  lastResultSummary: 'Never run',
  lastCooldownSkipped: false,
  lastError: null,
};

function scheduleNextRun(delayMs) {
  if (!schedulerState.started || !schedulerState.enabled) {
    schedulerState.nextRunAtMs = null;
    schedulerState.nextRunAtCat = null;
    return;
  }
  if (schedulerState.timer) {
    clearTimeout(schedulerState.timer);
    schedulerState.timer = null;
  }
  const safeDelay = Math.max(5_000, delayMs);
  schedulerState.nextRunAtMs = Date.now() + safeDelay;
  schedulerState.nextRunAtCat = formatArchiveTimestampCat(new Date(schedulerState.nextRunAtMs));
  schedulerState.timer = setTimeout(async () => {
    await runSchedulerCycle({ trigger: 'timer' });
    scheduleNextRun(schedulerState.intervalMs);
  }, safeDelay);

  if (typeof schedulerState.timer?.unref === 'function') {
    schedulerState.timer.unref();
  }
}

/**
 * Executes a single settlement cycle under the in-process `isRunning` mutex.
 * @param {{ trigger?: 'timer' | 'manual'; minMatchAgeHours?: number }} [opts]
 */
export async function runSchedulerCycle({ trigger = 'timer', minMatchAgeHours } = {}) {
  if (schedulerState.isRunning) {
    logger.sched('BUSY', 'Settlement cycle already in progress — skipping overlap');
    return {
      ok: false,
      busy: true,
      error: 'Settlement cycle already in progress — please wait.',
    };
  }

  schedulerState.isRunning = true;
  schedulerState.lastError = null;
  const ageThreshold =
    typeof minMatchAgeHours === 'number' && Number.isFinite(minMatchAgeHours)
      ? minMatchAgeHours
      : trigger === 'manual'
        ? Math.min(schedulerState.minMatchAgeHours, 1.75)
        : schedulerState.minMatchAgeHours;

  try {
    // 1. Zero-Waste Early Exit before any external Football API call
    const eligible = listEligiblePendingArchiveRows({
      minMatchAgeHours: ageThreshold,
      limit: schedulerState.maxBatch,
    });

    if (eligible.length === 0) {
      const nowCat = formatArchiveTimestampCat(new Date());
      schedulerState.lastRunAtMs = Date.now();
      schedulerState.lastRunAtCat = nowCat;
      schedulerState.lastCooldownSkipped = false;
      schedulerState.lastResultSummary = '0 eligible pending (0 API calls)';
      logger.sched('SKIP', `0 pending rows older than ${ageThreshold}h — 0 API calls`);
      return {
        ok: true,
        skippedZeroEligible: true,
        checked: 0,
        won: 0,
        lost: 0,
        void: 0,
        unsupportedAuto: 0,
        stillPending: 0,
        skippedCooldown: false,
        checkedAtCat: nowCat,
      };
    }

    // 2. Provider cooldown check
    const cooldownState = getFootballProviderCooldownState();
    if (cooldownState.allExternalCoolingDown) {
      const nowCat = formatArchiveTimestampCat(new Date());
      schedulerState.lastRunAtMs = Date.now();
      schedulerState.lastRunAtCat = nowCat;
      schedulerState.lastCooldownSkipped = true;
      schedulerState.lastResultSummary = 'Skipped external calls — provider cooldown active';
      logger.sched(
        'COOLDOWN_SKIP',
        `Football API providers cooling down (${cooldownState.cooldownProviders.map((c) => c.provider).join(', ')})`,
      );
      return {
        ok: true,
        checked: 0,
        won: 0,
        lost: 0,
        void: 0,
        unsupportedAuto: 0,
        stillPending: eligible.length,
        skippedCooldown: true,
        cooldownProviders: cooldownState.cooldownProviders,
        checkedAtCat: nowCat,
      };
    }

    // 3. Run batch settlement with pacing (700ms between external lookups)
    const summary = await settlePendingPredictions({
      minMatchAgeHours: ageThreshold,
      maxBatch: schedulerState.maxBatch,
      pacingDelayMs: 700,
    });

    schedulerState.lastRunAtMs = Date.now();
    schedulerState.lastRunAtCat = summary.checkedAtCat || formatArchiveTimestampCat(new Date());
    schedulerState.lastCooldownSkipped = Boolean(summary.skippedCooldown);
    schedulerState.lastResultSummary = `${summary.won || 0}W · ${summary.lost || 0}L · ${summary.stillPending || 0} Pending${summary.void ? ` · ${summary.void} Void` : ''}`;

    logger.sched(
      trigger === 'manual' ? 'MANUAL_DONE' : 'CYCLE_DONE',
      `${schedulerState.lastResultSummary} (checked=${summary.checked || 0})`,
    );

    return summary;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Settlement scheduler error';
    schedulerState.lastError = msg;
    schedulerState.lastRunAtMs = Date.now();
    schedulerState.lastRunAtCat = formatArchiveTimestampCat(new Date());
    schedulerState.lastResultSummary = `Error: ${msg.slice(0, 80)}`;
    logger.warn('Settlement scheduler cycle error', msg);
    return { ok: false, error: msg };
  } finally {
    schedulerState.isRunning = false;
  }
}

export function startSettlementScheduler({ initialDelayMs = 45_000 } = {}) {
  schedulerState.enabled = parseBoolEnv(process.env.AUTO_SETTLE_ENABLED, true);
  schedulerState.intervalMs = Math.round(
    parseNumberEnv(process.env.AUTO_SETTLE_INTERVAL_MS, 30 * 60 * 1000, 60_000, 24 * 3600_000),
  );
  schedulerState.minMatchAgeHours = parseNumberEnv(
    process.env.AUTO_SETTLE_MIN_MATCH_AGE_HOURS,
    2.5,
    0,
    72,
  );
  schedulerState.maxBatch = Math.round(
    parseNumberEnv(process.env.AUTO_SETTLE_MAX_BATCH, 10, 1, 50),
  );

  if (!schedulerState.enabled) {
    schedulerState.started = false;
    schedulerState.nextRunAtMs = null;
    schedulerState.nextRunAtCat = null;
    logger.sched('DISABLED', 'AUTO_SETTLE_ENABLED=false — background settlement paused');
    return getSettlementSchedulerStatus();
  }

  if (schedulerState.started) {
    return getSettlementSchedulerStatus();
  }

  schedulerState.started = true;
  const safeInitialDelay = Math.max(5_000, Math.min(120_000, Number(initialDelayMs) || 45_000));
  scheduleNextRun(safeInitialDelay);
  logger.sched(
    'STARTED',
    `Interval=${Math.round(schedulerState.intervalMs / 60_000)}m · minAge=${schedulerState.minMatchAgeHours}h · batch=${schedulerState.maxBatch} · initialDelay=${Math.round(safeInitialDelay / 1000)}s`,
  );

  return getSettlementSchedulerStatus();
}

export function stopSettlementScheduler() {
  schedulerState.started = false;
  schedulerState.nextRunAtMs = null;
  schedulerState.nextRunAtCat = null;
  if (schedulerState.timer) {
    clearTimeout(schedulerState.timer);
    schedulerState.timer = null;
    logger.sched('STOPPED', 'Background settlement scheduler halted cleanly');
  }
}

export function getSettlementSchedulerStatus() {
  const cooldown = getFootballProviderCooldownState();
  return {
    enabled: schedulerState.enabled,
    isRunning: schedulerState.isRunning,
    intervalMs: schedulerState.intervalMs,
    intervalMinutes: Math.round(schedulerState.intervalMs / 60_000),
    minMatchAgeHours: schedulerState.minMatchAgeHours,
    maxBatch: schedulerState.maxBatch,
    lastRunAtCat: schedulerState.lastRunAtCat,
    lastRunAtMs: schedulerState.lastRunAtMs,
    lastResultSummary: schedulerState.lastResultSummary,
    nextRunAtCat: schedulerState.nextRunAtCat,
    nextRunAtMs: schedulerState.nextRunAtMs,
    cooldownActive: cooldown.cooldownActive || schedulerState.lastCooldownSkipped,
    allExternalCoolingDown: cooldown.allExternalCoolingDown,
    cooldownProviders: cooldown.cooldownProviders,
    lastError: schedulerState.lastError,
  };
}

export default {
  runSchedulerCycle,
  startSettlementScheduler,
  stopSettlementScheduler,
  getSettlementSchedulerStatus,
};
