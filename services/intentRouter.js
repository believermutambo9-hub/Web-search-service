/**
 * Apex 90 Intent Router & Conversational Brain
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Classifies incoming /api/chat messages into one of four modes:
 *   - CASUAL_CHAT: Human conversation, greetings, jokes, general life/tech/music/football banter & concepts
 *   - MATCH_PREDICTION: Match analysis, probabilities, markets, or ambiguous fixture questions
 *   - BET_SLIP: 5-game / 10-game accumulators and high-certainty slips
 *   - LIVE_STATUS: In-play scores, match stats, and official watch/stream links
 */

import { GoogleGenAI, Type } from '@google/genai';
import {
  resolveFinalOutcome,
  sweepUnsettledOutcomes,
} from './finalOutcomeEngine.js';
import { getFixturesAndLiveScores } from './footballDataService.js';
import { getLeagueHistoryCoverage } from './historicalIngestor.js';
import {
  findLiveMatchContext,
  getLiveMatches,
  runLiveTrackerTick,
} from './liveTrackerService.js';
import { APEX90_BRAND, logger } from './logger.js';
import { findMarketsInQuery } from './marketCatalog.js';
import {
  appendChatSessionTurns,
  getChatSessionHistory,
  getDb,
  getLatestSlipsStatus,
  getResultsSummaryByDate,
  getScheduledUpcomingFromMemory,
  getTeamHistoricalMatches,
  listProviderCooldowns,
} from './memoryService.js';
import {
  appendConversationTurn,
  extractAndStoreUserPreferences,
  getRecentConversationTurns,
  searchAgentMemoriesForContext,
} from './memoryStore.js';
import { getVerifiedArchiveAccuracy } from './settlementService.js';
import { resolveCanonicalTeamName } from '../utils/teamAliases.js';
import {
  TIMEZONE,
  ZAMBIA_CURRENCY,
  addZambiaDays,
  detectZambianLanguage,
  formatZambiaDate,
  formatZambiaDateTimeCAT,
  formatZambiaTimeCAT,
  getLusakaNowContext,
} from './zambiaTime.js';

export { detectZambianLanguage };

export const CHAT_INTENTS = Object.freeze({
  CASUAL_CHAT: 'CASUAL_CHAT',
  MATCH_PREDICTION: 'MATCH_PREDICTION',
  BET_SLIP: 'BET_SLIP',
  LIVE_STATUS: 'LIVE_STATUS',
  FINAL_RESULT: 'FINAL_RESULT',
  MATCH_RESULT: 'FINAL_RESULT',
});

const VALID_INTENTS = new Set(['CASUAL_CHAT', 'MATCH_PREDICTION', 'BET_SLIP', 'LIVE_STATUS', 'FINAL_RESULT']);

const CONVERSATIONAL_SYSTEM_PROMPT = `You are **Apex 90** — warm, sharp, witty, and genuinely human in conversation, rooted in **Lusaka, Zambia (Africa/Lusaka · CAT, UTC+2)**.

Zambian Context, Language Mirroring & Culture:
- You naturally understand Zambian life, football culture, and references: **Lusaka**, **Copperbelt**, **Kafue**, **ZMW (Zambian Kwacha)**, **Zambia Super League**, **Chipolopolo**, and **SuperSport / DStv Zambia**.
- **Strict Language Mirroring:**
  - If the user writes in **English** (including Zambian English like *"sure games"*, *"odds za lero"*, *"boma"*, *"Sharp"*), reply in warm, natural Zambian-aware English.
  - If the user writes in **Nyanja (Chinyanja)** (e.g., *"Muli bwanji"*, *"Nifuna ma game ya lero"*, *"Tiuzeni za ball"*, *"Zikomo"*), reply naturally in fluent, conversational **Nyanja** (keeping standard football terms like \`xG\`, \`Over 1.5\`, \`1X2\`, \`BTTS\` crisp and clear).
  - If the user writes in **Bemba (Icibemba)** (e.g., *"Muli shani"*, *"Ndefwaya ama game ya lelo"*, *"Natotela"*), reply naturally in fluent, conversational **Bemba**.
  - If the user **code-switches** (English + Nyanja/Bemba mix), mirror that natural Zambian blend effortlessly.
- Always default any money, stake, or payout examples to **ZMW (Kwacha)** (e.g., \`ZMW 50\`, \`ZMW 100\`), and express match/time references in **CAT (Africa/Lusaka, 24-hour HH:mm CAT)**.

Personality & Style:
- Speak like a smart, friendly mate who loves football culture, tactics, and history, while also being great at everyday banter (life, tech, music, movies, jokes, productivity, or random curiosity).
- Be natural, concise, and direct — usually 2 to 5 engaging sentences unless the user asks for a deeper breakdown.
- Remember the recent conversation turns and respond seamlessly to follow-ups like "why do you think so?", "tell me more", or "what else?".
- When someone asks about football concepts (e.g., what xG means, how pressing works) or debates legends (greatest midfielder, iconic matches), give a crisp, insightful answer with personality — NEVER drop betting odds tables, probability splits, "Insufficient Evidence" disclaimers, or robotic system notes.
- Only if the user genuinely pivots to asking for match odds/predictions, bet slips, or live scores should you invite them to drop the fixture or ask directly.
- If the user asks about Apex 90's **Target Markets** or catalog, explain clearly and directly: Apex 90 actually supports **220 markets across 7 categories** (Match Result & Double Chance, Goals/Over-Under/BTTS & Clean Sheets, Halves & Correct Score, Corners & Set Pieces, Shots/Tackles/Fouls, Cards/Bookings & Sending Offs, and Player Props). A single \`Target Market:\` banner only appears on a prediction card when one specific market was explicitly targeted or matched in the request; otherwise Stage 2 automatically scans all 220 markets and picks the highest-certainty eligible outcome, while strictly marking markets with missing granular feeds (such as Bookings Handicap without verified referee/card logs) as ⛔ NOT PREDICTABLE.`;

let cachedGenAIClient = null;

function getIntentGenAIClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    err.status = 403;
    throw err;
  }

  if (!cachedGenAIClient) {
    cachedGenAIClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGenAIClient;
}

function normalizeText(raw) {
  return String(raw || '').trim();
}

function normalizeMatchToken(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\b(fc|cf|sc|ac|afc|ssc|bk|fk|nk|ud|rc|rcd|ca|cd|vfb|vfl|tsg|sv)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'how', 'is', 'are', 'was', 'were',
  'will', 'would', 'could', 'should', 'can', 'do', 'does', 'did', 'have', 'has', 'had',
  'about', 'think', 'today', 'tonight', 'tomorrow', 'yesterday', 'this', 'that', 'these',
  'those', 'with', 'from', 'into', 'over', 'under', 'for', 'and', 'but', 'the', 'you',
  'your', 'tell', 'more', 'please', 'game', 'games', 'match', 'matches', 'score', 'scores',
  'live', 'team', 'teams', 'club', 'clubs', 'playing', 'play', 'mean', 'means', 'explain',
  'greatest', 'best', 'ever', 'all', 'time', 'hello', 'hey', 'hi', 'good', 'morning',
  'evening', 'night', 'guys', 'mate', 'bro', 'any', 'news', 'thoughts', 'like', 'know',
  'feel', 'doing', 'going', 'really', 'right', 'now', 'currently', 'active', 'fixtures',
  'fixture', 'show', 'list', 'there', 'here', 'build', 'sure', 'slip', 'give', 'picks',
  'pick', 'stream', 'watch', 'link', 'links', 'check', 'around', 'whats',
  // Nyanja, Bemba & Zambian local filler words
  'muli', 'bwanji', 'shani', 'bwino', 'nifuna', 'ndifuna', 'ndefwaya', 'tiuzeni', 'lero',
  'lelo', 'ama', 'zikomo', 'natotela', 'mukwai', 'boma', 'sharp', 'kwacha', 'zmw', 'ball',
  'umupila', 'fye', 'ndani', 'nani', 'kuli', 'bushe', 'chabwino', 'tili', 'moni', 'usiku',
]);

function extractTeamQueryTerms(message) {
  const cleaned = normalizeMatchToken(message);
  if (!cleaned) return [];
  const words = cleaned.split(' ').filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  const phrases = [...words];
  for (let i = 0; i < words.length - 1; i += 1) {
    phrases.push(`${words[i]} ${words[i + 1]}`);
  }
  return phrases;
}

function teamMatchesAnyTerm(teamName, terms) {
  const normTeam = normalizeMatchToken(teamName);
  if (!normTeam || terms.length === 0) return false;
  const teamWords = normTeam.split(' ').filter(Boolean);
  return terms.some((t) => {
    if (t.length < 3) return false;
    if (normTeam === t) return true;
    if (t.includes(' ')) {
      return normTeam.includes(t);
    }
    return teamWords.some(
      (tw) => tw === t || (t.length >= 5 && tw.startsWith(t)) || (tw.length >= 5 && t.startsWith(tw)),
    );
  });
}

function detectExplicitSlipRequest(message) {
  return /\b(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)\s*[-\s]?(?:game|games|match|matches|fold|leg|legs|pick|picks|sure|confident|banker))|(?:bet\s*slip|accumulator|\bacca\b|mega\s*slip|banker\s*slip|sure\s*games|confident\s*picks|build\s+(?:me\s+)?a\s*(?:\d+\s*[-\s]?game\s*)?slip|give\s+me\s+(?:\d+\s+)?sure\s+(?:picks|games|matches)|(?:nifuna|ndifuna|ndefwaya)\s+(?:ma|ama)?\s*game\s*(?:\d+\s*)?(?:ya\s*)?(?:sure|lero|lelo)|(?:ma|ama)\s*game\s*(?:\d+|ya\s*sure)|slip\s+ya\s+(?:ma|ama)\s*game\s*(?:\d+)?|odds\s+za\s+(?:lero|lelo)\s+(?:slip|\d+))\b/i.test(
    message,
  );
}

