import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { bookingCodes, universalBookingCodes } from '../src/db/schema.ts';
import {
  computeCombinedOdds,
  inferSlipType,
  makeBookingCode,
  normalizeBookingCode,
  type SlipLeg,
  type SlipType,
} from '../src/lib/bookingCode.ts';
import {
  computeBaselineOdds,
  type UniversalSlipLeg,
} from '../src/lib/universalBooking.ts';

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  return e.code === '23505' || e.cause?.code === '23505';
}

export interface StoredBookingSlip {
  code: string;
  legs: SlipLeg[];
  slipType: SlipType;
  combinedOdds: number;
  stakeAmount: number | null;
  createdAt: number;
  createdAtUtc: string;
  expiresAtUtc: string;
  accessCount: number;
  lastLoadedUtc: string | null;
  expired: boolean;
}

export interface StoredUniversalSlip {
  code: string;
  legs: UniversalSlipLeg[];
  slipType: SlipType;
  baselineOdds: number;
  stakeAmount: number | null;
  createdAt: number;
  createdAtUtc: string;
  expiresAtUtc: string;
  accessCount: number;
  expired: boolean;
}

function mapBookingRow(r: typeof bookingCodes.$inferSelect): StoredBookingSlip {
  return {
    code: r.code,
    legs: r.legsJson,
    slipType: (r.slipType || 'MULTIPLE') as SlipType,
    combinedOdds: Number(r.combinedOdds),
    stakeAmount: r.stakeAmount !== null && r.stakeAmount !== undefined ? Number(r.stakeAmount) : null,
    createdAt: r.createdAtUtc.getTime(),
    createdAtUtc: r.createdAtUtc.toISOString(),
    expiresAtUtc: r.expiresAtUtc.toISOString(),
    accessCount: r.accessCount,
    lastLoadedUtc: r.lastLoadedUtc ? r.lastLoadedUtc.toISOString() : null,
    expired: r.expiresAtUtc.getTime() <= Date.now(),
  };
}

function mapUniversalRow(r: typeof universalBookingCodes.$inferSelect): StoredUniversalSlip {
  return {
    code: r.code,
    legs: r.legsJson,
    slipType: (r.slipType || 'MULTIPLE') as SlipType,
    baselineOdds: Number(r.baselineOdds),
    stakeAmount: r.stakeAmount !== null && r.stakeAmount !== undefined ? Number(r.stakeAmount) : null,
    createdAt: r.createdAtUtc.getTime(),
    createdAtUtc: r.createdAtUtc.toISOString(),
    expiresAtUtc: r.expiresAtUtc.toISOString(),
    accessCount: r.accessCount,
    expired: r.expiresAtUtc.getTime() <= Date.now(),
  };
}

/**
 * Stores a booking slip in PostgreSQL (`booking_codes` PK = VARCHAR(12)).
 * On collision (Postgres 23505), retries makeBookingCode() automatically.
 */
export async function createBookingCodeSlip(params: {
  legs: SlipLeg[];
  slipType?: SlipType;
  stakeAmount?: number | null;
  codeLength?: number;
  ttlHours?: number;
  maxRetries?: number;
  codeGenerator?: () => string;
}): Promise<StoredBookingSlip> {
  const maxRetries = Math.min(12, Math.max(1, params.maxRetries ?? 8));
  const codeLen = Math.min(12, Math.max(4, params.codeLength ?? 7));
  const gen = params.codeGenerator ?? (() => makeBookingCode(codeLen));
  const combinedOdds = computeCombinedOdds(params.legs);
  const slipType = inferSlipType(params.legs.length, params.slipType);
  const stakeAmountStr =
    params.stakeAmount !== null && params.stakeAmount !== undefined
      ? params.stakeAmount.toFixed(2)
      : null;
  const ttlHours =
    typeof params.ttlHours === 'number' && Number.isFinite(params.ttlHours)
      ? Math.min(168, Math.max(1, Math.round(params.ttlHours)))
      : 48;

  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const code = normalizeBookingCode(gen()).slice(0, 12);
    try {
      const [inserted] = await db
        .insert(bookingCodes)
        .values({
          code,
          legsJson: params.legs,
          slipType,
          combinedOdds: combinedOdds.toFixed(4),
          stakeAmount: stakeAmountStr,
          expiresAtUtc: sql`NOW() + make_interval(hours => ${ttlHours})`,
        })
        .returning();

      return mapBookingRow(inserted);
    } catch (err) {
      lastError = err;
      if (isPgUniqueViolation(err)) {
        continue; // Retry with a fresh booking code on 23505 primary key collision
      }
      throw err;
    }
  }

  throw lastError instanceof Error
    ? new Error(`Failed to allocate unique booking code after ${maxRetries} retries: ${lastError.message}`)
    : new Error(`Failed to allocate unique booking code after ${maxRetries} retries.`);
}

