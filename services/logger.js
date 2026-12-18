/**
 * Apex 90 Unified Structured Logger (`services/logger.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Zero-dependency ANSI-colored logger emitting ISO-8601 timestamps and
 * consistent [APEX90:*] badges across live tracking, memory, predictions,
 * and server lifecycle operations.
 */

export const APEX90_BRAND = Object.freeze({
  name: 'Apex 90',
  code: 'APEX90',
  slug: 'apex-90',
  tagline: 'Every Minute. Every Market. Pure Evidence.',
  markets: Object.freeze([
    '1X2',
    'Double Chance',
    'Goals',
    '1st Half',
    '2nd Half',
    'Minutes',
    'Handicap',
    'Corners',
    'Cards',
  ]),
});

const USE_COLOR =
  typeof process !== 'undefined' &&
  !process.env.NO_COLOR &&
  process.env.TERM !== 'dumb';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  green: '\x1b[32m',
  brightGreen: '\x1b[92m',
  yellow: '\x1b[33m',
  brightYellow: '\x1b[93m',
  red: '\x1b[31m',
  brightRed: '\x1b[91m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

function paint(colorCode, text) {
  if (!USE_COLOR) return String(text);
  return `${colorCode}${text}${ANSI.reset}`;
}

function formatDetail(value) {
  if (value === undefined || value === null || value === '') return '';
  if (value instanceof Error) {
    return value.message || String(value);
  }
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function writeLine(stream, badge, badgeColor, body) {
  const ts = paint(ANSI.dim, new Date().toISOString());
  const tag = paint(badgeColor, badge);
  const line = `${ts} ${tag} ${body}`;
  if (stream === 'stderr') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export const logger = {
  /**
   * General system info: [APEX90:INFO]
   */
  info(msg, context) {
    const suffix = context !== undefined ? ` ${paint(ANSI.dim, formatDetail(context))}` : '';
    writeLine('stdout', '[APEX90:INFO]', ANSI.cyan, `${msg}${suffix}`);
  },

  /**
   * Real-time live match tracking telemetry: [⚡ APEX90:LIVE]
   */
  live(match, msg, stats) {
    const matchLabel = match ? paint(ANSI.bold, String(match)) : 'Live Slate';
    const detail = msg ? ` — ${msg}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine('stdout', '[⚡ APEX90:LIVE]', ANSI.brightYellow, `${matchLabel}${detail}${statsText}`);
  },

  /**
   * SQLite / research memory persistence telemetry: [💾 APEX90:MEM]
   */
  memory(action, count, detail) {
    const actionLabel = paint(ANSI.bold, String(action || 'SYNC').toUpperCase());
    const countLabel =
      count !== undefined && count !== null && count !== '' ? ` (${count})` : '';
    const detailText = detail !== undefined ? ` — ${formatDetail(detail)}` : '';
    writeLine('stdout', '[💾 APEX90:MEM]', ANSI.blue, `${actionLabel}${countLabel}${detailText}`);
  },

  /**
   * Calibrated & fast prediction engine logs: [📊 APEX90:PRED]
   */
  predict(match, market, confidence, status) {
    const matchLabel = paint(ANSI.bold, String(match || 'Fixture'));
    const marketLabel = market ? ` | ${market}` : '';
    const confLabel =
      confidence !== undefined && confidence !== null && confidence !== ''
        ? ` | conf=${confidence}`
        : '';
    const statusLabel = status ? ` [${status}]` : '';
    writeLine(
      'stdout',
      '[📊 APEX90:PRED]',
      ANSI.magenta,
      `${matchLabel}${marketLabel}${confLabel}${statusLabel}`,
    );
  },

  /**
   * Multimodal screenshot extraction logs: [📸 APEX90:VISION]
   */
  vision(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'EXTRACT').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[📸 APEX90:VISION]',
      ANSI.brightCyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Sequential multi-fixture queue orchestration logs: [⏳ APEX90:QUEUE]
   */
  queue(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'QUEUE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[⏳ APEX90:QUEUE]',
      ANSI.yellow,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Verified prediction SQLite archive logs: [🗄️ APEX90:ARCHIVE]
   */
  archive(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'SAVE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🗄️ APEX90:ARCHIVE]',
      ANSI.cyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Post-match settlement & accuracy grading logs: [⚖️ APEX90:SETTLE]
   */
  settle(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'SETTLE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[⚖️ APEX90:SETTLE]',
      ANSI.green,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Quota-safe background scheduler logs: [⏲️ APEX90:SCHED]
   */
  sched(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'TICK').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[⏲️ APEX90:SCHED]',
      ANSI.brightYellow,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Historical ingestion & CSV/API backfill logs: [📥 APEX90:INGEST]
   */
  ingest(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'INGEST').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[📥 APEX90:INGEST]',
      ANSI.brightCyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * League historical stat coverage logs: [📊 APEX90:HIST]
   */
  hist(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'COVERAGE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[📊 APEX90:HIST]',
      ANSI.magenta,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Canonical team alias resolution logs: [🏷️ APEX90:ALIAS]
   */
  alias(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'RESOLVE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🏷️ APEX90:ALIAS]',
      ANSI.cyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Deep 4-check research telemetry logs: [🔎 APEX90:RESEARCH]
   */
  research(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'CHECK').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🔎 APEX90:RESEARCH]',
      ANSI.brightCyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Read-only SQLite alias audit CLI logs: [🏷️ APEX90:AUDIT]
   */
  audit(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'AUDIT').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🏷️ APEX90:AUDIT]',
      ANSI.brightYellow,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Dry-run-first SQLite migration CLI logs: [🛠️ APEX90:MIGRATE]
   */
  migrate(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'MIGRATE').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🛠️ APEX90:MIGRATE]',
      ANSI.yellow,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Persistent long-term agent memory operations: [🧠 APEX90:MEM]
   */
  mem(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'MEM').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[🧠 APEX90:MEM]',
      ANSI.brightCyan,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Multi-turn conversational Q&A & context synthesis: [💬 APEX90:CHAT]
   */
  chat(stage, detail, stats) {
    const stageLabel = paint(ANSI.bold, String(stage || 'CHAT').toUpperCase());
    const detailText = detail ? ` — ${formatDetail(detail)}` : '';
    const statsText = stats !== undefined ? ` ${paint(ANSI.dim, formatDetail(stats))}` : '';
    writeLine(
      'stdout',
      '[💬 APEX90:CHAT]',
      ANSI.green,
      `${stageLabel}${detailText}${statsText}`,
    );
  },

  /**
   * Positive confirmations & startup banners: [✓ APEX90:SUCCESS]
   */
  success(msg, detail) {
    const suffix = detail !== undefined ? ` ${paint(ANSI.dim, formatDetail(detail))}` : '';
    writeLine('stdout', '[✓ APEX90:SUCCESS]', ANSI.brightGreen, `${msg}${suffix}`);
  },

  /**
   * Non-fatal warnings & recoverable backoffs: [⚠️ APEX90:WARN]
   */
  warn(msg, details) {
    const suffix = details !== undefined ? ` — ${formatDetail(details)}` : '';
    writeLine('stderr', '[⚠️ APEX90:WARN]', ANSI.yellow, `${msg}${suffix}`);
  },

  /**
   * Errors & unhandled exceptions: [❌ APEX90:ERR]
   */
  error(msg, err) {
    const errText = err !== undefined ? ` — ${formatDetail(err)}` : '';
    writeLine('stderr', '[❌ APEX90:ERR]', ANSI.brightRed, `${msg}${errText}`);
  },
};

export default logger;
