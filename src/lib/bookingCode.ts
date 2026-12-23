import crypto from 'node:crypto';

export type SlipType = 'SINGLE' | 'MULTIPLE' | 'SYSTEM';

export interface SlipLeg {
  matchId: string;
  marketId: string;
  outcomeId: string;
  odds: number;
}

// 32 unambiguous characters (no 0/O/1/I). 256 % 32 === 0 so modulo indexing has zero bias.
export const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const VALID_CODE_REGEX = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4,12}$/;
const VALID_SLIP_TYPES = new Set<SlipType>(['SINGLE', 'MULTIPLE', 'SYSTEM']);

export function makeBookingCode(length = 7): string {
  const safeLen = Number.isInteger(length) && length >= 4 && length <= 12 ? length : 7;
  const bytes = crypto.randomBytes(safeLen);
  let out = '';
  for (let i = 0; i < safeLen; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}

export function normalizeBookingCode(raw: string): string {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidBookingCode(code: string): boolean {
  return VALID_CODE_REGEX.test(normalizeBookingCode(code));
}

export function inferSlipType(legsCount: number, requested?: unknown): SlipType {
  if (typeof requested === 'string') {
    const upper = requested.trim().toUpperCase() as SlipType;
    if (VALID_SLIP_TYPES.has(upper)) {
      return upper;
    }
  }
  return legsCount === 1 ? 'SINGLE' : 'MULTIPLE';
}

export function validateSlipType(raw: unknown): { ok: true; slipType?: SlipType } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, slipType: undefined };
  }
  const upper = String(raw).trim().toUpperCase() as SlipType;
  if (!VALID_SLIP_TYPES.has(upper)) {
    return { ok: false, error: 'slipType must be SINGLE, MULTIPLE, or SYSTEM.' };
  }
  return { ok: true, slipType: upper };
}

export function validateStakeAmount(raw: unknown): { ok: true; stakeAmount: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, stakeAmount: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 9999999999.99) {
    return { ok: false, error: 'stakeAmount must be a positive number up to 9999999999.99.' };
  }
  return { ok: true, stakeAmount: Number(num.toFixed(2)) };
}

export function validateSlipLegs(raw: unknown): { ok: true; legs: SlipLeg[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'At least one slip leg is required.' };
  }
  if (raw.length > 50) {
    return { ok: false, error: 'A booking code supports up to 50 legs.' };
  }

  const legs: SlipLeg[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `Leg #${i + 1} must be an object.` };
    }
    const obj = item as Record<string, unknown>;
    const matchId = typeof obj.matchId === 'string' ? obj.matchId.trim() : '';
    const marketId = typeof obj.marketId === 'string' ? obj.marketId.trim() : '';
    const outcomeId = typeof obj.outcomeId === 'string' ? obj.outcomeId.trim() : '';
    const odds = Number(obj.odds);

    if (!matchId || !marketId || !outcomeId) {
      return { ok: false, error: `Leg #${i + 1} requires matchId, marketId, and outcomeId.` };
    }
    if (matchId.length > 160 || marketId.length > 120 || outcomeId.length > 120) {
      return { ok: false, error: `Leg #${i + 1} field length exceeds limit.` };
    }
    if (!Number.isFinite(odds) || odds < 1.01 || odds > 10000) {
      return { ok: false, error: `Leg #${i + 1} odds must be a valid number between 1.01 and 10000.` };
    }
    legs.push({
      matchId,
      marketId,
      outcomeId,
      odds: Number(odds.toFixed(4)),
    });
  }

  return { ok: true, legs };
}

export function computeCombinedOdds(legs: SlipLeg[]): number {
  const product = legs.reduce((acc, leg) => acc * leg.odds, 1);
  if (!Number.isFinite(product) || product < 1.01) return 1.01;
  return Number(Math.min(product, 99999999.9999).toFixed(4));
}