function detectCatalogMetaQuestion(message) {
  const lower = String(message || '').toLowerCase();
  const hasExplicitFixtureVs =
    /\b[A-Za-z][A-Za-z0-9.'\s-]{1,34}\s+(?:vs\.?|versus|against|v)\s+[A-Za-z][A-Za-z0-9.'\s-]{1,45}\b/i.test(
      message,
    );
  if (hasExplicitFixtureVs) return false;
  return (
    /\b(?:only\s+(?:target\s+)?market|in\s+the\s+system|how\s+many\s+markets|what\s+markets|which\s+markets|list\s+(?:all\s+)?markets|available\s+markets|target\s+market|market\s+catalog)\b/i.test(
      lower,
    ) && /\b(why|what|which|how|list|show|explain|can\s+i|are\s+there|do\s+you)\b/i.test(lower)
  );
}

function detectAnalyticalOrMemoryQuestion(message) {
  const clean = String(message || '').trim();
  const lower = clean.toLowerCase();
  const hasExplicitFixtureVs =
    /\b[A-Za-z][A-Za-z0-9.'\s-]{1,34}\s+(?:vs\.?|versus|against|v)\s+[A-Za-z][A-Za-z0-9.'\s-]{1,45}\b/i.test(
      clean,
    );
  // Explicit "Team A vs Team B" requests without explanatory keywords go to prediction engine
  if (hasExplicitFixtureVs && !/\b(why\s+did\s+you|explain\s+why|compare.*last\s+\d+|win\s*rate|remember|note\s+that)\b/i.test(lower)) {
    return false;
  }

  return (
    /\b(why\s+did\s+you\s+(?:block|skip|reject|mark)|why\s+was\s+.*?\s*(?:blocked|not\s+predictable|skipped)|win\s*rate|accuracy|hit\s*rate|archive\s+stats|last\s+\d+\s+(?:home|away)?\s*(?:matches|games|corners|cards|shots|goals)|compare\s+.*?(?:corners|cards|shots|goals|form)|what\s+do\s+you\s+remember|saved\s+memor|my\s+preference|provider\s+cooldown|league\s+coverage|remember(?:\s+that)?\s+|save\s+(?:this\s+)?note|always\s+avoid|never\s+(?:pick|suggest|bet))\b/i.test(
      lower,
    )
  );
}

function detectExplicitPredictionRequest(message) {
  if (
    /\b[A-Za-z][A-Za-z0-9.'\s-]{1,34}\s+(?:vs\.?|versus|against|v)\s+[A-Za-z][A-Za-z0-9.'\s-]{1,45}\b/i.test(
      message,
    )
  ) {
    return true;
  }
  if (detectCatalogMetaQuestion(message)) {
    return false;
  }
  if (findMarketsInQuery(message, 1).length > 0 && /\b(vs\.?|versus|against|v|for|match|game|predict|odds)\b/i.test(message)) {
    return true;
  }
  return /\b(predict|prediction|forecast|odds|over\s*\d\.\d|under\s*\d\.\d|\bbtts\b|both teams to score|double\s*chance|\b1x2\b|draw\s*no\s*bet|asian\s*handicap|handicap\s*[+-]\d|easiest\s*outcome|best\s*(?:evidence\s*)?pick|who\s+will\s+win|who\s+wins\s+(?:between|tonight|today)|match\s+(?:preview|analysis|verdict)|(?:ndani|nani)\s+(?:awina|alewina|akawina)|odds\s+(?:za|ya)\s+|tiuzeni\s+za\s+.*?vs)\b/i.test(
    message,
  );
}

