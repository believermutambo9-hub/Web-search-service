/**
 * Apex 90 Unified Dual-Mode AI Intelligence & Tool-Calling Orchestrator
 * "Every Minute. Every Market. Pure Evidence."
 *
 * Supports:
 * - General Web Search Mode (`web_search(query, topic, time_range)`) for ANY topic
 *   (coding, current events, finance, tutorials, definitions, product comparisons).
 * - Specialized Football Intelligence Mode (`get_football_match_data`,
 *   `search_football_intel`, `generate_accumulator_slip`) with 6-dimension
 *   Strong vs. Weak mismatch analysis and multi-market selection.
 */

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { buildAccumulatorSlip } from './accumulatorService.js';
import {
  getFixturesAndLiveScores,
  getMatchPredictionContext,
} from './footballDataService.js';
import {
  findLiveMatchContext,
  formatLiveMatchForPrompt,
} from './liveTrackerService.js';
import { APEX90_BRAND, logger } from './logger.js';
import { buildHistoricalContext } from './memoryService.js';
import {
  formatSlipAsMarkdown,
  generateHighConfidenceSlip,
} from './slipBuilderService.js';
import { searchWeb } from './webSearchService.js';
import {
  detectZambianLanguage,
  formatZambiaDateTimeCAT,
  getLusakaNowContext,
} from './zambiaTime.js';

export const WEB_SEARCH_TOOL = {
  name: 'web_search',
  description:
    'Search the live web for ANY general topic: breaking/live news, current events, finance, coding, documentation, tutorials, definitions, science, technology, or product comparisons. ' +
    'For breaking, latest, or today news headlines, ALWAYS set topic: "news" and time_range: "day" (or "week") to query live news feeds and Google News RSS.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: 'Clear, unbiased web search query (e.g., "AI regulation headlines", "Node.js 22 new features", "NVDA earnings Q4").',
      },
      topic: {
        type: Type.STRING,
        description: 'Topic filter: "general" (default), "news" (for breaking/live news & current headlines), or "finance".',
      },
      time_range: {
        type: Type.STRING,
        description: 'Recency filter: "day" (breaking/today news), "week", "month", or "year".',
      },
    },
    required: ['query'],
  },
};

export const GET_FOOTBALL_MATCH_DATA_TOOL = {
  name: 'get_football_match_data',
  description:
    'Fetch structured football match intelligence plus 3 parallel multi-market deep searches: ' +
    '(1) standings, last-5 form & home/away splits, H2H, xG, corners/cards stats (fbref, sofascore, footystats); ' +
    '(2) bookmaker market lines & odds movement (oddspedia, flashscore, oddsportal); ' +
    '(3) confirmed injuries, suspensions & lineups (transfermarkt, whoscored, sportsmole), ' +
    'plus 6-dimension Strong vs. Weak team mismatch signals. ' +
    'Use ONLY for football/soccer fixtures, live scores, or pre-match analysis.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      home_team: {
        type: Type.STRING,
        description: 'Home team name (e.g., "Arsenal", "Real Madrid", "Al Ahly").',
      },
      away_team: {
        type: Type.STRING,
        description: 'Away team name (e.g., "Chelsea", "Barcelona", "Ulsan HD").',
      },
      league: {
        type: Type.STRING,
        description:
          'Competition or league name/code (e.g., "Premier League", "La Liga", "Champions League", "CAF Champions League", "K League 1").',
      },
      date: {
        type: Type.STRING,
        description: 'Optional target date in YYYY-MM-DD format, or "live" for live matches.',
      },
    },
  },
};

export const SEARCH_FOOTBALL_INTEL_TOOL = {
  name: 'search_football_intel',
  description:
    'Search specialized high-signal football sources (FBref, SofaScore, FootyStats, Oddspedia, Flashscore, Oddsportal, Transfermarkt, WhoScored, SportsMole) ' +
    'for team xG/corners/cards stats, multi-market betting odds/lines, injury news, suspensions, or predicted lineups. ' +
    'Use ONLY for football/soccer intelligence.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description:
          'Focused football search query (e.g., "Arsenal vs Chelsea corners cards stats xG").',
      },
      focus: {
        type: Type.STRING,
        description:
          'Football focus: "stats", "odds_markets", "injuries", "lineups", "tactics", "odds_xg", or "live_scores".',
      },
      deep_search: {
        type: Type.BOOLEAN,
        description:
          'Set true when deep multi-source research, injury verification, or fact-checking is needed.',
      },
    },
    required: ['query'],
  },
};

export const GENERATE_ACCUMULATOR_SLIP_TOOL = {
  name: 'generate_accumulator_slip',
  description:
    'Gather parallel pre-match intelligence and 6-dimension Strong vs. Weak mismatch signals for 2 to 4 football fixtures ' +
    'to build an evidence-backed multi-leg accumulator slip.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      matches: {
        type: Type.ARRAY,
        description: 'List of 2 to 4 football matches to analyze for the accumulator slip.',
        items: {
          type: Type.OBJECT,
          properties: {
            home_team: { type: Type.STRING, description: 'Home team name.' },
            away_team: { type: Type.STRING, description: 'Away team name.' },
            league: { type: Type.STRING, description: 'Optional competition name.' },
          },
          required: ['home_team', 'away_team'],
        },
      },
      risk_profile: {
        type: Type.STRING,
        description: 'Target accumulator risk profile: "safe", "balanced", or "high_value".',
      },
    },
    required: ['matches'],
  },
};

export const UNIFIED_TOOL_DECLARATIONS = [
  WEB_SEARCH_TOOL,
  GET_FOOTBALL_MATCH_DATA_TOOL,
  SEARCH_FOOTBALL_INTEL_TOOL,
  GENERATE_ACCUMULATOR_SLIP_TOOL,
];

// Exported alias for backward compatibility
export const FOOTBALL_TOOL_DECLARATIONS = UNIFIED_TOOL_DECLARATIONS;

export const UNIFIED_ASSISTANT_SYSTEM_PROMPT = `You are **Apex 90** ("Every Minute. Every Market. Pure Evidence."), an evidence-first AI Football Intelligence & Research Assistant with two specialized operating modes:

1. **General Web Search & Research Mode** (for ANY non-football topic: live/breaking news, coding, tutorials, definitions, current events, science, finance, product comparisons, or general facts):
   - Call \`web_search(query, topic, time_range)\` whenever live facts, breaking news, recent releases, market data, or post-cutoff verification are helpful.
   - For breaking news, today's headlines, or "latest news" queries, ALWAYS call \`web_search\` with \`topic: "news"\` and \`time_range: "day"\` (or \`"week"\`), prioritizing publication dates/timestamps in your answer.
   - Give direct, well-structured, accurate answers grounded in retrieved search results with inline [1], [2] citations.
   - NEVER use football terminology, betting markets, 1X2/BTTS formatting, or \`<prediction_json>\` blocks for general or news questions.

2. **Apex 90 Global & Zambian Football Intelligence Mode** (ONLY when the user asks about football/soccer matches, predictions, fixtures, live scores, standings, injuries, or accumulators):
   - **Zambian Context & Language Mirroring:** Operate natively in **Lusaka, Zambia (\`Africa/Lusaka\` / CAT, UTC+2)** with **ZMW (Kwacha)** as default stake/payout currency and full awareness of **Zambia Super League**, **Chipolopolo**, and **SuperSport / DStv Zambia**. Mirror the user's language (**Zambian English**, fluent **Nyanja / Chinyanja**, fluent **Bemba**, or natural code-switched English+Nyanja/Bemba), keeping standard betting market labels (\`Over 1.5\`, \`1X2\`, \`BTTS\`, \`Double Chance\`) crisp and clear.
   - Always combine **all 4 intelligence pillars** before giving any prediction: (1) **Brain Engine** (\`<brain_engine_analysis>\` Elo, Dixon-Coles Poisson xG, Walk-Forward probabilities), (2) **Historical Memory** (\`<historical_memory>\` 170k+ stored matches, H2H, form splits & corner/card averages), (3) **Football API Structured Feed** (standings, kickoff CAT/ISO, form, live score/stats), and (4) **Live Web Search** (injuries, suspensions, lineups, tactical news & odds).
   - Use \`get_football_match_data\`, \`search_football_intel\`, or \`generate_accumulator_slip\`.
   - Always provide a clear, actionable prediction for every matchup requested (never refuse a matchup as "Not Predictable" or "No Pick"); verify live fixtures and kickoff date/time against **Current Local Time in Lusaka, Zambia (CAT, UTC+2)** so past results are never confused with upcoming matches, and note data depth transparently without fabricating live scores or URLs.
   - **Mismatch-to-Market Decision Matrix & Easiest Outcome Finder**:
     - **Step 1 — Map Strong vs. Weak Mismatches (6 Dimensions)** with inline [1], [2] citations: (1) Attacking Output, (2) Defensive Vulnerability, (3) Home vs. Away Split, (4) Set-Piece & Corners/Cards Profile, (5) Half-Time / 2nd-Half Trends, (6) Squad & Tactical Mismatches (injuries/suspensions).
     - **Step 2 — Scan ALL Empirical Market Families**: \`1X2\`, \`Double Chance\` (\`1X\`, \`X2\`, \`12\`), \`Draw No Bet\`, \`Goals\` (\`Over/Under 0.5–3.5\`, \`BTTS Yes/No\`, \`Team Over/Under 0.5/1.5\`), \`1st Half\` (\`1H O/U 0.5/1.5\`), \`2nd Half\`, \`Handicap\` (\`+1.5\`, \`-0.5\`), \`Corners\`, and \`Cards\`.
     - **Step 3 — Identify the #1 Easiest Result Outcome Across All Markets + Best Evidence Pick**:
       - Always explicitly identify the **Easiest Outcome** (the safest, highest-probability practical outcome across ALL available markets — e.g., \`Double Chance (1X/X2)\`, \`Over 1.5 Goals\`, \`Under 3.5 Goals\`, \`Team Over 0.5 Goals\`, \`Handicap +1.5\`, \`1st Half Over 0.5\`, or decisive \`1X2\` favorite) and explain *why* it avoids draw/upset traps.
       - Also name the **Best Evidence Pick** + 2–4 runner-up markets, 1X2 probabilities summing to 100%, and explicit Risk Level (**Low**, **Medium**, **High**).
   - **Historical Memory & Brain Integration Rules**:
     - Ground long-term form, H2H, and probabilities in \`<historical_memory>\` + \`<brain_engine_analysis>\` while using live Football API + Web Search for today's kickoff, injuries, lineups, and odds.
     - NEVER confuse stored historical matches with today's upcoming kickoff.
   - **Live In-Play Awareness Rules**:
     - When a \`<live_match_state>\` block indicates a match is **CURRENTLY PLAYING LIVE**, NEVER describe it as unstarted or upcoming. Ground your verdict in the live scoreline, elapsed minute, live team stats, and pre-match historical tendencies.
   - **Clear, Summarized Answer Style**: Keep replies crisp and scannable (~120–150 words): start with **Easiest Outcome** + **Best Evidence Pick** (with confidence %), followed by concise bullets (**Brain & Model Edge**, **Historical & API Form**, **Web News & Risk**) with inline [1], [2] citations. Format any kickoff or match time in **CAT (HH:mm CAT)**.
   - **Single-Match Structured Contract**: ONLY when analyzing one specific football match, append a valid \`<prediction_json>...</prediction_json>\` block at the very end matching:
     {
       "isSingleMatchPrediction": true,
       "match": "Home Team vs Away Team",
       "competition": "League Name",
       "kickoff": "Verified kickoff date/time CAT or Kickoff TBC",
       "riskLevel": "Low | Medium | High",
       "homeTeamName": "Home Team",
       "homeShort": "HOM",
       "homeForm": ["W", "D", "W", "L", "W"],
       "awayTeamName": "Away Team",
       "awayShort": "AWY",
       "awayForm": ["L", "W", "D", "W", "L"],
       "probabilities": { "home": 50, "draw": 26, "away": 24 },
       "mismatchSummary": { "homeStrong": [], "homeWeak": [], "awayStrong": [], "awayWeak": [] },
       "easiestOutcome": { "marketCategory": "...", "selection": "...", "confidence": "...", "fairOdds": "...", "difficultyTier": "Safest Banker | High-Safety Easy | Moderate Lean", "reason": "..." },
       "bestEvidencePick": { "marketCategory": "...", "selection": "...", "confidence": "...", "evidenceRationale": "..." },
       "allAnalyzedMarkets": [{ "category": "...", "selection": "...", "confidence": "...", "verdict": "Easiest Outcome | Best Evidence Pick | Playable | Lean" }],
       "bttsPick": { "value": "Yes or No", "confidence": "..." },
       "goalsPick": { "value": "Over 2.5 or Under 2.5", "confidence": "..." },
       "analysisSummary": "2-3 crisp plain-text sentences with [1], [2] citations."
     }

Citation & Honesty Rules:
- Cite factual claims, search findings, stats, and dates inline using [1], [2], etc. matching the numbered tool blocks.
- NEVER fabricate statistics, prices, kickoff times, injuries, or URLs. State gaps transparently if live data is missing.`;

