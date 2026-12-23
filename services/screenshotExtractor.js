/**
 * Apex 90 Multimodal Screenshot Extractor (`services/screenshotExtractor.js`)
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Uses `@google/genai` (`ai.interactions.create`) to extract structured football
 * fixture details from one or multiple (cropped bet-slip) screenshots
 * (PNG, JPEG, WEBP, HEIC up to 10 MB each) normalized to `Africa/Lusaka` (`CAT`, `UTC+2`).
 *
 * Strictly extracts ONLY visible match information — never guesses obscured teams,
 * predictions, probabilities, or unseen outcomes.
 */

import { GoogleGenAI } from '@google/genai';
import { APEX90_BRAND, logger } from './logger.js';
import {
  isSuspiciousAliasCandidate,
  resolveCanonicalTeamName,
} from '../utils/teamAliases.js';
import {
  clearProviderCooldown,
  isProviderCoolingDown,
  recordProviderCooldown,
} from './memoryService.js';
import { paceProviderCall } from './providerPacer.js';
import {
  DEFAULT_LOCALE,
  TIMEZONE,
  addZambiaDays,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
} from './zambiaTime.js';

export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024; // 10 MB per image
export const MAX_SCREENSHOT_IMAGES = 4;
export const ALLOWED_SCREENSHOT_MIME_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
]);

const DEPRECATED_VISION_MODEL_RE = /^(?:models\/)?(?:gemini-1\.5|gemini-2\.0|gemini-2\.5|gemini-pro$|gemini-4-argon)/i;
const RAW_ENV_VISION_MODEL =
  (typeof process !== 'undefined' && process.env?.SCREENSHOT_VISION_MODEL?.trim()) || '';
const SAFE_ENV_VISION_MODEL =
  RAW_ENV_VISION_MODEL && !DEPRECATED_VISION_MODEL_RE.test(RAW_ENV_VISION_MODEL)
    ? RAW_ENV_VISION_MODEL.replace(/^models\//i, '')
    : '';
if (RAW_ENV_VISION_MODEL && !SAFE_ENV_VISION_MODEL) {
  logger.info(
    `Ignoring deprecated SCREENSHOT_VISION_MODEL="${RAW_ENV_VISION_MODEL}"; using gemini-3.5-flash-lite`,
  );
}
const PRIMARY_VISION_MODEL = SAFE_ENV_VISION_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_VISION_MODEL =
  PRIMARY_VISION_MODEL === 'gemini-3.5-flash-lite'
    ? 'gemini-helium'
    : 'gemini-3.5-flash-lite';
const DEFAULT_VISION_TIMEOUT_MS = 20000;

let cachedVisionAiClient = null;

function getVisionAiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  if (!cachedVisionAiClient) {
    cachedVisionAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedVisionAiClient;
}

export function normalizeScreenshotMimeType(rawMime = '') {
  const cleaned = String(rawMime || '').trim().toLowerCase().split(';')[0];
  if (cleaned === 'image/jpg') return 'image/jpeg';
  if (cleaned === 'image/heif') return 'image/heic';
  if (ALLOWED_SCREENSHOT_MIME_TYPES.includes(cleaned)) {
    return cleaned;
  }
  return '';
}

export function parseAndValidateScreenshotPayload({
  imageBase64,
  mimeType,
  fileName,
} = {}) {
  let raw = typeof imageBase64 === 'string' ? imageBase64.trim() : '';
  let detectedMime = normalizeScreenshotMimeType(mimeType);

  const dataUrlMatch = raw.match(/^data:([^;]+);base64,(.+)$/is);
  if (dataUrlMatch) {
    const fromDataUrl = normalizeScreenshotMimeType(dataUrlMatch[1]);
    if (!detectedMime && fromDataUrl) {
      detectedMime = fromDataUrl;
    } else if (detectedMime && fromDataUrl && detectedMime !== fromDataUrl) {
      detectedMime = fromDataUrl;
    }
    raw = dataUrlMatch[2].trim();
  }

  if (!detectedMime) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported image format. Upload PNG, JPEG, WEBP, or HEIC up to 10 MB.',
    };
  }

  const base64Clean = raw.replace(/\s+/g, '');
  if (!base64Clean || base64Clean.length < 16) {
    return {
      ok: false,
      status: 400,
      error: 'Screenshot image data is empty or invalid.',
    };
  }

  if (!/^[A-Za-z0-9+/=_-]+$/.test(base64Clean)) {
    return {
      ok: false,
      status: 400,
      error: 'Malformed base64 screenshot payload.',
    };
  }

  const normalizedB64 = base64Clean.replace(/-/g, '+').replace(/_/g, '/');
  const buffer = Buffer.from(normalizedB64, 'base64');
  if (!buffer || buffer.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Decoded screenshot image is empty.',
    };
  }

  if (buffer.length > MAX_SCREENSHOT_BYTES) {
    const sizeMb = (buffer.length / (1024 * 1024)).toFixed(2);
    return {
      ok: false,
      status: 400,
      error: `Screenshot is ${sizeMb} MB, which exceeds the 10 MB maximum limit.`,
    };
  }

  return {
    ok: true,
    mimeType: detectedMime,
    base64Data: buffer.toString('base64'),
    byteSize: buffer.length,
    fileName: typeof fileName === 'string' && fileName.trim() ? fileName.trim().slice(0, 120) : 'screenshot',
  };
}

