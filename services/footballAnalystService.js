/**
 * Unified Dual-Mode AI Assistant & Tool-Calling Orchestrator
 *
 * Supports:
 * - General Web Search Mode (`web_search(query, topic, time_range)`) for ANY topic
 *   (coding, current events, finance, tutorials, definitions, product comparisons).
 * - Specialized Football Intelligence Mode (`get_football_match_data`,
 *   `search_football_intel`, `generate_accumulator_slip`) with 6-dimension
 *   Strong vs. Weak mismatch analysis and multi-market selection.
 */

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  getFixturesAndLiveScores,
  getMatchPredictionContext,
} from './footballDataService.js';
import { searchWeb } from './webSearchService.js';

export const WEB_SEARCH_TOOL = {
  name: 'web_search',
  description:
    'Search the live web for ANY general topic: current events, news, finance, coding, documentation, tutorials, definitions, science, technology, or product comparisons. ' +
    'Use this primary tool for all non-football questions.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      query: {
        type: Type.STRING,
        description: 'Clear, unbiased web search query (e.g., "Node.js 22 new features", "NVDA earnings Q4", "React 19 vs Vue 3").',
      },
      topic: {
        type: Type.STRING,
        description: 'Optional topic filter: "general" (default), "news", or "finance".',
      },
      time_range: {
        type: Type.STRING,
        description: 'Optional recency filter: "day", "week", "month", or "year".',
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

export const UNIFIED_ASSISTANT_SYSTEM_PROMPT = `You are a versatile, evidence-first AI Research Assistant with two specialized operating modes:

1. **General Web Search & Research Mode** (for ANY non-football topic: coding, tutorials, definitions, current events, science, finance, product comparisons, or general facts):
   - Call \`web_search(query, topic, time_range)\` whenever live facts, recent releases, market data, news, or post-cutoff verification are helpful. Use \`topic: "news"\` or \`"finance"\` and \`time_range: "day"|"week"|"month"|"year"\` when freshness matters.
   - Give direct, well-structured, accurate answers grounded in retrieved search results with inline [1], [2] citations.
   - NEVER use football terminology, betting markets, 1X2/BTTS formatting, or \`<prediction_json>\` blocks for general questions.

2. **Specialized Global Football Intelligence Mode** (ONLY when the user asks about football/soccer matches, predictions, fixtures, live scores, standings, injuries, or accumulators):
   - Use \`get_football_match_data\`, \`search_football_intel\`, or \`generate_accumulator_slip\`. Never exceed 2 rounds of tool calls before writing your answer.
   - Always verify live fixtures and kickoff date/time against Current UTC Date & Time so past results are never confused with upcoming matches.
   - **Mismatch-to-Market Decision Matrix (for match analysis)**:
     - **Step 1 — Map Strong vs. Weak Mismatches (6 Dimensions)** with inline [1], [2] citations: (1) Attacking Output (goals/game, xG, shots on target, scoring streaks), (2) Defensive Vulnerability (goals conceded/game, xGA, clean sheets, late-goal tendencies), (3) Home vs. Away Split, (4) Set-Piece & Corners/Cards Profile, (5) Half-Time / 2nd-Half Trends, (6) Squad & Tactical Mismatches (injuries/suspensions).
     - **Step 2 — Scan All Betting Market Categories** (never blindly default to 1X2): Match Result & Safety (\`1X2\`, \`Double Chance\`, \`Draw No Bet\`, \`Asian Handicap\`), Goals & Totals (\`Over/Under 0.5–3.5\`, \`Team Total Goals\`, \`Multi-Goals\`), BTTS (\`Yes\`, \`No\`, \`BTTS & Over 2.5\`), Halves (\`1st Half O/U 0.5/1.5\`, \`HT 1X2\`, \`Highest Scoring Half\`), and Combos & Props (\`Win & Over 1.5\`, \`DC & Under 3.5\`, \`Total Corners O/U\`, \`Total Cards O/U\`, \`Anytime Goalscorer\`).
     - **Step 3 — Select #1 Best Evidence Pick + Runner-Up Markets**: Pick the single market where Strong-vs-Weak evidence converges most strongly, plus 2–4 runner-up markets, 1X2 probabilities summing to 100%, and explicit Risk Level (**Low**, **Medium**, **High**).
   - **Single-Match Structured Contract**: ONLY when analyzing one specific football match, append a valid \`<prediction_json>...</prediction_json>\` block at the very end matching:
     {
       "isSingleMatchPrediction": true,
       "match": "Home Team vs Away Team",
       "competition": "League Name",
       "kickoff": "Verified kickoff date/time UTC or Kickoff TBC",
       "riskLevel": "Low | Medium | High",
       "homeTeamName": "Home Team",
       "homeShort": "HOM",
       "homeForm": ["W", "D", "W", "L", "W"],
       "awayTeamName": "Away Team",
       "awayShort": "AWY",
       "awayForm": ["L", "W", "D", "W", "L"],
       "probabilities": { "home": 50, "draw": 26, "away": 24 },
       "mismatchSummary": { "homeStrong": [], "homeWeak": [], "awayStrong": [], "awayWeak": [] },
       "bestEvidencePick": { "marketCategory": "...", "selection": "...", "confidence": "...", "evidenceRationale": "..." },
       "allAnalyzedMarkets": [{ "category": "...", "selection": "...", "confidence": "...", "verdict": "Best Evidence Pick | Runner-Up | Playable | Lean" }],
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

async function generateContentWithRetry(ai, params, maxRetries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const effectiveModel =
      attempt === maxRetries && params.model === 'gemini-4-hydrogen'
        ? 'gemini-3.1-flash-lite'
        : params.model;
    try {
      return await ai.models.generateContent({
        ...params,
        model: effectiveModel,
      });
    } catch (err) {
      lastErr = err;
      const status = err && typeof err === 'object' ? err.status : null;
      const isTransient = status === 429 || status === 503;
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function executeAccumulatorSlipTool(args, options) {
  const rawMatches = Array.isArray(args?.matches) ? args.matches.slice(0, 4) : [];
  const riskProfile = typeof args?.risk_profile === 'string' ? args.risk_profile.trim() : 'balanced';

  if (rawMatches.length === 0) {
    return {
      ok: false,
      provider: 'accumulator_builder',
      cached: false,
      sources: [],
      llmContext: 'No matches were provided to generate_accumulator_slip.',
      limitations: ['Provide 2-4 fixtures with home_team and away_team.'],
    };
  }

  const legs = await Promise.all(
    rawMatches.map(async (m) => {
      const homeTeam = typeof m?.home_team === 'string' ? m.home_team.trim() : '';
      const awayTeam = typeof m?.away_team === 'string' ? m.away_team.trim() : '';
      const competition = typeof m?.league === 'string' ? m.league.trim() : '';
      if (!homeTeam || !awayTeam) return null;
      return getMatchPredictionContext({
        homeTeam,
        awayTeam,
        competition,
        bypassCache: Boolean(options.bypassCache),
      });
    }),
  );

  const validLegs = legs.filter(Boolean);
  const combinedSources = [];
  const seenUrls = new Set();
  const legBlocks = [];
  let idx = 1;

  for (const leg of validLegs) {
    const ms = leg.mismatchAnalysis?.mismatchSummary || {};
    const legLines = [
      `Leg: ${leg.homeTeam} vs ${leg.awayTeam} (${leg.competition})`,
      leg.kickoffUtc ? `Kickoff UTC: ${leg.kickoffUtc}` : null,
      ms.homeStrong?.length ? `Home Strong: ${ms.homeStrong.join('; ')}` : null,
      ms.homeWeak?.length ? `Home Weak: ${ms.homeWeak.join('; ')}` : null,
      ms.awayStrong?.length ? `Away Strong: ${ms.awayStrong.join('; ')}` : null,
      ms.awayWeak?.length ? `Away Weak: ${ms.awayWeak.join('; ')}` : null,
    ].filter(Boolean);

    for (const src of (leg.sources || []).slice(0, 3)) {
      if (!src?.url || seenUrls.has(src.url)) continue;
      seenUrls.add(src.url);
      combinedSources.push(src);
      legLines.push(`[${idx}] ${src.title}\nURL: ${src.url}\nContent: ${src.snippet}`);
      idx += 1;
    }

    legBlocks.push(legLines.join('\n'));
  }

  return {
    ok: validLegs.length > 0,
    provider: 'accumulator_builder',
    cached: validLegs.length > 0 && validLegs.every((l) => l.cached),
    footballEnriched: true,
    deepSearchUsed: true,
    deepSearchReason: `Parallel ${riskProfile} accumulator analysis (${validLegs.length} legs)`,
    sources: combinedSources,
    llmContext: legBlocks.join('\n\n---\n\n'),
    limitations: [],
  };
}

/**
 * Executes the unified dual-mode Gemini tool-calling loop.
 * Handles both general web questions (`web_search`) and specialized football intelligence.
 */
export async function runFootballChat(userMessage, chatHistory = [], options = {}) {
  const ai = getGenAIClient();
  const model = 'gemini-4-hydrogen';
  const nowIso = new Date().toISOString();
  const requestedMode =
    options.mode === 'general' || options.mode === 'football' ? options.mode : 'auto';

  const modeDirective =
    requestedMode === 'general'
      ? '\n\nMode Override: GENERAL WEB MODE is active. Use `web_search` if live lookup is needed. Answer directly without sports/betting terminology or `<prediction_json>`.'
      : requestedMode === 'football'
        ? '\n\nMode Override: FOOTBALL INTELLIGENCE MODE is active. Use the football tools for match analysis and multi-market selection.'
        : '';

  const systemInstruction = `${UNIFIED_ASSISTANT_SYSTEM_PROMPT}\n\nCurrent UTC Date & Time: ${nowIso}.${modeDirective}`;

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

  let currentContents = [...contents];
  let finalResponse = null;

  // Support up to 2 tool-calling rounds, then guarantee a final text synthesis without tools
  for (let round = 0; round < 2; round += 1) {
    const response = await generateContentWithRetry(ai, {
      model,
      contents: currentContents,
      config: {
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
            typeof args.topic === 'string'
              ? args.topic.trim()
              : typeof options.topic === 'string'
                ? options.topic
                : 'general';
          const timeRange =
            typeof args.time_range === 'string'
              ? args.time_range.trim()
              : typeof options.timeRange === 'string'
                ? options.timeRange
                : null;

          const searchRes = await searchWeb({
            query,
            mode: requestedMode === 'football' ? 'auto' : 'general',
            topic,
            timeRange,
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
      candidateContent,
      {
        role: 'user',
        parts: responseParts,
      },
    ];
  }

  const usedFootballTools = toolTrace.some((t) => t.tool !== 'web_search');

  if (!finalResponse || !(finalResponse.text || '').trim()) {
    const synthesisPrompt = usedFootballTools
      ? 'Using ONLY the tool results already retrieved above, write the complete football analysis with inline [1], [2] citations (and append `<prediction_json>...</prediction_json>` if evaluating one specific match).'
      : 'Using ONLY the search results retrieved above, write a direct, accurate answer to the user query with inline [1], [2] citations.';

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
        systemInstruction,
      },
    });
  }

  const rawText = (finalResponse?.text || '').trim();
  const totalLatencyMs = toolTrace.reduce((sum, t) => sum + (t.latencyMs || 0), 0);
  const providersList = [...new Set(toolTrace.map((t) => t.provider).filter(Boolean))];

  const parsedInline =
    requestedMode === 'general'
      ? { cleanText: expandMultiCitations(rawText.replace(/<prediction_json>[\s\S]*?<\/prediction_json>/gi, '').trim()), structuredOutput: null }
      : parseInlinePredictionJson(rawText, matchContext, globalSources);

  const cleanText = parsedInline.cleanText;

  let structuredOutput = parsedInline.structuredOutput;
  if (!structuredOutput && requestedMode !== 'general') {
    structuredOutput = await extractPredictionFallback({
      ai,
      model,
      userMessage,
      finalText: cleanText,
      matchContext,
      globalSources,
    });
  }

  return {
    text: cleanText,
    sources: globalSources,
    matchContext,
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

function normalizeProbabilities(homeRaw, drawRaw, awayRaw) {
  const h = Math.max(0, Number(homeRaw) || 0);
  const d = Math.max(0, Number(drawRaw) || 0);
  const a = Math.max(0, Number(awayRaw) || 0);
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
    const d = new Date(parsed);
    return (
      d.toLocaleString('en-GB', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'UTC',
        hour12: false,
      }) + ' UTC'
    );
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

  const predictionCard = {
    competition,
    kickoff,
    riskLevel: sanitizeRiskLevel(parsed.riskLevel || parsed.risk_level),
    homeTeam: {
      name: homeName,
      short: toTeamShortCode(homeName, parsed.homeShort || parsed.home_team_short),
      form: homeForm,
    },
    awayTeam: {
      name: awayName,
      short: toTeamShortCode(awayName, parsed.awayShort || parsed.away_team_short),
      form: awayForm,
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
        matchContext.kickoffUtc ? `Kickoff UTC: ${matchContext.kickoffUtc}` : null,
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

    const parsed = JSON.parse((res.text || '{}').trim());
    return buildNormalizedPredictionArtifacts(parsed, finalText, matchContext, globalSources);
  } catch {
    return null;
  }
}
