import path from 'node:path';
import {
  ActionModule,
  createGenesisHostIntegration,
  DEFAULT_PERMISSIONS,
  GenesisAssistantService,
  HybridLLMProvider,
  IntegrationRegistry,
  MemoryModule,
  PredictionModule,
  UserConversationStore,
  UserUsageQuotaTracker,
  type BrainModel,
  type BrainResult,
  type MemoryCategory,
  type ThinkingMode,
  type UserRole,
} from '../src/brain/index.ts';
import type { SearchSource } from '../src/types/chat.ts';
import {
  getFixturesAndLiveScores,
  getFootballFeedStatus,
  getLeagueStandings,
  getMatchPredictionContext,
} from './footballDataService.js';
import {
  getSearchServiceStatus,
  searchLiveNews,
  searchWeb,
} from './webSearchService.js';

const DATA_DIR = path.join(process.cwd(), '.brain-data');

const hybridProvider = new HybridLLMProvider({
  defaultModel: 'gemini-4-hydrogen',
});

export const genesis = createGenesisHostIntegration({
  llm: hybridProvider,
  defaultModel: 'gemini-4-hydrogen',
  defaultThinkingMode: 'balanced',
  dataDir: DATA_DIR,
});

const brain = genesis.controller;
const conversationStore = new UserConversationStore(
  path.join(DATA_DIR, 'assistant-conversations.json'),
);
const usageTracker = new UserUsageQuotaTracker({
  minuteLimit: 25,
  dailyLimit: 400,
});
const integrationRegistry = new IntegrationRegistry();

for (const cap of integrationRegistry.toCapabilityDescriptors()) {
  brain.registerCapability(cap);
}

// Bind live host capabilities directly into Cortexis Action + CapabilityRegistry
genesis.bindHostTool({
  name: 'zed_web_search',
  description:
    'Search the live web through the host multi-engine search router (DuckDuckGo, Tavily, Serper, SearXNG). Returns dated citations and snippets.',
  domain: 'research',
  tags: ['web', 'search', 'research', 'sources', 'current'],
  requiredPermissions: ['network:search'],
  parameters: {
    query: { type: 'string', description: 'Web search query.', required: true },
    topic: { type: 'string', description: 'Optional topic: general | news | finance' },
    timeRange: { type: 'string', description: 'Optional recency: day | week | month | year' },
  },
  execute: async (args) => {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const res = await searchWeb({
      query,
      mode: 'general',
      topic: typeof args.topic === 'string' ? args.topic : 'general',
      timeRange: typeof args.timeRange === 'string' ? args.timeRange : null,
      maxResults: 6,
    });
    return {
      ok: res.ok,
      provider: res.provider,
      cached: res.cached,
      sources: res.sources,
      llmContext: res.llmContext,
    };
  },
});

genesis.bindHostTool({
  name: 'zed_news_search',
  description:
    'Search live breaking news across Tavily News, Serper News, and free Google News RSS with recency sorting.',
  domain: 'research',
  tags: ['news', 'breaking', 'headlines', 'live', 'current'],
  requiredPermissions: ['network:search'],
  parameters: {
    query: { type: 'string', description: 'News keyword or headline topic.', required: false },
    category: { type: 'string', description: 'top | world | technology | business | science | sports' },
    timeRange: { type: 'string', description: 'day | week | month' },
  },
  execute: async (args) => {
    const res = await searchLiveNews({
      query: typeof args.query === 'string' ? args.query.trim() : '',
      category: typeof args.category === 'string' ? args.category : 'top',
      timeRange: typeof args.timeRange === 'string' ? args.timeRange : 'day',
      maxResults: 8,
    });
    return {
      ok: res.ok,
      category: res.category,
      provider: res.provider,
      cached: res.cached,
      articles: res.articles,
      llmContext: res.llmContext,
    };
  },
});

genesis.bindHostTool({
  name: 'zed_football_lookup',
  description:
    'Retrieve structured football fixtures, live scores, or full pre-match intelligence (last-5 form, H2H, standings, injuries, odds).',
  domain: 'prediction',
  tags: ['football', 'soccer', 'fixtures', 'results', 'match', 'prediction'],
  requiredPermissions: ['network:search'],
  parameters: {
    homeTeam: { type: 'string', description: 'Home team name' },
    awayTeam: { type: 'string', description: 'Away team name' },
    league: { type: 'string', description: 'League or competition name' },
    date: { type: 'string', description: 'YYYY-MM-DD or "live"' },
  },
  execute: async (args) => {
    const homeTeam = typeof args.homeTeam === 'string' ? args.homeTeam.trim() : '';
    const awayTeam = typeof args.awayTeam === 'string' ? args.awayTeam.trim() : '';
    const league = typeof args.league === 'string' ? args.league.trim() : '';
    const date = typeof args.date === 'string' ? args.date.trim() : '';

    if (homeTeam && awayTeam) {
      const ctx = await getMatchPredictionContext({
        homeTeam,
        awayTeam,
        competition: league,
        date,
      });
      return ctx as unknown as Record<string, unknown>;
    }

    const fixtures = await getFixturesAndLiveScores({
      date: date || undefined,
      league: league || undefined,
      team: homeTeam || awayTeam || undefined,
    });
    return fixtures as unknown as Record<string, unknown>;
  },
});