/**
 * Validates either a single image payload or an `images[]` array (cropped/multi-image slip).
 */
export function parseAndValidateMultipleScreenshots({
  images,
  imageBase64,
  dataUrl,
  image,
  mimeType,
  fileName,
} = {}) {
  const candidates = [];
  if (Array.isArray(images) && images.length > 0) {
    for (let i = 0; i < Math.min(images.length, MAX_SCREENSHOT_IMAGES); i += 1) {
      const entry = images[i];
      if (!entry || typeof entry !== 'object') continue;
      const raw =
        (typeof entry.imageBase64 === 'string' && entry.imageBase64) ||
        (typeof entry.dataUrl === 'string' && entry.dataUrl) ||
        (typeof entry.image === 'string' && entry.image) ||
        '';
      if (raw) {
        candidates.push({
          imageBase64: raw,
          mimeType: typeof entry.mimeType === 'string' ? entry.mimeType : mimeType,
          fileName: typeof entry.fileName === 'string' ? entry.fileName : `screenshot-${i + 1}`,
        });
      }
    }
  } else {
    const singleRaw =
      (typeof imageBase64 === 'string' && imageBase64.trim() && imageBase64) ||
      (typeof dataUrl === 'string' && dataUrl.trim() && dataUrl) ||
      (typeof image === 'string' && image.trim() && image) ||
      '';
    if (singleRaw) {
      candidates.push({ imageBase64: singleRaw, mimeType, fileName });
    }
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'No valid screenshot image was provided.',
      items: [],
    };
  }

  const validated = [];
  for (const item of candidates) {
    const v = parseAndValidateScreenshotPayload(item);
    if (!v.ok) {
      return {
        ok: false,
        status: v.status || 400,
        error: v.error,
        items: [],
      };
    }
    validated.push(v);
  }

  const totalBytes = validated.reduce((sum, v) => sum + v.byteSize, 0);
  return {
    ok: true,
    items: validated,
    totalBytes,
    primaryMimeType: validated[0].mimeType,
    combinedFileName:
      validated.length > 1
        ? `${validated.length} screenshots (${validated.map((v) => v.fileName).join(', ')})`.slice(0, 140)
        : validated[0].fileName,
  };
}

function normalizeMatchDateToCat(rawDate = '') {
  const clean = String(rawDate || '').trim();
  const todayCat = formatZambiaDate();
  if (!clean || /^(null|undefined|none|n\/?a|tbc|tbd|upcoming|live|-|\?)$/i.test(clean)) {
    return `${todayCat} (CAT)`;
  }

  if (/^(today|tonight)$/i.test(clean)) {
    return `${todayCat} (CAT)`;
  }
  if (/^tomorrow$/i.test(clean)) {
    return `${addZambiaDays(todayCat, 1)} (CAT)`;
  }
  const todayClock = clean.match(/^today[,\s]+(\d{1,2}:\d{2})$/i);
  if (todayClock) {
    return `${todayCat} ${todayClock[1].padStart(5, '0')} CAT`;
  }
  const tomorrowClock = clean.match(/^tomorrow[,\s]+(\d{1,2}:\d{2})$/i);
  if (tomorrowClock) {
    return `${addZambiaDays(todayCat, 1)} ${tomorrowClock[1].padStart(5, '0')} CAT`;
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(clean) || /(?:UTC|GMT|Z|[+-]\d{2}:?\d{2})$/i.test(clean)) {
    const parsed = new Date(clean);
    if (!Number.isNaN(parsed.getTime())) {
      return formatZambiaDateTimeCAT(parsed);
    }
  }

  if (/cat/i.test(clean) || /africa\/lusaka/i.test(clean) || /utc\+2/i.test(clean)) {
    return clean;
  }

  if (/^\d{4}-\d{2}-\d{2}(?:\s+\d{1,2}:\d{2})?$/.test(clean)) {
    return `${clean} CAT`;
  }

  return `${clean} (CAT)`;
}

function cleanTextArray(arr, limit = 12) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, limit);
}

const VALID_SCREENSHOT_TYPES = new Set([
  'single_match',
  'fixture_list',
  'bet_slip',
  'unreadable',
]);

function normalizeScreenshotType(rawType, fixtures = []) {
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    return 'unreadable';
  }
  const cleaned = String(rawType || '').trim().toLowerCase();
  if (cleaned === 'bet_slip') {
    return 'bet_slip';
  }
  if (cleaned === 'fixture_list') {
    return fixtures.length === 1 ? 'single_match' : 'fixture_list';
  }
  if (cleaned === 'single_match') {
    return fixtures.length > 1 ? 'fixture_list' : 'single_match';
  }
  if (VALID_SCREENSHOT_TYPES.has(cleaned) && cleaned !== 'unreadable') {
    return cleaned;
  }
  return fixtures.length > 1 ? 'fixture_list' : 'single_match';
}