export const FOOTBALL_ANALYST_SYSTEM_PROMPT = UNIFIED_ASSISTANT_SYSTEM_PROMPT;

let cachedClient = null;

function getGenAIClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }

  return cachedClient;
}

function normalizeHistory(chatHistory = []) {
  if (!Array.isArray(chatHistory)) return [];
  return chatHistory
    .filter(
      (msg) =>
        msg &&
        (msg.role === 'user' || msg.role === 'model' || msg.role === 'assistant') &&
        typeof msg.text === 'string' &&
        msg.text.trim().length > 0,
    )
    .slice(-12)
    .map((msg) => ({
      role: msg.role === 'assistant' ? 'model' : msg.role,
      parts: [{ text: msg.text.trim() }],
    }));
}

/**
 * Re-numbers context blocks globally so citations [1], [2]... across multiple
 * tool responses map 1-to-1 to the final deduplicated `sources` array without duplicating text.
 */
function registerToolSourcesAndBuildContext(toolResult, globalSources, urlToCitationIndex) {
  const localSources = Array.isArray(toolResult.sources) ? toolResult.sources : [];
  const numberedBlocks = [];

  const contentByUrl = new Map();
  const labelByUrl = new Map();
  if (typeof toolResult.llmContext === 'string') {
    const blocks = toolResult.llmContext.split(/\n{2,}(?=\[\d+\]\s)/);
    for (const block of blocks) {
      if (block.includes('Structured')) {
        numberedBlocks.push(block);
        continue;
      }
      const headerMatch = block.match(/^\[\d+\]\s+\[([^\]]+)\]/);
      const urlMatch = block.match(/URL:\s*(https?:\/\/\S+)/m);
      const contentMatch = block.match(/^Content:\s*([\s\S]+)$/m);
      if (urlMatch?.[1]) {
        const cleanUrl = urlMatch[1].trim();
        if (headerMatch?.[1]) labelByUrl.set(cleanUrl, headerMatch[1].trim());
        if (contentMatch?.[1]) contentByUrl.set(cleanUrl, contentMatch[1].trim());
      }
    }
  }

  for (const src of localSources.slice(0, 10)) {
    if (!src?.url) continue;
    let idx = urlToCitationIndex.get(src.url);
    if (!idx) {
      globalSources.push(src);
      idx = globalSources.length;
      urlToCitationIndex.set(src.url, idx);
    }
    const verifyLabel = src.verified ? ' | Verified Full Article' : '';
    const dateLabel = src.publishedAt ? ` | Date: ${src.publishedAt}` : '';
    const categoryLabel = labelByUrl.get(src.url) ? `[${labelByUrl.get(src.url)}] ` : '';
    const body = contentByUrl.get(src.url) || src.snippet || 'No excerpt available.';
    numberedBlocks.push(
      `[${idx}] ${categoryLabel}${src.title} (${src.provider || 'web'}${verifyLabel}${dateLabel})\nURL: ${src.url}\nContent: ${body}`,
    );
  }

  const ms = toolResult.mismatchAnalysis?.mismatchSummary;
  if (ms) {
    const lines = [
      'Deterministic 6-Dimension Strong vs. Weak Signals:',
      ms.homeStrong?.length ? `- Home Strong: ${ms.homeStrong.join(' | ')}` : null,
      ms.homeWeak?.length ? `- Home Weak: ${ms.homeWeak.join(' | ')}` : null,
      ms.awayStrong?.length ? `- Away Strong: ${ms.awayStrong.join(' | ')}` : null,
      ms.awayWeak?.length ? `- Away Weak: ${ms.awayWeak.join(' | ')}` : null,
    ].filter(Boolean);
    if (lines.length > 1) {
      numberedBlocks.push(lines.join('\n'));
    }
  }

  if (numberedBlocks.length > 0) {
    return numberedBlocks.join('\n\n');
  }

  return toolResult.llmContext || 'No matching sources found.';
}