genesis.bindHostTool({
  name: 'zed_league_standings',
  description: 'Fetch top-10 standings table for a football league or analyzed matchup.',
  domain: 'research',
  tags: ['football', 'standings', 'table', 'league'],
  requiredPermissions: ['network:search'],
  parameters: {
    league: { type: 'string', description: 'League or competition name', required: false },
    homeTeam: { type: 'string', description: 'Optional home team' },
    awayTeam: { type: 'string', description: 'Optional away team' },
  },
  execute: async (args) => {
    const res = await getLeagueStandings({
      league: typeof args.league === 'string' ? args.league.trim() : '',
      homeTeam: typeof args.homeTeam === 'string' ? args.homeTeam.trim() : '',
      awayTeam: typeof args.awayTeam === 'string' ? args.awayTeam.trim() : '',
    });
    return res as unknown as Record<string, unknown>;
  },
});

genesis.bindHostTool({
  name: 'zed_provider_status',
  description:
    'Check configured web-search engines, live news fallback chain, and structured football API feed health without exposing secrets.',
  domain: 'external',
  tags: ['providers', 'status', 'health', 'search', 'football'],
  requiredPermissions: [],
  parameters: {},
  execute: async () => ({
    search: getSearchServiceStatus(),
    footballFeeds: getFootballFeedStatus(),
  }),
});

genesis.bindHostTool({
  name: 'dispatch_ops_alert',
  description: 'Sends an escalation alert to the host application ops queue (approval gated).',
  domain: 'automation',
  requiredPermissions: ['automation:execute'],
  requiresApproval: true,
  tags: ['ops', 'alert', 'queue'],
  parameters: {
    severity: { type: 'string', description: 'low | medium | high', required: true },
    summary: { type: 'string', description: 'Short alert summary', required: true },
  },
  execute: async (args, task) => ({
    queued: true,
    taskId: task.id,
    severity: args.severity,
    summary: args.summary,
    queuedAt: new Date().toISOString(),
  }),
});

export const assistantService = new GenesisAssistantService({
  controller: brain,
  hybridProvider,
  conversations: conversationStore,
  integrations: integrationRegistry,
});

export async function getCortexisStatus() {
  const telemetry = genesis.getHealthAndTelemetry();
  const actionMod = brain.getModule<ActionModule>('action');
  const memoryMod = brain.getModule<MemoryModule>('memory');
  const predMod = brain.getModule<PredictionModule>('prediction');

  const modules = await brain.listModules();
  const tools = actionMod ? actionMod.listTools() : [];
  const memories = memoryMod ? await memoryMod.listAll() : [];
  const forecasts = predMod ? predMod.listForecasts(100) : [];
  const approvals = genesis.listApprovals('pending');

  return {
    connected: true,
    engineName: 'Cortexis GENESIS Brain Module',
    submodules: modules.map((m) => ({
      name: m.name,
      kind: m.kind,
      version: m.version,
    })),
    boundTools: tools.map((t) => ({
      name: t.name,
      domain: t.domain ?? 'external',
      description: t.description,
      requiresApproval: Boolean(t.requiresApproval),
      sandboxed: Boolean(t.sandboxed),
    })),
    counts: {
      submodules: modules.length,
      tools: tools.length,
      memories: memories.length,
      forecasts: forecasts.length,
      pendingApprovals: approvals.length,
    },
    providers: hybridProvider.getInfrastructureStatus(),
    telemetry,
  };
}

export async function runCortexisTask(input: {
  intent: string;
  payload?: Record<string, unknown>;
  mode?: ThinkingMode;
  model?: BrainModel;
  role?: UserRole;
  maxRefinementCycles?: number;
  verifyIndependently?: boolean;
  includeLiveSearch?: boolean;
}): Promise<
  BrainResult & {
    liveGrounding?: {
      didSearch: boolean;
      provider: string | null;
      sourcesCount: number;
      sources: Array<{ title: string; url: string; snippet: string; provider?: string }>;
    };
  }
