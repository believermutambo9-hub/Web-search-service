export interface SearchSource {
  title: string;
  url: string;
  snippet: string;
  favicon: string;
  provider?: string;
  verified?: boolean;
  publishedAt?: string | null;
}

export interface SearchAttempt {
  provider: string;
  ok: boolean;
  latencyMs: number;
  resultCount: number;
  error: string | null;
}

export interface ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  provider: string;
  cached: boolean;
  latencyMs: number;
  sourceCount: number;
  footballEnriched: boolean;
  deepSearchUsed?: boolean;
  deepSearchReason?: string;
  verifiedArticleCount?: number;
  attempts: SearchAttempt[];
  llmContext: string;
}

export interface TeamFormSplit {
  team: string;
  overallLast5: {
    matchesCounted: number;
    form: string;
    goalsScored: number;
    goalsConceded: number;
  };
  homeSplit: {
    matchesCounted: number;
    form: string;
    goalsScored: number;
    goalsConceded: number;
  };
  awaySplit: {
    matchesCounted: number;
    form: string;
    goalsScored: number;
    goalsConceded: number;
  };
}

export interface MatchPredictionContextData {
  ok: boolean;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  structuredProvider: string | null;
  cached: boolean;
  kickoffUtc: string | null;
  standings: {
    home: { position: number; points: number; played: number; goalDifference: number } | null;
    away: { position: number; points: number; played: number; goalDifference: number } | null;
    pointsGap: number | null;
  } | null;
  homeForm: TeamFormSplit | null;
  awayForm: TeamFormSplit | null;
  h2h: {
    recentMeetings: Array<{
      date?: string;
      competition?: string;
      home?: string;
      away?: string;
      score?: string;
    }>;
  } | null;
  llmContext: string;
  sources: SearchSource[];
  limitations?: string[];
}

export interface SearchTraceMeta {
  didSearch: boolean;
  mode?: 'auto' | 'general' | 'football';
  searchQuery: string | null;
  provider: string | null;
  cached: boolean;
  searchLatencyMs: number;
  llmContext: string | null;
  searchError: string | null;
}

export type FormResult = 'W' | 'D' | 'L';

export interface PredictionMarketPick {
  label: string;
  value: string;
  confidence: string;
}

export interface MismatchSummary {
  homeStrong: string[];
  homeWeak: string[];
  awayStrong: string[];
  awayWeak: string[];
}

export interface BestEvidencePick {
  marketCategory: string;
  selection: string;
  confidence: string;
  evidenceRationale: string;
}

export interface AnalyzedMarketOption {
  category: string;
  selection: string;
  confidence: string;
  verdict: string;
}

export interface PredictionJsonOutput {
  match: string;
  competition: string;
  kickoff: string;
  mismatchSummary: MismatchSummary;
  bestEvidencePick: BestEvidencePick;
  allAnalyzedMarkets: AnalyzedMarketOption[];
  sources: Array<{
    title: string;
    url: string;
    domain: string;
  }>;
}

export interface PredictionCardData {
  competition: string;
  kickoff: string;
  riskLevel: 'Low' | 'Medium' | 'High';
  homeTeam: {
    name: string;
    short: string;
    form: FormResult[];
  };
  awayTeam: {
    name: string;
    short: string;
    form: FormResult[];
  };
  probabilities: {
    home: number;
    draw: number;
    away: number;
  };
  picks: {
    primary: PredictionMarketPick;
    btts: PredictionMarketPick;
    goals: PredictionMarketPick;
  };
  mismatchSummary?: MismatchSummary;
  bestEvidencePick?: BestEvidencePick;
  allAnalyzedMarkets?: AnalyzedMarketOption[];
  analysis: string;
  sources: Array<{
    index?: number;
    title: string;
    url: string;
    domain: string;
    favicon?: string;
    provider?: string;
  }>;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  sources?: SearchSource[];
  matchContext?: MatchPredictionContextData | null;
  predictionCard?: PredictionCardData | null;
  predictionJson?: PredictionJsonOutput | null;
  toolTrace?: ToolTraceEntry[];
  meta?: SearchTraceMeta;
  createdAt: number;
}

export interface DirectSearchResponse {
  ok: boolean;
  query: string;
  mode?: 'general' | 'football';
  topic?: string;
  timeRange?: string | null;
  provider: string;
  providersUsed?: string[];
  attempts?: SearchAttempt[];
  cached: boolean;
  staleFallback?: boolean;
  footballEnriched?: boolean;
  deepSearchUsed?: boolean;
  deepSearchReason?: string;
  verifiedArticleCount?: number;
  llmContext: string;
  sources: SearchSource[];
  latencyMs: number;
  error?: string;
}

export interface LeagueStandingRow {
  position: number;
  team: string;
  played: number | null;
  won: number | null;
  draw: number | null;
  lost: number | null;
  goalDifference: number | null;
  points: number;
  isAnalyzedTeam?: boolean;
}

export interface LeagueStandingsResponse {
  ok: boolean;
  league: string;
  source: string;
  cached: boolean;
  rows: LeagueStandingRow[];
  sources: SearchSource[];
  limitations?: string[];
}

export interface FixtureItem {
  id?: string | number;
  competition: string;
  utcDate: string;
  status: string;
  elapsed?: number | null;
  homeTeam: string;
  awayTeam: string;
  score: string | null;
  provider: string;
}

export interface FixturesResponse {
  ok: boolean;
  source: string;
  date: string;
  league: string;
  cached: boolean;
  fixtures: FixtureItem[];
  llmContext: string;
  sources: SearchSource[];
  limitations?: string[];
}

export interface SearchServiceStatusResponse {
  activeProvider: string;
  fallbackChain: string[];
  providers: Array<{
    name: string;
    configured: boolean;
    tier: string;
    healthy?: boolean;
    cooldownRemainingMs?: number;
    consecutiveFailures?: number;
    lastError?: string | null;
  }>;
  footballDomains: string[];
  footballFeeds: {
    feeds: Array<{
      name: string;
      configured: boolean;
      tier: string;
    }>;
    caches: {
      fixturesLive: { activeEntries: number; hits: number; misses: number; ttlLabel: string };
      standingsH2H: { activeEntries: number; hits: number; misses: number; ttlLabel: string };
    };
  };
  cache: {
    activeEntries: number;
    hits: number;
    misses: number;
    defaultTtlMs: number;
  };
  timeoutMs: number;
  toolDeclarations: Array<Record<string, unknown>>;
  systemPrompt: string;
}