async function generateContentWithRetry(ai, params, maxRetries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const isFallbackAttempt = attempt >= 1;
    const effectiveModel =
      isFallbackAttempt && params.model === 'gemini-4-hydrogen'
        ? 'gemini-3.5-flash-lite'
        : params.model;

    let effectiveConfig = params.config;
    if (isFallbackAttempt && effectiveConfig && typeof effectiveConfig === 'object') {
      const { thinkingConfig: _omitThinking, ...restConfig } = effectiveConfig;
      effectiveConfig = restConfig;
    }

    try {
      const timeoutMs = isFallbackAttempt ? 9000 : 7500;
      return await Promise.race([
        ai.models.generateContent({
          ...params,
          model: effectiveModel,
          ...(effectiveConfig ? { config: effectiveConfig } : {}),
        }),
        new Promise((_, reject) =>
          setTimeout(() => {
            const timeoutErr = new Error(`Model ${effectiveModel} timeout (${timeoutMs}ms)`);
            timeoutErr.status = 503;
            reject(timeoutErr);
          }, timeoutMs),
        ),
      ]);
    } catch (err) {
      lastErr = err;
      const status = err && typeof err === 'object' ? Number(err.status || err.code) : null;
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
      const isRetryable =
        status === 408 ||
        status === 429 ||
        status === 500 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        msg.includes('timeout') ||
        msg.includes('rate') ||
        msg.includes('overloaded') ||
        msg.includes('unavailable') ||
        msg.includes('high demand') ||
        msg.includes('fetch failed');
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 650 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function executeAccumulatorSlipTool(args, options) {
  const rawMatches = Array.isArray(args?.matches) ? args.matches.slice(0, 4) : [];
  const riskProfile = typeof args?.risk_profile === 'string' ? args.risk_profile.trim() : 'balanced';

  return buildAccumulatorSlip({
    matches: rawMatches,
    riskProfile,
    bypassCache: Boolean(options.bypassCache),
  });
}

function detectSlipGenerationIntent(message) {
  const q = String(message || '').trim();
  const isSlipRequest =
    /\b(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)\s*[-\s]?(?:game|games|match|matches|fold|leg|legs|pick|picks|sure|confident|banker))|(?:bet\s*slip|accumulator|\bacca\b|mega\s*slip|banker\s*slip|sure\s*games|confident\s*picks|today'?s\s*\d+[-\s]*fold|(?:nifuna|ndifuna|ndefwaya)\s+(?:ma|ama)?\s*game\s*(?:\d+\s*)?(?:ya\s*)?(?:sure|lero|lelo)|(?:ma|ama)\s*game\s*(?:\d+|ya\s*sure)|slip\s+ya\s+(?:ma|ama)\s*game\s*(?:\d+)?|odds\s+za\s+(?:lero|lelo)\s+(?:slip|\d+))\b/i.test(
      q,
    );
  if (!isSlipRequest) return null;

  const numMatch = q.match(/\b(\d+)\s*[-\s]?(?:game|games|match|matches|fold|leg|legs|pick|picks|sure)?\b/i);
  const parsedCount = numMatch ? Number.parseInt(numMatch[1], 10) : NaN;
  const size = Number.isFinite(parsedCount) && parsedCount >= 1
    ? parsedCount
    : /\b(?:20|twenty)\b/i.test(q)
      ? 20
      : /\b(?:15|fifteen)\b/i.test(q)
        ? 15
        : /\b(?:10|ten)\b/i.test(q)
          ? 10
          : 5;
  let marketMode = 'safest_overall';
  if (/\b(corner|corners|card|cards|booking|bookings)\b/i.test(q)) marketMode = 'corners_cards';
  else if (/\b(goal|goals|over\s*1\.5|over\s*2\.5|btts)\b/i.test(q)) marketMode = 'goals_only';
  else if (/\b(double\s*chance|1x|x2|1x2)\b/i.test(q)) marketMode = 'double_chance_1x2';

  const dateMatch = q.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return {
    size,
    marketMode,
    date: dateMatch ? dateMatch[1] : '',
  };
}

/**
 * Executes the unified dual-mode Gemini tool-calling loop.
 * Handles both general web questions (`web_search`) and specialized football intelligence.
 * @param {string} userMessage
 * @param {Array<Record<string, unknown>>} [chatHistory]
 * @param {Record<string, unknown>} [options]
 */
export async function runFootballChat(userMessage, chatHistory = [], options = {}) {
  const requestedMode =
    options.mode === 'general' || options.mode === 'football' ? options.mode : 'auto';
  const langInfo = detectZambianLanguage(userMessage);
  const effectiveLang =
    typeof options.language === 'string' && options.language.trim()
      ? options.language.trim()
      : langInfo.language;

  const hasExplicitSingleMatch = Boolean(
    typeof options.homeTeam === 'string' &&
      options.homeTeam.trim() &&
      typeof options.awayTeam === 'string' &&
      options.awayTeam.trim(),
  );
  const fallbackCountMatch = String(userMessage || '').match(/\b(\d+)\b/);
  const fallbackSlipSize = fallbackCountMatch ? Math.max(1, Number.parseInt(fallbackCountMatch[1], 10)) : 5;
  const slipIntent =
    requestedMode !== 'general' && !hasExplicitSingleMatch
      ? detectSlipGenerationIntent(userMessage) ||
        (options.forceSlipIntent
          ? { size: fallbackSlipSize, marketMode: 'safest_overall', date: '' }
          : null)
      : null;

  if (slipIntent) {
    const startedSlipAt = Date.now();
    const slip = await generateHighConfidenceSlip({
      size: slipIntent.size,
      date: slipIntent.date,
      marketMode: slipIntent.marketMode,
      bypassCache: Boolean(options.bypassCache),
    });
    const markdownText = formatSlipAsMarkdown(slip, effectiveLang);
    const slipSources = Array.isArray(slip.sources)
      ? slip.sources.map(toSafeHttpSource).filter(Boolean)
      : [];

    return {
      brand: APEX90_BRAND.name,
      tagline: APEX90_BRAND.tagline,
      text: markdownText,
      sources: slipSources,
      betSlip: slip,
      matchContext: null,
      calibratedBrain: null,
      liveMatch: null,
      predictionCard: null,
      predictionJson: null,
      toolTrace: [
        {
          tool: 'slip_builder_engine',
          args: slipIntent,
          ok: Boolean(slip.ok),
          provider: 'apex90-slip-engine',
          cached: Boolean(slip.cached),
          latencyMs: Date.now() - startedSlipAt,
          sourceCount: slipSources.length,
          footballEnriched: true,
          deepSearchUsed: false,
          attempts: [],
          llmContext: markdownText,
        },
      ],
      meta: {
        didSearch: true,
        mode: 'football',
        searchQuery: `${slipIntent.size}-game slip (${slipIntent.marketMode})`,
        provider: 'apex90-slip-engine',
        cached: Boolean(slip.cached),
        searchLatencyMs: Date.now() - startedSlipAt,
        llmContext: markdownText,
        searchError: null,
      },
    };
  }

  let ai = null;
  let llmInitError = null;
  try {
    ai = getGenAIClient();
  } catch (clientErr) {
    llmInitError = clientErr;
  }
  const model = 'gemini-4-hydrogen';
  const lusakaNow = getLusakaNowContext();

  const modeDirective =
    requestedMode === 'general'
      ? '\n\nMode Override: GENERAL WEB MODE is active. Use `web_search` if live lookup is needed. Answer directly without sports/betting terminology or `<prediction_json>`.'
      : requestedMode === 'football'
        ? '\n\nMode Override: FOOTBALL INTELLIGENCE MODE is active. Use the football tools for match analysis and multi-market selection.'
        : '';

  const languageDirective = `\n\nLanguage & Regional Directive: Detected user language is **${langInfo.label} (${effectiveLang})**. Mirror the user's language (Zambian English, Nyanja, Bemba, or code-switched blend) smoothly, keep standard football market names clear, express all times in **CAT (Africa/Lusaka, HH:mm CAT)**, and default monetary examples to **ZMW (Kwacha)**.`;

  const blendDirective = options.conversationalBlend
    ? '\n\nConversational Blend Rule: The user asked an open/conversational question about a team with an active or upcoming fixture. Start with a warm, natural 1-2 sentence human opening acknowledging their question before transitioning smoothly into the empirical breakdown and `<prediction_json>`.'
    : '';

  const recallNote =
    typeof options.historicalRecallContext === 'string' && options.historicalRecallContext.trim()
      ? `\n\nHistorical Memory Recall (from prior verified runs & outcome ledger — use as supporting context alongside live retrieved sources):\n${options.historicalRecallContext.trim()}`
      : '';

  const stripMatchNoise = (raw) =>
    String(raw || '')
      .replace(
        /\b(please|can you|could you|give me|tell me|what is|which is|the easiest|easiest|safest|best|predict|prediction|analyze|analysis|preview|outcome|result|pick|bet|markets?|across|from|all|available|hope you understand|tonight|today|tomorrow|who wins|who will win|nifuna|ndifuna|ndefwaya|tiuzeni|lero|lelo|usiku|bwanji|shani|zikomo|natotela|mukwai|ya|za|pa|ma|ama|odds)\b/gi,
        ' ',
      )
      .replace(/\b(?:and|or|then|for|on|in|at|the)\s*$/gi, '')
      .replace(/^\s*(?:and|or|for|on|in|at|the)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

  const cleanQueryForMatch = stripMatchNoise(userMessage);
  const parsedMatchup =
    cleanQueryForMatch.match(
      /([A-Za-z0-9\s.'-]{2,34}?)\s+(?:vs\.?|versus|against|v|-)\s+([A-Za-z0-9\s.'-]{2,34}?)(?:\s*\(([^)]+)\)|[:?,]|$)/i,
    ) ||
    userMessage.match(
      /([A-Za-z0-9\s.'-]{2,34}?)\s+(?:vs\.?|versus|against|v)\s+([A-Za-z0-9\s.'-]{2,34}?)(?:\s*\(([^)]+)\)|[:?,]|$)/i,
    );

  const stripTrailingNoise = (raw) =>
    stripMatchNoise(
      String(raw || '').split(
        /\b(?:stats|odds|injuries|lineup|form|compare|premier league|la liga|serie a|bundesliga|ligue 1|champions league|zambia super league)\b/i,
      )[0],
    );

  const hintHome = (
    typeof options.homeTeam === 'string' && options.homeTeam.trim()
      ? options.homeTeam.trim()
      : stripTrailingNoise(parsedMatchup?.[1])
  )
    .replace(/[.!?,;:]+$/, '')
    .trim();
  const hintAway = (
    typeof options.awayTeam === 'string' && options.awayTeam.trim()
      ? options.awayTeam.trim()
      : stripTrailingNoise(parsedMatchup?.[2])
  )
    .replace(/[.!?,;:]+$/, '')
    .trim();
  const hintComp =
    typeof options.competition === 'string' && options.competition.trim()
      ? options.competition.trim()
      : parsedMatchup?.[3]?.trim() || '';

  const sqliteMemory =
    requestedMode !== 'general'
      ? buildHistoricalContext({
          homeTeam: hintHome,
          awayTeam: hintAway,
          competition: hintComp,
        })
      : { block: '', hasHistory: false };

  const activeLiveMatch =
    requestedMode !== 'general'
      ? findLiveMatchContext({
          homeTeam: hintHome,
          awayTeam: hintAway,
          query: userMessage,
        })
      : null;

  const liveMatchBlock = activeLiveMatch
    ? `\n\n${formatLiveMatchForPrompt(activeLiveMatch)}`
    : '';
  const memoryBlock = sqliteMemory.hasHistory ? `\n\n${sqliteMemory.block}` : '';

  const systemInstruction = `${UNIFIED_ASSISTANT_SYSTEM_PROMPT}\n\n${lusakaNow.promptLine}${languageDirective}${modeDirective}${blendDirective}${liveMatchBlock}${memoryBlock}${recallNote}`;

  const contents = [
    ...normalizeHistory(chatHistory),
    { role: 'user', parts: [{ text: userMessage.trim() }] },
  ];

  const activeDeclarations =
    requestedMode === 'general' ? [WEB_SEARCH_TOOL] : UNIFIED_TOOL_DECLARATIONS;
  const tools = [{ functionDeclarations: activeDeclarations }];

  const globalSources = [];
  const urlToCitationIndex = new Map();
  const toolTrace = [];
  let matchContext = null;
  let calibratedBrain = null;

  const runBrainHook =
    typeof options.runBrainAnalysis === 'function' ? options.runBrainAnalysis : null;

  function formatBrainAnalysisBlock(brain) {
    if (!brain) return '';
    const easy = brain.easiestOutcome;
    const alts = Array.isArray(brain.easyAlternatives)
      ? brain.easyAlternatives
          .map((a) => `${a.selection} [${a.marketCategory}] (${a.probability}%)`)
          .join(' | ')
      : '';
    const pillars = brain.intelligencePillars;
    const marketsList = Array.isArray(brain.predictionCard?.allAnalyzedMarkets)
      ? brain.predictionCard.allAnalyzedMarkets
          .map((m) => `${m.category}: ${m.selection} (${m.confidence} — ${m.verdict})`)
          .join(' | ')
      : '';
    return [
      '<brain_engine_analysis>',
      `Match: ${brain.homeTeam?.name} vs ${brain.awayTeam?.name} (${brain.competition})`,
      `Evidence Gate: ${brain.decision} | Completeness: ${brain.statsCompleteness}/100 | Walk-Forward Baseline: ${brain.calibrationMetrics?.walkForwardMatches || 0} matches`,
      pillars
        ? `4-Pillar Fusion: Brain [${pillars.brain}] | Historical [${pillars.historical}] | Football API [${pillars.footballApi}] | Web Search [${pillars.webSearch}]`
        : null,
      `Calibrated 1X2 Probabilities: Home ${brain.probabilities?.home}%, Draw ${brain.probabilities?.draw}%, Away ${brain.probabilities?.away}%`,
      `Poisson Expected Goals: ${brain.expectedGoals?.home} - ${brain.expectedGoals?.away} | BTTS Yes: ${brain.probabilities?.bttsYes}% | Over 2.5: ${brain.probabilities?.over25}%`,
      easy
        ? `EASIEST OUTCOME (ALL MARKETS): ${easy.selection} [${easy.marketCategory}] — ${easy.probability}% (Fair ${easy.fairOdds}, Tier: ${easy.difficultyTier}) | Why: ${easy.reason}`
        : null,
      alts ? `Runner-up Easy Markets: ${alts}` : null,
      `Best Evidence Pick: ${brain.selectedMarket} — ${brain.selectedSelection} (${brain.confidence}%)`,
      marketsList ? `All Scanned Markets: ${marketsList}` : null,
      `Engine Note: ${brain.explanation}`,
      '</brain_engine_analysis>',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const startedChatAt = Date.now();
  let currentContents = [...contents];
  let finalResponse = null;
  let llmError = llmInitError;

  // Support up to 2 tool-calling rounds, short-circuiting after comprehensive match lookup.
  // If the upstream LLM fails (e.g., 503 overload), log warning and fall through to the 4-pillar deterministic engine.
  if (ai) {
    try {
      for (let round = 0; round < 2; round += 1) {
        if (round > 0 && Date.now() - startedChatAt > 20000) {
          break;
        }

        const response = await generateContentWithRetry(ai, {
          model,
          contents: currentContents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction,
            tools,
          },
        });

        const candidateContent = response.candidates?.[0]?.content;
        const functionCalls =
          response.functionCalls && response.functionCalls.length > 0
            ? response.functionCalls
            : (candidateContent?.parts || [])
                .filter((p) => p.functionCall)
                .map((p) => p.functionCall);

        if (!functionCalls || functionCalls.length === 0) {
          finalResponse = response;
          break;
        }

    const executedCalls = await Promise.all(
      functionCalls.map(async (fc) => {
        const startedAt = Date.now();
        const args = fc.args || {};

        if (fc.name === 'web_search') {
          const query =
            typeof args.query === 'string' && args.query.trim()
              ? args.query.trim()
              : userMessage.trim();
          const topic =
            typeof options.topic === 'string' && options.topic !== 'general'
              ? options.topic
              : typeof args.topic === 'string'
                ? args.topic.trim()
                : 'general';
          const timeRange =
            typeof options.timeRange === 'string' && options.timeRange
              ? options.timeRange
              : typeof args.time_range === 'string'
                ? args.time_range.trim()
                : null;

          const searchRes = await searchWeb({
            query,
            mode: requestedMode === 'football' ? 'auto' : 'general',
            topic,
            timeRange,
            includeDomains: Array.isArray(options.includeDomains) ? options.includeDomains : undefined,
            excludeDomains: Array.isArray(options.excludeDomains) ? options.excludeDomains : undefined,
            provider: options.provider,
            deepAnalysis:
              typeof options.deepAnalysis === 'boolean' ? options.deepAnalysis : undefined,
            maxResults: Number(options.maxResults) || 5,
            bypassCache: Boolean(options.bypassCache),
          });

          return {
            fc,
            result: searchRes,
            latencyMs: Date.now() - startedAt,
          };
        }

        if (fc.name === 'get_football_match_data') {
          const homeTeam = typeof args.home_team === 'string' ? args.home_team.trim() : '';
          const awayTeam = typeof args.away_team === 'string' ? args.away_team.trim() : '';
          const league = typeof args.league === 'string' ? args.league.trim() : '';
          const date = typeof args.date === 'string' ? args.date.trim() : '';

          const data =
            homeTeam && awayTeam
              ? await getMatchPredictionContext({
                  homeTeam,
                  awayTeam,
                  competition: league,
                  date,
                  bypassCache: Boolean(options.bypassCache),
                })
              : await getFixturesAndLiveScores({
                  date,
                  league,
                  team: homeTeam || awayTeam,
                  bypassCache: Boolean(options.bypassCache),
                });

          if (homeTeam && awayTeam) {
            matchContext = data;
          }

          return {
            fc,
            result: data,
            latencyMs: Date.now() - startedAt,
          };
        }

        if (fc.name === 'generate_accumulator_slip') {
          const accRes = await executeAccumulatorSlipTool(args, options);
          return {
            fc,
            result: accRes,
            latencyMs: Date.now() - startedAt,
          };
        }

        // `search_football_intel`
        const query =
          typeof args.query === 'string' && args.query.trim()
            ? args.query.trim()
            : userMessage.trim();
        const focus = typeof args.focus === 'string' ? args.focus.trim() : 'stats';
        const effectiveDeep =
          typeof options.deepAnalysis === 'boolean'
            ? options.deepAnalysis
            : typeof args.deep_search === 'boolean'
              ? args.deep_search
              : undefined;

        const searchRes = await searchWeb({
          query,
          mode: 'football',
          focus,
          provider: options.provider,
          deepAnalysis: effectiveDeep,
          maxResults: Number(options.maxResults) || 6,
          bypassCache: Boolean(options.bypassCache),
        });

        return {
          fc,
          result: searchRes,
          latencyMs: Date.now() - startedAt,
        };
      }),
    );

    const responseParts = executedCalls.map(({ fc, result, latencyMs }) => {
      const formattedContext = registerToolSourcesAndBuildContext(
        result,
        globalSources,
        urlToCitationIndex,
      );

      toolTrace.push({
        tool: fc.name,
        args: fc.args || {},
        ok: Boolean(result.ok),
        provider: result.provider || result.structuredProvider || result.source || 'web_fallback',
        cached: Boolean(result.cached),
        latencyMs: result.cached ? 0 : latencyMs,
        sourceCount: Array.isArray(result.sources) ? result.sources.length : 0,
        footballEnriched: Boolean(
          result.footballEnriched ||
            fc.name === 'get_football_match_data' ||
            fc.name === 'generate_accumulator_slip',
        ),
        deepSearchUsed:
          typeof result.deepSearchUsed === 'boolean'
            ? result.deepSearchUsed
            : fc.name === 'get_football_match_data' || fc.name === 'generate_accumulator_slip',
        deepSearchReason:
          result.deepSearchReason ||
          (fc.name === 'get_football_match_data'
            ? '3-channel multi-market deep search (stats, odds, injuries)'
            : undefined),
        verifiedArticleCount: Number(result.verifiedArticleCount) || 0,
        attempts: result.attempts || [],
        llmContext: formattedContext,
      });

      return {
        functionResponse: {
          id: fc.id,
          name: fc.name,
          response: {
            ok: Boolean(result.ok),
            cached: Boolean(result.cached),
            context: formattedContext,
            sourceCount: Array.isArray(result.sources) ? result.sources.length : 0,
            limitations: result.limitations || [],
          },
        },
      };
    });

    currentContents = [
      ...currentContents,
      ...(candidateContent ? [candidateContent] : []),
      {
        role: 'user',
        parts: responseParts,
      },
    ];

        // If comprehensive multi-market match data or accumulator data already succeeded,
        // proceed directly to final synthesis instead of burning an extra Round 1 tool call.
        const gotComprehensiveMatchData = executedCalls.some(
          (c) =>
            (c.fc.name === 'get_football_match_data' || c.fc.name === 'generate_accumulator_slip') &&
            c.result?.ok,
        );
        if (gotComprehensiveMatchData) {
          break;
        }
      }
    } catch (loopErr) {
      llmError = loopErr;
      logger.warn(
        'LLM tool-calling phase unavailable; switching to 4-pillar direct execution',
        loopErr instanceof Error ? loopErr.message : String(loopErr),
      );
    }
  }

  let usedFootballTools = toolTrace.some((t) => t.tool !== 'web_search');

  // Guarantee ALL 4 PILLARS when a specific football match is requested even if the model skipped `get_football_match_data`
  let brainHome = matchContext?.homeTeam || hintHome;
  let brainAway = matchContext?.awayTeam || hintAway;
  let brainComp = matchContext?.competition || hintComp;

  if (requestedMode !== 'general' && brainHome && brainAway && !matchContext) {
    try {
      const apiStartedAt = Date.now();
      const forcedContext = await Promise.race([
        getMatchPredictionContext({
          homeTeam: brainHome,
          awayTeam: brainAway,
          competition: brainComp,
          bypassCache: Boolean(options.bypassCache),
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
      if (forcedContext) {
        matchContext = forcedContext;
        brainHome = forcedContext.homeTeam || brainHome;
        brainAway = forcedContext.awayTeam || brainAway;
        brainComp = forcedContext.competition || brainComp;
        const formattedApiContext = registerToolSourcesAndBuildContext(
          forcedContext,
          globalSources,
          urlToCitationIndex,
        );
        toolTrace.push({
          tool: 'get_football_match_data',
          args: { home_team: brainHome, away_team: brainAway, league: brainComp },
          ok: Boolean(forcedContext.ok),
          provider: forcedContext.structuredProvider || 'web_fallback',
          cached: Boolean(forcedContext.cached),
          latencyMs: forcedContext.cached ? 0 : Date.now() - apiStartedAt,
          sourceCount: Array.isArray(forcedContext.sources) ? forcedContext.sources.length : 0,
          footballEnriched: true,
          deepSearchUsed: true,
          deepSearchReason: '3-channel multi-market deep search (stats, odds, injuries) + Football API',
          attempts: [],
          llmContext: formattedApiContext,
        });
        usedFootballTools = true;
      }
    } catch (apiErr) {
      logger.warn('Auto match context enrichment warning', apiErr instanceof Error ? apiErr.message : String(apiErr));
    }
  }

  // Pillar 2: Historical SQLite archive (re-evaluate with final canonical home/away names)
  const finalHistory =
    requestedMode !== 'general' && brainHome && brainAway
      ? buildHistoricalContext({ homeTeam: brainHome, awayTeam: brainAway, competition: brainComp })
      : sqliteMemory;
  if (requestedMode !== 'general' && finalHistory?.hasHistory) {
    toolTrace.push({
      tool: 'historical_memory',
      args: { homeTeam: brainHome, awayTeam: brainAway, competition: brainComp },
      ok: true,
      provider: 'sqlite-archive',
      cached: true,
      latencyMs: 0,
      sourceCount: 0,
      footballEnriched: true,
      deepSearchUsed: false,
      attempts: [],
      llmContext: finalHistory.block,
    });
  }

  // Pillar 1: Fuse Brain Engine quantitative analysis BEFORE final Gemini synthesis whenever a match is identified
  if (requestedMode !== 'general' && runBrainHook && brainHome && brainAway && !calibratedBrain) {
    try {
      calibratedBrain = await runBrainHook({
        homeTeam: brainHome,
        awayTeam: brainAway,
        competition: brainComp,
        kickoffUtc: matchContext?.kickoffUtc || undefined,
        matchContext,
      });
      if (calibratedBrain?.easiestOutcome) {
        toolTrace.push({
          tool: 'calibrated_brain_engine',
          args: { homeTeam: brainHome, awayTeam: brainAway, competition: brainComp },
          ok: true,
          provider: 'apex90-brain-sqlite',
          cached: false,
          latencyMs: 0,
          sourceCount: 0,
          footballEnriched: true,
          deepSearchUsed: false,
          attempts: [],
          llmContext: formatBrainAnalysisBlock(calibratedBrain),
        });
      }
    } catch (brainErr) {
      logger.warn('Pre-synthesis Brain Engine warning', brainErr instanceof Error ? brainErr.message : String(brainErr));
    }
  }

  // If LLM tool-calling didn't run or couldn't fetch non-single-match football/general web context, pull live data directly
  if (llmError && toolTrace.length === 0 && !(brainHome && brainAway)) {
    const looksLikeFixturesQuery =
      requestedMode !== 'general' &&
      /\b(fixture|fixtures|schedule|scores?|today|tonight|live|standings|table|premier league|champions league|la liga|serie a|bundesliga|ligue 1|europa|football|soccer)\b/i.test(
        userMessage,
      );

    if (looksLikeFixturesQuery) {
      try {
        const startedAt = Date.now();
        const fixRes = await getFixturesAndLiveScores({
          bypassCache: Boolean(options.bypassCache),
        });
        const formattedFix = registerToolSourcesAndBuildContext(
          fixRes,
          globalSources,
          urlToCitationIndex,
        );
        toolTrace.push({
          tool: 'get_football_match_data',
          args: { query: userMessage.trim() },
          ok: Boolean(fixRes.ok),
          provider: fixRes.structuredProvider || fixRes.provider || 'football_api',
          cached: Boolean(fixRes.cached),
          latencyMs: fixRes.cached ? 0 : Date.now() - startedAt,
          sourceCount: Array.isArray(fixRes.sources) ? fixRes.sources.length : 0,
          footballEnriched: true,
          deepSearchUsed: false,
          attempts: [],
          llmContext: formattedFix,
        });
        usedFootballTools = true;
      } catch (fixErr) {
        logger.warn('Fallback fixtures lookup warning', fixErr instanceof Error ? fixErr.message : String(fixErr));
      }
    }

    const shouldRunWebFallback =
      requestedMode === 'general'
        ? userMessage.trim().split(/\s+/).length >= 3 || /\b(news|latest|what|who|why|how|when|where|price|score|result)\b/i.test(userMessage)
        : true;

    if (shouldRunWebFallback) {
      try {
        const startedAt = Date.now();
        const webRes = await searchWeb({
          query: userMessage.trim(),
          mode: requestedMode === 'general' ? 'general' : 'football',
          topic: options.topic || 'general',
          timeRange: options.timeRange || undefined,
          maxResults: 5,
          bypassCache: Boolean(options.bypassCache),
        });
        const formattedWeb = registerToolSourcesAndBuildContext(
          webRes,
          globalSources,
          urlToCitationIndex,
        );
        toolTrace.push({
          tool: requestedMode === 'general' ? 'web_search' : 'search_football_intel',
          args: { query: userMessage.trim() },
          ok: Boolean(webRes.ok),
          provider: webRes.provider || 'web_fallback',
          cached: Boolean(webRes.cached),
          latencyMs: webRes.cached ? 0 : Date.now() - startedAt,
          sourceCount: Array.isArray(webRes.sources) ? webRes.sources.length : 0,
          footballEnriched: requestedMode !== 'general',
          deepSearchUsed: false,
          attempts: webRes.attempts || [],
          llmContext: formattedWeb,
        });
        if (requestedMode !== 'general') usedFootballTools = true;
      } catch (webErr) {
        logger.warn('Fallback web search warning', webErr instanceof Error ? webErr.message : String(webErr));
      }
    }
  }

  // If Gemini bypassed tools or needs synthesis grounded in the newly computed Brain + Historical + Live Search block, synthesize once
  const brainBlock = formatBrainAnalysisBlock(calibratedBrain);
  const refreshedHistoryBlock =
    requestedMode !== 'general' && finalHistory?.hasHistory && !sqliteMemory.hasHistory
      ? finalHistory.block
      : '';
  const apiContextInjection =
    matchContext?.llmContext && !currentContents.some((c) => JSON.stringify(c).includes(matchContext.homeTeam))
      ? `\n\n<football_api_and_web_context>\n${matchContext.llmContext}\n</football_api_and_web_context>`
      : '';
  const effectiveSystemInstruction = `${systemInstruction}${refreshedHistoryBlock ? `\n\n${refreshedHistoryBlock}` : ''}${apiContextInjection}${brainBlock ? `\n\n${brainBlock}` : ''}`;

  if (
    ai &&
    !llmError &&
    (!finalResponse ||
      !(finalResponse.text || '').trim() ||
      (calibratedBrain && !finalResponse.text?.includes(calibratedBrain.easiestOutcome?.selection)))
  ) {
    const synthesisPrompt =
      usedFootballTools || calibratedBrain
        ? 'Using ONLY the retrieved Football API, Web Search, Historical Memory, and `<brain_engine_analysis>` above, write a concise summarized football prediction (lead with the **Easiest Outcome** across all markets + top safer alternatives and **Best Evidence Pick**, followed by concise bullets for Brain Edge, Historical & Football API Form, and Live Web News/Risk under 170 words) with inline [1], [2] citations, and append `<prediction_json>...</prediction_json>` if evaluating one specific match.'
        : 'Using ONLY the search results retrieved above, write a direct, concise answer to the user query with inline [1], [2] citations.';

    try {
      finalResponse = await generateContentWithRetry(ai, {
        model,
        contents: [
          ...currentContents,
          {
            role: 'user',
            parts: [{ text: synthesisPrompt }],
          },
        ],
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: effectiveSystemInstruction,
        },
      });
    } catch (synthErr) {
      llmError = synthErr;
      logger.warn(
        'LLM synthesis unavailable; falling back to deterministic 4-pillar report',
        synthErr instanceof Error ? synthErr.message : String(synthErr),
      );
    }
  }

  let rawText = (finalResponse?.text || '').trim();
  if (!rawText) {
    const deterministicText = buildDeterministicSynthesis({
      requestedMode,
      calibratedBrain,
      matchContext,
      finalHistory,
      activeLiveMatch,
      globalSources,
      toolTrace,
      userMessage,
    });
    if (deterministicText) {
      rawText = deterministicText;
    } else if (llmError) {
      throw llmError;
    }
  }

  const totalLatencyMs = toolTrace.reduce((sum, t) => sum + (t.latencyMs || 0), 0);
  const providersList = [...new Set(toolTrace.map((t) => t.provider).filter(Boolean))];

  const parsedInline =
    requestedMode === 'general'
      ? { cleanText: expandMultiCitations(rawText.replace(/<prediction_json>[\s\S]*?<\/prediction_json>/gi, '').trim()), structuredOutput: null }
      : parseInlinePredictionJson(rawText, matchContext, globalSources);

  const cleanText = parsedInline.cleanText;

  let structuredOutput = parsedInline.structuredOutput;
  if (!structuredOutput && requestedMode !== 'general') {
    if (calibratedBrain?.predictionCard) {
      structuredOutput = buildCardFromCalibratedBrain(calibratedBrain, matchContext, globalSources);
    } else if (ai && !llmError) {
      structuredOutput = await extractPredictionFallback({
        ai,
        model,
        userMessage,
        finalText: cleanText,
        matchContext,
        globalSources,
      });
    }
  }

  if (activeLiveMatch?.isLive && structuredOutput?.predictionCard) {
    const minStr =
      activeLiveMatch.elapsedMinute !== null && activeLiveMatch.elapsedMinute !== undefined
        ? `${activeLiveMatch.elapsedMinute}'`
        : activeLiveMatch.status;
    structuredOutput.predictionCard.kickoff = `LIVE ${minStr} · ${activeLiveMatch.score.home}-${activeLiveMatch.score.away}`;
  }

  if (structuredOutput?.predictionCard) {
    const card = structuredOutput.predictionCard;
    logger.predict(
      `${card.homeTeam?.name} vs ${card.awayTeam?.name}`,
      `${card.bestEvidencePick?.marketCategory || 'Market'}: ${card.bestEvidencePick?.selection || card.picks?.primary?.value}`,
      card.bestEvidencePick?.confidence || 'n/a',
      activeLiveMatch?.isLive ? 'IN_PLAY' : card.riskLevel || 'VERDICT',
    );
  }

  return {
    brand: APEX90_BRAND.name,
    tagline: APEX90_BRAND.tagline,
    text: cleanText,
    sources: globalSources,
    matchContext,
    calibratedBrain,
    liveMatch: activeLiveMatch,
    predictionCard: structuredOutput?.predictionCard || null,
    predictionJson: structuredOutput?.predictionJson || null,
    toolTrace,
    meta: {
      didSearch: toolTrace.length > 0,
      mode: usedFootballTools || structuredOutput ? 'football' : requestedMode === 'football' ? 'football' : 'general',
      searchQuery:
        toolTrace
          .map(
            (t) =>
              t.args?.query ||
              `${t.args?.home_team || ''} vs ${t.args?.away_team || ''}`.trim() ||
              t.args?.league ||
              t.tool,
          )
          .join(' | ') || null,
      provider: providersList.join(', ') || null,
      cached: toolTrace.length > 0 && toolTrace.every((t) => t.cached),
      searchLatencyMs: totalLatencyMs,
      llmContext:
        toolTrace.map((t) => `[${t.tool}]\n${t.llmContext}`).join('\n\n---\n\n') || null,
      searchError: null,
    },
  };
}

function buildDeterministicSynthesis({
  requestedMode,
  calibratedBrain,
  matchContext,
  finalHistory,
  activeLiveMatch,
  globalSources,
  toolTrace,
}) {
  const safeSources = globalSources.map(toSafeHttpSource).filter(Boolean);
  const citationTags = safeSources
    .slice(0, 3)
    .map((_, idx) => `[${idx + 1}]`)
    .join(' ');

  if (requestedMode !== 'general' && calibratedBrain) {
    const homeName = calibratedBrain.homeTeam?.name || matchContext?.homeTeam || 'Home';
    const awayName = calibratedBrain.awayTeam?.name || matchContext?.awayTeam || 'Away';
    const competition = calibratedBrain.competition || matchContext?.competition || 'Football';
    const easy = calibratedBrain.easiestOutcome;
    const alts = Array.isArray(calibratedBrain.easyAlternatives)
      ? calibratedBrain.easyAlternatives
          .slice(0, 3)
          .map((a) => `${a.selection} (${a.probability}%)`)
          .join(' · ')
      : '';
    const probs = calibratedBrain.probabilities || {};
    const xg = calibratedBrain.expectedGoals || {};
    const homeFormArr = parseFormArray(
      matchContext?.homeForm?.overallLast5?.form || calibratedBrain.homeTeam?.form,
    );
    const awayFormArr = parseFormArray(
      matchContext?.awayForm?.overallLast5?.form || calibratedBrain.awayTeam?.form,
    );
    const homeFormStr = homeFormArr.length ? homeFormArr.join('-') : 'n/a';
    const awayFormStr = awayFormArr.length ? awayFormArr.join('-') : 'n/a';
    const ms = matchContext?.mismatchAnalysis?.mismatchSummary || {};
    const mismatchNote =
      ms.homeStrong?.[0] || ms.awayWeak?.[0] || ms.awayStrong?.[0] || safeSources[0]?.title || '';

    const liveBanner = activeLiveMatch?.isLive
      ? `\n- **Live In-Play:** ${activeLiveMatch.elapsedMinute ?? activeLiveMatch.status}' · **${activeLiveMatch.score?.home ?? 0}-${activeLiveMatch.score?.away ?? 0}**`
      : '';

    const lines = [
      `### ${homeName} vs ${awayName} (${competition})`,
      '',
      easy
        ? `**Easiest Outcome (All Markets):** **${easy.selection}** (${easy.marketCategory}) — **${easy.probability}%** (Fair ${easy.fairOdds} · ${easy.difficultyTier}). ${easy.reason}${citationTags ? ` ${citationTags}` : ''}`
        : null,
      alts ? `**Safer Alternatives:** ${alts}` : null,
      `**Best Evidence Pick:** **${calibratedBrain.selectedSelection}** (${calibratedBrain.selectedMarket}) — **${calibratedBrain.confidence}%** · Gate: **${calibratedBrain.decisionBadgeLabel || calibratedBrain.decision}**`,
      '',
      `- **Brain & Model Edge:** 1X2: ${homeName} ${Math.round(probs.home || 0)}% | Draw ${Math.round(probs.draw || 0)}% | ${awayName} ${Math.round(probs.away || 0)}% · xG ${xg.home ?? '-'}-${xg.away ?? '-'} · BTTS Yes ${probs.bttsYes ?? '-'}% · Over 2.5 ${probs.over25 ?? '-'}% (${calibratedBrain.statsCompleteness}/100 completeness).`,
      `- **Historical & Football API Form:** ${homeName} [${homeFormStr}] (${calibratedBrain.homeTeam?.sampleSize || 0} stored matches) vs ${awayName} [${awayFormStr}] (${calibratedBrain.awayTeam?.sampleSize || 0} stored matches).${finalHistory?.hasHistory ? ' Grounded in SQLite H2H/archive.' : ''}${liveBanner}`,
      `- **Live Web & Risk (${calibratedBrain.predictionCard?.riskLevel || 'Medium'}):** ${mismatchNote ? `${mismatchNote}. ` : ''}${calibratedBrain.explanation || 'Evaluated across Brain, SQLite Historical Memory, Football API, and Live Web Search.'}${citationTags ? ` ${citationTags}` : ''}`,
    ].filter((line) => line !== null);

    return lines.join('\n');
  }

  if (requestedMode !== 'general' && (matchContext?.llmContext || toolTrace.length > 0)) {
    const contextSnippet =
      matchContext?.llmContext ||
      toolTrace
        .map((t) => t.llmContext)
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 1200);
    if (safeSources.length > 0) {
      const bullets = safeSources
        .slice(0, 5)
        .map((s, idx) => `- **${s.title}**${s.snippet ? ` — ${s.snippet.slice(0, 180)}` : ''} [${idx + 1}]`)
        .join('\n');
      return `### Apex 90 Live Football Intelligence\n\n${bullets}`;
    }
    if (contextSnippet) {
      return `### Apex 90 Football Context\n\n${contextSnippet}`;
    }
  }

  if (safeSources.length > 0) {
    const bullets = safeSources
      .slice(0, 5)
      .map((s, idx) => `- **${s.title}**${s.snippet ? ` — ${s.snippet.slice(0, 200)}` : ''} [${idx + 1}]`)
      .join('\n');
    return `Here are the latest verified web search findings:\n\n${bullets}`;
  }

  return null;
}

function buildCardFromCalibratedBrain(calibratedBrain, matchContext, globalSources) {
  const baseCard = calibratedBrain?.predictionCard;
  if (!baseCard) return null;

  const safeSources = (globalSources && globalSources.length > 0
    ? globalSources
    : Array.isArray(baseCard.sources)
      ? baseCard.sources
      : []
  )
    .map(toSafeHttpSource)
    .filter(Boolean)
    .slice(0, 6)
    .map((s, idx) => ({ index: idx + 1, ...s }));

  const fallbackMismatch = matchContext?.mismatchAnalysis?.mismatchSummary || {};
  const existingMismatch = baseCard.mismatchSummary || {};
  const mismatchSummary = {
    homeStrong: sanitizeStringArray(existingMismatch.homeStrong, fallbackMismatch.homeStrong),
    homeWeak: sanitizeStringArray(existingMismatch.homeWeak, fallbackMismatch.homeWeak),
    awayStrong: sanitizeStringArray(existingMismatch.awayStrong, fallbackMismatch.awayStrong),
    awayWeak: sanitizeStringArray(existingMismatch.awayWeak, fallbackMismatch.awayWeak),
  };

  const homeHistory = Array.isArray(matchContext?.homeForm?.overallLast5?.matchHistory)
    ? matchContext.homeForm.overallLast5.matchHistory.slice(0, 5)
    : baseCard.homeTeam?.performanceHistory;
  const awayHistory = Array.isArray(matchContext?.awayForm?.overallLast5?.matchHistory)
    ? matchContext.awayForm.overallLast5.matchHistory.slice(0, 5)
    : baseCard.awayTeam?.performanceHistory;

  const predictionCard = {
    ...baseCard,
    homeTeam: {
      ...baseCard.homeTeam,
      ...(Array.isArray(homeHistory) && homeHistory.length > 0
        ? { performanceHistory: homeHistory }
        : {}),
    },
    awayTeam: {
      ...baseCard.awayTeam,
      ...(Array.isArray(awayHistory) && awayHistory.length > 0
        ? { performanceHistory: awayHistory }
        : {}),
    },
    mismatchSummary,
    sources: safeSources,
  };

  const predictionJson = {
    match: `${predictionCard.homeTeam?.name} vs ${predictionCard.awayTeam?.name}`,
    competition: predictionCard.competition,
    kickoff: predictionCard.kickoff,
    mismatchSummary,
    ...(predictionCard.easiestOutcome ? { easiestOutcome: predictionCard.easiestOutcome } : {}),
    bestEvidencePick: predictionCard.bestEvidencePick,
    allAnalyzedMarkets: predictionCard.allAnalyzedMarkets,
    sources: safeSources.map((s) => ({
      title: s.title,
      url: s.url,
      domain: s.domain,
    })),
  };

  return { predictionCard, predictionJson };
}

function toSafeHttpSource(src) {
  if (!src?.url || typeof src.url !== 'string') return null;
  try {
    const parsed = new URL(src.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return {
      title: String(src.title || parsed.hostname).trim(),
      url: parsed.toString(),
      domain: parsed.hostname.replace(/^www\./, ''),
      favicon: typeof src.favicon === 'string' ? src.favicon : undefined,
      provider: typeof src.provider === 'string' ? src.provider : undefined,
      verified: Boolean(src.verified),
      snippet: typeof src.snippet === 'string' ? src.snippet : undefined,
      publishedAt: src.publishedAt ?? null,
    };
  } catch {
    return null;
  }
}

function toTeamShortCode(name, suggested) {
  const cleanSuggested =
    typeof suggested === 'string'
      ? suggested.replace(/[^A-Za-z0-9]/g, '').slice(0, 4).toUpperCase()
      : '';
  if (cleanSuggested.length >= 2) return cleanSuggested.slice(0, 3);
  const words = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    const initials = words
      .map((w) => w[0])
      .join('')
      .replace(/[^A-Za-z]/g, '')
      .toUpperCase();
    if (initials.length >= 2) return initials.slice(0, 3);
  }
  const letters = String(name || '')
    .replace(/[^A-Za-z]/g, '')
    .toUpperCase();
  return (letters.slice(0, 3) || 'TM').padEnd(2, 'X');
}

function parseFormArray(rawForm) {
  const tokens = Array.isArray(rawForm)
    ? rawForm
    : typeof rawForm === 'string'
      ? rawForm.toUpperCase().split(/[^WDL]*|(?=[WDL])/)
      : [];
  const valid = [];
  for (const item of tokens) {
    const ch = String(item || '').trim().toUpperCase();
    if (ch === 'W' || ch === 'D' || ch === 'L') {
      valid.push(ch);
    }
  }
  return valid.slice(-5);
}

function parsePercentNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const cleaned = String(raw ?? '').replace(/[^0-9.-]/g, '');
  const val = Number.parseFloat(cleaned);
  return Number.isFinite(val) ? val : 0;
}

function normalizeProbabilities(homeRaw, drawRaw, awayRaw) {
  const h = Math.max(0, parsePercentNumber(homeRaw));
  const d = Math.max(0, parsePercentNumber(drawRaw));
  const a = Math.max(0, parsePercentNumber(awayRaw));
  const total = h + d + a;
  if (total <= 0) return null;

  const exact = [
    (h / total) * 100,
    (d / total) * 100,
    (a / total) * 100,
  ];
  const floored = exact.map((v) => Math.floor(v));
  const remainder = 100 - floored.reduce((acc, v) => acc + v, 0);
  const order = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx] }))
    .sort((x, y) => y.frac - x.frac);

  for (let i = 0; i < remainder; i += 1) {
    floored[order[i % 3].idx] += 1;
  }

  return {
    home: floored[0],
    draw: floored[1],
    away: floored[2],
  };
}