> {
  const cleanIntent = input.intent.trim();
  const payload: Record<string, unknown> = { ...(input.payload ?? {}) };
  let liveGrounding:
    | {
        didSearch: boolean;
        provider: string | null;
        sourcesCount: number;
        sources: Array<{ title: string; url: string; snippet: string; provider?: string }>;
      }
    | undefined;

  if (input.includeLiveSearch) {
    const searchRes = await searchWeb({
      query: cleanIntent,
      mode: 'auto',
      maxResults: 5,
    });
    if (searchRes.ok && searchRes.sources.length > 0) {
      payload.liveSearchProvider = searchRes.provider;
      payload.liveWebContext = searchRes.llmContext;
      payload.liveSources = searchRes.sources.map((s: SearchSource) => ({
        title: s.title,
        url: s.url,
        snippet: s.snippet,
        publishedAt: s.publishedAt ?? null,
      }));
    }
    liveGrounding = {
      didSearch: true,
      provider: searchRes.provider || null,
      sourcesCount: searchRes.sources.length,
      sources: searchRes.sources.map((s: SearchSource) => ({
        title: s.title,
        url: s.url,
        snippet: s.snippet,
        provider: s.provider,
      })),
    };
  }

  const result = await genesis.processTask({
    intent: cleanIntent,
    payload: Object.keys(payload).length > 0 ? payload : undefined,
    role: input.role ?? 'operator',
    permissionsGranted: [...DEFAULT_PERMISSIONS],
    mode: input.mode ?? 'balanced',
    model: input.model ?? 'gemini-4-hydrogen',
    maxRefinementCycles:
      typeof input.maxRefinementCycles === 'number'
        ? Math.min(3, Math.max(0, input.maxRefinementCycles))
        : 1,
    verifyIndependently: Boolean(input.verifyIndependently),
  });

  return {
    ...result,
    ...(liveGrounding ? { liveGrounding } : {}),
  };
}

export async function runCortexisAssistantTurn(input: {
  message: string;
  conversationId?: string;
  userId?: string;
  payload?: Record<string, unknown>;
  includeLiveSearch?: boolean;
}) {
  const payload: Record<string, unknown> = { ...(input.payload ?? {}) };
  let searchSources: Array<{ title: string; url: string; snippet: string; provider?: string }> = [];

  if (input.includeLiveSearch) {
    const searchRes = await searchWeb({
      query: input.message,
      mode: 'auto',
      maxResults: 5,
    });
    if (searchRes.ok && searchRes.sources.length > 0) {
      payload.liveWebContext = searchRes.llmContext;
      searchSources = searchRes.sources.map((s: SearchSource) => ({
        title: s.title,
        url: s.url,
        snippet: s.snippet,
        provider: s.provider,
      }));
    }
  }

  const effectiveUserId = input.userId || 'host-operator';
  const quotaCheck = usageTracker.consume(effectiveUserId);
  if (!quotaCheck.allowed) {
    throw new Error(quotaCheck.reason);
  }

  const turn = await assistantService.handleMessage(
    {
      message: input.message,
      conversationId: input.conversationId,
      userId: effectiveUserId,
      role: 'operator',
      payload: Object.keys(payload).length > 0 ? payload : undefined,
    },
    quotaCheck.snapshot,
  );

  return {
    ...turn,
    liveSources: searchSources,
  };
}

export async function listCortexisMemories(userId?: string) {
  const memoryMod = brain.getModule<MemoryModule>('memory');
  return memoryMod ? memoryMod.listAll(userId) : [];
}

export async function storeCortexisMemory(input: {
  category: MemoryCategory;
  content: string;
  importance?: number;
  tags?: string[];
  userId?: string;
}) {
  const memoryMod = brain.getModule<MemoryModule>('memory');
  if (!memoryMod) throw new Error('Memory module is not registered.');
  return memoryMod.remember({
    category: input.category,
    content: input.content,
    importance: input.importance ?? 0.75,
    tags: input.tags ?? [],
    ownerUserId: input.userId,
  });
}

export async function deleteCortexisMemory(id: string) {
  const memoryMod = brain.getModule<MemoryModule>('memory');
  if (!memoryMod) throw new Error('Memory module is not registered.');
  return memoryMod.forget(id);
}

export function listCortexisForecasts(limit = 50) {
  const predMod = brain.getModule<PredictionModule>('prediction');
  return {
    forecasts: predMod ? predMod.listForecasts(limit) : [],
    calibration: brain.getOracleCalibration(),
  };
}

export function runCortexisQuantitativeForecast(input: {
  statement: string;
  numericSeries?: number[];
  baselineProbability?: number;
}) {
  const prob = Math.min(0.95, Math.max(0.05, Number(input.baselineProbability ?? 0.6)));
  return genesis.runQuantitativeForecast({
    scenarios: [
      {
        outcome: input.statement,
        probability: prob,
        impact: 'medium',
        mitigation: 'Monitor real-world outcomes and resolve forecast accuracy.',
      },
      {
        outcome: `Alternative / non-occurrence: ${input.statement}`,
        probability: Number((1 - prob).toFixed(2)),
        impact: 'low',
        mitigation: 'Adjust baseline priors using Bayesian updates.',
      },
    ],
    numericSeries: input.numericSeries,
    recordStatement: input.statement,
  });
}

export function resolveCortexisForecast(forecastId: string, actualOccurred: boolean) {
  return genesis.resolveForecast(forecastId, actualOccurred);
}

export function listCortexisApprovals() {
  return genesis.listApprovals();
}

export function resolveCortexisApproval(id: string, decision: 'approve' | 'reject') {
  return genesis.resolvePendingApproval(id, decision, 'host-admin', 'admin');
}
