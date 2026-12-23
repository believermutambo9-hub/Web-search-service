/**
 * validators.ts — Strict runtime validators for the Apex 90 Split Interface.
 *
 * Ensures zero unvalidated `JSON.parse`, safe numeric coercion, bounded file
 * uploads, and strict runtime checks for incoming SSE frames paired with
 * `streamClient.ts`.
 */

import {
  validateStreamEvent as baseValidateStreamEvent,
  type StreamEvent,
  type ValidationResult,
} from './streamClient';

export const ALLOWED_SCREENSHOT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MB

export const SUPPORTED_MARKET_KEYS = [
  { key: 'match_goals_ou', label: 'Match Goals O/U', defaultLine: 2.5 },
  { key: 'home_goals_ou', label: 'Home Goals O/U', defaultLine: 1.5 },
  { key: 'away_goals_ou', label: 'Away Goals O/U', defaultLine: 1.5 },
  { key: 'match_corners_ou', label: 'Match Corners O/U', defaultLine: 9.5 },
  { key: 'home_corners_ou', label: 'Home Corners O/U', defaultLine: 4.5 },
  { key: 'away_corners_ou', label: 'Away Corners O/U', defaultLine: 4.5 },
  { key: 'home_shots_ou', label: 'Home Shots O/U', defaultLine: 11.5 },
  { key: 'away_shots_ou', label: 'Away Shots O/U', defaultLine: 11.5 },
  { key: 'home_shots_on_target_ou', label: 'Home SOT O/U', defaultLine: 3.5 },
  { key: 'away_shots_on_target_ou', label: 'Away SOT O/U', defaultLine: 3.5 },
  { key: 'home_offsides_ou', label: 'Home Offsides O/U', defaultLine: 1.5 },
  { key: 'away_offsides_ou', label: 'Away Offsides O/U', defaultLine: 1.5 },
  { key: 'home_fouls_ou', label: 'Home Fouls O/U', defaultLine: 11.5 },
  { key: 'away_fouls_ou', label: 'Away Fouls O/U', defaultLine: 10.5 },
  { key: 'home_tackles_ou', label: 'Home Tackles O/U', defaultLine: 14.5 },
  { key: 'away_tackles_ou', label: 'Away Tackles O/U', defaultLine: 12.5 },
] as const;

export interface MarketOddsDraft {
  readonly id: string;
  readonly market_key: string;
  readonly line_value: string;
  readonly over_odds: string;
  readonly under_odds: string;
  readonly is_locked: boolean;
  readonly provider_source: string;
}

export interface ValidatedOddsRow {
  readonly market_key: string;
  readonly line_value: number;
  readonly over_odds: number | null;
  readonly under_odds: number | null;
  readonly is_locked: boolean;
  readonly provider_source: string;
  readonly provenance: string;
}

export interface ValidatedProductionRequest {
  readonly fixture_id: string;
  readonly homeTeam: string;
  readonly awayTeam: string;
  readonly edgeThreshold: number;
  readonly marketOdds: readonly ValidatedOddsRow[];
}

export interface FieldValidationReport<T> {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly value?: T;
}

const FIXTURE_ID_PATTERN = /^[a-zA-Z0-9_.:-]+$/;

/** Safe JSON parse returning a typed discriminated union instead of throwing. */
export function safeJsonParse(raw: string): ValidationResult<unknown> {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, reason: 'JSON input must be a non-empty string.' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return { ok: true, value: parsed };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : 'Malformed JSON string.';
    return { ok: false, reason };
  }
}

/** Validates decimal bookmaker odds (strictly between 1.01 and 100.0). */
export function parseDecimalOdd(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 1.0 || num > 100.0) return null;
  return Number(num.toFixed(3));
}