function sanitizeRiskLevel(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (lower.includes('low')) return 'Low';
  if (lower.includes('high')) return 'High';
  return 'Medium';
}

function formatKickoffLabel(isoOrText) {
  if (!isoOrText || typeof isoOrText !== 'string') return 'Kickoff TBC';
  const trimmed = isoOrText.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed) && /^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    return formatZambiaDateTimeCAT(trimmed);
  }
  return trimmed;
}

function expandMultiCitations(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, inner) =>
    inner
      .split(/\s*,\s*/)
      .filter(Boolean)
      .map((n) => `[${n}]`)
      .join(' '),
  );
}

function sanitizeStringArray(arr, fallback = []) {
  const list = Array.isArray(arr)
    ? arr
        .map((item) => expandMultiCitations(String(item || '').replace(/<[^>]*>/g, '').trim()))
        .filter(Boolean)
    : [];
  if (list.length > 0) return list.slice(0, 5);
  return Array.isArray(fallback) ? fallback.slice(0, 5) : [];
}

function buildNormalizedPredictionArtifacts(parsed, cleanBodyText, matchContext, globalSources) {
  if (!parsed || parsed.isSingleMatchPrediction === false || parsed.is_single_match_prediction === false) {
    return null;
  }

  let homeName = String(parsed.homeTeamName || parsed.home_team_name || matchContext?.homeTeam || '').trim();
  let awayName = String(parsed.awayTeamName || parsed.away_team_name || matchContext?.awayTeam || '').trim();
  if ((!homeName || !awayName) && typeof parsed.match === 'string' && parsed.match.includes(' vs ')) {
    const parts = parsed.match.split(/\s+vs\.?\s+/i);
    if (parts.length >= 2) {
      homeName = homeName || parts[0].trim();
      awayName = awayName || parts[1].trim();
    }
  }

  const probObj = parsed.probabilities || {};
  const probabilities = normalizeProbabilities(
    probObj.home ?? parsed.prob_home,
    probObj.draw ?? parsed.prob_draw,
    probObj.away ?? parsed.prob_away,
  );
  if (!homeName || !awayName || !probabilities) return null;

  const competition = String(parsed.competition || matchContext?.competition || 'Football Match').trim();
  const kickoff = formatKickoffLabel(matchContext?.kickoffUtc || parsed.kickoff);

  const structuredHomeForm = parseFormArray(matchContext?.homeForm?.overallLast5?.form);
  const structuredAwayForm = parseFormArray(matchContext?.awayForm?.overallLast5?.form);
  const homeForm =
    structuredHomeForm.length > 0
      ? structuredHomeForm
      : parseFormArray(parsed.homeForm || parsed.home_form);
  const awayForm =
    structuredAwayForm.length > 0
      ? structuredAwayForm
      : parseFormArray(parsed.awayForm || parsed.away_form);

  const fallbackMismatch = matchContext?.mismatchAnalysis?.mismatchSummary || {};
  const rawMismatch = parsed.mismatchSummary || {};
  const mismatchSummary = {
    homeStrong: sanitizeStringArray(rawMismatch.homeStrong, fallbackMismatch.homeStrong),
    homeWeak: sanitizeStringArray(rawMismatch.homeWeak, fallbackMismatch.homeWeak),
    awayStrong: sanitizeStringArray(rawMismatch.awayStrong, fallbackMismatch.awayStrong),
    awayWeak: sanitizeStringArray(rawMismatch.awayWeak, fallbackMismatch.awayWeak),
  };

  const highestProb = Math.max(probabilities.home, probabilities.draw, probabilities.away);
  const defaultPrimaryResult =
    probabilities.home >= probabilities.away && probabilities.home >= probabilities.draw
      ? `${homeName} Win`
      : probabilities.away >= probabilities.home && probabilities.away >= probabilities.draw
        ? `${awayName} Win`
        : 'Draw';

  const rawBest = parsed.bestEvidencePick || {};
  const bestEvidencePick = {
    marketCategory: String(rawBest.marketCategory || 'Match Result & Safety').trim(),
    selection: String(
      rawBest.selection || parsed.primary_pick_value || defaultPrimaryResult,
    ).trim(),
    confidence: String(
      rawBest.confidence || parsed.primary_pick_confidence || `${highestProb}%`,
    ).trim(),
    evidenceRationale: expandMultiCitations(
      String(
        rawBest.evidenceRationale || parsed.analysisSummary || parsed.analysis_summary || '',
      )
        .replace(/<[^>]*>/g, '')
        .trim(),
    ),
  };

  const rawAnalyzed = Array.isArray(parsed.allAnalyzedMarkets) ? parsed.allAnalyzedMarkets : [];
  const allAnalyzedMarkets = rawAnalyzed
    .filter((m) => m && typeof m.selection === 'string' && m.selection.trim())
    .slice(0, 8)
    .map((m) => ({
      category: String(m.category || 'Market').trim(),
      selection: String(m.selection).trim(),
      confidence: String(m.confidence || 'Model lean').trim(),
      verdict: String(m.verdict || 'Playable').trim(),
    }));

  const rawBtts = parsed.bttsPick || {};
  const rawGoals = parsed.goalsPick || {};
  const bttsValue = String(rawBtts.value || parsed.btts_pick_value || 'TBC').trim();
  const bttsConfidence = String(rawBtts.confidence || parsed.btts_pick_confidence || 'Model lean').trim();
  const goalsValue = String(rawGoals.value || parsed.goals_pick_value || 'TBC').trim();
  const goalsConfidence = String(rawGoals.confidence || parsed.goals_pick_confidence || 'Model lean').trim();

  if (allAnalyzedMarkets.length === 0) {
    allAnalyzedMarkets.push({
      category: bestEvidencePick.marketCategory,
      selection: bestEvidencePick.selection,
      confidence: bestEvidencePick.confidence,
      verdict: 'Best Evidence Pick',
    });
    if (bttsValue !== 'TBC') {
      allAnalyzedMarkets.push({
        category: 'BTTS',
        selection: `BTTS ${bttsValue}`,
        confidence: bttsConfidence,
        verdict: 'Playable',
      });
    }
    if (goalsValue !== 'TBC') {
      allAnalyzedMarkets.push({
        category: 'Goals & Totals',
        selection: goalsValue,
        confidence: goalsConfidence,
        verdict: 'Playable',
      });
    }
  }

  const cleanSummary = expandMultiCitations(
    String(
      parsed.analysisSummary || parsed.analysis_summary || bestEvidencePick.evidenceRationale || '',
    )
      .replace(/<[^>]*>/g, '')
      .trim(),
  );

  const safeSources = globalSources.map(toSafeHttpSource).filter(Boolean);
  const citedNums = new Set();
  const textToScan = `${cleanSummary} ${bestEvidencePick.evidenceRationale} ${mismatchSummary.homeStrong.join(' ')} ${mismatchSummary.homeWeak.join(' ')} ${mismatchSummary.awayStrong.join(' ')} ${mismatchSummary.awayWeak.join(' ')}`;
  for (const m of textToScan.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= safeSources.length) {
      citedNums.add(n);
    }
  }

  const indexedSources = safeSources.map((s, idx) => ({ index: idx + 1, ...s }));
  const prioritizedSources = [];
  const seenIdx = new Set();

  for (const s of indexedSources) {
    if (citedNums.has(s.index)) {
      prioritizedSources.push(s);
      seenIdx.add(s.index);
    }
  }
  for (const s of indexedSources) {
    if (prioritizedSources.length >= 6) break;
    if (!seenIdx.has(s.index)) {
      prioritizedSources.push(s);
      seenIdx.add(s.index);
    }
  }
  prioritizedSources.sort((a, b) => a.index - b.index);

  const homePerformanceHistory = Array.isArray(matchContext?.homeForm?.overallLast5?.matchHistory)
    ? matchContext.homeForm.overallLast5.matchHistory.slice(0, 5)
    : undefined;
  const awayPerformanceHistory = Array.isArray(matchContext?.awayForm?.overallLast5?.matchHistory)
    ? matchContext.awayForm.overallLast5.matchHistory.slice(0, 5)
    : undefined;

  const rawEasy = parsed.easiestOutcome || {};
  const easiestOutcome =
    rawEasy.selection || rawEasy.marketCategory
      ? {
          marketCategory: String(rawEasy.marketCategory || 'Double Chance / Safe Goal').trim(),
          selection: String(rawEasy.selection || bestEvidencePick.selection).trim(),
          confidence: String(rawEasy.confidence || bestEvidencePick.confidence).trim(),
          fairOdds: String(rawEasy.fairOdds || '').trim() || undefined,
          difficultyTier: String(rawEasy.difficultyTier || 'High-Safety Easy').trim(),
          reason: expandMultiCitations(String(rawEasy.reason || '').replace(/<[^>]*>/g, '').trim()),
        }
      : undefined;

  const predictionCard = {
    competition,
    kickoff,
    riskLevel: sanitizeRiskLevel(parsed.riskLevel || parsed.risk_level),
    homeTeam: {
      name: homeName,
      short: toTeamShortCode(homeName, parsed.homeShort || parsed.home_team_short),
      form: homeForm,
      ...(homePerformanceHistory && homePerformanceHistory.length > 0
        ? { performanceHistory: homePerformanceHistory }
        : {}),
    },
    awayTeam: {
      name: awayName,
      short: toTeamShortCode(awayName, parsed.awayShort || parsed.away_team_short),
      form: awayForm,
      ...(awayPerformanceHistory && awayPerformanceHistory.length > 0
        ? { performanceHistory: awayPerformanceHistory }
        : {}),
    },
    probabilities,
    picks: {
      primary: {
        label: bestEvidencePick.marketCategory || 'Best Pick',
        value: bestEvidencePick.selection,
        confidence: bestEvidencePick.confidence,
      },
      btts: {
        label: 'BTTS',
        value: bttsValue,
        confidence: bttsConfidence,
      },
      goals: {
        label: 'Goals',
        value: goalsValue,
        confidence: goalsConfidence,
      },
    },
    mismatchSummary,
    ...(easiestOutcome ? { easiestOutcome } : {}),
    bestEvidencePick,
    allAnalyzedMarkets,
    analysis: cleanSummary || cleanBodyText.slice(0, 420),
    sources: prioritizedSources,
  };

  const predictionJson = {
    match: `${homeName} vs ${awayName}`,
    competition,
    kickoff,
    mismatchSummary,
    ...(easiestOutcome ? { easiestOutcome } : {}),
    bestEvidencePick,
    allAnalyzedMarkets,
    sources: prioritizedSources.map((s) => ({
      title: s.title,
      url: s.url,
      domain: s.domain,
    })),
  };

  return { predictionCard, predictionJson };
}