function mergeUniqueStrings(existing = [], incoming = [], limit = 16) {
  const seen = new Set(existing.map((s) => s.toLowerCase()));
  const out = [...existing];
  for (const item of incoming) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function normalizeOcrConfidenceUnit(rawVal, fallbackPct = 82) {
  const n = Number(rawVal);
  if (!Number.isFinite(n)) {
    return Number((Math.max(0, Math.min(100, fallbackPct)) / 100).toFixed(2));
  }
  if (n > 1) {
    return Number((Math.max(0, Math.min(100, n)) / 100).toFixed(2));
  }
  return Number(Math.max(0, Math.min(1, n)).toFixed(2));
}

function cleanOcrTeamNoise(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/\s*@\s*\d+(?:\.\d+)?\s*$/i, '')
    .replace(/\s*\(\s*(?:live|ht|ft|\d{1,3}'?\+?\d*)\s*\)\s*$/i, '')
    .replace(/\s+(?:live|ht|ft|\d{1,3}'(?:\+\d+)?)$/i, '')
    .replace(/\s+\d+\s*[-:]\s*\d+\s*$/, '')
    .replace(/\.{2,}$/, '')
    .replace(/…$/, '')
    .trim();
}

function isAmbiguousTeamPlaceholder(name = '') {
  const trimmed = String(name || '').trim();
  if (!trimmed || trimmed.length < 2) return true;
  if (/[?]{1,}|^unknown$|^unclear$|^blurry$|^tbd$|^n\/?a$|^team\s*[ab12]$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function sanitizeExtractedFixtures(rawFixtures = [], globalConfidencePct = 82) {
  if (!Array.isArray(rawFixtures)) {
    return { fixtures: [], skippedAmbiguousWarnings: [] };
  }
  const byKey = new Map();
  const out = [];
  const skippedAmbiguousWarnings = [];

  for (const item of rawFixtures) {
    if (!item || typeof item !== 'object') continue;
    const rawHomeTeam = String(item.rawHomeTeam || item.homeTeam || '').trim();
    const rawAwayTeam = String(item.rawAwayTeam || item.awayTeam || '').trim();
    const modelHome = cleanOcrTeamNoise(item.homeTeam || rawHomeTeam);
    const modelAway = cleanOcrTeamNoise(item.awayTeam || rawAwayTeam);

    const rawOcrWarning = typeof item.ocrWarning === 'string' && item.ocrWarning.trim()
      ? item.ocrWarning.trim().slice(0, 200)
      : null;

    if (!modelHome || !modelAway || isAmbiguousTeamPlaceholder(modelHome) || isAmbiguousTeamPlaceholder(modelAway)) {
      const warnMsg =
        rawOcrWarning ||
        `Skipped blurry/clipped fixture row ("${rawHomeTeam || '?'} vs ${rawAwayTeam || '?'}") rather than guessing team names.`;
      skippedAmbiguousWarnings.push(warnMsg);
      logger.vision('SKIP_AMBIGUOUS_ROW', warnMsg);
      continue;
    }

    const rawCompetition = String(item.competition || '').trim();
    const leagueHint =
      rawCompetition && rawCompetition.toLowerCase() !== 'unspecified competition'
        ? rawCompetition
        : null;

    const resolvedHome = resolveCanonicalTeamName(modelHome, leagueHint);
    const resolvedAway = resolveCanonicalTeamName(modelAway, leagueHint);
    const homeTeam = resolvedHome.canonical || modelHome;
    const awayTeam = resolvedAway.canonical || modelAway;
    if (homeTeam.toLowerCase() === awayTeam.toLowerCase()) continue;

    const homeAliasMatched = Boolean(
      resolvedHome.matchedByAlias || rawHomeTeam.toLowerCase() !== homeTeam.toLowerCase(),
    );
    const awayAliasMatched = Boolean(
      resolvedAway.matchedByAlias || rawAwayTeam.toLowerCase() !== awayTeam.toLowerCase(),
    );

    const homeUnmappedSuspicious = !homeAliasMatched && isSuspiciousAliasCandidate(homeTeam);
    const awayUnmappedSuspicious = !awayAliasMatched && isSuspiciousAliasCandidate(awayTeam);

    if (homeAliasMatched) {
      logger.alias('VISION_HOME', `"${rawHomeTeam}" -> "${homeTeam}"`, {
        comp: leagueHint || 'Auto',
        key: resolvedHome.lookupKey,
      });
    } else if (homeUnmappedSuspicious) {
      logger.alias('VISION_UNMAPPED', `Possible abbreviated home club: "${homeTeam}"`, {
        comp: leagueHint || 'Auto',
      });
    }

    if (awayAliasMatched) {
      logger.alias('VISION_AWAY', `"${rawAwayTeam}" -> "${awayTeam}"`, {
        comp: leagueHint || 'Auto',
        key: resolvedAway.lookupKey,
      });
    } else if (awayUnmappedSuspicious) {
      logger.alias('VISION_UNMAPPED', `Possible abbreviated away club: "${awayTeam}"`, {
        comp: leagueHint || 'Auto',
      });
    }

    const dedupeKey = `${(resolvedHome.lookupKey || homeTeam).toLowerCase()}__${(resolvedAway.lookupKey || awayTeam).toLowerCase()}`;
    const visibleMarketsOrOdds = cleanTextArray(item.visibleMarketsOrOdds, 14);
    const rawHintStr = typeof item.oddsOrMarketHint === 'string' ? item.oddsOrMarketHint.trim() : '';
    const oddsOrMarketHint =
      rawHintStr ||
      (visibleMarketsOrOdds.length > 0 ? visibleMarketsOrOdds.slice(0, 4).join(' · ') : '');
    const extractedStats = cleanTextArray(item.extractedStats, 14);

    const ocrConfidence = normalizeOcrConfidenceUnit(item.ocrConfidence, globalConfidencePct);
    const computedNeedsReview = Boolean(
      item.needsReview ||
        ocrConfidence < 0.72 ||
        rawOcrWarning ||
        homeUnmappedSuspicious ||
        awayUnmappedSuspicious,
    );

    let finalOcrWarning = rawOcrWarning;
    if (!finalOcrWarning && computedNeedsReview) {
      if (homeUnmappedSuspicious || awayUnmappedSuspicious) {
        finalOcrWarning = `Abbreviated or unfamiliar club label detected ("${rawHomeTeam || homeTeam}" vs "${rawAwayTeam || awayTeam}") — verify club spelling before staking.`;
      } else if (ocrConfidence < 0.72) {
        finalOcrWarning = `Low OCR clarity (${Math.round(ocrConfidence * 100)}%) — cropped/blurry row; verify teams & kickoff time.`;
      }
    }

    const existing = byKey.get(dedupeKey);
    if (existing) {
      existing.visibleMarketsOrOdds = mergeUniqueStrings(
        existing.visibleMarketsOrOdds,
        visibleMarketsOrOdds,
        16,
      );
      if (oddsOrMarketHint && !existing.oddsOrMarketHint) {
        existing.oddsOrMarketHint = oddsOrMarketHint;
      }
      existing.extractedStats = mergeUniqueStrings(existing.extractedStats, extractedStats, 16);
      existing.ocrConfidence = Math.max(existing.ocrConfidence, ocrConfidence);
      existing.needsReview = existing.needsReview && computedNeedsReview;
      if (!existing.needsReview) existing.ocrWarning = null;
      continue;
    }

    const competition = rawCompetition || 'Unspecified Competition';
    const kickoffCat = normalizeMatchDateToCat(item.kickoffCat || item.matchDateCat);

    const entry = {
      index: out.length + 1,
      rawHomeTeam: rawHomeTeam || homeTeam,
      rawAwayTeam: rawAwayTeam || awayTeam,
      homeTeam,
      awayTeam,
      homeAliasMatched,
      awayAliasMatched,
      competition,
      kickoffCat,
      matchDateCat: kickoffCat,
      oddsOrMarketHint,
      visibleMarketsOrOdds,
      extractedStats,
      ocrConfidence,
      needsReview: computedNeedsReview,
      ocrWarning: finalOcrWarning,
    };

    byKey.set(dedupeKey, entry);
    out.push(entry);
  }

  return { fixtures: out, skippedAmbiguousWarnings };
}

const SCREENSHOT_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    screenshotType: {
      type: 'string',
      enum: ['single_match', 'fixture_list', 'bet_slip', 'unreadable'],
      description:
        'Classification of the uploaded image(s): single_match (1 fixture), fixture_list (2+ fixtures in schedule/list), bet_slip (multi-leg or single betting slip), or unreadable.',
    },
    fixtures: {
      type: 'array',
      description: 'Ordered top-to-bottom list of football fixtures clearly visible across the image(s).',
      items: {
        type: 'object',
        properties: {
          index: {
            type: 'integer',
            description: '1-based top-to-bottom position of this fixture.',
          },
          rawHomeTeam: {
            type: 'string',
            description: 'Exact home team text visible in the screenshot before expansion.',
          },
          rawAwayTeam: {
            type: 'string',
            description: 'Exact away team text visible in the screenshot before expansion.',
          },
          homeTeam: {
            type: 'string',
            description:
              'Canonical full club name resolved from any unambiguous abbreviation (e.g. "Man Utd" -> "Manchester United", "Spurs" -> "Tottenham Hotspur", "PSG" -> "Paris Saint-Germain", "Atletico" -> "Atletico Madrid"). Never guess if blurred/cut off.',
          },
          awayTeam: {
            type: 'string',
            description:
              'Canonical full club name resolved from any unambiguous abbreviation (e.g. "Wolves" -> "Wolverhampton Wanderers", "Nottm Forest" -> "Nottingham Forest", "Inter" -> "Inter Milan", "Sheff Utd" -> "Sheffield United"). Never guess if blurred/cut off.',
          },
          competition: {
            type: 'string',
            description: 'League or tournament name visible in the screenshot, or empty string if not shown.',
          },
          kickoffCat: {
            type: 'string',
            description:
              'Kickoff date and time normalized to Africa/Lusaka (CAT, UTC+2), e.g. "2026-12-18 21:45 CAT". Use current CAT date if only time or "Today" is shown.',
          },
          oddsOrMarketHint: {
            type: 'string',
            description: 'Primary visible market selection or odds hint on the slip (e.g. "Over 2.5 Goals @ 1.85"), or empty string.',
          },
          visibleMarketsOrOdds: {
            type: 'array',
            items: { type: 'string' },
            description: 'All visible betting markets, lines, or odds strings directly readable on screen.',
          },
          extractedStats: {
            type: 'array',
            items: { type: 'string' },
            description: 'Visible match statistics, scores, form strings, or standings shown in the screenshot.',
          },
          ocrConfidence: {
            type: 'number',
            description: 'Row-level OCR legibility confidence between 0 and 1 (e.g. 0.94). Use < 0.70 if blurry, dim, or partially clipped.',
          },
          needsReview: {
            type: 'boolean',
            description: 'True if team text, kickoff, or slip row is blurry, clipped, cropped, or uncertain.',
          },
          ocrWarning: {
            type: 'string',
            description: 'Concise warning if needsReview is true or text is clipped/ambiguous; otherwise empty string.',
          },
        },
        required: [
          'index',
          'rawHomeTeam',
          'rawAwayTeam',
          'homeTeam',
          'awayTeam',
          'competition',
          'kickoffCat',
          'visibleMarketsOrOdds',
          'extractedStats',
          'ocrConfidence',
          'needsReview',
          'ocrWarning',
        ],
      },
    },
    totalDetected: {
      type: 'integer',
      description: 'Total count of distinct legible fixtures extracted across all images.',
    },
    confidence: {
      type: 'number',
      description: 'Overall visual legibility confidence score from 0 to 100 for reading text in the image(s).',
    },
    unreadableReason: {
      type: 'string',
      description:
        'Empty string if readable, otherwise an exact plain-language explanation if blurry, cropped, cut off, or no football fixture is visible.',
    },
  },
  required: ['screenshotType', 'fixtures', 'totalDetected', 'confidence', 'unreadableReason'],
};

const SYSTEM_INSTRUCTION = [
  'You are the Vision OCR & Multi-Fixture Structured Extractor for Apex 90.',
  'Your ONLY job is to read football fixtures and visible context directly from one or multiple provided screenshots (e.g. cropped top and bottom sections of a multi-leg bet slip, dark-mode sportsbook app, Flashscore/SofaScore card, or fixture list).',
  'STRICT RULES:',
  '1. NEVER predict outcomes, never suggest picks, never invent probabilities, and NEVER guess completely unreadable team names.',
  '2. Classify screenshotType accurately as "single_match", "fixture_list", "bet_slip", or "unreadable".',
  '3. Recognize EVERY layout style: horizontal "Home vs Away", "Home v Away", "Home - Away", "Home / Away", vertical 2-line stacks (home on line 1, away on line 2), scoreboard headers with crests, and bet slip rows showing a pick like "Arsenal to win" paired with the opponent.',
  '4. Extract EVERY clearly legible football match strictly in visual order with 1-based index into fixtures: { index, rawHomeTeam, rawAwayTeam, homeTeam, awayTeam, competition, kickoffCat, oddsOrMarketHint, visibleMarketsOrOdds, extractedStats, ocrConfidence, needsReview, ocrWarning }.',
  '5. Always keep rawHomeTeam/rawAwayTeam verbatim as printed on screen, and expand unambiguous bookmaker abbreviations or 3-letter codes into canonical club names in homeTeam/awayTeam (e.g. "Man Utd"/"MUN" -> "Manchester United", "Spurs"/"TOT" -> "Tottenham Hotspur", "Wolves"/"WOL" -> "Wolverhampton Wanderers", "PSG" -> "Paris Saint-Germain", "Atletico"/"ATM" -> "Atletico Madrid", "Nottm Forest"/"NFO" -> "Nottingham Forest", "Inter"/"INT" -> "Inter Milan", "Sheff Utd" -> "Sheffield United", "ARS" -> "Arsenal", "CHE" -> "Chelsea", "LIV" -> "Liverpool", "RMA" -> "Real Madrid", "BAR" -> "Barcelona", "BVB" -> "Borussia Dortmund", "BAY" -> "Bayern Munich").',
  '6. If competition or kickoff time is NOT shown on the screenshot, still extract the fixture! Set competition to "" and kickoffCat to the provided CAT reference date.',
  '7. When multiple cropped images are provided, combine and deduplicate identical fixtures across images without dropping distinct matches.',
  '8. Set ocrConfidence (0.0 to 1.0) per row. If any row is partially clipped, low-res, glary, or ambiguous, set needsReview: true and provide a concise ocrWarning instead of dropping a readable match.',
  '9. Convert UTC, GMT, BST, CET, or offset kickoff times accurately to Africa/Lusaka (CAT = UTC+2) in kickoffCat.',
  '10. ONLY mark screenshotType: "unreadable" with fixtures: [] if there is genuinely NO legible football team pairing anywhere in the image.',
  '11. Output strict JSON matching the requested schema only.',
].join('\n');

const RECOVERY_EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    screenshotType: {
      type: 'string',
      enum: ['single_match', 'fixture_list', 'bet_slip', 'unreadable'],
    },
    fixtures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          homeTeam: { type: 'string' },
          awayTeam: { type: 'string' },
          competition: { type: 'string' },
          kickoffCat: { type: 'string' },
        },
        required: ['homeTeam', 'awayTeam'],
      },
    },
    confidence: { type: 'number' },
    unreadableReason: { type: 'string' },
  },
  required: ['screenshotType', 'fixtures', 'confidence', 'unreadableReason'],
};