/** Validates screenshot uploads before sending to the backend. */
export function validateScreenshotUpload(file: File | null | undefined): ValidationResult<File> {
  if (!file) {
    return { ok: false, reason: 'Please select a screenshot image (PNG, JPEG, or WebP).' };
  }
  if (!ALLOWED_SCREENSHOT_MIME_TYPES.includes(file.type as (typeof ALLOWED_SCREENSHOT_MIME_TYPES)[number])) {
    return {
      ok: false,
      reason: `Unsupported file type "${file.type || 'unknown'}". Use PNG, JPEG, or WebP.`,
    };
  }
  if (file.size <= 0) {
    return { ok: false, reason: 'Selected file is empty.' };
  }
  if (file.size > MAX_SCREENSHOT_BYTES) {
    return { ok: false, reason: 'Screenshot exceeds the 10 MB size limit.' };
  }
  return { ok: true, value: file };
}

/** Validates the Left Input Terminal fixture + market odds form payload. */
export function validateProductionFormInput(input: {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  edgeThresholdPct: string;
  oddsRows: readonly MarketOddsDraft[];
}): FieldValidationReport<ValidatedProductionRequest> {
  const errors: string[] = [];

  const fixtureId = input.fixtureId.trim();
  if (!fixtureId) {
    errors.push('Fixture ID is required (otherwise the engine triggers automatic PASS).');
  } else if (fixtureId.length > 180 || !FIXTURE_ID_PATTERN.test(fixtureId)) {
    errors.push('Fixture ID may only contain letters, numbers, "_", ".", ":", and "-".');
  }

  const homeTeam = input.homeTeam.trim();
  const awayTeam = input.awayTeam.trim();
  if (!homeTeam) errors.push('Home team name is required.');
  if (!awayTeam) errors.push('Away team name is required.');
  if (homeTeam && awayTeam && homeTeam.toLowerCase() === awayTeam.toLowerCase()) {
    errors.push('Home team and Away team must be different clubs.');
  }

  const pctNum = Number(input.edgeThresholdPct);
  if (!Number.isFinite(pctNum) || pctNum < 1 || pctNum > 25) {
    errors.push('Edge threshold must be between 1% and 25%.');
  }
  const edgeThreshold = Number.isFinite(pctNum) ? Math.max(0.01, Math.min(0.25, pctNum / 100)) : 0.04;

  const validatedOdds: ValidatedOddsRow[] = [];
  input.oddsRows.forEach((row, idx) => {
    const lineRaw = row.line_value.trim();
    const lineVal = lineRaw === '' ? NaN : Number(lineRaw);
    if (!row.market_key.trim()) {
      errors.push(`Line ${idx + 1}: market key is required.`);
      return;
    }
    if (!Number.isFinite(lineVal) || lineVal < 0 || lineVal > 100) {
      errors.push(`Line ${idx + 1}: line value must be a valid number between 0 and 100.`);
      return;
    }

    const overOdd = parseDecimalOdd(row.over_odds);
    const underOdd = parseDecimalOdd(row.under_odds);
    if (row.over_odds.trim() && overOdd === null) {
      errors.push(`Line ${idx + 1}: Over odds must be > 1.00 and <= 100.00.`);
    }
    if (row.under_odds.trim() && underOdd === null) {
      errors.push(`Line ${idx + 1}: Under odds must be > 1.00 and <= 100.00.`);
    }

    validatedOdds.push({
      market_key: row.market_key.trim().toLowerCase(),
      line_value: Number(lineVal.toFixed(2)),
      over_odds: overOdd,
      under_odds: underOdd,
      is_locked: row.is_locked || (overOdd === null && underOdd === null),
      provider_source: row.provider_source.trim().slice(0, 60) || 'terminal_input',
      provenance: 'split_terminal_input',
    });
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    errors: [],
    value: {
      fixture_id: fixtureId,
      homeTeam,
      awayTeam,
      edgeThreshold,
      marketOdds: validatedOdds,
    },
  };
}

/** Strict runtime validator forwarded to `ApexStreamClient.stream({ validateEvent })`. */
export function validateStreamEvent(raw: unknown): ValidationResult<StreamEvent> {
  return baseValidateStreamEvent(raw);
}