function parseInlinePredictionJson(rawText, matchContext, globalSources) {
  const regex = /<prediction_json>\s*([\s\S]*?)\s*<\/prediction_json>/i;
  const match = rawText.match(regex);
  if (!match) {
    return { cleanText: expandMultiCitations(rawText), structuredOutput: null };
  }

  const cleanText = expandMultiCitations(rawText.replace(regex, '').trim());
  let jsonCandidate = match[1].trim();
  jsonCandidate = jsonCandidate
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(jsonCandidate);
    const structuredOutput = buildNormalizedPredictionArtifacts(
      parsed,
      cleanText,
      matchContext,
      globalSources,
    );
    return { cleanText, structuredOutput };
  } catch {
    return { cleanText, structuredOutput: null };
  }
}

async function extractPredictionFallback({
  ai,
  model,
  userMessage,
  finalText,
  matchContext,
  globalSources,
}) {
  if (!finalText) return null;

  const hasMatchTeams = Boolean(matchContext?.homeTeam && matchContext?.awayTeam);
  const looksLikeMatchAnalysis =
    hasMatchTeams ||
    (/\b(?:vs\.?|versus|v)\b/i.test(userMessage) &&
      /\b(?:1x2|over\/under|btts|both teams to score|win probability|best evidence pick|football|soccer|premier league|champions league|la liga|serie a|bundesliga)\b/i.test(
        finalText,
      ));

  if (!looksLikeMatchAnalysis) return null;

  const safeSources = globalSources.map(toSafeHttpSource).filter(Boolean);
  const numberedSourcesList = safeSources
    .map((s, idx) => `[${idx + 1}] ${s.title} (${s.domain})`)
    .join('\n');

  const structuredBrief = hasMatchTeams
    ? [
        `Competition: ${matchContext.competition}`,
        `Home: ${matchContext.homeTeam}`,
        `Away: ${matchContext.awayTeam}`,
        matchContext.kickoffUtc
          ? `Kickoff CAT (Africa/Lusaka): ${formatZambiaDateTimeCAT(matchContext.kickoffUtc)}`
          : null,
        matchContext.homeForm?.overallLast5?.form
          ? `Home Last 5 Form (structured): ${matchContext.homeForm.overallLast5.form}`
          : null,
        matchContext.awayForm?.overallLast5?.form
          ? `Away Last 5 Form (structured): ${matchContext.awayForm.overallLast5.form}`
          : null,
      ]
        .filter(Boolean)
        .join('\n')
    : 'No structured feed packet; extract strictly from analyst report.';

  try {
    const res = await generateContentWithRetry(ai, {
      model,
      contents: [
        `User Query: ${userMessage.trim()}`,
        `Structured Match Facts:\n${structuredBrief}`,
        `Available Numbered Sources:\n${numberedSourcesList || 'None'}`,
        `Analyst Report:\n${finalText}`,
      ].join('\n\n'),
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'Extract a structured JSON multi-market football prediction strictly from the Analyst Report and Structured Match Facts. ' +
          'Set is_single_match_prediction to true ONLY if the report evaluates one specific football match between a home team and an away team. ' +
          'Populate mismatchSummary (homeStrong, homeWeak, awayStrong, awayWeak), bestEvidencePick (single market best supported by evidence), and allAnalyzedMarkets. ' +
          'For home_form and away_form, ONLY include verified W/D/L results explicitly present in the report or structured facts (max 5). ' +
          'Use inline [1], [2] citations matching Available Numbered Sources. NEVER invent stats or HTML tags.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            is_single_match_prediction: { type: Type.BOOLEAN },
            competition: { type: Type.STRING },
            kickoff: { type: Type.STRING },
            risk_level: { type: Type.STRING },
            home_team_name: { type: Type.STRING },
            home_team_short: { type: Type.STRING },
            home_form: { type: Type.ARRAY, items: { type: Type.STRING } },
            away_team_name: { type: Type.STRING },
            away_team_short: { type: Type.STRING },
            away_form: { type: Type.ARRAY, items: { type: Type.STRING } },
            prob_home: { type: Type.INTEGER },
            prob_draw: { type: Type.INTEGER },
            prob_away: { type: Type.INTEGER },
            mismatchSummary: {
              type: Type.OBJECT,
              properties: {
                homeStrong: { type: Type.ARRAY, items: { type: Type.STRING } },
                homeWeak: { type: Type.ARRAY, items: { type: Type.STRING } },
                awayStrong: { type: Type.ARRAY, items: { type: Type.STRING } },
                awayWeak: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
            },
            bestEvidencePick: {
              type: Type.OBJECT,
              properties: {
                marketCategory: { type: Type.STRING },
                selection: { type: Type.STRING },
                confidence: { type: Type.STRING },
                evidenceRationale: { type: Type.STRING },
              },
            },
            easiestOutcome: {
              type: Type.OBJECT,
              properties: {
                marketCategory: { type: Type.STRING },
                selection: { type: Type.STRING },
                confidence: { type: Type.STRING },
                fairOdds: { type: Type.STRING },
                difficultyTier: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
            },
            allAnalyzedMarkets: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  category: { type: Type.STRING },
                  selection: { type: Type.STRING },
                  confidence: { type: Type.STRING },
                  verdict: { type: Type.STRING },
                },
              },
            },
            btts_pick_value: { type: Type.STRING },
            btts_pick_confidence: { type: Type.STRING },
            goals_pick_value: { type: Type.STRING },
            goals_pick_confidence: { type: Type.STRING },
            analysis_summary: { type: Type.STRING },
          },
          required: [
            'is_single_match_prediction',
            'competition',
            'kickoff',
            'risk_level',
            'home_team_name',
            'away_team_name',
            'prob_home',
            'prob_draw',
            'prob_away',
            'analysis_summary',
          ],
        },
      },
    });

    const rawJsonText = (res.text || '{}')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const parsed = JSON.parse(rawJsonText || '{}');
    return buildNormalizedPredictionArtifacts(parsed, finalText, matchContext, globalSources);
  } catch {
    return null;
  }
}
