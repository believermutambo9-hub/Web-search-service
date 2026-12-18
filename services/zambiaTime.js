/**
 * Apex 90 Zambia Timezone & Localization Utilities (`services/zambiaTime.js`)
 *
 * Centralizes all date, kickoff, daily bet slip window, and live clock
 * formatting in Zambia Central Africa Time (`Africa/Lusaka`, CAT, UTC+2).
 */

function sanitizeTimeZone(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^APP_TIMEZONE\s*=\s*/i, '')
    .replace(/^=+/, '')
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
  const candidate = cleaned.split(/\s+/)[0]?.replace(/^['"]+|['"]+$/g, '') || '';
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch {
      // Fallback below
    }
  }
  return 'Africa/Lusaka';
}

function sanitizeLocale(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^DEFAULT_LOCALE\s*=\s*/i, '')
    .replace(/^=+/, '')
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
  const token = (cleaned.split(/\s+/)[0] || '')
    .replace(/^['"]+|['"]+$/g, '')
    .split('.')[0]
    .replace(/_/g, '-')
    .trim();
  if (token) {
    try {
      const canonical = Intl.getCanonicalLocales(token);
      if (canonical[0]) {
        new Intl.DateTimeFormat(canonical[0], { timeZone: 'Africa/Lusaka' });
        return canonical[0];
      }
    } catch {
      // Fallback below
    }
  }
  return 'en-ZM';
}

export const TIMEZONE = sanitizeTimeZone(process.env.APP_TIMEZONE);
export const DEFAULT_LOCALE = sanitizeLocale(process.env.DEFAULT_LOCALE);
export const ZAMBIA_CURRENCY = 'ZMW';

function createSafeDateTimeFormat(options, localeOverride = DEFAULT_LOCALE) {
  const localesToTry = [localeOverride, 'en-US', 'en-GB'];
  const zonesToTry = [TIMEZONE, 'Africa/Lusaka', 'UTC'];

  for (const loc of localesToTry) {
    for (const tz of zonesToTry) {
      try {
        return new Intl.DateTimeFormat(loc, { ...options, timeZone: tz });
      } catch {
        // Try next safe locale/timezone combination
      }
    }
  }
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' });
}

function parseDateInput(dateInput) {
  if (dateInput instanceof Date) {
    return Number.isNaN(dateInput.getTime()) ? null : dateInput;
  }
  if (typeof dateInput === 'number') {
    const dt = new Date(dateInput);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const dt = new Date(`${trimmed}T12:00:00+02:00`);
      return Number.isNaN(dt.getTime()) ? null : dt;
    }
    const dt = new Date(trimmed);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  return null;
}

function getZambiaDateParts(dateInput = new Date()) {
  const dt = parseDateInput(dateInput) || new Date();
  const fmt = createSafeDateTimeFormat({
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    if (p.type !== 'literal') {
      parts[p.type] = p.value;
    }
  }
  const hourNum = parts.hour === '24' ? '00' : String(parts.hour || '00').padStart(2, '0');
  const minuteNum = String(parts.minute || '00').padStart(2, '0');
  const monthNum = String(parts.month || '01').padStart(2, '0');
  const dayNum = String(parts.day || '01').padStart(2, '0');
  const yearNum = String(parts.year || dt.getUTCFullYear());

  return {
    year: yearNum,
    month: monthNum,
    day: dayNum,
    weekday: parts.weekday || '',
    hour: hourNum,
    minute: minuteNum,
    second: String(parts.second || '00').padStart(2, '0'),
    dateIso: `${yearNum}-${monthNum}-${dayNum}`,
    timeCat: `${hourNum}:${minuteNum}`,
  };
}

/**
 * Formats any date or ISO string as `YYYY-MM-DD` strictly in `Africa/Lusaka`.
 */
export function formatZambiaDate(dateInput = new Date()) {
  const dt = parseDateInput(dateInput);
  if (!dt) return getZambiaDateParts(new Date()).dateIso;
  return getZambiaDateParts(dt).dateIso;
}

/**
 * Adds or subtracts whole calendar days on a Lusaka `YYYY-MM-DD` date string.
 */
export function addZambiaDays(isoDate, deltaDays) {
  const clean = typeof isoDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(isoDate.trim())
    ? isoDate.trim()
    : formatZambiaDate(new Date());
  const baseMs = Date.parse(`${clean}T12:00:00+02:00`);
  if (Number.isNaN(baseMs)) return clean;
  return formatZambiaDate(new Date(baseMs + deltaDays * 86_400_000));
}

/**
 * Formats time strictly as `HH:mm CAT` in `Africa/Lusaka`.
 */
export function formatZambiaTimeCAT(dateInput = new Date()) {
  const dt = parseDateInput(dateInput);
  if (!dt) return 'TBC CAT';
  const formatted = createSafeDateTimeFormat({
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(dt);
  const normalized = formatted.replace(/^24:/, '00:');
  return `${normalized} CAT`;
}

/**
 * Formats a date/timestamp as an ISO-8601 string with Zambia offset (`YYYY-MM-DDTHH:mm:ss+02:00`).
 */
export function formatZambiaIsoNow(dateInput = new Date()) {
  const parts = getZambiaDateParts(dateInput);
  return `${parts.dateIso}T${parts.hour}:${parts.minute}:${parts.second}+02:00`;
}

/**
 * Formats a kickoff or timestamp as e.g. `11 Dec, 20:45 CAT` in `Africa/Lusaka`.
 */
export function formatZambiaDateTimeCAT(dateInput) {
  if (!dateInput) return 'Kickoff TBC';
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (!trimmed || /tbc/i.test(trimmed)) return trimmed || 'Kickoff TBC';
    if (/^live\b/i.test(trimmed)) return trimmed;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const dtOnly = parseDateInput(trimmed);
      if (!dtOnly) return trimmed;
      return createSafeDateTimeFormat({
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }).format(dtOnly);
    }
  }
  const dt = parseDateInput(dateInput);
  if (!dt) return typeof dateInput === 'string' ? dateInput : 'Kickoff TBC';

  const datePart = createSafeDateTimeFormat({
    month: 'short',
    day: 'numeric',
  }).format(dt);
  return `${datePart}, ${formatZambiaTimeCAT(dt)}`;
}

/**
 * Returns strict UTC ISO bounds corresponding to midnight-to-midnight in `Africa/Lusaka` (UTC+2).
 */
export function getZambiaDayBoundsUtc(dateInput = new Date()) {
  const dateIso =
    typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())
      ? dateInput.trim()
      : formatZambiaDate(dateInput);
  const startDate = new Date(`${dateIso}T00:00:00.000+02:00`);
  const endDate = new Date(`${dateIso}T23:59:59.999+02:00`);
  return {
    date: dateIso,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    startUtcIso: startDate.toISOString(),
    endUtcIso: endDate.toISOString(),
    startMs: startDate.getTime(),
    endMs: endDate.getTime(),
  };
}

/**
 * Builds the Zambia daily bet slip validity window metadata (00:00 CAT - 23:59 CAT).
 */
export function getZambiaDailyWindow(dateInput = new Date()) {
  const bounds = getZambiaDayBoundsUtc(dateInput);
  return {
    date: bounds.date,
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    utcOffset: '+02:00',
    label: 'CAT (UTC+2)',
    windowStartCat: `${bounds.date} 00:00 CAT`,
    windowEndCat: `${bounds.date} 23:59 CAT`,
    startUtcIso: bounds.startUtcIso,
    endUtcIso: bounds.endUtcIso,
  };
}

/**
 * Returns live Lusaka date/time details for dynamic system prompt injection.
 */
export function getLusakaNowContext(nowInput = new Date()) {
  const dt = parseDateInput(nowInput) || new Date();
  const parts = getZambiaDateParts(dt);
  const fullDate = createSafeDateTimeFormat({
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(dt);

  return {
    timezone: TIMEZONE,
    locale: DEFAULT_LOCALE,
    currency: ZAMBIA_CURRENCY,
    offsetLabel: 'CAT (UTC+2)',
    dateIso: parts.dateIso,
    timeCat: `${parts.timeCat} CAT`,
    weekday: parts.weekday,
    fullDate,
    utcIso: dt.toISOString(),
    promptLine: `Current Local Time in Lusaka, Zambia (${TIMEZONE} / CAT, UTC+2): ${fullDate}, ${parts.timeCat} CAT (Date key: ${parts.dateIso}). Treat "today", "tonight", "lero", and "lelo" strictly as ${parts.dateIso} in Zambia CAT (UTC+2), and format any match kickoff or time references in CAT (24-hour HH:mm CAT). Default currency examples to ${ZAMBIA_CURRENCY} (Zambian Kwacha).`,
  };
}

/**
 * Detects Zambian English, Nyanja (Chinyanja), Bemba, or code-switched mixed language.
 * @param {string} message
 * @returns {{ language: 'en-ZM' | 'ny' | 'bem' | 'mixed', label: string, hasZambianContext: boolean }}
 */
export function detectZambianLanguage(message = '') {
  const lower = String(message || '').toLowerCase();

  const nyanjaPattern =
    /\b(muli\s+bwanji|bwanji|bwino|nifuna|ndifuna|tiuzeni|ya\s+lero|za\s+lero|za\s+ball|zikomo|chabwino|tili\s+bwino|mukupanga|ndani|mwabuka|mwaswera|moni|zoona|ndithu|nanga|lero|dzulo|ya\s+dzulo|pafupi|usiku)\b/i;
  const bembaPattern =
    /\b(muli\s+shani|shani|ndefwaya|ama\s+game|ya\s+lelo|za\s+lelo|natotela|efyo|bushe|nani|lelo|mailo|ya\s+mailo|icibemba|mukwai|umupila|mwashibukeni|mwabombeni|fye|alewina|akawina)\b/i;
  const zambiaCulturePattern =
    /\b(zambia|lusaka|copperbelt|kafue|kitwe|ndola|livingstone|zmw|kwacha|ngwee|chipolopolo|zambia\s+super\s+league|faz|nkana|zesco|zanaco|power\s+dynamos|green\s+buffaloes|red\s+arrows|dstv\s+zambia|supersport|boma|sharp|awe|sure\s+games|ma\s+game)\b/i;

  const isNyanja = nyanjaPattern.test(lower);
  const isBemba = bembaPattern.test(lower);
  const hasZambianContext = isNyanja || isBemba || zambiaCulturePattern.test(lower);

  if (isNyanja && isBemba) {
    return {
      language: 'mixed',
      label: 'Nyanja/Bemba/English mix',
      hasZambianContext: true,
    };
  }
  if (isNyanja) {
    return {
      language: 'ny',
      label: 'Nyanja (Chinyanja)',
      hasZambianContext: true,
    };
  }
  if (isBemba) {
    return {
      language: 'bem',
      label: 'Bemba (Icibemba)',
      hasZambianContext: true,
    };
  }
  return {
    language: 'en-ZM',
    label: 'Zambian English',
    hasZambianContext,
  };
}

