export interface SearchSource {
  title: string;
  url: string;
  snippet: string;
  favicon: string;
  provider?: string;
  verified?: boolean;
  publishedAt?: string | null;
  authorityLabel?: string;
}

export type ResearchSearchPreset = 'all' | 'academic' | 'news' | 'code' | 'stats';

export type EvidenceGateState =
  | 'HIGH CONFIDENCE / STRONG PICK'
  | 'MODERATE / LEAN'
  | 'INSUFFICIENT EVIDENCE / NO PICK';

export interface EvidenceGateEvaluation {
  state: EvidenceGateState;
  confidenceScore: number;
  uniqueDomains: number;
  sourceCount: number;
  verifiedCount: number;
  authoritativeCount: number;
  missingEvidence: string;
  rationale: string;
  extractedFacts: string[];
  recalledMemoriesCount: number;
  historicalAccuracyPct: number | null;
  cacheKey?: string;
}

export interface HistoricalRecallData {
  recalledRecords: Array<{
    cacheKey: string;
    queryText: string;
    decisionState: string;
    confidenceScore: number;
    wasAccurate: boolean | null;
    updatedAt: string | null;
    facts: string[];
  }>;
  historicalAccuracyPct: number | null;
  gradedSampleCount: number;
  contextBlock: string;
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

export interface MatchPerformancePoint {
  result: FormResult;
  points: number;
  goalsFor?: number | null;
  goalsAgainst?: number | null;
  opponent?: string;
  isHome?: boolean;
  date?: string | null;
}

export interface TeamFormSplit {
  team: string;
  overallLast5: {
    matchesCounted: number;
    form: string;
    matchHistory?: MatchPerformancePoint[];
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

export interface EasiestOutcomePick {
  marketCategory: string;
  selection: string;
  confidence: string;
  fairOdds?: string;
  difficultyTier?: string;
  reason?: string;
}

export interface EasyAlternativePick {
  marketCategory: string;
  selection: string;
  probability: number;
  fairOdds?: number;
  reason?: string;
}

export interface IntelligencePillarSummary {
  brain: string;
  historical: string;
  footballApi: string;
  webSearch: string;
}

export interface AnalyzedMarketOption {
  category: string;
  marketCategory?: string;
  statDomain?: string;
  requiredStat?: string;
  availabilityStatus?: string;
  foundCount?: number;
  requiredCount?: number;
  selection: string;
  confidence: string;
  verdict: string;
}

export interface PredictionJsonOutput {
  match: string;
  competition: string;
  kickoff: string;
  mismatchSummary: MismatchSummary;
  easiestOutcome?: EasiestOutcomePick;
  bestEvidencePick: BestEvidencePick;
  allAnalyzedMarkets: AnalyzedMarketOption[];
  sources: Array<{
    title: string;
    url: string;
    domain: string;
  }>;
}

export interface MarketCategoryItem {
  id: string;
  name: string;
  shortName: string;
  description: string;
  count: number;
}

export interface CatalogMarketItem {
  id: string;
  name: string;
  categoryId: string;
  categoryName: string;
  engineSupport: string;
  requiredData: string[];
  description: string;
  defaultPredictable: boolean;
  requiresGranularFeed: boolean;
}

export interface MarketsCatalogResponse {
  ok: boolean;
  totalMarkets: number;
  filteredCount: number;
  activeCategory: string | null;
  query: string | null;
  categories: MarketCategoryItem[];
  grouped: Array<MarketCategoryItem & { markets: CatalogMarketItem[] }>;
  markets: CatalogMarketItem[];
}

export interface RequestedMarketEvaluationOption {
  market: string;
  selection: string;
  probability: number;
  fairOdds: number;
  rationale: string;
}

export interface RequestedMarketEvaluation {
  ok: boolean;
  predictable: boolean;
  badge: string;
  marketId: string;
  marketName: string;
  categoryId: string;
  categoryName: string;
  statDomain?: string;
  requiredStat?: string;
  requiredStatLabel?: string;
  availabilityStatus?: 'eligible' | 'low_sample_count' | 'missing_stat_data' | string;
  foundCount?: number;
  requiredCount?: number;
  reason?: string;
  requiredData?: string[];
  options: RequestedMarketEvaluationOption[];
  bestOption: RequestedMarketEvaluationOption | null;
}

export interface CatalogAvailabilityCounts {
  total: number;
  eligible: number;
  low_sample_count: number;
  missing_stat_data: number;
}

export interface CategoryCoverageItem {
  categoryId: string;
  categoryName: string;
  categoryShortName: string;
  totalMarkets: number;
  eligibleCount: number;
  lowSampleCount: number;
  missingStatDataCount: number;
  blockedDomains: string[];
  topEligibleMarket?: {
    marketId: string;
    marketName: string;
    selection: string;
    probability: number;
    easiestOutcomeScore: number;
  } | null;
}

export interface CatalogBreakdownEntry {
  marketId: string;
  marketName: string;
  categoryId: string;
  categoryName: string;
  statDomain: string;
  requiredStat: string;
  availabilityStatus: 'eligible' | 'low_sample_count' | 'missing_stat_data' | string;
  foundCount: number;
  requiredCount: number;
  predictable: boolean;
  badge: string;
  selection: string | null;
  probability: number | null;
  easiestOutcomeScore: number | null;
  reason?: string;
}

export interface PredictionCardData {
  competition: string;
  kickoff: string;
  riskLevel: 'Low' | 'Medium' | 'High';
  dataSource?: string | null;
  fetchedAt?: string | null;
  dataStatus?: 'OK' | 'UNVERIFIED' | 'NO_DATA' | string;
  verdictAction?: 'PICK' | 'PASS' | string;
  homeTeam: {
    name: string;
    short: string;
    teamId?: string | number | null;
    crestUrl?: string | null;
    form: FormResult[];
    performanceHistory?: MatchPerformancePoint[];
  };
  awayTeam: {
    name: string;
    short: string;
    teamId?: string | number | null;
    crestUrl?: string | null;
    form: FormResult[];
    performanceHistory?: MatchPerformancePoint[];
  };
  probabilities: {
    home: number;
    draw: number;
    away: number;
  };
  picks: {
    primary: PredictionMarketPick;
    btts?: PredictionMarketPick;
    goals?: PredictionMarketPick;
  };
  isCompleteCheck?: boolean;
  checkStatus?: {
    isCompleteCheck: boolean;
    missingSources: string[];
    completedCount: number;
    totalChecks: number;
    checkedAtCat?: string;
    sources?: Record<string, { status: string; symbol: string; ok: boolean; detail?: string }>;
  } | null;
  singleOutcome?: {
    market: string;
    selection: string;
    confidence: number;
    fairOdds?: number;
    infoSupportScore?: number;
    cushionScore?: number;
    reasoning?: string;
  } | null;
  selectedOutcome?: {
    market: string;
    selection: string;
    confidence: number;
    fairOdds?: number;
    infoSupportScore?: number;
    cushionScore?: number;
    reasoning?: string;
  } | null;
  mismatchSummary?: MismatchSummary;
  easiestOutcome?: EasiestOutcomePick;
  easyAlternatives?: EasyAlternativePick[];
  intelligencePillars?: IntelligencePillarSummary;
  bestEvidencePick?: BestEvidencePick;
  requestedMarketEvaluation?: RequestedMarketEvaluation | null;
  requestedMarketEvaluations?: RequestedMarketEvaluation[];
  catalogTotalMarkets?: number;
  evaluatedCatalogCount?: number;
  predictableCatalogMarkets?: number;
  availabilityCounts?: CatalogAvailabilityCounts | null;
  categoryCoverage?: CategoryCoverageItem[];
  statAvailabilityAudit?: Record<string, unknown> | null;
  unavailableDomainsSummary?: Array<{
    statDomain: string;
    label: string;
    requiredStat: string;
    status: string;
    foundCount: number;
    requiredCount: number;
    marketsAffected: number;
    note?: string;
  }>;
  catalogBreakdown?: CatalogBreakdownEntry[];
  allAnalyzedMarkets?: AnalyzedMarketOption[];
  decision?: 'STRONG PICK' | 'LEAN' | 'NO PICK';
  decisionBadgeLabel?: string;
  skipReason?: string;
  predictable?: boolean;
  verdictHeadline?: string;
  certaintyScore?: number;
  topPick?: { market: string; selection: string; hitRate: number } | null;
  ledgerId?: number;
  calibratedMarkets?: {
    bttsYes: number;
    bttsNo: number;
    over25: number;
    under25: number;
    expectedGoalsHome: number;
    expectedGoalsAway: number;
    statsCompleteness: number;
  };
  supportingMetrics?: Array<{ label: string; value: string }>;
  calibrationMetrics?: {
    walkForwardMatches: number;
    walkForwardBrier: number | null;
    walkForwardLogLoss: number | null;
    leagueHistoricalAccuracy: number | null;
    leagueHistoricalSample: number;
    adaptiveThresholdBoost: number;
  };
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

export interface SlipDiagnostics {
  discovered_total: number;
  raw_feed_records: number;
  duplicates_merged: number;
  upcoming_eligible: number;
  excluded_live_or_ft: number;
  excluded_by_window: number;
  excluded_by_league: number;
  excluded_by_gate: number;
  skipped_beyond_shortlist: number;
  quarantined: number;
  quarantined_discovery: number;
  quarantined_data_abstain: number;
  league_capped: number;
  strict_qualified: number;
  relaxed_qualified: number;
  strict_selected: number;
  relaxed_selected: number;
  reconciled_discovery_ok: boolean;
}

export interface BetSlipLeg {
  legNumber: number;
  matchId: string;
  match: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  kickoffCat?: string;
  market: string;
  selection: string;
  empiricalHitRate: number;
  fairOdds: number;
  certaintyScore: number;
  slipScore: number;
  gate_tier?: 'STRICT' | 'RELAXED';
  below_threshold?: boolean;
  threshold_note?: string | null;
  sampleDepth: {
    homeMatches: number;
    awayMatches: number;
    h2hMeetings: number;
    homeWeightedMatches?: number;
    awayWeightedMatches?: number;
  };
  expectedGoals?: {
    home: number;
    away: number;
  };
  structuredProvider?: string;
  rationale: string;
}

export interface AbstainedLeg {
  status: 'ABSTAIN';
  homeTeam: string;
  awayTeam: string;
  competition: string;
  kickoffUtc: string;
  reason: string;
  data_gaps: string[];
}

export interface BetSlipResponse {
  ok: boolean;
  ruleset_version?: string;
  brand: string;
  tagline?: string;
  slipId: string;
  generatedAt: string;
  generatedAtCat?: string;
  targetDate: string;
  timezone?: string;
  locale?: string;
  currency?: string;
  dailyWindow?: {
    date: string;
    timezone: string;
    locale?: string;
    utcOffset?: string;
    label: string;
    windowStartCat: string;
    windowEndCat: string;
    startUtcIso?: string;
    endUtcIso?: string;
  };
  marketMode: string;
  targetMarket?: string | null;
  targetMarketCategory?: string | null;
  unavailableNotice?: string | null;
  minHitRate: number;
  requestedSize: number;
  qualifiedCount: number;
  coverage_status?: 'FULL' | 'PARTIAL' | 'EMPTY';
  shortfall_reason?: string | null;
  gate_mode?: 'STRICT' | 'RELAXED';
  gate_mode_used?: 'STRICT' | 'RELAXED' | 'MIXED';
  allow_relaxed_fallback?: boolean;
  below_threshold_count?: number;
  window_hours?: number;
  requested_window_hours?: number;
  auto_widened?: boolean;
  auto_widen_steps_tried?: number[];
  auto_widen_notice?: string | null;
  include_all_tracked_leagues?: boolean;
  diagnostics?: SlipDiagnostics;
  evaluatedCandidates: number;
  averageLegHitRate: number;
  combinedEmpiricalProbability: number;
  combinedFairOdds: number;
  shortfallNote: string | null;
  archivedLegsCount?: number;
  legs: BetSlipLeg[];
  abstained_legs?: AbstainedLeg[];
  sources: SearchSource[];
  cached?: boolean;
}

export interface SettledPredictionPill {
  predictionId?: string | null;
  slipId?: string | null;
  matchId?: string | null;
  homeTeam?: string;
  awayTeam?: string;
  matchDate?: string | null;
  league?: string;
  market: string;
  selection: string;
  confidence?: number | null;
  status: 'WON' | 'LOST' | 'VOID' | 'PENDING' | string;
  badge?: string;
  actualResult?: string | null;
  settledAt?: string | null;
  kickoffCat?: string | null;
  outcomeReport?: OutcomeReport | null;
}

export interface OutcomeReport {
  statusLabel: string;
  normalizedStatus?: string;
  isFinished?: boolean;
  isPostponedOrVoid?: boolean;
  finalScore: string | null;
  htScore?: string | null;
  extraTimeScore?: string | null;
  penaltyScore?: string | null;
  winner: string;
  winningClub?: string | null;
  winnerCallout: string;
  summaryText: string;
  competition?: string;
  date?: string | null;
  kickoffCat?: string | null;
  resolvedAtCat?: string | null;
  timezone?: string;
  statusReason?: string | null;
  lastKnownStatus?: string | null;
  truthGate?: {
    verified: boolean;
    lockedFinal: boolean;
    verificationMethod?: string;
    independentSourceCount?: number;
  };
  settledPredictions?: SettledPredictionPill[];
}

export interface TrackedSlipGroup {
  slipId: string;
  slipSize?: number | null;
  createdAt?: string | null;
  status: 'WON' | 'LOST' | 'PENDING' | 'VOID' | 'MIXED_PENDING' | 'SETTLED' | string;
  won: number;
  lost: number;
  void: number;
  pending: number;
  legs: SettledPredictionPill[];
}

export interface ResultsSummaryResponse {
  ok: boolean;
  date: string;
  timezone: string;
  finishedMatches: Array<{
    matchId: string;
    date: string;
    competition: string;
    homeTeam: string;
    awayTeam: string;
    homeScore: number;
    awayScore: number;
    htScore?: string | null;
    status: string;
    settledPredictions?: SettledPredictionPill[];
    outcomeReport?: OutcomeReport | null;
  }>;
  pendingMatches: LiveMatchSnapshot[];
  voidMatches: LiveMatchSnapshot[];
  settledSlips: TrackedSlipGroup[];
  latestSlips?: TrackedSlipGroup[];
  overallStats?: {
    dateWon: number;
    dateLost: number;
    dateVoid: number;
    datePending: number;
    dateAccuracyPct: number | null;
    allTimeTotalPredictions: number;
    allTimeSettled: number;
    allTimeWon: number;
    allTimeAccuracyPct: number | null;
  };
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  sources?: SearchSource[];
  betSlip?: BetSlipResponse | null;
  matchContext?: MatchPredictionContextData | null;
  predictionCard?: PredictionCardData | null;
  predictionJson?: PredictionJsonOutput | null;
  outcomeReport?: OutcomeReport | null;
  settledPredictions?: SettledPredictionPill[];
  toolTrace?: ToolTraceEntry[];
  meta?: SearchTraceMeta;
  evidenceGate?: EvidenceGateEvaluation | null;
  historicalRecall?: HistoricalRecallData | null;
  screenshotPreviewUrl?: string;
  screenshotPreviewUrls?: string[];
  screenshotFileName?: string;
  screenshotReport?: ScreenshotPredictResponse | null;
  memoriesUsed?: MemoryUsedSummary[];
  memoriesUsedCount?: number;
  cacheKey?: string;
  createdAt: number;
}

export interface DirectSearchResponse {
  ok: boolean;
  query: string;
  mode?: 'general' | 'football';
  searchPreset?: ResearchSearchPreset;
  topic?: string;
  timeRange?: string | null;
  provider: string;
  providersUsed?: string[];
  attempts?: SearchAttempt[];
  cached: boolean;
  dbMemoryHit?: boolean;
  cacheKey?: string;
  staleFallback?: boolean;
  footballEnriched?: boolean;
  deepSearchUsed?: boolean;
  deepSearchReason?: string;
  verifiedArticleCount?: number;
  llmContext: string;
  sources: SearchSource[];
  evidenceGate?: EvidenceGateEvaluation;
  historicalRecall?: HistoricalRecallData;
  latencyMs: number;
  error?: string;
}

export interface LiveNewsArticle extends SearchSource {
  publisher: string;
  publishedTimestamp: number;
}

export interface LiveNewsResponse extends DirectSearchResponse {
  category: string;
  articles: LiveNewsArticle[];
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
  homeTeamId?: string | number | null;
  awayTeamId?: string | number | null;
  homeCrestUrl?: string | null;
  awayCrestUrl?: string | null;
  crest_url?: { home?: string | null; away?: string | null } | string | null;
  score: string | null;
  provider: string;
  data_source?: string | null;
  fetched_at?: string | null;
  dataStatus?: 'OK' | 'UNVERIFIED' | 'NO_DATA' | string;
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

export interface CortexisBoundTool {
  name: string;
  domain: string;
  description: string;
  requiresApproval: boolean;
  sandboxed: boolean;
}

export interface CortexisStatusResponse {
  connected: boolean;
  engineName: string;
  submodules: Array<{ name: string; kind: string; version: string }>;
  boundTools: CortexisBoundTool[];
  counts: {
    submodules: number;
    tools: number;
    memories: number;
    forecasts: number;
    pendingApprovals: number;
  };
  telemetry: {
    totalTasks: number;
    avgLatencyMs: number;
    calibration: {
      totalForecasts: number;
      resolvedCount: number;
      meanBrierScore: number | null;
      calibrationStatus: string;
    };
  };
}

export interface CortexisDispatchResponse {
  taskId: string;
  modelUsed: string;
  mode: string;
  output: string;
  verification: {
    passed: boolean;
    overallScore: number;
    logicalConsistency: string;
    mathChecksRun: number;
    mathChecksPassed: number;
    issues: string[];
    epistemicClassification: {
      verifiedFacts: string[];
      estimatesAndPredictions: string[];
      assumptions: string[];
      unknowns: string[];
    };
  };
  oracleDetails?: {
    overallConfidence: number;
    epistemicNote: string;
    recommendedNextStep: string;
    scenarios: Array<{ outcome: string; probability: number; impact: string }>;
    monteCarlo?: {
      trials: number;
      meanRiskExposure: number;
      p50: number;
      p90: number;
      p95: number;
    };
    timeSeriesTrend?: {
      direction: string;
      slope: number;
      rSquared: number;
      nextEstimate: number;
    };
  };
  routing?: {
    selectedModel: string;
    cacheHit: boolean;
    totalLatencyMs: number;
  };
  capabilityAudit?: {
    directExecuted: string[];
    externalToolsRequired: string[];
    permissionsRequired: string[];
  };
  liveGrounding?: {
    didSearch: boolean;
    provider: string | null;
    sourcesCount: number;
    sources: Array<{ title: string; url: string; snippet: string; provider?: string }>;
  };
}

export interface CortexisMemoryRecord {
  id: string;
  category: string;
  content: string;
  importance: number;
  tags: string[];
  createdAt: string;
}

export interface CortexisForecastRecord {
  id: string;
  statement: string;
  predictedProbability: number;
  confidenceInterval: [number, number];
  createdAt: string;
  resolved: boolean;
  actualOccurred?: boolean;
  brierScore?: number;
}

export interface SavedPredictionRecord {
  id: number;
  matchTitle: string;
  competition: string;
  kickoff: string;
  riskLevel: string;
  bestPick: string;
  confidence: string;
  notes: string;
  cardPayloadJson: string;
  createdAt: string;
}

export interface EngineLedgerRow {
  id: number;
  matchId: string;
  competition: string;
  homeName: string;
  awayName: string;
  kickoffUtc: string;
  decision: 'STRONG PICK' | 'LEAN' | 'NO PICK';
  selectedMarket: string;
  selectedSelection: string;
  skipReason: string;
  confidence: number;
  probHome: number;
  probDraw: number;
  probAway: number;
  probBttsYes: number;
  probOver25: number;
  eloDiff: number;
  expectedGoalsHome: number;
  expectedGoalsAway: number;
  statsCompleteness: number;
  explanation: string;
  actualOutcome: string | null;
  wasCorrect: boolean | null;
  brierScore: number | null;
  avoidedLoss: boolean | null;
  gradedAt: string | null;
  createdAt: string | null;
}

export interface EngineLedgerResponse {
  ok: boolean;
  grading?: { newlyGraded: number; gradedIds: number[] };
  ingestionStats?: {
    totalMatches: number;
    finishedMatches: number;
    totalTeams: number;
    checkpoints: Array<{
      syncKey: string;
      source: string;
      competition: string;
      lastSyncedUtc: string | null;
      recordsUpserted: number;
      lastError: string;
    }>;
  };
  summary: {
    totalLogged: number;
    actionableLogged: number;
    gradedActionable: number;
    overallHitRate: number | null;
    meanBrierScore: number | null;
    noPickCount: number;
    avoidedLossesCount: number;
  };
  byTier: Array<{
    tier: 'STRONG PICK' | 'LEAN' | 'NO PICK';
    total: number;
    graded: number;
    hits: number;
    hitRate: number | null;
    meanBrier: number | null;
  }>;
  byLeague: Array<{
    league: string;
    total: number;
    graded: number;
    hits: number;
    skipped: number;
    hitRate: number | null;
    meanBrier: number | null;
  }>;
  rows: EngineLedgerRow[];
}

export interface ResearchMemorySummaryResponse {
  ok: boolean;
  summary: {
    totalQueriesCached: number;
    totalHitsReuse: number;
    gradedCount: number;
    accurateCount: number;
    accuracyRate: number | null;
    strongCount: number;
    leanCount: number;
    insufficientCount: number;
  };
  rows: Array<{
    cacheKey: string;
    queryText: string;
    searchPreset: string;
    timeRange: string;
    provider: string;
    decisionState: string;
    confidenceScore: number;
    missingEvidence: string;
    hitCount: number;
    actualOutcome: string | null;
    wasAccurate: boolean | null;
    gradedAt: string | null;
    updatedAt: string | null;
    factsCount: number;
  }>;
}

export interface LiveStreamOption {
  label: string;
  type: 'embed' | 'link';
  url: string;
  note?: string;
}

export interface LiveMatchStatPair {
  home: number | null;
  away: number | null;
}

export interface LiveMatchEvent {
  minute: number | null;
  type: string;
  team: string;
  player?: string | null;
}

export interface LiveMatchMomentum {
  homePressurePct: number;
  awayPressurePct: number;
  dominantSide: 'home' | 'away' | 'balanced';
  totalGoals: number;
  totalCorners: number;
  totalCards: number;
  redCardCount: number;
  latestEvent: LiveMatchEvent | null;
}

export interface LiveMatchSnapshot {
  matchId: string;
  date: string;
  competition: string;
  country: string;
  homeTeam: string;
  awayTeam: string;
  homeTeamId?: string | number | null;
  awayTeamId?: string | number | null;
  homeCrestUrl?: string | null;
  awayCrestUrl?: string | null;
  crest_url?: { home?: string | null; away?: string | null } | null;
  data_source?: string | null;
  fetched_at?: string | null;
  dataStatus?: 'OK' | 'UNVERIFIED' | 'NO_DATA' | string;
  status: string;
  isLive: boolean;
  isFinished: boolean;
  elapsedMinute: number | null;
  score: {
    home: number;
    away: number;
    halftime: string | null;
  };
  stats: {
    possession: LiveMatchStatPair;
    shots: LiveMatchStatPair;
    shotsOnTarget: LiveMatchStatPair;
    corners: LiveMatchStatPair;
    cards: LiveMatchStatPair;
    xg: LiveMatchStatPair;
  };
  events: LiveMatchEvent[];
  momentum?: LiveMatchMomentum;
  streams?: LiveStreamOption[];
  lastUpdated: string;
  kickoffCat?: string | null;
  lastUpdatedCat?: string | null;
  statusReason?: string | null;
  settledPredictions?: SettledPredictionPill[];
  outcomeReport?: OutcomeReport | null;
}

export interface LiveTrackerStatusSnapshot {
  running: boolean;
  isPolling: boolean;
  pollIntervalMs: number;
  mode: string;
  activeLiveCount: number;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessCat?: string | null;
  timezone?: string;
  lastProvider: string;
  lastError: string | null;
  settledTotal: number;
}

export interface LiveMatchesResponse {
  ok: boolean;
  brand: string;
  engine: string;
  liveCount: number;
  totalCount: number;
  tracker: LiveTrackerStatusSnapshot;
  matches: LiveMatchSnapshot[];
}

export interface SmartMatchItem {
  id: string;
  category: 'live' | 'upcoming' | 'prediction' | 'research';
  title: string;
  subtitle: string;
  homeTeam?: string;
  awayTeam?: string;
  competition?: string;
  statusLabel: string;
  summaryText: string;
  confidenceHint?: string;
  similarity: number;
  matchPct: number;
}

export interface SmartMatchSearchResponse {
  ok: boolean;
  model: string;
  queryType: 'text' | 'image' | 'audio' | 'multimodal';
  vectorDimensions: number;
  candidateCount: number;
  cachedEmbeddingsUsed: number;
  latencyMs: number;
  matches: SmartMatchItem[];
  error?: string;
}

export type ScreenshotType = 'single_match' | 'fixture_list' | 'bet_slip' | 'unreadable';

export type ScreenshotQueueItemStatus =
  | 'queued'
  | 'checking'
  | 'predicted'
  | 'not_predictable'
  | 'cancelled';

export interface ExtractedScreenshotFixture {
  index?: number;
  rawHomeTeam?: string;
  rawAwayTeam?: string;
  homeTeam: string;
  awayTeam: string;
  homeAliasMatched?: boolean;
  awayAliasMatched?: boolean;
  competition: string;
  matchDateCat: string;
  kickoffCat?: string;
  oddsOrMarketHint?: string;
  visibleMarketsOrOdds: string[];
  extractedStats: string[];
  ocrConfidence?: number;
  needsReview?: boolean;
  ocrWarning?: string | null;
}

export interface DeepResearchLog {
  nameResolution: {
    rawHome: string;
    canonicalHome: string;
    rawAway: string;
    canonicalAway: string;
    homeMatchedByAlias: boolean;
    awayMatchedByAlias: boolean;
    competition?: string;
    targetDateCat?: string | null;
  };
  sqliteCounts: {
    homeGames: number;
    awayGames: number;
    h2hGames: number;
    domainSampleCounts?: Record<string, number>;
  };
  webNews: {
    ok: boolean;
    provider: string;
    cacheHit: boolean;
    articlesCount: number;
    topTitles: string[];
    reason?: string;
  };
  footballApi: {
    status: 'OK' | 'CACHE_HIT' | 'COOLDOWN' | 'NO_FIXTURE_MATCH' | 'ERROR' | string;
    ok: boolean;
    provider: string;
    cacheHit: boolean;
    reason?: string;
  };
  aiReasoning: {
    ok: boolean;
    status: string;
    provider: string;
    reason?: string;
  };
  blockReason: string | null;
}

export interface ScreenshotExtractionSummary {
  screenshotType?: ScreenshotType;
  totalDetected?: number;
  confidence: number;
  unreadableReason: string | null;
  ocrWarnings?: string[];
  imageCount?: number;
  model?: string | null;
  mimeType?: string;
  byteSize?: number;
  fileName?: string;
  latencyMs?: number;
  fixtures: ExtractedScreenshotFixture[];
  truncatedCount?: number;
}

export interface ScreenshotFixtureGateResult {
  extractedFixture: ExtractedScreenshotFixture;
  predictable: boolean;
  isCompleteCheck: boolean;
  completenessPct: number;
  marketMode: string;
  lockedMarket: string | null;
  verdictBadge: string;
  rawHomeTeam?: string;
  rawAwayTeam?: string;
  homeTeam: string;
  awayTeam: string;
  homeTeamId?: string | number | null;
  awayTeamId?: string | number | null;
  homeCrestUrl?: string | null;
  awayCrestUrl?: string | null;
  data_source?: string | null;
  fetched_at?: string | null;
  dataStatus?: 'OK' | 'UNVERIFIED' | 'NO_DATA' | string;
  verdictAction?: 'PICK' | 'PASS' | string;
  competition: string;
  kickoffCat: string;
  checkStatus: PredictionCardData['checkStatus'];
  diagnosticLines: string[];
  diagnosticReport: string;
  deepResearchLog?: DeepResearchLog | null;
  singleOutcome: PredictionCardData['singleOutcome'];
  formattedSummary: string;
  catalogTotalMarkets: number;
  evaluatedCatalogCount: number;
  availabilityCounts?: CatalogAvailabilityCounts | null;
  predictionCard: PredictionCardData;
  predictionJson?: PredictionJsonOutput | null;
  sources: SearchSource[];
}

export interface ScreenshotQueueItem {
  index: number;
  queuePos: number;
  extractedFixture: ExtractedScreenshotFixture;
  status: ScreenshotQueueItemStatus;
  result?: ScreenshotFixtureGateResult | null;
}

export interface ScreenshotQueueSummary {
  totalDetected: number;
  totalScanned: number;
  verifiedCount: number;
  blockedCount: number;
  cancelled: boolean;
  checkedAtCat: string;
  summaryText: string;
}

export interface ScreenshotPredictResponse {
  ok: boolean;
  readable: boolean;
  predictable: boolean;
  screenshotType?: ScreenshotType;
  totalDetected?: number;
  cancelled?: boolean;
  queueStatus?: 'extracting' | 'running' | 'complete' | 'cancelled' | 'unreadable' | 'error';
  activeQueuePos?: number;
  activeQueueTotal?: number;
  activeMatchLabel?: string;
  queueItems?: ScreenshotQueueItem[];
  summary?: ScreenshotQueueSummary | null;
  brand: string;
  tagline?: string;
  timezone?: string;
  locale?: string;
  currency?: string;
  marketMode?: string;
  lockedMarket?: string | null;
  unreadableReason: string | null;
  extraction: ScreenshotExtractionSummary;
  results: ScreenshotFixtureGateResult[];
  reply?: string;
  text?: string;
  checkStatus?: PredictionCardData['checkStatus'];
  singleOutcome?: PredictionCardData['singleOutcome'];
  predictionCard?: PredictionCardData | null;
  predictionJson?: PredictionJsonOutput | null;
  sources?: SearchSource[];
  archiveSavedCount?: number;
  archiveRun?: {
    ok: boolean;
    runId: number | null;
    runUuid: string | null;
    savedCount: number;
    skippedDuplicates: number;
  } | null;
  error?: string;
}

export type ArchiveSettlementStatus =
  | 'PENDING'
  | 'WON'
  | 'LOST'
  | 'VOID'
  | 'UNSUPPORTED_AUTO';

export interface VerifiedArchiveAuditEntry {
  ok?: boolean;
  status?: string;
  provider?: string | null;
  cacheHit?: boolean;
  sampleCount?: number | null;
  detail?: string;
}

export interface VerifiedArchiveRecord {
  id: number;
  runId: number | null;
  fixtureKey: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  matchDateCat: string;
  targetMarketCategory: string;
  selectedMarket: string;
  singleOutcome: string;
  certaintyScore: number;
  completenessScore: number;
  savedAtCat: string;
  settlementStatus: ArchiveSettlementStatus;
  actualFtScore: string | null;
  actualHtScore: string | null;
  actualStats: Record<string, unknown> | null;
  settledAtCat: string | null;
  settlementSource: string | null;
  settlementNote: string | null;
  checkAudit: {
    historical: VerifiedArchiveAuditEntry;
    webNews: VerifiedArchiveAuditEntry;
    footballApi: VerifiedArchiveAuditEntry;
    aiReasoning: VerifiedArchiveAuditEntry;
  };
}

export interface PredictionRunRecord {
  id: number;
  runUuid: string;
  screenshotType: string;
  totalDetected: number;
  verifiedCount: number;
  blockedCount: number;
  createdAtCat: string;
}

export interface ArchiveAccuracyTotals {
  totalArchived: number;
  won: number;
  lost: number;
  void: number;
  pending: number;
  unsupportedAuto: number;
  settledDecisive: number;
  accuracyPct: number | null;
}

export interface ArchiveAccuracyCategoryBucket {
  category: string;
  won: number;
  lost: number;
  void: number;
  pending: number;
  unsupportedAuto: number;
  settledDecisive: number;
  accuracyPct: number | null;
}

export interface ArchiveAccuracyMarketBucket {
  market: string;
  category: string;
  won: number;
  lost: number;
  void: number;
  pending: number;
  unsupportedAuto: number;
  settledDecisive: number;
  accuracyPct: number | null;
}

export interface ArchiveAccuracyBandBucket {
  band: string;
  won: number;
  lost: number;
  void: number;
  pending: number;
  unsupportedAuto: number;
  settledDecisive: number;
  accuracyPct: number | null;
}

export interface ArchiveAccuracyMetrics {
  ok: boolean;
  timezone: string;
  computedAtCat?: string;
  totals: ArchiveAccuracyTotals;
  byCategory: ArchiveAccuracyCategoryBucket[];
  byMarket: ArchiveAccuracyMarketBucket[];
  byCertaintyBand: ArchiveAccuracyBandBucket[];
}

export interface ArchiveSettlementSummary {
  ok: boolean;
  busy?: boolean;
  skippedZeroEligible?: boolean;
  checked?: number;
  won?: number;
  lost?: number;
  void?: number;
  unsupportedAuto?: number;
  stillPending?: number;
  skippedCooldown?: boolean;
  checkedAtCat?: string;
  error?: string;
}

export interface SettlementSchedulerCooldownProvider {
  provider: string;
  remainingMs: number;
  httpStatus: number | null;
  reason: string;
}

export interface SettlementSchedulerStatus {
  ok?: boolean;
  timezone?: string;
  enabled: boolean;
  isRunning: boolean;
  intervalMs: number;
  intervalMinutes: number;
  minMatchAgeHours: number;
  maxBatch: number;
  lastRunAtCat: string | null;
  lastRunAtMs: number | null;
  lastResultSummary: string;
  nextRunAtCat: string | null;
  nextRunAtMs: number | null;
  cooldownActive: boolean;
  allExternalCoolingDown?: boolean;
  cooldownProviders?: SettlementSchedulerCooldownProvider[];
  lastError: string | null;
}

export interface LeagueHistoryCoverageRow {
  leagueKey: string;
  leagueName: string;
  country: string;
  tracked: boolean;
  season: string;
  totalMatches: number;
  latestMatchDateCat: string | null;
  lastIngestedAtCat: string | null;
  goalsReady: number;
  htReady: number;
  cardsNonNull: number;
  cornersNonNull: number;
  shotsNonNull: number;
  foulsNonNull: number;
  offsidesNonNull: number;
  bookingsUnlocked: boolean;
  cornersUnlocked: boolean;
}

export interface LeagueHistoryCoverageTotals {
  leaguesCount: number;
  trackedLeaguesCount: number;
  totalMatches: number;
  goalsReadyTotal: number;
  cardsNonNullTotal: number;
  cornersNonNullTotal: number;
  shotsNonNullTotal: number;
  bookingsReadyLeagues: number;
}

export interface LeagueHistoryCoverageResponse {
  ok: boolean;
  timezone: string;
  season: string;
  lastSyncedAtCat: string | null;
  leagues: LeagueHistoryCoverageRow[];
  totals: LeagueHistoryCoverageTotals;
}

export interface HistoricalImportAliasAudit {
  mappedByAlias: number;
  alreadyCanonical: number;
  unmappedCount: number;
  unmappedSamples: Array<{
    raw: string;
    league: string;
    count: number;
  }>;
}

export interface HistoricalImportResult {
  ok: boolean;
  apiQuotaUsed: number;
  format?: string;
  filename?: string;
  totalRows: number;
  importedNew: number;
  skippedDuplicates: number;
  statsUpgraded: number;
  withCardStats: number;
  withCornerStats: number;
  withShotStats: number;
  rejectedCount: number;
  sampleErrors: string[];
  aliasAudit?: HistoricalImportAliasAudit;
  lastSyncedAtCat?: string;
  error?: string;
}

export interface StagedZmwLeg {
  id: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  matchDateCat: string;
  market: string;
  selection: string;
  certaintyScore: number;
  odds: number;
  tier?: 'STRICT' | 'FALLBACK' | 'BASELINE';
  lowData?: boolean;
  source?: 'screenshot_queue' | 'prediction_card' | 'slip_builder';
}

export interface ZmwSlipLegRecord {
  id: number;
  slipId: number;
  fixtureKey: string;
  homeTeam: string;
  awayTeam: string;
  competition: string;
  matchDateCat: string;
  market: string;
  selection: string;
  certaintyScore: number;
  odds: number;
  legStakeZmw: number;
  legStatus: 'PENDING' | 'WON' | 'LOST' | 'VOID';
  actualFtScore: string | null;
  settledAtCat: string | null;
}

export interface ZmwSlipRecord {
  id: number;
  slipUuid: string;
  title: string;
  slipType: 'multi' | 'singles';
  stakeZmw: number;
  combinedOdds: number;
  potentialReturnZmw: number;
  payoutZmw: number;
  netProfitZmw: number;
  status: 'PENDING' | 'WON' | 'LOST' | 'VOID';
  sourceType: string;
  createdAtCat: string;
  settledAtCat: string | null;
  legs: ZmwSlipLegRecord[];
}

export interface ZmwBankrollSummary {
  totalSlips: number;
  pendingSlips: number;
  wonSlips: number;
  lostSlips: number;
  voidSlips: number;
  totalStakedZmw: number;
  settledStakedZmw: number;
  totalReturnedZmw: number;
  netProfitZmw: number;
  roiPct: number | null;
}

export interface ZmwSlipsResponse {
  ok: boolean;
  timezone: string;
  slips: ZmwSlipRecord[];
  summary: ZmwBankrollSummary;
}

export type AgentMemoryType =
  | 'preference'
  | 'league_quirk'
  | 'team_note'
  | 'lesson_learned'
  | 'session_fact';

export interface AgentMemoryRecord {
  id: number;
  memory_type: AgentMemoryType;
  subject_key: string;
  content: string;
  confidence: number;
  source_ref: string | null;
  is_pinned: number;
  created_at_cat: string;
  updated_at_cat: string;
  expires_at_cat: string | null;
}

export interface AgentMemoryListResponse {
  ok: boolean;
  memories: AgentMemoryRecord[];
  totalCount: number;
  pinnedCount: number;
  unpinnedCount: number;
}

export interface AgentMemoryImportResult {
  ok: boolean;
  imported: number;
  skipped: number;
  error?: string;
}

export interface MemoryUsedSummary {
  id: number;
  memory_type: AgentMemoryType;
  subject_key: string;
  content: string;
  is_pinned: number;
}

export interface TeamPropLineSnapshot {
  fixture_id: string;
  market_key: string;
  line_value: number | null;
  over_odds: number | null;
  under_odds: number | null;
  is_locked: boolean;
  can_publish: boolean;
  status: 'OPEN' | 'LOCKED';
  lock_reason: string | null;
  provider_source: string;
  fetched_at_cat: string;
  provenance: string;
}

export interface TeamPropBaselineInfo {
  value: number | null;
  sampleCount: number;
  available: boolean;
  scope: 'FT' | '1H';
}

export interface TeamPropMarketEntry {
  order: number;
  market_key: string;
  name: string;
  market_group: 'TEAMS_PROPS';
  side: 'HOME' | 'AWAY' | '1ST_HALF_HOME' | '1ST_HALF_AWAY' | null;
  side_scope: string;
  metric: string;
  line_type: 'OVER_UNDER' | 'ASSIST_COUNT';
  half_scope: 'FT' | '1H';
  statDomain: string;
  nullableLines: boolean;
  is_locked: boolean;
  open_lines_count: number;
  total_lines_count: number;
  provider_source: string;
  fetched_at_cat: string;
  provenance: string;
  baseline: TeamPropBaselineInfo;
  lines: TeamPropLineSnapshot[];
}

export interface FixtureTeamsPropsResponse {
  ok: boolean;
  fixture_id: string;
  market_group: 'TEAMS_PROPS';
  market_key_filter: string | null;
  homeTeam: string | null;
  awayTeam: string | null;
  crest_url: {
    home: string | null;
    away: string | null;
  };
  data_source: string;
  fetched_at: string | null;
  fetched_at_cat: string;
  dataStatus: 'OK' | 'UNVERIFIED' | 'NO_DATA';
  summary: {
    totalMarkets: number;
    openMarkets: number;
    lockedMarkets: number;
  };
  stageConflicts?: {
    enforcePass: boolean;
    decision: 'ALLOW' | 'PASS';
    status: string;
    globalReasons: string[];
    teamPropsSummary?: {
      total: number;
      publishableCount: number;
      lockedCount: number;
    };
  };
  markets: TeamPropMarketEntry[];
  error?: string;
}

export interface DynamicEdgeBaselineMetric {
  rate: number | null;
  sampleCount: number;
  historicalRate?: number | null;
  livePacePer90?: number | null;
  available: boolean;
  source: string;
}

export interface DynamicEdgeSideBaselines {
  goals: DynamicEdgeBaselineMetric;
  shots: DynamicEdgeBaselineMetric;
  shots_on_target: DynamicEdgeBaselineMetric;
  corners: DynamicEdgeBaselineMetric;
  offsides: DynamicEdgeBaselineMetric;
  fouls: DynamicEdgeBaselineMetric;
  tackles: DynamicEdgeBaselineMetric;
  goal_kicks?: DynamicEdgeBaselineMetric;
  throw_ins?: DynamicEdgeBaselineMetric;
  posts_crossbars?: DynamicEdgeBaselineMetric;
}

export interface DynamicEdgeBaselines {
  home: DynamicEdgeSideBaselines;
  away: DynamicEdgeSideBaselines;
  match: {
    goals: DynamicEdgeBaselineMetric;
    corners: DynamicEdgeBaselineMetric;
  };
}

export interface DynamicEdgeSelectedPick {
  market_key: string;
  market_name: string;
  metric: string;
  side: string;
  scope: string;
  direction: 'OVER' | 'UNDER';
  line_value: number;
  line_label: string;
  bookmaker_odds: number;
  baseline_rate: number;
  baseline_source: string;
  sample_count: number;
  baseline_prob_pct: number;
  implied_prob_pct: number;
  fair_implied_prob_pct: number;
  vig_pct: number | null;
  variance: number;
  variance_pct: number;
  provider_source: string;
  provenance: string;
  clears_gate: boolean;
}

export interface ProductionValidationReport {
  passed: boolean;
  auto_pass: boolean;
  checks: {
    fixture_metadata: boolean;
    team_names: boolean;
    market_lines: boolean;
    odds: boolean;
    team_baselines: boolean;
    data_status_verified: boolean;
  };
  counts: {
    raw_odds_rows: number;
    recognized_lines: number;
    unlocked_odds_lines: number;
  };
  missing_essentials: string[];
}

export interface Stage1SideSnapshot {
  goals: number | null;
  goalsSamples?: number;
  shots: number | null;
  shotsSamples?: number;
  shots_on_target: number | null;
  corners: number | null;
  cornersSamples?: number;
  offsides: number | null;
  fouls: number | null;
  tackles: number | null;
}

export interface Stage1BaselineSnapshot {
  home: Stage1SideSnapshot;
  away: Stage1SideSnapshot;
}

export interface DynamicEdgeEvaluationResponse {
  ok: boolean;
  fixture_id: string;
  homeTeam: string | null;
  awayTeam: string | null;
  evaluated_at_cat?: string;
  dataStatus?: 'OK' | 'UNVERIFIED' | 'NO_DATA';
  data_source?: string;
  threshold_pct?: number;
  decision: 'PUBLISH' | 'PASS';
  auto_pass?: boolean;
  calculations_executed?: boolean;
  confidence: 'HIGH' | null;
  verdict: string;
  validation?: ProductionValidationReport;
  selected_edge: DynamicEdgeSelectedPick | null;
  audit?: {
    total_evaluated_lines: number;
    qualifying_count: number;
    markets_checked: string[];
    skipped: {
      lockedOrMissingOdds: number;
      missingBaseline: number;
      insufficientSamples: number;
      belowThreshold: number;
    };
    top_rejected_variance_pct: number | null;
  };
  baselines?: DynamicEdgeBaselines | null;
  stage1_snapshot?: Stage1BaselineSnapshot;
  crest_url?: {
    home: string | null;
    away: string | null;
  };
  error?: string;
}
