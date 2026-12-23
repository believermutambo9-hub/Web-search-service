import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      min: 0,
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: 10000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: true,
    });

    global._postgresPool.on('error', (err) => {
      const summary = extractPgErrorMessage(err);
      if (isTransientPgConnectionError(err)) {
        console.warn(`[pg-pool] Idle connection closed by server (${summary}); pool will reconnect on next query.`);
        return;
      }
      console.error(`[pg-pool] Unexpected idle client error: ${summary}`);
    });
  }
  return global._postgresPool;
};

export function extractPgErrorMessage(err: unknown): string {
  if (!err || typeof err !== 'object') {
    return String(err ?? 'Unknown database error');
  }
  const e = err as {
    code?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown; detail?: unknown };
  };
  const causeMsg = typeof e.cause?.message === 'string' ? e.cause.message.trim() : '';
  const causeCode = typeof e.cause?.code === 'string' ? e.cause.code.trim() : '';
  const topCode = typeof e.code === 'string' ? e.code.trim() : '';
  const topMsg = typeof e.message === 'string' ? e.message.trim() : '';

  if (causeMsg) {
    const detail = typeof e.cause?.detail === 'string' && e.cause.detail.trim() ? ` (${e.cause.detail.trim()})` : '';
    return `${causeCode ? `[${causeCode}] ` : ''}${causeMsg}${detail}`;
  }
  if (topMsg) {
    return `${topCode ? `[${topCode}] ` : ''}${topMsg}`;
  }
  return 'Unknown database error';
}

export function isTransientPgConnectionError(err: unknown): boolean {
  const text = extractPgErrorMessage(err).toLowerCase();
  return (
    text.includes('econnrefused') ||
    text.includes('etimedout') ||
    text.includes('econnreset') ||
    text.includes('enotfound') ||
    text.includes('57p03') ||
    text.includes('timeout exceeded') ||
    text.includes('connection terminated') ||
    text.includes('terminating connection') ||
    text.includes('the database system is starting up')
  );
}

export const pool = createPool();

export const db = drizzle(pool, { schema });