const RECOVERY_SYSTEM_INSTRUCTION = [
  'You are a high-precision second-pass sportsbook OCR recovery reader.',
  'Look closely at dark-mode cards, small fonts, white-on-green or white-on-black text, cropped headers, and vertical 2-row match blocks (Home team above Away team).',
  'Return every visible football fixture pairing (even if league name or kickoff time is missing or hidden) with full canonical club names when unambiguous.',
  'NEVER invent teams that are not visible. Return strict JSON only.',
].join('\n');

/**
 * Extracts structured football fixture(s) from one or more base64 screenshots.
 * @param {{ images?: Array<{ imageBase64?: string; dataUrl?: string; image?: string; mimeType?: string; fileName?: string }>; imageBase64?: string; dataUrl?: string; image?: string; mimeType?: string; fileName?: string; timeoutMs?: number }} [params]
 */
export async function extractFixturesFromScreenshot({
  images = undefined,
  imageBase64 = '',
  dataUrl = '',
  image = '',
  mimeType = '',
  fileName = '',
  timeoutMs = DEFAULT_VISION_TIMEOUT_MS,
} = {}) {
  const startedAt = Date.now();
  const multiValidation = parseAndValidateMultipleScreenshots({
    images,
    imageBase64,
    dataUrl,
    image,
    mimeType,
    fileName,
  });

  if (!multiValidation.ok) {
    logger.warn('Screenshot payload validation rejected', multiValidation.error);
    return {
      ok: false,
      status: multiValidation.status || 400,
      error: multiValidation.error,
      fixtures: [],
      confidence: 0,
      unreadableReason: multiValidation.error,
      latencyMs: Date.now() - startedAt,
    };
  }

  const client = getVisionAiClient();
  if (!client) {
    logger.error('Screenshot extraction aborted', 'GEMINI_API_KEY is not configured on server');
    return {
      ok: false,
      status: 503,
      error: 'AI vision extraction is unavailable because GEMINI_API_KEY is not configured on the server.',
      fixtures: [],
      confidence: 0,
      unreadableReason: 'Server vision model is not configured.',
      latencyMs: Date.now() - startedAt,
    };
  }

  const todayCat = formatZambiaDate();
  const imageCount = multiValidation.items.length;
  const extractionPrompt = [
    `Current reference date in Africa/Lusaka (CAT, UTC+2): ${todayCat}.`,
    imageCount > 1
      ? `Inspect all ${imageCount} attached screenshot crops carefully (stitching them cleanly into one ordered, deduplicated fixture list).`
      : 'Inspect this football screenshot carefully.',
    'Determine whether this is a "single_match", "fixture_list", "bet_slip", or "unreadable".',
    'Extract ALL visible fixtures in top-to-bottom order with raw & canonical team names, competition, CAT kickoff time, visible markets/odds hints, and row ocrConfidence (0-1) + needsReview/ocrWarning if text is blurry or clipped.',
    'Do NOT predict outcomes or guess blurred team names. If no match is readable, set screenshotType: "unreadable", fixtures: [], totalDetected: 0, and explain why in unreadableReason.',
  ].join('\n');

  logger.vision(
    'EXTRACT_START',
    `${multiValidation.combinedFileName} (${imageCount} img${imageCount > 1 ? 's' : ''}, ${(multiValidation.totalBytes / 1024).toFixed(1)} KB, model=${PRIMARY_VISION_MODEL})`,
  );

  const imageParts = multiValidation.items.map((item) => ({
    type: 'image',
    mime_type: item.mimeType,
    data: item.base64Data,
  }));

  const extractInteractionText = (interaction) => {
    if (typeof interaction?.output_text === 'string' && interaction.output_text.trim()) {
      return interaction.output_text.trim();
    }
    if (Array.isArray(interaction?.outputs)) {
      const joined = interaction.outputs
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim();
      if (joined) return joined;
    }
    if (Array.isArray(interaction?.candidates?.[0]?.content?.parts)) {
      const joined = interaction.candidates[0].content.parts
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('')
        .trim();
      if (joined) return joined;
    }
    return '';
  };

  const parseVisionJson = (rawText) => {
    const cleaned = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    if (!cleaned) {
      throw new Error('Vision model returned empty output.');
    }
    try {
      return JSON.parse(cleaned);
    } catch {
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        throw new Error('Vision extractor did not return valid JSON.');
      }
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {
        return JSON.parse(jsonMatch[0].replace(/,\s*([}\]])/g, '$1'));
      }
    }
  };

  const invokeVisionInteraction = async (
    modelName,
    perCallTimeoutMs,
    {
      sysInstruction = SYSTEM_INSTRUCTION,
      promptText = extractionPrompt,
      schema = SCREENSHOT_EXTRACTION_SCHEMA,
    } = {},
  ) => {
    const timeoutToken = Symbol('vision_timeout');
    const generationConfig =
      modelName === 'gemini-helium' || modelName === 'gemini-4-hydrogen'
        ? { thinking_level: 'low' }
        : undefined;

    const callPromise = client.interactions.create({
      model: modelName,
      system_instruction: sysInstruction,
      input: [
        ...imageParts,
        {
          type: 'text',
          text: promptText,
        },
      ],
      ...(generationConfig ? { generation_config: generationConfig } : {}),
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
      store: false,
    });

    let timerId = null;
    try {
      const interaction = await Promise.race([
        callPromise,
        new Promise((resolve) => {
          timerId = setTimeout(() => resolve(timeoutToken), perCallTimeoutMs);
        }),
      ]);

      if (interaction === timeoutToken) {
        const timeoutErr = new Error(`${modelName} vision extraction timed out after ${perCallTimeoutMs}ms`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }

      return interaction;
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  };

  let activeModel = PRIMARY_VISION_MODEL;
  let primaryErrorSummary = null;
  try {
    let parsed;
    const primaryCoolingDown = isProviderCoolingDown(PRIMARY_VISION_MODEL);
    const fallbackCoolingDown = isProviderCoolingDown(FALLBACK_VISION_MODEL);

    if (primaryCoolingDown && !fallbackCoolingDown && PRIMARY_VISION_MODEL !== FALLBACK_VISION_MODEL) {
      primaryErrorSummary = `${PRIMARY_VISION_MODEL} skipped (cooldown active)`;
      activeModel = FALLBACK_VISION_MODEL;
      await paceProviderCall(`ai:${activeModel}`, 150);
      const interaction = await invokeVisionInteraction(activeModel, Math.max(9000, timeoutMs));
      parsed = parseVisionJson(extractInteractionText(interaction));
    } else {
      try {
        const primaryBudget = Math.min(timeoutMs, Math.max(7500, Math.min(10000, Math.round(timeoutMs * 0.5))));
        await paceProviderCall(`ai:${PRIMARY_VISION_MODEL}`, 150);
        const interaction = await invokeVisionInteraction(PRIMARY_VISION_MODEL, primaryBudget);
        parsed = parseVisionJson(extractInteractionText(interaction));
      } catch (primaryErr) {
        const status =
          primaryErr && typeof primaryErr === 'object'
            ? primaryErr.status ?? primaryErr.httpStatus ?? null
            : null;
        const msg = String(primaryErr?.message || '');
        primaryErrorSummary = `${PRIMARY_VISION_MODEL}: ${msg.slice(0, 180)}`;
        const isQuotaOrBlock =
          status === 404 ||
          status === 429 ||
          status === 403 ||
          status === 432 ||
          /resource_exhausted|quota|rate limit|not found|deprecated/i.test(msg);
        if (isQuotaOrBlock) {
          recordProviderCooldown(PRIMARY_VISION_MODEL, { httpStatus: status, reason: msg });
        }

        const shouldFallback =
          PRIMARY_VISION_MODEL !== FALLBACK_VISION_MODEL &&
          (Boolean(primaryErr?.isTimeout) ||
            status === 400 ||
            status === 429 ||
            status === 404 ||
            status === 500 ||
            status === 503 ||
            status === 504 ||
            /resource_exhausted|timeout|unavailable|high demand|overloaded|rate limit|not found|empty output|valid json/i.test(msg));
        if (!shouldFallback) {
          throw primaryErr;
        }

        logger.vision(
          'MODEL_FALLBACK',
          `${PRIMARY_VISION_MODEL} -> ${FALLBACK_VISION_MODEL}`,
          { reason: msg.slice(0, 120), status },
        );
        activeModel = FALLBACK_VISION_MODEL;
        const remainingBudget = Math.max(9000, timeoutMs - (Date.now() - startedAt));
        await paceProviderCall(`ai:${activeModel}`, 150);
        try {
          const interaction = await invokeVisionInteraction(activeModel, remainingBudget);
          parsed = parseVisionJson(extractInteractionText(interaction));
        } catch (fallbackErr) {
          // Final minimal-schema recovery pass on fast primary model before giving up
          logger.vision('RECOVERY_FALLBACK', `${activeModel} -> ${PRIMARY_VISION_MODEL} (minimal schema)`, {
            reason: String(fallbackErr?.message || '').slice(0, 120),
          });
          activeModel = PRIMARY_VISION_MODEL;
          const recoveryInteraction = await invokeVisionInteraction(
            PRIMARY_VISION_MODEL,
            Math.max(6000, Math.min(9000, timeoutMs)),
            {
              sysInstruction: RECOVERY_SYSTEM_INSTRUCTION,
              promptText: `Reference CAT date: ${todayCat}. List every legible football match (Home vs Away) in this screenshot.`,
              schema: RECOVERY_EXTRACTION_SCHEMA,
            },
          );
          parsed = parseVisionJson(extractInteractionText(recoveryInteraction));
        }
      }
    }

    clearProviderCooldown(activeModel);

    let rawConf = Number(parsed.confidence);
    let provisionalConf = Number.isFinite(rawConf)
      ? Math.max(0, Math.min(100, Math.round(rawConf)))
      : 82;

    let { fixtures, skippedAmbiguousWarnings } = sanitizeExtractedFixtures(
      parsed.fixtures,
      provisionalConf,
    );

    // Second-pass recovery OCR if Pass 1 returned 0 fixtures on a potentially cropped/dark-mode match card
    // Skip only when Pass 1 explicitly reported a solid blank/non-football image with 0 confidence.
    const explicitBlankImage =
      fixtures.length === 0 &&
      provisionalConf === 0 &&
      /solid\s+(?:color|red|pink|white|black|blue|green)|blank\s+(?:image|screen|square)|no\s+text/i.test(
        String(parsed.unreadableReason || ''),
      );
    if (fixtures.length === 0 && !explicitBlankImage && PRIMARY_VISION_MODEL !== FALLBACK_VISION_MODEL) {
      const recoveryModel = activeModel === PRIMARY_VISION_MODEL ? FALLBACK_VISION_MODEL : PRIMARY_VISION_MODEL;
      const recoveryBudget = Math.max(5500, Math.min(9000, timeoutMs - (Date.now() - startedAt) + 2500));
      try {
        logger.vision('RECOVERY_PASS', `0 fixtures on Pass 1 — retrying with ${recoveryModel} minimal OCR`);
        await paceProviderCall(`ai:${recoveryModel}`, 150);
        const recInteraction = await invokeVisionInteraction(recoveryModel, recoveryBudget, {
          sysInstruction: RECOVERY_SYSTEM_INSTRUCTION,
          promptText: `Reference CAT date: ${todayCat}. Carefully scan the screenshot for ANY football fixture pairing (even a single game with missing league/date or dark-mode text). Return homeTeam, awayTeam, competition, kickoffCat.`,
          schema: RECOVERY_EXTRACTION_SCHEMA,
        });
        const recParsed = parseVisionJson(extractInteractionText(recInteraction));
        const recConfRaw = Number(recParsed.confidence);
        const recConf = Number.isFinite(recConfRaw)
          ? Math.max(0, Math.min(100, Math.round(recConfRaw)))
          : 72;
        const recSanitized = sanitizeExtractedFixtures(recParsed.fixtures, recConf);
        if (recSanitized.fixtures.length > 0) {
          parsed = recParsed;
          rawConf = recConfRaw;
          provisionalConf = recConf;
          fixtures = recSanitized.fixtures;
          skippedAmbiguousWarnings = recSanitized.skippedAmbiguousWarnings;
          activeModel = recoveryModel;
          logger.vision('RECOVERY_OK', `Recovered ${fixtures.length} fixture(s) via ${recoveryModel}`);
        }
      } catch (recErr) {
        logger.warn('Second-pass OCR recovery skipped', recErr instanceof Error ? recErr.message : String(recErr));
      }
    }
    const screenshotType = normalizeScreenshotType(parsed.screenshotType, fixtures);
    const totalDetected = fixtures.length;
    const confidence =
      fixtures.length > 0
        ? provisionalConf
        : Number.isFinite(rawConf)
          ? Math.max(0, Math.min(100, Math.round(rawConf)))
          : 20;

    const rawReason = typeof parsed.unreadableReason === 'string' ? parsed.unreadableReason.trim() : '';
    const unreadableReason =
      fixtures.length > 0
        ? null
        : skippedAmbiguousWarnings[0] ||
          rawReason ||
          'No legible football fixture (Home vs Away) could be identified in the screenshot. Try cropping closer to the match card.';

    const ocrWarnings = [
      ...skippedAmbiguousWarnings,
      ...fixtures.map((f) => f.ocrWarning).filter(Boolean),
    ];

    const latencyMs = Date.now() - startedAt;
    logger.vision(
      fixtures.length > 0 ? 'EXTRACTED' : 'UNREADABLE',
      fixtures.length > 0
        ? `[${screenshotType}] ${fixtures.map((f) => `#${f.index} ${f.homeTeam} vs ${f.awayTeam} (${Math.round(f.ocrConfidence * 100)}%)`).join(' | ')}`
        : unreadableReason,
      { model: activeModel, screenshotType, confidence, totalDetected, imageCount, latencyMs },
    );

    return {
      ok: true,
      brand: APEX90_BRAND.name,
      timezone: TIMEZONE,
      locale: DEFAULT_LOCALE,
      model: activeModel,
      screenshotType,
      totalDetected,
      confidence,
      unreadableReason,
      ocrWarnings,
      imageCount,
      fixtures,
      mimeType: multiValidation.primaryMimeType,
      byteSize: multiValidation.totalBytes,
      fileName: multiValidation.combinedFileName,
      latencyMs,
    };
  } catch (err) {
    const errStatus =
      err && typeof err === 'object' ? err.status ?? err.httpStatus ?? null : null;
    const rawErrMsg = err instanceof Error ? err.message : 'Screenshot extraction failed.';
    const errMsg =
      primaryErrorSummary && activeModel !== PRIMARY_VISION_MODEL
        ? `${rawErrMsg} (primary failed: ${primaryErrorSummary})`
        : rawErrMsg;
    if (
      errStatus === 429 ||
      errStatus === 403 ||
      errStatus === 432 ||
      /resource_exhausted|quota|rate limit/i.test(rawErrMsg)
    ) {
      recordProviderCooldown(activeModel, { httpStatus: errStatus, reason: rawErrMsg });
    }
    logger.error('Screenshot extraction failed', `${activeModel}: ${errMsg}`);
    return {
      ok: false,
      status: errStatus === 429 ? 429 : errStatus === 503 ? 503 : 500,
      error: errMsg,
      screenshotType: 'unreadable',
      totalDetected: 0,
      fixtures: [],
      confidence: 0,
      unreadableReason: errMsg,
      model: activeModel,
      latencyMs: Date.now() - startedAt,
    };
  }
}

export default {
  MAX_SCREENSHOT_BYTES,
  MAX_SCREENSHOT_IMAGES,
  ALLOWED_SCREENSHOT_MIME_TYPES,
  normalizeScreenshotMimeType,
  parseAndValidateScreenshotPayload,
  parseAndValidateMultipleScreenshots,
  extractFixturesFromScreenshot,
};