/**
 * Atomically increments access_count and updates last_loaded_utc when a booking code is loaded.
 */
export async function getBookingCodeSlip(rawCode: string): Promise<StoredBookingSlip | null> {
  const code = normalizeBookingCode(rawCode);
  const rows = await db
    .update(bookingCodes)
    .set({
      accessCount: sql`${bookingCodes.accessCount} + 1`,
      lastLoadedUtc: sql`NOW()`,
    })
    .where(eq(bookingCodes.code, code))
    .returning();

  if (rows.length === 0) return null;
  return mapBookingRow(rows[0]);
}

export async function listRecentBookingCodes(limit = 20): Promise<StoredBookingSlip[]> {
  const safeLimit = Math.min(100, Math.max(1, limit));
  const rows = await db
    .select()
    .from(bookingCodes)
    .orderBy(desc(bookingCodes.createdAtUtc))
    .limit(safeLimit);

  return rows.map(mapBookingRow);
}

export async function deleteBookingCodeSlip(rawCode: string): Promise<boolean> {
  const code = normalizeBookingCode(rawCode);
  const deleted = await db
    .delete(bookingCodes)
    .where(eq(bookingCodes.code, code))
    .returning({ code: bookingCodes.code });
  return deleted.length > 0;
}

/**
 * Stores a vendor-agnostic universal booking code in PostgreSQL (`universal_booking_codes`).
 * On collision (Postgres 23505), retries makeBookingCode() automatically.
 */
export async function createUniversalBookingCodeSlip(params: {
  legs: UniversalSlipLeg[];
  slipType?: SlipType;
  stakeAmount?: number | null;
  codeLength?: number;
  ttlHours?: number;
  maxRetries?: number;
  codeGenerator?: () => string;
}): Promise<StoredUniversalSlip> {
  const maxRetries = Math.min(12, Math.max(1, params.maxRetries ?? 8));
  const codeLen = Math.min(12, Math.max(4, params.codeLength ?? 7));
  const gen = params.codeGenerator ?? (() => makeBookingCode(codeLen));
  const baselineOdds = computeBaselineOdds(params.legs);
  const slipType = inferSlipType(params.legs.length, params.slipType);
  const stakeAmountStr =
    params.stakeAmount !== null && params.stakeAmount !== undefined
      ? params.stakeAmount.toFixed(2)
      : null;
  const ttlHours =
    typeof params.ttlHours === 'number' && Number.isFinite(params.ttlHours)
      ? Math.min(168, Math.max(1, Math.round(params.ttlHours)))
      : 48;

  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const code = normalizeBookingCode(gen()).slice(0, 12);
    try {
      const [inserted] = await db
        .insert(universalBookingCodes)
        .values({
          code,
          legsJson: params.legs,
          slipType,
          baselineOdds: baselineOdds.toFixed(4),
          stakeAmount: stakeAmountStr,
          expiresAtUtc: sql`NOW() + make_interval(hours => ${ttlHours})`,
        })
        .returning();

      return mapUniversalRow(inserted);
    } catch (err) {
      lastError = err;
      if (isPgUniqueViolation(err)) {
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error
    ? new Error(`Failed to allocate unique universal booking code after ${maxRetries} retries: ${lastError.message}`)
    : new Error(`Failed to allocate unique universal booking code after ${maxRetries} retries.`);
}

export async function listRecentUniversalBookingCodes(limit = 20): Promise<StoredUniversalSlip[]> {
  const safeLimit = Math.min(100, Math.max(1, limit));
  const rows = await db
    .select()
    .from(universalBookingCodes)
    .orderBy(desc(universalBookingCodes.createdAtUtc))
    .limit(safeLimit);

  return rows.map(mapUniversalRow);
}

export async function deleteUniversalBookingCodeSlip(rawCode: string): Promise<boolean> {
  const code = normalizeBookingCode(rawCode);
  const deleted = await db
    .delete(universalBookingCodes)
    .where(eq(universalBookingCodes.code, code))
    .returning({ code: universalBookingCodes.code });
  return deleted.length > 0;
}
