import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  analyzeTeamStrengthsAndWeaknesses,
  clearFootballCaches,
  getFixturesAndLiveScores,
  getFootballFeedStatus,
  getLeagueStandings,
  getMatchPredictionContext,
} from './services/footballDataService.js';
import {
  FOOTBALL_ANALYST_SYSTEM_PROMPT,
  FOOTBALL_TOOL_DECLARATIONS,
  runFootballChat,
} from './services/footballAnalystService.js';
import {
  clearSearchCache,
  getSearchServiceStatus,
  searchWeb,
} from './services/webSearchService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

function formatGeminiError(err: unknown) {
  const errorObj =
    err && typeof err === 'object' ? (err as { status?: unknown; message?: unknown }) : null;
  const status = typeof errorObj?.status === 'number' ? errorObj.status : 500;
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof errorObj?.message === 'string'
        ? errorObj.message
        : 'Request failed.';

  const userFacingError =
    status === 400 || status === 403 || rawMsg.includes('GEMINI_API_KEY')
      ? 'Gemini API configuration error. Verify GEMINI_API_KEY in Settings > Secrets.'
      : status === 429
        ? 'Analysis model rate limit reached briefly. Please retry in a few seconds.'
        : 'Unable to complete football intelligence analysis. Please try again.';

  return {
    httpStatus: status >= 400 && status < 600 ? status : 500,
    rawMsg,
    userFacingError,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  /**
   * POST /api/chat
   * Runs the Football Analyst Gemini tool-calling loop with
   * `get_football_match_data` + `search_football_intel`.
   */
  app.post('/api/chat', async (req: Request, res: Response) => {
    try {
      const { message, history, options } = req.body ?? {};

      if (typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'A non-empty "message" string is required.' });
      }
      if (message.length > 4000) {
        return res.status(400).json({ error: 'Message exceeds maximum length of 4000 characters.' });
      }

      const result = await runFootballChat(message, history, {
        mode:
          options?.mode === 'general' || options?.mode === 'football' || options?.mode === 'auto'
            ? options.mode
            : 'auto',
        topic: typeof options?.topic === 'string' ? options.topic : undefined,
        timeRange: typeof options?.timeRange === 'string' ? options.timeRange : undefined,
        provider: typeof options?.provider === 'string' ? options.provider : undefined,
        deepAnalysis:
          typeof options?.deepAnalysis === 'boolean' ? options.deepAnalysis : undefined,
        maxResults: Number.isFinite(Number(options?.maxResults)) ? Number(options?.maxResults) : 6,
        bypassCache: Boolean(options?.bypassCache),
      });

      return res.json(result);
    } catch (err: unknown) {
      const { httpStatus, rawMsg, userFacingError } = formatGeminiError(err);
      console.error('[/api/chat] Error:', rawMsg);
      return res.status(httpStatus).json({ error: userFacingError });
    }
  });

  /**
   * POST /api/football/fixtures
   * Directly fetches structured fixtures & live scores (2-minute TTL cache)
   * with automatic web search fallback.
   */
  app.post('/api/football/fixtures', async (req: Request, res: Response) => {
    try {
      const { date, league, team, bypassCache } = req.body ?? {};
      const result = await getFixturesAndLiveScores({
        date: typeof date === 'string' ? date : undefined,
        league: typeof league === 'string' ? league : undefined,
        team: typeof team === 'string' ? team : undefined,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/football/fixtures] Error:', msg);
      return res.status(500).json({ error: 'Failed to retrieve fixtures.' });
    }
  });

  /**
   * POST /api/football/match-context
   * Gathers parallel pre-match context: last-5 form, H2H, standings, and injury/lineup news.
   */
  app.post('/api/football/match-context', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, date, bypassCache } = req.body ?? {};
      if (typeof homeTeam !== 'string' || !homeTeam.trim() || typeof awayTeam !== 'string' || !awayTeam.trim()) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const result = await getMatchPredictionContext({
        homeTeam,
        awayTeam,
        competition: typeof competition === 'string' ? competition : '',
        date: typeof date === 'string' ? date : '',
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/football/match-context] Error:', msg);
      return res.status(500).json({ error: 'Failed to gather pre-match context.' });
    }
  });

  /**
   * POST /api/football/mismatch
   * Runs the 6-dimension Strong vs. Weak mismatch engine for Home vs. Away teams.
   */
  app.post('/api/football/mismatch', async (req: Request, res: Response) => {
    try {
      const { homeTeam, awayTeam, competition, useLlmExtraction, bypassCache } = req.body ?? {};
      if (typeof homeTeam !== 'string' || !homeTeam.trim() || typeof awayTeam !== 'string' || !awayTeam.trim()) {
        return res.status(400).json({ error: 'Both "homeTeam" and "awayTeam" are required.' });
      }
      const result = await analyzeTeamStrengthsAndWeaknesses({
        homeTeam,
        awayTeam,
        competition: typeof competition === 'string' ? competition : '',
        useLlmExtraction: typeof useLlmExtraction === 'boolean' ? useLlmExtraction : true,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/football/mismatch] Error:', msg);
      return res.status(500).json({ error: 'Failed to run team mismatch analysis.' });
    }
  });

  /**
   * POST /api/football/standings
   * Fetches top-10 league standings for a competition or analyzed match (6-hour TTL cache).
   */
  app.post('/api/football/standings', async (req: Request, res: Response) => {
    try {
      const { league, homeTeam, awayTeam, bypassCache } = req.body ?? {};
      const hasLeague = typeof league === 'string' && league.trim().length > 0;
      const hasTeam =
        (typeof homeTeam === 'string' && homeTeam.trim().length > 0) ||
        (typeof awayTeam === 'string' && awayTeam.trim().length > 0);

      if (!hasLeague && !hasTeam) {
        return res.status(400).json({ error: 'A "league" or team name is required.' });
      }

      const result = await getLeagueStandings({
        league: typeof league === 'string' ? league : '',
        homeTeam: typeof homeTeam === 'string' ? homeTeam : '',
        awayTeam: typeof awayTeam === 'string' ? awayTeam : '',
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/football/standings] Error:', msg);
      return res.status(500).json({ error: 'Failed to retrieve league standings.' });
    }
  });

  /**
   * POST /api/search/direct
   * Tests DuckDuckGo free primary search -> Tavily -> Serper -> Brave fallback
   * and automatic football domain targeting.
   */
  app.post('/api/search/direct', async (req: Request, res: Response) => {
    try {
      const {
        query,
        mode,
        topic,
        timeRange,
        includeDomains,
        excludeDomains,
        provider,
        deepAnalysis,
        focus,
        maxResults,
        bypassCache,
      } = req.body ?? {};

      if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ error: 'A non-empty "query" string is required.' });
      }

      const result = await searchWeb({
        query,
        mode: typeof mode === 'string' ? mode : 'auto',
        topic: typeof topic === 'string' ? topic : 'general',
        timeRange: typeof timeRange === 'string' ? timeRange : null,
        includeDomains: Array.isArray(includeDomains) ? includeDomains : undefined,
        excludeDomains: Array.isArray(excludeDomains) ? excludeDomains : undefined,
        provider: typeof provider === 'string' ? provider : undefined,
        deepAnalysis: typeof deepAnalysis === 'boolean' ? deepAnalysis : undefined,
        focus: typeof focus === 'string' ? focus : undefined,
        maxResults: Number.isFinite(Number(maxResults)) ? Number(maxResults) : 5,
        bypassCache: Boolean(bypassCache),
      });

      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/search/direct] Error:', msg);
      return res.status(500).json({ error: 'Search test failed.' });
    }
  });

  /**
   * POST /api/zed/search
   * Private authenticated search endpoint used by the Zed application.
   * The public UI/testing endpoint remains unchanged for backward compatibility.
   */
  app.post('/api/zed/search', async (req: Request, res: Response) => {
    const expectedKey = String(process.env.ZED_SEARCH_API_KEY || '').trim();
    if (!expectedKey) {
      return res.status(503).json({ ok: false, error: 'Search API authentication is not configured.' });
    }
    const suppliedKey = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const expectedBuffer = Buffer.from(expectedKey);
    const suppliedBuffer = Buffer.from(suppliedKey);
    if (
      !suppliedKey ||
      suppliedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(suppliedBuffer, expectedBuffer)
    ) {
      return res.status(401).json({ ok: false, error: 'Unauthorized search request.' });
    }

    try {
      const {
        query, mode, topic, timeRange, includeDomains, excludeDomains,
        provider, deepAnalysis, focus, maxResults, bypassCache,
      } = req.body ?? {};
      if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ error: 'A non-empty "query" string is required.' });
      }
      const result = await searchWeb({
        query,
        mode: typeof mode === 'string' ? mode : 'auto',
        topic: typeof topic === 'string' ? topic : 'general',
        timeRange: typeof timeRange === 'string' ? timeRange : null,
        includeDomains: Array.isArray(includeDomains) ? includeDomains : undefined,
        excludeDomains: Array.isArray(excludeDomains) ? excludeDomains : undefined,
        provider: typeof provider === 'string' ? provider : undefined,
        deepAnalysis: typeof deepAnalysis === 'boolean' ? deepAnalysis : undefined,
        focus: typeof focus === 'string' ? focus : undefined,
        maxResults: Number.isFinite(Number(maxResults)) ? Number(maxResults) : 5,
        bypassCache: Boolean(bypassCache),
      });
      return res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[/api/zed/search] Error:', msg);
      return res.status(500).json({ error: 'Search request failed.' });
    }
  });

  /**
   * GET /api/search/status
   * Returns search engine fallback availability, football feed status, cache stats, and tool contracts.
   */
  app.get('/api/search/status', (_req: Request, res: Response) => {
    res.json({
      ...getSearchServiceStatus(),
      footballFeeds: getFootballFeedStatus(),
      toolDeclarations: FOOTBALL_TOOL_DECLARATIONS,
      systemPrompt: FOOTBALL_ANALYST_SYSTEM_PROMPT,
    });
  });

  /**
   * POST /api/search/cache/clear
   * Clears all tiered in-memory caches (2m live, 30m news, 6h standings/H2H).
   */
  app.post('/api/search/cache/clear', (_req: Request, res: Response) => {
    clearSearchCache();
    clearFootballCaches();
    res.json({
      cleared: true,
      ...getSearchServiceStatus(),
      footballFeeds: getFootballFeedStatus(),
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Global Football Intelligence server listening on http://localhost:${PORT}`);
  });
}

startServer();