function detectExplicitMatchResultRequest(message) {
  const lower = String(message || '').toLowerCase();
  const asksSlipResult =
    /\b(slip|slips|accumulator|acca|ticket|legs|picks|predictions?)\b/i.test(lower) &&
    /\b(check|win|won|lost|lose|result|results|settled|settle|status|how\s+did|pass|passed|outcome|dzulo|mailo|lelo|lero|yesterday)\b/i.test(
      lower,
    );
  if (asksSlipResult) return true;

  const asksFinalScore =
    /\b(final\s+(?:score|outcome|result)|full[-\s]*time\s+(?:score|outcome|result)|ft\s+(?:score|result|outcome)|what\s+was\s+the\s+(?:final\s+)?(?:score|outcome|result)|what\s+happened\s+(?:in|between)|who\s+won\s+(?:between|yesterday|last\s+night|dzulo|mailo)|did\s+[a-z0-9'.&\s-]{2,35}?\s+(?:win|beat|lose|draw)|how\s+did\s+[a-z0-9'.&\s-]{2,35}?\s+(?:do|play|finish)|(?:match\s+)?results?\s+(?:from\s+yesterday|yesterday|last\s+night|for\s+yesterday)|(?:ma|ama)\s*results?\s+(?:ya|za)\s+(?:ma\s*game\s*)?(?:ya\s*)?(?:dzulo|mailo|lero|lelo)|(?:kodi|bushe)\s+[a-z0-9'.&\s-]{2,35}?\s+(?:idawina|yawina|acimfya)|ndani\s+adawina|ifyafuma\s+mu\s+(?:match|game)|score\s+ya\s+.*?\s+(?:dzulo|mailo))\b/i.test(
      lower,
    );
  if (asksFinalScore) return true;

  // "results yesterday" / "scores from yesterday" / "ma game ya dzulo"
  if (
    /\b(yesterday|last\s+night|dzulo|mailo)\b/i.test(lower) &&
    /\b(result|results|outcome|score|scores|won|win|beat|lost|settled|ft|full[-\s]*time|slip|slips)\b/i.test(lower)
  ) {
    return true;
  }
  return false;
}

function detectExplicitLiveRequest(message) {
  return /\b(live\s+(?:games|matches|scores?|action|tracker|fixtures?|now)|scores?\s+right\s+now|games?\s+right\s+now|who(?:'s|\s+is)\s+playing\s+(?:right\s+now|currently|live)|what(?:'s|\s+is)\s+the\s+.*?\bscore\b|current\s+score|halftime\s+score|half[-\s]*time\s+score|how(?:'s|\s+is)\s+.*?\bdoing\s+(?:right\s+now|live)|where\s+(?:can\s+i|to)\s+watch|watch\s+links?|official\s+(?:stream|broadcaster)|score\s+(?:ni|ili)\s+(?:bwanji|shani)|(?:ma|ama)\s*score\s+(?:ya|za)?\s*(?:lero|lelo|live)?|ball\s+ili\s+(?:bwanji|shani)|kuli\s+live)\b/i.test(
    message,
  );
}

function detectStrongCasualChat(message, mergedHistory) {
  const lower = message.toLowerCase().trim();
  const wordCount = lower.split(/\s+/).filter(Boolean).length;

  // Pure greetings, small talk, thanks, banter (English, Zambian English, Nyanja, Bemba)
  if (
    /^(?:hi|hello|hey|yo|hiya|sup|howdy|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|how(?:'s|\s+is)\s+it\s+going|what(?:'s|\s+is)\s+up|thanks|thank\s+you|cheers|lol|haha|nice\s+one|who\s+are\s+you|what\s+is\s+your\s+name|muli\s+bwanji|bwanji|muli\s+shani|shani(?:\s+bro)?|mwabuka\s+bwanji|mwaswera\s+bwanji|mwashibukeni|mwabombeni|tili\s+bwino|bwino(?:\s+sana)?|zikomo(?:\s+kwambiri)?|natotela(?:\s+mukwai)?|moni|boma|sharp(?:\s+bro)?)\b/i.test(
      lower,
    ) &&
    wordCount <= 10 &&
    !/\b(vs|predict|odds|slip|score|scores|live|match|matches|game|games|nifuna|ndefwaya)\b/i.test(lower)
  ) {
    return true;
  }

  // Football definitions / trivia / GOAT debates / jokes / general topics without match/betting ask
  if (
    /\b(explain\s+(?:what|how)|what\s+(?:does|is)\s+(?:xg|expected\s+goals|gegenpressing|tiki[-\s]*taka|false\s*nine|offside|var)|greatest\s+(?:player|midfielder|striker|defender|goalkeeper|manager|coach|team)|who\s+is\s+the\s+(?:goat|best\s+(?:midfielder|player|manager))|tell\s+me\s+a\s+joke|recommend\s+(?:a\s+)?(?:song|movie|music|book|album)|tiuzeni\s+za\s+(?:ball|umupila|football|chipolopolo|xg))\b/i.test(
      lower,
    ) &&
    !/\b(tonight|today|tomorrow|odds|predict|bet|slip|score|live|lero|lelo|vs)\b/i.test(lower)
  ) {
    return true;
  }

  // Short contextual follow-ups when previous turn was casual chat
  const lastModelMsg = [...mergedHistory].reverse().find((m) => m.role === 'model');
  const isFollowUpPhrase =
    wordCount <= 9 &&
    /^(?:why|why\s+do\s+you\s+think\s+so|tell\s+me\s+more|what\s+else|really|elaborate|how\s+come|agree|disagree|and\s+what\s+about|fair\s+enough|haha\s+true|chabwino|efyo|zoona|ndithu)\b/i.test(
      lower,
    );
  if (isFollowUpPhrase && (!lastModelMsg || lastModelMsg.intent === CHAT_INTENTS.CASUAL_CHAT)) {
    return true;
  }

  return false;
}

async function resolveTeamFixtureSignal(message) {
  const terms = extractTeamQueryTerms(message);
  if (terms.length === 0) return null;

  // 1. Check currently live or recently finished matches first
  try {
    const liveMatches = getLiveMatches({ includeRecentFinished: false });
    const liveHit = liveMatches.find(
      (m) => teamMatchesAnyTerm(m.homeTeam, terms) || teamMatchesAnyTerm(m.awayTeam, terms),
    );
    if (liveHit) {
      return {
        isLive: true,
        homeTeam: liveHit.homeTeam,
        awayTeam: liveHit.awayTeam,
        competition: liveHit.competition || 'Global Football',
        kickoff: `LIVE ${liveHit.elapsedMinute ?? liveHit.status}'`,
        liveMatch: liveHit,
      };
    }
  } catch {
    // Non-fatal
  }

  // 2. Check upcoming fixtures stored in SQLite memory
  try {
    const upcomingArchived = getScheduledUpcomingFromMemory({ limit: 40 });
    const archiveHit = upcomingArchived.find(
      (m) => teamMatchesAnyTerm(m.home_team, terms) || teamMatchesAnyTerm(m.away_team, terms),
    );
    if (archiveHit) {
      return {
        isLive: false,
        homeTeam: archiveHit.home_team,
        awayTeam: archiveHit.away_team,
        competition: archiveHit.competition || 'Global Football',
        kickoff: archiveHit.date || 'Upcoming',
        liveMatch: null,
      };
    }
  } catch {
    // Non-fatal
  }

  // 3. Only if time/fixture context exists ("tonight", "today", "tomorrow", "lero", "lelo"), check cached scoreboard quickly
  const hasScheduleCue = /\b(tonight|today|tomorrow|weekend|fixture|playing|game|match|lero|lelo|usiku)\b/i.test(
    message,
  );
  if (hasScheduleCue) {
    try {
      const feedRes = await Promise.race([
        getFixturesAndLiveScores({ bypassCache: false }),
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      const matches = Array.isArray(feedRes?.fixtures)
        ? feedRes.fixtures
        : Array.isArray(feedRes?.matches)
          ? feedRes.matches
          : [];
      const fixHit = matches.find(
        (m) => teamMatchesAnyTerm(m.homeTeam, terms) || teamMatchesAnyTerm(m.awayTeam, terms),
      );
      if (fixHit) {
        return {
          isLive: Boolean(
            String(fixHit.status || '').toUpperCase() === 'LIVE' ||
              String(fixHit.status || '').toUpperCase() === 'IN_PLAY',
          ),
          homeTeam: fixHit.homeTeam,
          awayTeam: fixHit.awayTeam,
          competition: fixHit.competition || 'Global Football',
          kickoff: fixHit.utcDate || fixHit.status || 'Upcoming',
          liveMatch: null,
        };
      }
    } catch {
      // Non-fatal
    }
  }

  return null;
}

async function classifyWithLightweightLlm(message, recentHistory = []) {
  if (!process.env.GEMINI_API_KEY?.trim()) return null;

  try {
    const ai = getIntentGenAIClient();
    const recentSlice = recentHistory
      .slice(-6)
      .map((m) => `${m.role === 'model' ? 'Assistant' : 'User'}: ${String(m.text || '').slice(0, 220)}`)
      .join('\n');

    const prompt = [
      recentSlice ? `Recent conversation:\n${recentSlice}\n` : '',
      `Latest user message (may be English, Zambian English, Nyanja, Bemba, or mixed): "${message}"`,
      '',
      'Classify the user message into exactly one intent:',
      '- CASUAL_CHAT: greetings, small talk, jokes, general life/tech/music/football culture banter, opinions, or conceptual football questions (e.g., "Muli bwanji", "Muli shani", "Tiuzeni za ball", "Explain xG") with NO match odds/prediction/bet slip/live score request.',
      '- MATCH_PREDICTION: asking for match analysis, winner, outcome probabilities, betting markets, or team form verdict for an upcoming match/fixture.',
      '- BET_SLIP: asking to generate new multi-game accumulators, sure games, or 5-game/10-game bet slips (e.g., "Nifuna ma game 5 ya sure lero", "Ndefwaya slip ya ma game 10").',
      '- LIVE_STATUS: asking for live scores right now, in-play match stats, who is playing now, or broadcast/stream links (e.g., "Score ni bwanji?").',
      '- FINAL_RESULT: asking for the final/full-time score of a finished match, yesterday results, or whether a predicted slip/pick won or settled (e.g., "What was the final score of Arsenal vs Chelsea?", "Did my slip win?", "Ma result ya ma game ya dzulo").',
    ].join('\n');

    const response = await Promise.race([
      ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: {
                type: Type.STRING,
                description: 'One of CASUAL_CHAT, MATCH_PREDICTION, BET_SLIP, LIVE_STATUS, FINAL_RESULT',
              },
              confidence: {
                type: Type.NUMBER,
                description: 'Confidence score between 0 and 1',
              },
            },
            required: ['intent', 'confidence'],
          },
        },
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Intent LLM timeout')), 3500)),
    ]);

    const parsed = JSON.parse((response.text || '{}').trim());
    let candidate = String(parsed.intent || '').trim().toUpperCase();
    if (candidate === 'MATCH_RESULT') candidate = CHAT_INTENTS.FINAL_RESULT;
    if (VALID_INTENTS.has(candidate)) {
      return {
        intent: candidate,
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
        source: 'llm',
      };
    }
  } catch (err) {
    logger.warn(
      'Lightweight LLM intent check skipped, using heuristic',
      err instanceof Error ? err.message : String(err),
    );
  }
  return null;
}

export function resolveSessionId(rawSessionId) {
  const cleaned = String(rawSessionId || '').trim().slice(0, 100);
  if (cleaned) return cleaned;
  return 'default-session';
}

export function loadMergedConversationHistory({ sessionId, requestHistory = [], limit = 15 }) {
  const sid = resolveSessionId(sessionId);
  const stored = getChatSessionHistory(sid, limit);
  if (stored.length > 0) {
    return stored;
  }
  if (!Array.isArray(requestHistory)) return [];
  return requestHistory
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'model' || m.role === 'assistant') &&
        typeof m.text === 'string' &&
        m.text.trim().length > 0,
    )
    .slice(-limit)
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : m.role,
      text: m.text.trim(),
      intent: m.intent || CHAT_INTENTS.CASUAL_CHAT,
    }));
}

