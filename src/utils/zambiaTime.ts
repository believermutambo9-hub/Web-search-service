/**
 * Frontend Zambia Timezone Utilities (`src/utils/zambiaTime.ts`)
 * Formats all kickoffs, live clocks, and daily slip dates in Africa/Lusaka (CAT, UTC+2).
 */

export const ZAMBIA_TIMEZONE = 'Africa/Lusaka';
export const ZAMBIA_LOCALE = 'en-ZM';

function parseDateSafe(input: string | number | Date | null | undefined): Date | null {
  if (!input) return null;
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
  if (typeof input === 'number') {
    const dt = new Date(input);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const trimmed = String(input).trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}T12:00:00+02:00`);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(trimmed);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function createSafeFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  for (const loc of [locale, 'en-US']) {
    for (const tz of [ZAMBIA_TIMEZONE, 'UTC']) {
      try {
        return new Intl.DateTimeFormat(loc, { ...options, timeZone: tz });
      } catch {
        // Try fallback locale/timezone
      }
    }
  }
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' });
}

export function formatZambiaDateIso(input: string | number | Date = new Date()): string {
  const dt = parseDateSafe(input) || new Date();
  const parts = createSafeFormatter('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year || dt.getUTCFullYear()}-${map.month || '01'}-${map.day || '01'}`;
}

export function formatZambiaTimeCAT(input: string | number | Date | null | undefined): string {
  const dt = parseDateSafe(input);
  if (!dt) return 'TBC CAT';
  const formatted = createSafeFormatter(ZAMBIA_LOCALE, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(dt)
    .replace(/^24:/, '00:');
  return `${formatted} CAT`;
}

export function formatZambiaDateTimeCAT(input: string | null | undefined): string {
  if (!input) return 'Kickoff TBC';
  const trimmed = String(input).trim();
  if (!trimmed || /tbc/i.test(trimmed)) return trimmed || 'Kickoff TBC';
  if (/^live\b/i.test(trimmed)) return trimmed;

  const dt = parseDateSafe(trimmed);
  if (!dt) return trimmed;

  const datePart = createSafeFormatter(ZAMBIA_LOCALE, {
    month: 'short',
    day: 'numeric',
  }).format(dt);
  return `${datePart}, ${formatZambiaTimeCAT(dt)}`;
}

export function formatZambiaRelativeKickoff(
  utcDate: string,
  status?: string,
  score?: string | null,
): string {
  const upperStatus = String(status || '').toUpperCase();
  if (upperStatus === 'IN_PLAY' || upperStatus === 'LIVE') {
    return score ? `LIVE · ${score}` : 'LIVE';
  }
  const dt = parseDateSafe(utcDate);
  if (!dt) return status || 'Upcoming';

  const now = new Date();
  const todayIso = formatZambiaDateIso(now);
  const tomorrowIso = formatZambiaDateIso(new Date(now.getTime() + 86_400_000));
  const fixtureIso = formatZambiaDateIso(dt);
  const timePart = formatZambiaTimeCAT(dt);

  if (fixtureIso === todayIso) return `Today, ${timePart}`;
  if (fixtureIso === tomorrowIso) return `Tomorrow, ${timePart}`;

  const datePart = createSafeFormatter(ZAMBIA_LOCALE, {
    month: 'short',
    day: 'numeric',
  }).format(dt);
  return `${datePart}, ${timePart}`;
}