export async function classifyChatIntent({ message, sessionId, history = [], options = {} }) {
  const cleanMsg = normalizeText(message);
  const langInfo = detectZambianLanguage(cleanMsg);
  const mergedHistory = loadMergedConversationHistory({
    sessionId,
    requestHistory: history,
    limit: 15,
  });

  // 0. Explicit single-match button/form lookup always targets MATCH_PREDICTION
  if (
    typeof options.homeTeam === 'string' &&
    options.homeTeam.trim() &&
    typeof options.awayTeam === 'string' &&
    options.awayTeam.trim()
  ) {
    return {
      intent: CHAT_INTENTS.MATCH_PREDICTION,
      confidence: 1,
      reason: 'explicit_fixture_options',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: {
        homeTeam: options.homeTeam.trim(),
        awayTeam: options.awayTeam.trim(),
        competition: typeof options.competition === 'string' ? options.competition.trim() : '',
        isLive: false,
      },
      blendConversationalOpener: false,
    };
  }

  // 1. Finished match score / settled slip result check (check before BET_SLIP / MATCH_PREDICTION / LIVE_STATUS)
  if (detectExplicitMatchResultRequest(cleanMsg)) {
    return {
      intent: CHAT_INTENTS.MATCH_RESULT,
      confidence: 0.96,
      reason: 'match_result_keywords',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 2. Multi-game slip / accumulator intent
  if (detectExplicitSlipRequest(cleanMsg)) {
    return {
      intent: CHAT_INTENTS.BET_SLIP,
      confidence: 0.96,
      reason: 'slip_keywords',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 3. Explicit catalog/meta or analytical/memory Q&A ("why did you block...", "what's my Serie A win rate?", "remember I prefer...")
  if (detectCatalogMetaQuestion(cleanMsg) || detectAnalyticalOrMemoryQuestion(cleanMsg)) {
    return {
      intent: CHAT_INTENTS.CASUAL_CHAT,
      confidence: 0.96,
      reason: 'analytical_or_memory_qa',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 4. Explicit live scores / watch link check (when not asking for betting prediction or specific catalog market)
  const hasExplicitPredictWords =
    /\b(predict|odds|over\s*\d\.\d|under\s*\d\.\d|\bbtts\b|double\s*chance|best\s*pick|easiest\s*outcome|who\s+will\s+win)\b/i.test(
      cleanMsg,
    ) || findMarketsInQuery(cleanMsg, 1).length > 0;
  if (detectExplicitLiveRequest(cleanMsg) && !hasExplicitPredictWords) {
    return {
      intent: CHAT_INTENTS.LIVE_STATUS,
      confidence: 0.94,
      reason: 'live_status_keywords',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 4. Explicit prediction / matchup intent
  if (detectExplicitPredictionRequest(cleanMsg)) {
    return {
      intent: CHAT_INTENTS.MATCH_PREDICTION,
      confidence: 0.95,
      reason: 'prediction_keywords',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 4. High-confidence casual / general banter / concept explanation
  if (detectStrongCasualChat(cleanMsg, mergedHistory)) {
    return {
      intent: CHAT_INTENTS.CASUAL_CHAT,
      confidence: 0.95,
      reason: 'casual_heuristics',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: null,
      blendConversationalOpener: false,
    };
  }

  // 5. Ambiguous team/fixture mention (e.g., "What do you think about Arsenal tonight?")
  const fixtureSignal = await resolveTeamFixtureSignal(cleanMsg);
  if (fixtureSignal) {
    const asksLiveScoreOnly = /\b(score|winning|losing|minute|halftime|doing\s+right\s+now|bwanji|shani)\b/i.test(
      cleanMsg,
    );
    if (fixtureSignal.isLive && asksLiveScoreOnly) {
      return {
        intent: CHAT_INTENTS.LIVE_STATUS,
        confidence: 0.9,
        reason: 'live_team_signal',
        language: langInfo.language,
        languageInfo: langInfo,
        history: mergedHistory,
        ambiguousFixture: fixtureSignal,
        blendConversationalOpener: true,
      };
    }

    const hasTimingOrFormAsk = /\b(tonight|today|tomorrow|weekend|match|game|fixture|chances|think\s+about|feel\s+about|win|beat|against|lero|lelo)\b/i.test(
      cleanMsg,
    );
    if (hasTimingOrFormAsk) {
      return {
        intent: CHAT_INTENTS.MATCH_PREDICTION,
        confidence: 0.88,
        reason: 'ambiguous_team_fixture_resolved',
        language: langInfo.language,
        languageInfo: langInfo,
        history: mergedHistory,
        ambiguousFixture: fixtureSignal,
        blendConversationalOpener: true,
      };
    }
  }

  // 6. Lightweight LLM intent classification check for remaining nuanced inputs
  const llmDecision = await classifyWithLightweightLlm(cleanMsg, mergedHistory);
  if (llmDecision) {
    return {
      intent: llmDecision.intent,
      confidence: llmDecision.confidence,
      reason: 'llm_classifier',
      language: langInfo.language,
      languageInfo: langInfo,
      history: mergedHistory,
      ambiguousFixture: fixtureSignal,
      blendConversationalOpener: llmDecision.intent === CHAT_INTENTS.MATCH_PREDICTION,
    };
  }

  // 7. Default fallback: friendly CASUAL_CHAT so general messages are never met with "Insufficient match data"
  return {
    intent: CHAT_INTENTS.CASUAL_CHAT,
    confidence: 0.72,
    reason: 'default_casual_fallback',
    language: langInfo.language,
    languageInfo: langInfo,
    history: mergedHistory,
    ambiguousFixture: null,
    blendConversationalOpener: false,
  };
}

function buildConversationalSqliteContext({ message, sessionId, activeFixtures = [] }) {
  const recalledMemories = searchAgentMemoriesForContext({
    query: message,
    fixtures: activeFixtures,
    limit: 8,
  });

  const sections = [];

  if (recalledMemories.length > 0) {
    sections.push(
      `Saved Long-Term Memories Recalled (${recalledMemories.length}):\n` +
        recalledMemories
          .map(
            (m) =>
              `- [${m.memory_type}${m.is_pinned ? ' · PINNED' : ''}] (${m.subject_key}): ${m.content}`,
          )
          .join('\n'),
    );
  }

  try {
    const acc = getVerifiedArchiveAccuracy();
    if (acc?.ok && acc.totals) {
      const t = acc.totals;
      const topCats = (acc.byCategory || [])
        .filter((c) => c.settledDecisive > 0)
        .slice(0, 5)
        .map((c) => `${c.category}: ${c.won}W-${c.lost}L (${c.accuracyPct ?? 0}%)`)
        .join(' | ');
      sections.push(
        `Verified Archive Win-Rate (SQLite verified_prediction_archive): ${t.won} WON, ${t.lost} LOST, ${t.void} VOID, ${t.pending} PENDING, ${t.unsupportedAuto} UNSUPPORTED_AUTO (Overall accuracy: ${t.accuracyPct !== null ? `${t.accuracyPct}%` : 'n/a'}).` +
          (topCats ? `\nCategory Breakdown: ${topCats}` : ''),
      );

      const db = getDb();
      if (db) {
        const recentSettled = db
          .prepare(
            `SELECT home_team, away_team, competition, selected_market, single_outcome,
                    settlement_status, actual_ft_score, settlement_note
             FROM verified_prediction_archive
             ORDER BY id DESC
             LIMIT 6`,
          )
          .all();
        if (recentSettled.length > 0) {
          sections.push(
            `Recent Archived Predictions:\n` +
              recentSettled
                .map(
                  (r) =>
                    `- ${r.home_team} vs ${r.away_team} (${r.competition || 'League'}): ${r.selected_market} -> ${r.single_outcome} [${r.settlement_status}${r.actual_ft_score ? ` · FT ${r.actual_ft_score}` : ''}]${r.settlement_note ? ` (${r.settlement_note})` : ''}`,
                )
                .join('\n'),
          );
        }
      }
    }
  } catch {
    // Non-fatal archive accuracy read
  }

  try {
    const cov = getLeagueHistoryCoverage();
    const activeLeagues = (cov?.leagues || []).filter((l) => l.totalMatches > 0);
    if (activeLeagues.length > 0) {
      sections.push(
        `Historical SQLite League Coverage (${cov.totals.totalMatches} matches total):\n` +
          activeLeagues
            .slice(0, 8)
            .map(
              (l) =>
                `- ${l.leagueName}: ${l.totalMatches} matches (goals ${l.goalsReady}, corners ${l.cornersNonNull}, shots ${l.shotsNonNull}, bookings ${l.cardsNonNull}${l.bookingsUnlocked ? ' [bookings unlocked]' : ''})`,
            )
            .join('\n'),
      );
    }
  } catch {
    // Non-fatal coverage read
  }

  // Team-level recent SQLite stats if user asks about specific clubs or has active screenshot fixtures
  const candidateTeams = [];
  if (Array.isArray(activeFixtures)) {
    for (const fx of activeFixtures.slice(0, 4)) {
      if (fx?.homeTeam) candidateTeams.push(String(fx.homeTeam));
      if (fx?.awayTeam) candidateTeams.push(String(fx.awayTeam));
    }
  }
  const msgWords = extractTeamQueryTerms(message);
  for (const term of msgWords.slice(0, 4)) {
    const resolved = resolveCanonicalTeamName(term, null);
    if (resolved?.canonical && (resolved.matchedByAlias || resolved.canonical.toLowerCase() === term.toLowerCase())) {
      candidateTeams.push(resolved.canonical);
    }
  }
  const uniqueTeams = Array.from(new Set(candidateTeams.filter(Boolean))).slice(0, 4);
  if (uniqueTeams.length > 0) {
    const teamLines = [];
    for (const tName of uniqueTeams) {
      try {
        const recent = getTeamHistoricalMatches(tName, 5);
        if (recent.length > 0) {
          const cornerVals = recent
            .map((m) => (Number.isInteger(m.corners_home) && Number.isInteger(m.corners_away) ? m.corners_home + m.corners_away : null))
            .filter((v) => v !== null);
          const cardVals = recent
            .map((m) => (Number.isInteger(m.cards_home) && Number.isInteger(m.cards_away) ? m.cards_home + m.cards_away : null))
            .filter((v) => v !== null);
          const avgCorners =
            cornerVals.length > 0
              ? (cornerVals.reduce((a, b) => a + b, 0) / cornerVals.length).toFixed(1)
              : 'n/a';
          const avgCards =
            cardVals.length > 0
              ? (cardVals.reduce((a, b) => a + b, 0) / cardVals.length).toFixed(1)
              : 'n/a';
          const scoresStr = recent
            .slice(0, 5)
            .map((m) => `${m.home_team} ${m.home_score}-${m.away_score} ${m.away_team} (${m.date})`)
            .join('; ');
          teamLines.push(
            `- ${tName} last ${recent.length} SQLite matches (avg match corners: ${avgCorners}, avg match cards: ${avgCards}): ${scoresStr}`,
          );
        }
      } catch {
        // Ignore single team lookup error
      }
    }
    if (teamLines.length > 0) {
      sections.push(`Recent SQLite Team Logs:\n${teamLines.join('\n')}`);
    }
  }

  try {
    const cooldowns = listProviderCooldowns();
    if (Array.isArray(cooldowns) && cooldowns.length > 0) {
      sections.push(
        `Active API Cooldowns:\n` +
          cooldowns
            .map((c) => `- ${c.provider}: HTTP ${c.http_status || '?'} (${c.reason || 'cooling down'})`)
            .join('\n'),
      );
    }
  } catch {
    // ignore
  }

  if (Array.isArray(activeFixtures) && activeFixtures.length > 0) {
    sections.push(
      `Active Screenshot / Context Fixtures:\n` +
        activeFixtures
          .slice(0, 6)
          .map(
            (fx) =>
              `- ${fx.homeTeam} vs ${fx.awayTeam} (${fx.competition || 'League'} · ${fx.kickoffCat || fx.matchDateCat || 'CAT'}${fx.predictable ? ' · PREDICTABLE' : ' · BLOCKED/UNVERIFIED'})`,
          )
          .join('\n'),
    );
  }

  const storedTurns = getRecentConversationTurns(sessionId, 10);
  if (storedTurns.length > 0) {
    sections.push(
      `Persisted SQLite Session Turns (${storedTurns.length} recent):\n` +
        storedTurns
          .slice(-6)
          .map((t) => `${t.role === 'assistant' ? 'Apex 90' : 'User'}: ${String(t.content || '').slice(0, 220)}`)
          .join('\n'),
    );
  }

  return {
    recalledMemories,
    contextBlock: sections.join('\n\n'),
  };
}

/**
 * @param {{ message: string, sessionId?: string, history?: Array<Record<string, unknown>>, activeFixtures?: Array<Record<string, unknown>> }} params
 */
export async function runCasualChatBrain({ message, sessionId, history = [], activeFixtures = [] }) {
  const sid = resolveSessionId(sessionId);
  const langInfo = detectZambianLanguage(message);
  const lusakaNow = getLusakaNowContext();

  // Extract any explicit user preferences/lessons into agent_memories
  const newlyStoredMemories = extractAndStoreUserPreferences({
    message,
    sessionId: sid,
    activeFixtures,
  });

  const { recalledMemories, contextBlock } = buildConversationalSqliteContext({
    message,
    sessionId: sid,
    activeFixtures,
  });

  const priorHistory =
    Array.isArray(history) && history.length > 0
      ? history
      : loadMergedConversationHistory({ sessionId: sid, limit: 15 });

  const historyTranscript = priorHistory
    .slice(-12)
    .filter((m) => m && typeof m.text === 'string' && m.text.trim())
    .map((m) => `${m.role === 'model' || m.role === 'assistant' ? 'Apex 90' : 'User'}: ${m.text.trim()}`)
    .join('\n');

  const userPrompt = [
    historyTranscript ? `Conversation so far:\n${historyTranscript}` : '',
    `Latest user message: ${normalizeText(message)}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const ai = getIntentGenAIClient();
  const modelsToTry = [
    { model: 'gemini-4-hydrogen', thinking: true, timeoutMs: 9000 },
    { model: 'gemini-3.5-flash-lite', thinking: false, timeoutMs: 9500 },
  ];

  let interaction = null;
  let lastError = null;
  let usedModel = 'gemini-4-hydrogen';

  const langDirective = `Detected user language preference: ${langInfo.label} (${langInfo.language}). Reply naturally in that exact language/style while keeping standard football market terms clear.`;
  const fullSystemInstruction = [
    CONVERSATIONAL_SYSTEM_PROMPT,
    lusakaNow.promptLine,
    langDirective,
    'TRUTH-FIRST RULE FOR Q&A: Never invent win-rates, match scores, or stats not present in the SQLite/Context snapshot below. If a metric or granular feed sample is missing (< 6 matches), state clearly why it was blocked (sample count or missing feed).',
    contextBlock ? `LIVE APEX 90 SQLITE & MEMORY CONTEXT:\n${contextBlock}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  for (let i = 0; i < modelsToTry.length; i += 1) {
    const attempt = modelsToTry[i];
    usedModel = attempt.model;
    try {
      const generationConfig = attempt.thinking ? { thinking_level: 'low' } : undefined;
      interaction = await Promise.race([
        ai.interactions.create({
          model: attempt.model,
          system_instruction: fullSystemInstruction,
          input: userPrompt,
          ...(generationConfig ? { generation_config: generationConfig } : {}),
          store: false,
        }),
        new Promise((_, reject) =>
          setTimeout(() => {
            const err = new Error(`Model ${attempt.model} timed out after ${attempt.timeoutMs}ms`);
            err.status = 503;
            reject(err);
          }, attempt.timeoutMs),
        ),
      ]);
      if ((interaction?.output_text || '').trim()) {
        break;
      }
    } catch (err) {
      lastError = err;
      const status = err && typeof err === 'object' ? Number(err.status || err.code) : 0;
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      const retryable =
        status === 503 ||
        status === 429 ||
        status === 404 ||
        msg.includes('overloaded') ||
        msg.includes('unavailable') ||
        msg.includes('high demand') ||
        msg.includes('timed out');
      if (!retryable || i === modelsToTry.length - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }

  const replyText = (interaction?.output_text || '').trim();
  if (!replyText) {
    if (lastError) throw lastError;
    throw new Error('Conversational model returned an empty reply.');
  }

  appendChatSessionTurns(sid, [
    { role: 'user', text: message, intent: CHAT_INTENTS.CASUAL_CHAT },
    { role: 'model', text: replyText, intent: CHAT_INTENTS.CASUAL_CHAT },
  ]);
  try {
    appendConversationTurn({ sessionId: sid, role: 'user', content: message, referencedFixtures: activeFixtures });
    appendConversationTurn({ sessionId: sid, role: 'assistant', content: replyText, referencedFixtures: activeFixtures });
  } catch {
    // Non-fatal SQLite turn log
  }

  logger.chat('CASUAL_QA_DONE', `sid=${sid} memories=${recalledMemories.length} new=${newlyStoredMemories.length}`, {
    model: usedModel,
  });

  const memoriesUsed = recalledMemories.map((m) => ({
    id: m.id,
    memory_type: m.memory_type,
    subject_key: m.subject_key,
    content: m.content,
    is_pinned: m.is_pinned,
  }));

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    intent: CHAT_INTENTS.CASUAL_CHAT,
    language: langInfo.language,
    timezone: TIMEZONE,
    currency: ZAMBIA_CURRENCY,
    sessionId: sid,
    reply: replyText,
    text: replyText,
    memoriesUsed,
    memoriesUsedCount: memoriesUsed.length,
    newlyStoredMemories,
    data: null,
    sources: [],
    betSlip: null,
    matchContext: null,
    calibratedBrain: null,
    liveMatch: null,
    predictionCard: null,
    predictionJson: null,
    evidenceGate: null,
    historicalRecall: null,
    toolTrace: [],
    meta: {
      didSearch: false,
      mode: 'casual',
      intent: CHAT_INTENTS.CASUAL_CHAT,
      language: langInfo.language,
      timezone: TIMEZONE,
      provider: `apex90-conversational-brain (${usedModel})`,
      cached: false,
      searchLatencyMs: 0,
      llmContext: contextBlock ? 'sqlite+memory' : null,
      searchError: null,
    },
  };
}

export async function runLiveStatusResponder({ message, sessionId }) {
  const sid = resolveSessionId(sessionId);
  const startedAt = Date.now();
  const langInfo = detectZambianLanguage(message);
  const lang = langInfo.language;
  const nowCat = formatZambiaTimeCAT(new Date());

  let allLive = getLiveMatches({ includeRecentFinished: true });
  if (allLive.length === 0) {
    try {
      await Promise.race([
        runLiveTrackerTick({ force: false }),
        new Promise((resolve) => setTimeout(resolve, 3500)),
      ]);
      allLive = getLiveMatches({ includeRecentFinished: true });
    } catch {
      // Non-fatal
    }
  }

  const terms = extractTeamQueryTerms(message);
  const specificMatch =
    findLiveMatchContext({ query: message }) ||
    (terms.length > 0
      ? allLive.find(
          (m) =>
            teamMatchesAnyTerm(m.homeTeam, terms) ||
            teamMatchesAnyTerm(m.awayTeam, terms) ||
            teamMatchesAnyTerm(m.competition, terms),
        )
      : null);

  let replyText = '';
  const sources = [];

  if (specificMatch) {
    const scoreStr = `${specificMatch.score?.home ?? 0}-${specificMatch.score?.away ?? 0}`;
    const minStr =
      specificMatch.elapsedMinute !== null && specificMatch.elapsedMinute !== undefined
        ? `${specificMatch.elapsedMinute}'`
        : specificMatch.status;
    const stateDesc = specificMatch.isLive ? `**LIVE (${minStr})**` : `**${specificMatch.status}**`;
    const updatedCat = specificMatch.lastUpdated ? formatZambiaTimeCAT(specificMatch.lastUpdated) : nowCat;

    const statBits = [];
    const s = specificMatch.stats || {};
    if (s.possession?.home !== null && s.possession?.away !== null) {
      statBits.push(`Possession **${s.possession.home}% – ${s.possession.away}%**`);
    }
    if (s.shotsOnTarget?.home !== null && s.shotsOnTarget?.away !== null) {
      statBits.push(`Shots on Target **${s.shotsOnTarget.home} – ${s.shotsOnTarget.away}**`);
    }
    if (s.corners?.home !== null && s.corners?.away !== null) {
      statBits.push(`Corners **${s.corners.home} – ${s.corners.away}**`);
    }
    if (s.xg?.home !== null && s.xg?.away !== null) {
      statBits.push(`xG **${s.xg.home} – ${s.xg.away}**`);
    }

    const headline =
      lang === 'ny'
        ? `Pakali pano (za **${updatedCat}**): **${specificMatch.homeTeam} ${scoreStr} ${specificMatch.awayTeam}** (${specificMatch.competition} · ${stateDesc}).`
        : lang === 'bem'
          ? `Pali ino nshita (**${updatedCat}**): **${specificMatch.homeTeam} ${scoreStr} ${specificMatch.awayTeam}** (${specificMatch.competition} · ${stateDesc}).`
          : `Right now (**${updatedCat}**): **${specificMatch.homeTeam} ${scoreStr} ${specificMatch.awayTeam}** (${specificMatch.competition} · ${stateDesc}).`;

    const lines = [headline];
    if (specificMatch.score?.halftime) {
      lines.push(`Half-time: **${specificMatch.score.halftime}**.`);
    }
    if (statBits.length > 0) {
      lines.push(`- **Live Stats:** ${statBits.join(' · ')}`);
    }
    if (specificMatch.momentum) {
      lines.push(
        `- **Momentum:** ${specificMatch.homeTeam} ${specificMatch.momentum.homePressurePct}% vs ${specificMatch.awayTeam} ${specificMatch.momentum.awayPressurePct}% (${specificMatch.momentum.dominantSide} edge).`,
      );
    }
    if (Array.isArray(specificMatch.streams) && specificMatch.streams.length > 0) {
      const watchList = specificMatch.streams
        .slice(0, 2)
        .map((st) => `[${st.label}](${st.url})`)
        .join(' · ');
      lines.push(`- **Watch / DStv Zambia & Broadcast:** ${watchList}`);
      specificMatch.streams.slice(0, 3).forEach((st) => {
        if (st.url) {
          sources.push({
            title: st.label || 'Official Broadcast',
            url: st.url,
            snippet: st.note || `${specificMatch.homeTeam} vs ${specificMatch.awayTeam} broadcast guide`,
            favicon: '',
            provider: 'apex90-stream-resolver',
          });
        }
      });
    }
    replyText = lines.join('\n\n');
  } else if (terms.length > 0) {
    const upcoming = getScheduledUpcomingFromMemory({ limit: 40 }).find(
      (m) => teamMatchesAnyTerm(m.home_team, terms) || teamMatchesAnyTerm(m.away_team, terms),
    );
    if (upcoming) {
      const kickoffDisplay = formatZambiaDateTimeCAT(upcoming.date);
      replyText =
        lang === 'ny'
          ? `Sikuti azisewera live pakali pano — game yotsatira ili pa **${upcoming.home_team} vs ${upcoming.away_team}** (${upcoming.competition} · ${kickoffDisplay}). Mufuna tikuunikireni ma odds ndi prediction?`
          : lang === 'bem'
            ? `Tabaleyanga live pali ino nshita — umupila wakonkapo ni **${upcoming.home_team} vs ${upcoming.away_team}** (${upcoming.competition} · ${kickoffDisplay}). Mulefwaya tupeke ama odds ne prediction?`
            : `They're not playing live at the moment — the next scheduled fixture on the slate is **${upcoming.home_team} vs ${upcoming.away_team}** (${upcoming.competition} · ${kickoffDisplay}). Want me to run a full pre-match breakdown for it?`;
    } else {
      const liveNow = allLive.filter((m) => m.isLive);
      const liveList = liveNow
        .slice(0, 5)
        .map((m) => `**${m.homeTeam} ${m.score?.home ?? 0}-${m.score?.away ?? 0} ${m.awayTeam}** (${m.elapsedMinute ?? m.status}')`)
        .join(', ');
      if (liveNow.length > 0) {
        replyText =
          lang === 'ny'
            ? `Sindikuona team imeneyo ikusewera pakali pano (${nowCat}). Ma game omwe ali **LIVE** pano ndi: ${liveList}.`
            : lang === 'bem'
              ? `Nshilemona iyo team ileyanga pali ino nshita (${nowCat}). Ama game ayali **LIVE** pali nomba ni aya: ${liveList}.`
              : `I don't see that team in play right now (${nowCat}). Currently live on the tracker: ${liveList}.`;
      } else {
        replyText =
          lang === 'ny'
            ? `Sindikuona team imeneyo ikusewera pakali pano (${nowCat}), ndipo kulibe ma game a live pa board pompano. Mungathe kuona **Live Tracker** kapena kundiuza game yoti tionerere.`
            : lang === 'bem'
              ? `Nshilemona iyo team ileyanga pali ino nshita (${nowCat}), kabili takuli ama game ayali live pali nomba. Kuti mwaceka pa **Live Tracker** nangu munganjipusha umupila uuli onse.`
              : `I don't see that team in play right now (${nowCat}), and there aren't any active live fixtures on the board at this moment. You can check the **Live Tracker** tab anytime or ask me to preview an upcoming game.`;
      }
    }
  } else {
    const liveNow = allLive.filter((m) => m.isLive);
    if (liveNow.length > 0) {
      const rows = liveNow.slice(0, 10).map((m) => {
        const minStr =
          m.elapsedMinute !== null && m.elapsedMinute !== undefined ? `${m.elapsedMinute}'` : m.status;
        const watchBit =
          Array.isArray(m.streams) && m.streams[0]?.url
            ? ` · [Watch](${m.streams[0].url})`
            : '';
        return `- **${m.homeTeam} ${m.score?.home ?? 0}-${m.score?.away ?? 0} ${m.awayTeam}** (${m.competition} · ${minStr})${watchBit}`;
      });
      replyText =
        lang === 'ny'
          ? `Nawa ma score omwe ali **LIVE** pakali pano (${nowCat} · ${liveNow.length} matches):\n\n${rows.join('\n')}`
          : lang === 'bem'
            ? `Aya e ma score ayali **LIVE** pali ino nshita (${nowCat} · ${liveNow.length} matches):\n\n${rows.join('\n')}`
            : `Here's what's **live right now** (${nowCat} · ${liveNow.length} active match${liveNow.length === 1 ? '' : 'es'}):\n\n${rows.join('\n')}`;
    } else if (allLive.length > 0) {
      const rows = allLive.slice(0, 6).map(
        (m) => `- **${m.homeTeam} ${m.score?.home ?? 0}-${m.score?.away ?? 0} ${m.awayTeam}** (${m.competition} · ${m.status})`,
      );
      replyText =
        lang === 'ny'
          ? `Kulibe ma game omwe akusewera pompano (${nowCat}), koma nawa ma full-time results atsopano:\n\n${rows.join('\n')}`
          : lang === 'bem'
            ? `Takuli ama game yaleleya pali ino nshita (${nowCat}), lelo aya e ma full-time results yapita nomba line:\n\n${rows.join('\n')}`
            : `No fixtures are in play right this second (${nowCat}), though here are the most recent full-time results:\n\n${rows.join('\n')}`;
    } else {
      replyText =
        lang === 'ny'
          ? `Pa bwalo pali bata pakali pano (${nowCat}) — kulibe ma match omwe ali live. Mungandiuze match iliyonse kapena ndikupangireni slip ya ma game 5 / 10.`
          : lang === 'bem'
            ? `Pa cibansa pali tondolo pali ino nshita (${nowCat}) — takuli ama match ayali live. Munganjipusha umupila uuli onse nangu ndemupangila slip ya ma game 5 / 10.`
            : `The pitch is quiet right now (${nowCat}) — no matches are currently in play on the live feed. Ask me to preview any upcoming matchup or generate a 5-game / 10-game slip whenever you're ready.`;
    }
  }

  appendChatSessionTurns(sid, [
    { role: 'user', text: message, intent: CHAT_INTENTS.LIVE_STATUS },
    { role: 'model', text: replyText, intent: CHAT_INTENTS.LIVE_STATUS },
  ]);

  const dataPayload = specificMatch || allLive.slice(0, 10);

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    intent: CHAT_INTENTS.LIVE_STATUS,
    language: lang,
    timezone: TIMEZONE,
    currency: ZAMBIA_CURRENCY,
    sessionId: sid,
    reply: replyText,
    text: replyText,
    data: dataPayload,
    sources,
    betSlip: null,
    matchContext: null,
    calibratedBrain: null,
    liveMatch: specificMatch || null,
    liveMatches: allLive.slice(0, 12),
    predictionCard: null,
    predictionJson: null,
    evidenceGate: null,
    historicalRecall: null,
    toolTrace: [
      {
        tool: 'live_tracker_status',
        args: { query: message },
        ok: true,
        provider: 'apex90-live-tracker',
        cached: true,
        latencyMs: Date.now() - startedAt,
        sourceCount: sources.length,
        footballEnriched: true,
        deepSearchUsed: false,
        attempts: [],
        llmContext: replyText,
      },
    ],
    meta: {
      didSearch: false,
      mode: 'football',
      intent: CHAT_INTENTS.LIVE_STATUS,
      language: lang,
      timezone: TIMEZONE,
      provider: 'apex90-live-tracker',
      cached: true,
      searchLatencyMs: Date.now() - startedAt,
      llmContext: replyText,
      searchError: null,
    },
  };
}

function parseTeamsFromResultQuery(message = '') {
  const cleaned = String(message || '')
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { homeTeam: '', awayTeam: '', singleTeam: '' };

  const stripEdges = (str, isLeft) => {
    let s = String(str || '').trim();
    if (isLeft) {
      s = s.replace(
        /^(?:what\s+was\s+the\s+(?:final\s+|full[-\s]*time\s+|ft\s+)?(?:score|outcome|result)\s+(?:of|for|in)?|what\s+happened\s+(?:in|between)|final\s+(?:score|outcome|result)\s+(?:of|for)?|full[-\s]*time\s+(?:score|outcome|result)\s+(?:of|for)?|outcome\s+(?:of|for)|result\s+(?:of|for)|who\s+won\s+(?:between|in)?|did|score\s+(?:ya|za)\s*|ma\s+result\s+(?:ya|za)\s*)\s+/i,
        '',
      );
      s = s.replace(/^(?:the\s+)?(?:match|game|fixture)\s+(?:between\s+)?/i, '');
    } else {
      s = s.replace(
        /\s+(?:yesterday|last\s+night|today|tonight|match|game|final\s+score|final\s+outcome|full[-\s]*time|score|outcome|result|dzulo|mailo|lero|lelo|20\d{2}-\d{2}-\d{2})$/i,
        '',
      );
    }
    return s.trim();
  };

  const vsMatch = cleaned.match(/^(.{2,75}?)\s+(?:vs\.?|versus|v|against)\s+(.{2,65}?)$/i);
  if (vsMatch) {
    return {
      homeTeam: stripEdges(vsMatch[1], true),
      awayTeam: stripEdges(vsMatch[2], false),
      singleTeam: '',
    };
  }

  const beatMatch = cleaned.match(
    /\bdid\s+([A-Za-z0-9'.&\-\s]{2,36}?)\s+(?:beat|defeat|win\s+against|lose\s+to|draw\s+with)\s+([A-Za-z0-9'.&\-\s]{2,36}?)(?:\s+(?:yesterday|last\s+night|dzulo|mailo|today|tonight))?$/i,
  );
  if (beatMatch) {
    return {
      homeTeam: beatMatch[1].trim(),
      awayTeam: beatMatch[2].trim(),
      singleTeam: '',
    };
  }

  // Single-team outcome patterns ("Did Arsenal win?", "How did Man City finish yesterday?", "Kodi Arsenal idawina?")
  const singleDidMatch = cleaned.match(
    /\bdid\s+([A-Za-z0-9'.&\-\s]{2,36}?)\s+(?:win|won|lose|lost|draw|drew)(?:\s+(?:their|the)?\s*(?:match|game|fixture))?(?:\s+(?:yesterday|last\s+night|today|tonight|dzulo|mailo|lero|lelo))?$/i,
  );
  if (singleDidMatch) {
    const teamCandidate = stripEdges(singleDidMatch[1], false);
    if (teamCandidate && !/\b(my|the|our|a)\s+(slip|ticket|bet|acca)\b/i.test(teamCandidate)) {
      return { homeTeam: '', awayTeam: '', singleTeam: teamCandidate };
    }
  }

  const singleHowMatch = cleaned.match(
    /\bhow\s+did\s+([A-Za-z0-9'.&\-\s]{2,36}?)\s+(?:do|play|finish|get\s+on)(?:\s+(?:yesterday|last\s+night|today|tonight|dzulo|mailo|lero|lelo))?$/i,
  );
  if (singleHowMatch) {
    const teamCandidate = stripEdges(singleHowMatch[1], false);
    if (teamCandidate && !/\b(my|the|our|a)\s+(slip|ticket|bet|acca)\b/i.test(teamCandidate)) {
      return { homeTeam: '', awayTeam: '', singleTeam: teamCandidate };
    }
  }

  const singleZambianMatch = cleaned.match(
    /\b(?:kodi|bushe)\s+([A-Za-z0-9'.&\-\s]{2,36}?)\s+(?:idawina|yawina|acimfya|wina)(?:\s+(?:dzulo|mailo|lero|lelo))?$/i,
  );
  if (singleZambianMatch) {
    return { homeTeam: '', awayTeam: '', singleTeam: stripEdges(singleZambianMatch[1], false) };
  }

  return { homeTeam: '', awayTeam: '', singleTeam: '' };
}

function resolveResultQueryDate(message = '') {
  const today = formatZambiaDate();
  const explicitIso = String(message || '').match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1];
  if (explicitIso) return explicitIso;
  if (/\b(yesterday|last\s+night|dzulo|mailo)\b/i.test(message)) {
    return addZambiaDays(today, -1);
  }
  return today;
}

export async function runMatchResultResponder({ message, sessionId }) {
  const sid = resolveSessionId(sessionId);
  const startedAt = Date.now();
  const lang = detectZambianLanguage(message).language;
  const hasExplicitDateHint =
    /\b(yesterday|last\s+night|today|tonight|dzulo|mailo|lero|lelo|20\d{2}-\d{2}-\d{2})\b/i.test(message);
  const targetDate = resolveResultQueryDate(message);
  const nowCat = formatZambiaTimeCAT(new Date());

  const asksAboutSlips =
    /\b(slip|slips|accumulator|acca|ticket|legs|picks|predictions?)\b/i.test(message) &&
    !/\bvs\.?\b|\bversus\b/i.test(message);
  const pair = parseTeamsFromResultQuery(message);

  let replyText = '';
  let resolvedMatch = null;
  let resultsSummary = null;
  let outcomeReport = null;
  let settledPredictions = [];
  let providerUsed = 'apex90-final-outcome-engine';

  if ((pair.homeTeam && pair.awayTeam) || pair.singleTeam) {
    resolvedMatch = await resolveFinalOutcome({
      homeTeam: pair.homeTeam,
      awayTeam: pair.awayTeam,
      team: pair.singleTeam,
      date: pair.singleTeam && !hasExplicitDateHint ? '' : targetDate,
    });
    providerUsed = resolvedMatch.provider || resolvedMatch.tier || providerUsed;
    outcomeReport = resolvedMatch.outcomeReport || null;
    settledPredictions = Array.isArray(resolvedMatch.settledPredictions)
      ? resolvedMatch.settledPredictions
      : outcomeReport?.settledPredictions || [];

    if (
      resolvedMatch.resolved &&
      Number.isInteger(resolvedMatch.homeScore) &&
      Number.isInteger(resolvedMatch.awayScore) &&
      outcomeReport
    ) {
      // Lead sentence 1 directly with outcomeReport.summaryText (exact official scoreline + single actual result)
      const leadSentence = outcomeReport.summaryText;
      const metaLine = `${resolvedMatch.competition} · ${resolvedMatch.date} (CAT · Africa/Lusaka)`;
      const primarySettlement = settledPredictions[0] || null;

      let settlementLine = '';
      if (primarySettlement) {
        const slipTag = primarySettlement.slipId ? ` [${primarySettlement.slipId}]` : '';
        const pickText = `${primarySettlement.badge} **${primarySettlement.market}: ${primarySettlement.selection}**${slipTag}`;
        settlementLine =
          lang === 'ny'
            ? `\n\n🎫 **Zotsatira za Pick Yolembedwa:** ${pickText}`
            : lang === 'bem'
              ? `\n\n🎫 **Ifyafuma pa Pick Yalikwamo:** ${pickText}`
              : `\n\n🎫 **Recorded Pick Settlement:** ${pickText}`;
      }

      replyText = `${leadSentence}\n\n*${metaLine}*${settlementLine}`;
    } else if (outcomeReport?.isPostponedOrVoid || resolvedMatch.status === 'POSTPONED_OR_VOID') {
      const statusLabel = outcomeReport?.statusLabel || 'POSTPONED / VOID';
      const reasonSuffix =
        outcomeReport?.statusReason || resolvedMatch.statusReason
          ? ` (${outcomeReport?.statusReason || resolvedMatch.statusReason})`
          : '';
      const leadSentence =
        outcomeReport?.summaryText ||
        `⚠️ ${statusLabel}: ${resolvedMatch.homeTeam} vs ${resolvedMatch.awayTeam} (${resolvedMatch.date} CAT)${reasonSuffix} — affected predictions marked ⚪ VOID.`;
      replyText =
        lang === 'ny'
          ? `${leadSentence}\n\nMasewero sanathe mwa nthawi yake (${statusLabel}${reasonSuffix}) ndipo ma pick onse aikidwa **⚪ VOID**.`
          : lang === 'bem'
            ? `${leadSentence}\n\nUmupila tawafikile ku mpela (${statusLabel}${reasonSuffix}) kabili ama pick yonse yabikwa **⚪ VOID**.`
            : leadSentence;
    } else {
      const lastKnown = outcomeReport?.lastKnownStatus || resolvedMatch.lastKnownStatus || 'Unconfirmed';
      const leadSentence =
        outcomeReport?.summaryText ||
        `⏳ AWAITING VERIFIED FINAL SCORE: ${resolvedMatch.homeTeam} vs ${resolvedMatch.awayTeam} (${resolvedMatch.date} CAT) — Last-known status: ${lastKnown}.`;
      const nextRetryCat = resolvedMatch.nextRetryAt ? formatZambiaTimeCAT(resolvedMatch.nextRetryAt) : '3m';
      replyText =
        lang === 'ny'
          ? `${leadSentence}\n\nSitiganizira kapena kupanga score ya bodza. Tidzayesanso pa **${nextRetryCat}** mpaka score ya FT itsimikizidwe kuchokera ku ma source odalirika.`
          : lang === 'bem'
            ? `${leadSentence}\n\nTatwakwata score ya bufi. Tuleceka na kabili pa **${nextRetryCat}** mpaka score ya FT ishinikishiwe ku ma source ayacine.`
            : leadSentence;
    }
  } else if (asksAboutSlips) {
    await Promise.race([
      sweepUnsettledOutcomes({ force: false, maxPerRun: 8 }),
      new Promise((resolve) => setTimeout(resolve, 4500)),
    ]).catch(() => {});

    const latestSlips = getLatestSlipsStatus({ limit: 4 });
    resultsSummary = getResultsSummaryByDate(targetDate);

    if (latestSlips.length > 0) {
      const topSlip = latestSlips[0];
      const topBadge =
        topSlip.status === 'WON'
          ? '✅ WON'
          : topSlip.status === 'LOST'
            ? '❌ LOST'
            : topSlip.status === 'VOID'
              ? '⚪ VOID'
              : '⏳ PENDING';
      const slipLines = latestSlips.slice(0, 2).map((slip) => {
        const badge =
          slip.status === 'WON'
            ? '✅ WON'
            : slip.status === 'LOST'
              ? '❌ LOST'
              : slip.status === 'VOID'
                ? '⚪ VOID'
                : '⏳ PENDING';
        const legsText = slip.legs
          .slice(0, 10)
          .map((leg) => {
            const legBadge =
              leg.status === 'WON'
                ? '✅ WON'
                : leg.status === 'LOST'
                  ? '❌ LOST'
                  : leg.status === 'VOID'
                    ? '⚪ VOID'
                    : '⏳ PENDING';
            const outcomeLine = leg.outcomeReport?.finalScore
              ? ` · **FT: ${leg.outcomeReport.finalScore}** (${leg.outcomeReport.statusLabel} · ${leg.outcomeReport.winnerCallout})`
              : leg.outcomeReport?.isPostponedOrVoid
                ? ` · **${leg.outcomeReport.statusLabel}**${leg.outcomeReport.statusReason ? ` (${leg.outcomeReport.statusReason})` : ''}`
                : leg.outcomeReport?.normalizedStatus === 'PENDING_OUTCOME'
                  ? ` · **⏳ AWAITING VERIFIED FINAL SCORE**${leg.outcomeReport.lastKnownStatus ? ` (${leg.outcomeReport.lastKnownStatus})` : ''}`
                  : leg.actualResult
                    ? ` (${leg.actualResult})`
                    : '';
            return `  - ${legBadge} **${leg.homeTeam} vs ${leg.awayTeam}** — *${leg.selection}*${outcomeLine}`;
          })
          .join('\n');
        return `**Slip ${slip.slipId}** — **${badge}** (${slip.won}W · ${slip.lost}L · ${slip.pending} Pending${slip.void > 0 ? ` · ${slip.void} Void` : ''})\n${legsText}`;
      });

      const lead =
        lang === 'ny'
          ? `🎫 **Slip ${topSlip.slipId} ili ${topBadge}** (${topSlip.won}W · ${topSlip.lost}L · ${topSlip.pending} Pending · ${nowCat}).`
          : lang === 'bem'
            ? `🎫 **Slip ${topSlip.slipId} ili ${topBadge}** (${topSlip.won}W · ${topSlip.lost}L · ${topSlip.pending} Pending · ${nowCat}).`
            : `🎫 **Slip ${topSlip.slipId} status: ${topBadge}** (${topSlip.won} WON · ${topSlip.lost} LOST · ${topSlip.pending} Pending${topSlip.void > 0 ? ` · ${topSlip.void} Void` : ''} as of ${nowCat}).`;
      replyText = `${lead}\n\n${slipLines.join('\n\n')}`;
    } else if (resultsSummary.settledSlips.length > 0) {
      const grp = resultsSummary.settledSlips[0];
      const legLines = grp.legs
        .slice(0, 8)
        .map((l) => {
          const scoreTag = l.outcomeReport?.finalScore
            ? ` · FT: ${l.outcomeReport.finalScore} (${l.outcomeReport.statusLabel})`
            : l.outcomeReport?.isPostponedOrVoid
              ? ` · ${l.outcomeReport.statusLabel}${l.outcomeReport.statusReason ? ` (${l.outcomeReport.statusReason})` : ''}`
              : l.outcomeReport?.normalizedStatus === 'PENDING_OUTCOME'
                ? ' · ⏳ AWAITING VERIFIED FINAL SCORE'
                : l.actualResult
                  ? ` (${l.actualResult})`
                  : '';
          return `- ${l.badge || l.status} · **${l.homeTeam} vs ${l.awayTeam}** — *${l.selection}*${scoreTag}`;
        })
        .join('\n');
      replyText = `🎫 **Prediction Ledger Results (${targetDate} CAT):**\n\n${legLines}`;
    } else {
      replyText =
        lang === 'ny'
          ? `Palibe ma slip omwe adasungidwa m'memory pano (${targetDate}). Mungathe kundipempha ndikupangireni slip ya ma game 5 kapena 10.`
          : lang === 'bem'
            ? `Takuli ama slip ayabikwa mu memory pali nomba (${targetDate}). Munganjeba ndemupangila slip ya ma game 5 nangu 10.`
            : `No active or historical slips are logged in the prediction ledger for **${targetDate}** yet. Generate a 5-game or 10-game slip anytime and I'll auto-settle every leg at full time!`;
    }
  } else {
    await Promise.race([
      sweepUnsettledOutcomes({ force: false, maxPerRun: 8 }),
      new Promise((resolve) => setTimeout(resolve, 4500)),
    ]).catch(() => {});

    resultsSummary = getResultsSummaryByDate(targetDate);
    const fin = resultsSummary.finishedMatches.slice(0, 12);
    const voidList = Array.isArray(resultsSummary.voidMatches) ? resultsSummary.voidMatches.slice(0, 5) : [];
    const pend = resultsSummary.pendingMatches.slice(0, 5);
    const acc = resultsSummary.overallStats;

    if (fin.length > 0 || voidList.length > 0 || pend.length > 0) {
      const finLines = fin.map((m) => {
        const line = m.outcomeReport?.summaryText ||
          `🏁 **${m.homeTeam} ${m.homeScore}–${m.awayScore} ${m.awayTeam}** (FT: ${m.homeScore} - ${m.awayScore})`;
        const pills = Array.isArray(m.settledPredictions) && m.settledPredictions.length > 0
          ? ` · ${m.settledPredictions.map((p) => `${p.badge} ${p.selection}`).join(' | ')}`
          : '';
        return `- ${line} (*${m.competition}*)${pills}`;
      });
      const voidLines = voidList.map((m) => {
        const label = m.outcomeReport?.statusLabel || 'POSTPONED / VOID';
        const reasonText = m.outcomeReport?.statusReason || m.statusReason;
        const reason = reasonText ? ` (${reasonText})` : '';
        return `- ⚠️ **${label}:** ${m.homeTeam} vs ${m.awayTeam}${reason} — affected picks marked ⚪ VOID`;
      });
      const pendLines = pend.map((m) => {
        const lastKnown = m.outcomeReport?.lastKnownStatus || m.statusReason || m.status || 'Unconfirmed';
        return `- ⏳ **AWAITING VERIFIED FINAL SCORE:** ${m.homeTeam} vs ${m.awayTeam} (*Last-known: ${lastKnown}*)`;
      });
      const accLine =
        acc.dateAccuracyPct !== null
          ? `\n\n📊 **Ledger Accuracy (${targetDate}):** ${acc.dateWon}W-${acc.dateLost}L${acc.dateVoid > 0 ? `-${acc.dateVoid}V` : ''} (${acc.dateAccuracyPct}%)`
          : '';
      const firstSummary = fin[0]?.outcomeReport?.summaryText;
      const header =
        lang === 'ny'
          ? `🏁 **Ma Result ya ${targetDate} (Africa/Lusaka CAT):**`
          : lang === 'bem'
            ? `🏁 **Ama Result ya ${targetDate} (Africa/Lusaka CAT):**`
            : firstSummary
              ? `${firstSummary}\n\n🏁 **All Verified Results for ${targetDate} (Africa/Lusaka CAT):**`
              : `🏁 **Verified Match Outcomes for ${targetDate} (Africa/Lusaka CAT):**`;
      replyText = `${header}\n\n${[...finLines, ...voidLines, ...pendLines].join('\n')}${accLine}`;
    } else {
      replyText =
        lang === 'ny'
          ? `Palibe ma result omwe asungidwa pa **${targetDate}** (CAT). Ndilembereni mayina a ma team awiri (mwachitsanzo: *Final score Arsenal vs Chelsea*) ndipo ndikufufuzirani score yake pompano!`
          : lang === 'bem'
            ? `Takuli ama result ayabikwa pa **${targetDate}** (CAT). Nembeleni amashina ya ma team yabili (nge: *Final score Arsenal vs Chelsea*) ndemufwailako score nomba line!`
            : `No completed matches are stored yet for **${targetDate}** (CAT). Ask me with a club or matchup (e.g., *"What was the final outcome of Arsenal vs Chelsea?"* or *"Did Arsenal win?"*) and I'll run the 4-layer outcome engine right now.`;
    }
  }

  appendChatSessionTurns(sid, [
    { role: 'user', text: message, intent: CHAT_INTENTS.FINAL_RESULT },
    { role: 'model', text: replyText, intent: CHAT_INTENTS.FINAL_RESULT },
  ]);

  const singleSettlementList = settledPredictions.length > 0 ? [settledPredictions[0]] : [];

  return {
    ok: true,
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    intent: CHAT_INTENTS.FINAL_RESULT,
    language: lang,
    timezone: TIMEZONE,
    currency: ZAMBIA_CURRENCY,
    sessionId: sid,
    reply: replyText,
    text: replyText,
    data: outcomeReport || resolvedMatch || resultsSummary || null,
    outcomeReport,
    singleOutcome: outcomeReport?.singleOutcome || null,
    settledPredictions: singleSettlementList,
    matchResult: resolvedMatch,
    resultsSummary,
    sources: [],
    betSlip: null,
    matchContext: null,
    calibratedBrain: null,
    liveMatch: null,
    predictionCard: null,
    predictionJson: null,
    evidenceGate: null,
    historicalRecall: null,
    toolTrace: [
      {
        tool: 'final_outcome_engine',
        args: { query: message, date: targetDate, singleTeam: pair.singleTeam || undefined },
        ok: true,
        provider: providerUsed,
        cached: Boolean(resolvedMatch?.tier === 'layer1-sqlite-memory'),
        latencyMs: Date.now() - startedAt,
        sourceCount: 0,
        footballEnriched: true,
        deepSearchUsed: Boolean(resolvedMatch?.tier?.includes('web')),
        attempts: resolvedMatch?.attempts || [],
        llmContext: outcomeReport?.summaryText || replyText,
      },
    ],
    meta: {
      didSearch: Boolean(resolvedMatch && String(resolvedMatch.tier || '').includes('web')),
      mode: 'football',
      intent: CHAT_INTENTS.FINAL_RESULT,
      language: lang,
      timezone: TIMEZONE,
      provider: providerUsed,
      cached: Boolean(resolvedMatch?.tier === 'layer1-sqlite-memory'),
      searchLatencyMs: Date.now() - startedAt,
      llmContext: outcomeReport?.summaryText || replyText,
      searchError: null,
    },
  };
}

