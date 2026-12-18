/**
 * Core contracts and TypeScript interfaces for GENESIS BRAIN — PHOENIX RECOVERY & CYBER FORTRESS X.
 * Unifies all 15 cognitive engines (Security, Multimodal, Intelligence, Memory, Human Behavior & Social Intelligence,
 * Research, Cyber Fortress X, Phoenix Recovery, Reasoning, GENESIS Oracle Prediction, Strategic Decision,
 * Universal Action, Independent Verification, Evolution, Adaptive Learning) with dynamic ModelRouter,
 * RBAC security & approval governance, telemetry SLOs, and host integration.
 */

export type SubmoduleKind =
  | 'security'
  | 'multimodal'
  | 'intelligence'
  | 'memory'
  | 'human_social'
  | 'research'
  | 'cyber'
  | 'phoenix_recovery'
  | 'reasoning'
  | 'prediction'
  | 'decision'
  | 'action'
  | 'verification'
  | 'evolution'
  | 'learning';

export type ThinkingMode = 'fast' | 'balanced' | 'high' | 'xhigh';

export type BrainModel =
  | 'gemini-4-hydrogen'
  | 'gemini-4-carbon'
  | 'gemini-4-neon'
  | 'gemini-3.1-flash-lite';

export type CapabilityDomain =
  | 'reasoning'
  | 'programming'
  | 'research'
  | 'multimodal'
  | 'creative'
  | 'prediction'
  | 'decision'
  | 'automation'
  | 'memory'
  | 'mathematics'
  | 'finance'
  | 'security'
  | 'cyber'
  | 'forensics'
  | 'identity_recovery'
  | 'science'
  | 'education'
  | 'business'
  | 'communication'
  | 'external';

export type CapabilityBoundary =
  | 'direct'
  | 'external_tool_required'
  | 'permission_required';

export type UserRole = 'viewer' | 'operator' | 'developer' | 'admin';

export type MemoryCategory =
  | 'working'
  | 'short_term'
  | 'long_term'
  | 'episodic'
  | 'semantic'
  | 'procedural'
  | 'project'
  | 'task_history'
  | 'preference'
  | 'knowledge';

export interface MultimodalAttachment {
  /** Human-readable label or filename */
  name: string;
  /** Standard IANA MIME type, e.g. image/png, audio/mp3, video/mp4, application/pdf, text/csv */
  mimeType: string;
  /** Base64-encoded binary content (without data: URL prefix) for binary/media inputs */
  dataBase64?: string;
  /** Plain text content for code/text/table attachments */
  text?: string;
}

export interface GroundingSource {
  title: string;
  uri: string;
  retrievedAt?: string;
  reliabilityNote?: string;
}

export interface CritiqueRecord {
  cycle: number;
  trigger:
    | 'low_confidence'
    | 'high_risk_forecast'
    | 'action_failure'
    | 'workflow_gap'
    | 'verification_issue'
    | 'engine_disagreement'
    | 'math_or_constraint_failure'
    | 'human_social_boundary';
  reason: string;
  timestamp: string;
}

export interface CapabilityDescriptor {
  id: string;
  name: string;
  domain: CapabilityDomain;
  pack?: string;
  description: string;
  boundary: CapabilityBoundary;
  /** Recommended specialized model for this capability */
  recommendedModel: string;
  /** Optional permission scopes required to invoke this capability */
  requiredPermissions: string[];
  /** Searchable tags used by dynamic capability discovery */
  tags: string[];
  /** Whether this capability is ready right now without additional external wiring */
  available: boolean;
}

export interface WorkflowStepSpec {
  id: string;
  title: string;
  domain: CapabilityDomain;
  objective: string;
  dependsOn: string[];
  /** Optional parallel group identifier so independent steps can execute concurrently */
  parallelGroup?: string;
  /** Optional registered tool or discovered external capability */
  toolName?: string;
  requiredPermissions: string[];
  recommendedModel?: BrainModel;
}

export interface WorkflowStepResult extends WorkflowStepSpec {
  status:
    | 'executed'
    | 'blocked_permission'
    | 'unregistered_external_tool'
    | 'awaiting_approval'
    | 'failed'
    | 'skipped';
  boundary: CapabilityBoundary;
  output?: string;
  data?: Record<string, unknown>;
  error?: string;
  durationMs: number;
}

export interface CapabilityAudit {
  directExecuted: string[];
  externalToolsRequired: Array<{
    name: string;
    objective: string;
    reason: string;
  }>;
  permissionsRequired: Array<{
    capability: string;
    permission: string;
    reason: string;
  }>;
  approvalsRequired: Array<{
    approvalId: string;
    toolName: string;
    reason: string;
  }>;
}

export interface BrainTask {
  /** Optional caller-supplied task identifier. Auto-generated if omitted. */
  id?: string;
  /** Natural language goal, query, or directive from the host application. */
  intent: string;
  /** Optional structured data payload from the host application. */
  payload?: Record<string, unknown>;
  /** Optional multimodal inputs (images, audio, video, PDFs, source code, tables). */
  attachments?: MultimodalAttachment[];
  /** Optional subset of submodules to run (in pipeline order). */
  targetModules?: SubmoduleKind[];
  /** Reasoning depth requested for this task. Defaults to 'xhigh'. */
  mode?: ThinkingMode;
  /** Explicit model override; if omitted, ModelRouter selects dynamically. */
  model?: BrainModel;
  /** Maximum autonomous self-correction cycles (1..3). */
  maxRefinementCycles?: number;
  /** Confidence threshold (0..1) below which the controller triggers self-correction. */
  minConfidence?: number;
  /** Enable live Google Search grounding when research/current facts are needed. */
  groundWithSearch?: boolean;
  /** Enable live Google Maps grounding for geospatial/place intelligence. */
  groundWithMaps?: boolean;
  /** Optional geolocation coordinates attached by host for Google Maps grounding. */
  userLocation?: { latitude: number; longitude: number };
  /** Enable independent quality & consistency verification pass. Defaults to true. */
  verifyIndependently?: boolean;
  /** Host user role for RBAC enforcement. Defaults to 'developer'. */
  role?: UserRole;
  /** Explicit permission scopes granted by the host application for this request. */
  permissionsGranted?: string[];
  /** Optional pre-approved confirmation IDs allowing consequential actions. */
  approvedActionIds?: string[];
  /** Optional multi-model independent comparison & consensus pass. */
  collaborateModels?: boolean;
  /** Optional caller metadata (session ID, projectId, userId, tags). */
  context?: {
    sessionId?: string;
    projectId?: string;
    userId?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface MemoryVersionEntry {
  version: number;
  content: string;
  updatedAt: string;
  source?: string;
}

export interface MemoryRecord {
  id: string;
  content: string;
  category: MemoryCategory;
  tags: string[];
  importance: number;
  embedding?: number[];
  sessionId?: string;
  projectId?: string;
  ownerUserId?: string;
  source?: string;
  sourceTaskId?: string;
  version: number;
  previousVersions?: MemoryVersionEntry[];
  contentHash?: string;
  contradictsIds?: string[];
  ttlHours?: number;
  expiresAt?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface EvolutionRecord {
  id: string;
  rule: string;
  rationale: string;
  domain: string;
  confidence: number;
  appliedCount: number;
  createdAt: string;
  sourceTaskId?: string;
}

export interface EvolutionSnapshot {
  id: string;
  version: string;
  note: string;
  rules: EvolutionRecord[];
  benchmarkScore?: number;
  createdAt: string;
}

export interface BenchmarkCaseResult {
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface BenchmarkReport {
  id: string;
  executedAt: string;
  passedCount: number;
  totalCount: number;
  score: number;
  results: BenchmarkCaseResult[];
}

export interface ActionToolParameter {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  required?: boolean;
}

export interface ActionToolDefinition {
  name: string;
  description: string;
  domain?: CapabilityDomain;
  tags?: string[];
  requiredPermissions?: string[];
  /** Set true for consequential/irreversible actions requiring explicit authorization. */
  requiresApproval?: boolean;
  /** Set true if the tool runs inside an isolated compute sandbox. */
  sandboxed?: boolean;
  parameters: Record<string, ActionToolParameter>;
  execute: (
    args: Record<string, unknown>,
    task: BrainTask
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface ActionExecution {
  toolName: string;
  args: Record<string, unknown>;
  status:
    | 'executed'
    | 'skipped'
    | 'failed'
    | 'blocked_permission'
    | 'unregistered_external_tool'
    | 'awaiting_approval';
  boundary: CapabilityBoundary;
  requiredPermission?: string;
  approvalId?: string;
  output?: Record<string, unknown>;
  error?: string;
  durationMs: number;
}

export interface ApprovalRequest {
  id: string;
  taskId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedBy: string;
  resolvedBy?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  event: string;
  actor: string;
  role: UserRole;
  taskId?: string;
  detail: string;
  severity: 'info' | 'warning' | 'security';
}

export interface ModelPerformanceMetric {
  model: BrainModel;
  calls: number;
  successes: number;
  errors: number;
  avgLatencyMs: number;
  avgCostUsd: number;
  qualityScore: number;
}

export interface ModelCollaborationComparison {
  primaryModel: BrainModel;
  secondaryModel: BrainModel;
  agreementScore: number;
  disagreementDetected: boolean;
  disagreementTopics: string[];
  synthesizedSummary: string;
}

export interface RoutingMetadata {
  selectedModel: BrainModel;
  reason: string;
  fallbacksUsed: string[];
  cacheHits: number;
  estimatedCostUsd: number;
  collaborationComparison?: ModelCollaborationComparison;
}

export type IntelligenceStrategy =
  | 'first_principles_decomposition'
  | 'quantitative_ensemble'
  | 'causal_root_cause'
  | 'multi_criteria_mcda'
  | 'adversarial_verification'
  | 'multimodal_synthesis';

export interface IntelligencePlan {
  intentCategory: string;
  primaryDomain: CapabilityDomain;
  complexity: 'low' | 'medium' | 'high';
  isUnfamiliarOrNovel: boolean;
  recommendedMode: ThinkingMode;
  recommendedModel: BrainModel;
  routingReason?: string;
  detectedLanguages?: string[];
  ambiguityScore?: number;
  ambiguityFlags?: string[];
  informationRequests?: string[];
  selectedStrategy?: IntelligenceStrategy;
  knowledgeGaps?: string[];
  entities: string[];
  subgoals: string[];
  requiredModules: SubmoduleKind[];
  discoveredCapabilities: string[];
  missingCapabilityGaps: string[];
  synthesizedWorkflow: WorkflowStepSpec[];
  reformulatedPrompt: string;
  groundingSummary?: string;
  groundingSources?: GroundingSource[];
  injectionWarnings?: string[];
}

export type ReasoningMode =
  | 'deductive'
  | 'inductive'
  | 'abductive'
  | 'formal_logic'
  | 'mathematical'
  | 'causal'
  | 'scientific'
  | 'strategic'
  | 'programming';

export interface MathVerificationCheck {
  expression: string;
  expectedValue?: number;
  computedValue: number;
  passed: boolean;
  method: 'arithmetic_eval' | 'calculus_derivative' | 'calculus_integral' | 'statistics' | 'optimization';
  detail: string;
}

export interface CausalGraphAnalysis {
  nodes: string[];
  edges: Array<{ from: string; to: string; mechanism?: string }>;
  isDag: boolean;
  cycleNodes: string[];
  rootCauses: string[];
  confounders: Array<{
    confounder: string;
    treatment: string;
    outcome: string;
    note: string;
  }>;
  interventionsEvaluated: Array<{
    intervention: string;
    affectedDescendants: string[];
    estimatedDirection: 'reduces_risk' | 'increases_risk' | 'mixed';
  }>;
}

export interface ConstraintCheckResult {
  constraint: string;
  satisfied: boolean;
  detail: string;
}

export interface CodeComplexityAnalysis {
  estimatedTimeComplexity: string;
  estimatedSpaceComplexity: string;
  maxLoopNesting: number;
  hasRecursion: boolean;
  bracesBalanced: boolean;
  suggestedTests: string[];
}

export interface CompetingHypothesis {
  hypothesis: string;
  supportScore: number;
  falsifyingEvidence: string[];
}

export interface ReasoningOutput {
  conclusion: string;
  steps: string[];
  counterHypothesis: string;
  causalChain: string[];
  tradeoffs: string[];
  evidence: string[];
  unknowns: string[];
  confidence: number;
  deliverableType: string;
  deliverableContent: string;
  structuredAnswer: Record<string, unknown>;
  recommendedActions: Array<{
    toolName: string;
    reason: string;
    args: Record<string, unknown>;
  }>;
  reasoningModesUsed?: ReasoningMode[];
  mathChecks?: MathVerificationCheck[];
  causalGraph?: CausalGraphAnalysis;
  constraintChecks?: ConstraintCheckResult[];
  contradictionsDetected?: string[];
  codeAnalysis?: CodeComplexityAnalysis;
  competingHypotheses?: CompetingHypothesis[];
}

export interface SensitivityDriver {
  outcome: string;
  varianceContribution: number;
  correlation: number;
}

export interface MonteCarloSummary {
  trials: number;
  meanRiskExposure: number;
  stdDev: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  p99: number;
  valueAtRisk95: number;
  conditionalVaR95: number;
  confidenceInterval95: [number, number];
  sensitivityDrivers: SensitivityDriver[];
}

export interface TimeSeriesHorizonPoint {
  step: number;
  estimate: number;
  holtEstimate: number;
  olsEstimate: number;
  interval95: [number, number];
}

export interface TimeSeriesAnomaly {
  index: number;
  value: number;
  zScore: number;
  direction: 'spike_high' | 'drop_low';
}

export interface TimeSeriesTrend {
  observations: number;
  slope: number;
  rSquared: number;
  direction: 'upward' | 'downward' | 'stable';
  momentum: 'accelerating' | 'decelerating' | 'steady';
  volatility: number;
  nextEstimate: number;
  interval95: [number, number];
  horizonForecasts: TimeSeriesHorizonPoint[];
  anomalies: TimeSeriesAnomaly[];
}

export interface BayesianSignal {
  label: string;
  likelihoodGivenTrue: number;
  likelihoodGivenFalse: number;
}

export interface BayesianUpdateTrace {
  prior: number;
  posterior: number;
  likelihoodRatioProduct: number;
  logOddsDelta: number;
  steps: Array<{
    label: string;
    priorBefore: number;
    posteriorAfter: number;
    likelihoodRatio: number;
  }>;
}

export interface CalibrationBin {
  range: string;
  count: number;
  avgPredicted: number;
  empiricalRate: number;
}

export interface AccuracyTrendPoint {
  index: number;
  forecastId: string;
  statement: string;
  timestamp: string;
  brierScore: number;
  accuracyScore: number;
  rollingAccuracy: number;
  cumulativeAccuracy: number;
  olsFittedAccuracy?: number;
  isAnomaly?: boolean;
  zScore?: number;
}

export interface HistoricalAccuracyTrend {
  observations: number;
  trajectory: 'improving' | 'degrading' | 'stable' | 'insufficient_data';
  momentum: 'accelerating' | 'decelerating' | 'steady';
  slopePerForecast: number;
  rSquared: number;
  rollingWindowSize: number;
  latestAccuracy: number | null;
  latestRollingAccuracy: number | null;
  cumulativeAccuracy: number | null;
  projectedNextAccuracy: number | null;
  projectedInterval95: [number, number] | null;
  anomalyCount: number;
  points: AccuracyTrendPoint[];
}

export interface ForecastRecord {
  id: string;
  taskId?: string;
  statement: string;
  predictedProbability: number;
  rawProbability?: number;
  confidenceInterval: [number, number];
  createdAt: string;
  resolved: boolean;
  actualOccurred?: boolean;
  brierScore?: number;
  logLoss?: number;
  resolvedAt?: string;
}

export interface OracleCalibrationStats {
  totalForecasts: number;
  resolvedCount: number;
  meanBrierScore: number | null;
  meanLogLoss: number | null;
  expectedCalibrationError: number | null;
  calibrationBias: 'overconfident' | 'underconfident' | 'balanced' | 'insufficient_data';
  calibrationStatus: 'uncalibrated_no_outcomes' | 'well_calibrated' | 'needs_recalibration';
  bins: CalibrationBin[];
  accuracyTrend?: HistoricalAccuracyTrend;
}

export type ForecastingModelId =
  | 'genesis_ensemble'
  | 'holt_smoothing'
  | 'ols_linear'
  | 'moving_average_3'
  | 'naive_persistence';

export interface ModelBenchmarkMetrics {
  modelId: ForecastingModelId;
  modelName: string;
  family: string;
  mae: number;
  rmse: number;
  mapePct: number;
  directionalAccuracyPct: number;
  interval95CoveragePct: number;
  nextStepEstimate: number;
  horizonForecasts: Array<{ step: number; estimate: number }>;
  predictions: Array<{
    index: number;
    actual: number;
    predicted: number;
    absError: number;
  }>;
  rank: number;
  isWinner: boolean;
  computeTimeMs: number;
}

export interface ModelComparisonReport {
  datasetLength: number;
  evaluationPoints: number;
  dataset: number[];
  winnerModelId: ForecastingModelId;
  winnerModelName: string;
  models: ModelBenchmarkMetrics[];
  calibrationBaselineComparison?: {
    evaluatedForecasts: number;
    calibratedBrier: number;
    rawBrier: number;
    uniformBaselineBrier: number;
    calibratedLogLoss: number;
    rawLogLoss: number;
  };
}

export interface SeasonalityReport {
  detected: boolean;
  dominantPeriod: number | null;
  autocorrelationStrength: number;
  lagCorrelations: Array<{ lag: number; acf: number }>;
}

export interface DataQualityReport {
  rawObservations: number;
  validObservations: number;
  imputedCount: number;
  outlierCount: number;
  completenessScore: number;
  sourceReliability: 'high' | 'moderate' | 'low';
  freshnessStatus: 'current' | 'aging' | 'unspecified';
}

export interface StatisticalHypothesisTest {
  testType: 'welch_t_test' | 'one_sample_t_test' | 'proportion_z_test';
  testStatistic: number;
  degreesOfFreedom: number;
  pValueEstimate: number;
  effectSize: number;
  rejectNullAt05: boolean;
  interpretation: string;
}

export interface LogisticClassificationResult {
  probability: number;
  predictedClass: 0 | 1;
  logOdds: number;
  confidenceInterval95: [number, number];
}

export interface StressTestScenario {
  name: string;
  shockDescription: string;
  stressedMeanExposure: number;
  stressedVaR95: number;
  deltaOverBaseline: number;
}

export interface AgentSimulationSummary {
  agentsCount: number;
  steps: number;
  finalAdoptionOrActiveRate: number;
  peakContagionOrLoadRate: number;
  tippingPointReachedStep: number | null;
  p10Rate: number;
  p90Rate: number;
}

export interface ForecastDriftReport {
  status: 'stable' | 'warning' | 'drift_detected' | 'insufficient_data';
  recentBrier: number | null;
  baselineBrier: number | null;
  brierShift: number | null;
  recalibrationRecommended: boolean;
  note: string;
}

export interface SafetyFactorContribution {
  factor: string;
  impact: 'positive' | 'neutral' | 'negative';
  weightPct: number;
  detail: string;
}

export interface MatchupExamFactor {
  factor: string;
  status: 'favorable' | 'neutral' | 'caution' | 'missing_live_data';
  finding: string;
}

export interface MatchupMarketOption {
  market: string;
  selection: string;
  decimalOdds?: number;
  openingDecimalOdds?: number;
  oddsMovement?: 'shortening' | 'drifting' | 'stable';
  historicalWinRate?: number;
  impliedProbability?: number;
  estimatedProbability: number;
  conservativeLowerBound: number;
  safetyScore: number;
  safetyConfidenceScore: number;
  confidenceRating: 'high' | 'moderate' | 'low';
  informingFactors: SafetyFactorContribution[];
  expectedValuePct?: number;
  downsideRiskNote: string;
  keyRiskFactors: string[];
}

export interface MatchupSafetyAnalysis {
  matchupTitle: string;
  sportOrGame: string;
  safetyConfidenceScore: number;
  keyInformingFactors: SafetyFactorContribution[];
  humanExaminationChecklist: MatchupExamFactor[];
  evaluatedOptions: MatchupMarketOption[];
  safestOption: MatchupMarketOption | null;
  recommendedStance: 'safest_conservative_option' | 'small_hedged_position' | 'no_bet_pass';
  noBetReason?: string;
  missingLiveDataWarnings: string[];
  uncertaintyDisclaimer: string;
}

export interface PredictionOutput {
  scenarios: Array<{
    outcome: string;
    probability: number;
    rawProbability?: number;
    impact: 'low' | 'medium' | 'high';
    expectedImpactScore?: number;
    safetyConfidenceScore?: number;
    informingFactors?: SafetyFactorContribution[];
    leadingIndicator?: string;
    mitigation: string;
  }>;
  risks: string[];
  recommendedNextStep: string;
  overallConfidence: number;
  epistemicNote: string;
  horizon?: string;
  assumptions?: string[];
  relevantEvidence?: string[];
  influentialVariables?: string[];
  uncertainties?: string[];
  monteCarlo?: MonteCarloSummary;
  timeSeriesTrend?: TimeSeriesTrend;
  seasonality?: SeasonalityReport;
  dataQuality?: DataQualityReport;
  bayesianTrace?: BayesianUpdateTrace;
  hypothesisTest?: StatisticalHypothesisTest;
  stressTests?: StressTestScenario[];
  agentSimulation?: AgentSimulationSummary;
  driftReport?: ForecastDriftReport;
  matchupSafetyAnalysis?: MatchupSafetyAnalysis;
  forecastIds?: string[];
}

export interface VerificationReport {
  passed: boolean;
  overallScore: number;
  independentReviewUsed: boolean;
  logicalConsistency: 'consistent' | 'warnings' | 'contradiction_detected';
  mathChecksRun: number;
  mathChecksPassed: number;
  epistemicGroundingRatio?: number;
  injectionWarnings: string[];
  hallucinationRisks: string[];
  issues: string[];
  epistemicClassification: {
    verifiedFacts: string[];
    estimatesAndPredictions: string[];
    assumptions: string[];
    unknowns: string[];
  };
}

export interface SubmoduleResult {
  module: SubmoduleKind;
  cycle?: number;
  status: 'completed' | 'skipped' | 'error';
  summary: string;
  data: Record<string, unknown>;
  durationMs: number;
  confidence?: number;
  error?: string;
}

export type SourceCredibilityTier =
  | 'primary_data'
  | 'host_payload'
  | 'memory_verified'
  | 'web_grounded'
  | 'unverified_claim';

export type EpistemicStatus = 'fact' | 'estimate' | 'assumption' | 'unknown';

export interface ResearchCitation {
  id: string;
  title: string;
  sourceType: SourceCredibilityTier;
  credibilityScore: number;
  freshness: 'fresh' | 'aging' | 'stale' | 'timeless';
  uri?: string;
  retrievedAt?: string;
  excerpt: string;
}

export interface ResearchOutput {
  citations: ResearchCitation[];
  facts: string[];
  estimates: string[];
  assumptions: string[];
  unknowns: string[];
  contradictions: string[];
  averageCredibility: number;
  summary: string;
}

export type ModalityKind = 'text' | 'image' | 'audio' | 'video' | 'document' | 'code' | 'tabular';

export interface MultimodalItemInspection {
  name: string;
  mimeType: string;
  modality: ModalityKind;
  sizeBytes: number;
  validSignature: boolean;
  detectedFormat: string;
  summary: string;
  extractedMetadata: Record<string, unknown>;
}

export interface MultimodalAnalysisOutput {
  totalAttachments: number;
  modalitiesDetected: ModalityKind[];
  requiresMultimodalModel: boolean;
  permissionAuthorized: boolean;
  items: MultimodalItemInspection[];
  warnings: string[];
}

export interface DecisionCriterion {
  name: string;
  weight: number;
  direction?: 'maximize' | 'minimize';
}

export interface DecisionConstraint {
  criterion?: string;
  maxCost?: number;
  minScore?: number;
  requireReversible?: boolean;
  label?: string;
}

export interface DecisionChanceOutcome {
  label: string;
  probability: number;
  payoff: number;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
  scores: Record<string, number>;
  riskLevel?: 'low' | 'medium' | 'high';
  estimatedCost?: number;
  estimatedBenefit?: number;
  reversibility?: 'reversible' | 'partially_reversible' | 'irreversible';
  chanceOutcomes?: DecisionChanceOutcome[];
  humanImpact?: {
    stakeholderFairnessScore: number; // 0..1
    privacyAndConsentScore: number; // 0..1
    emotionalAndTrustImpact: string;
    reversibilityForAffectedHumans: boolean;
  };
}

export interface DecisionOptionScore {
  id: string;
  label: string;
  weightedScore: number;
  riskAdjustedScore: number;
  expectedUtility?: number;
  certaintyEquivalent?: number;
  benefitToCostRatio?: number;
  reversibility?: 'reversible' | 'partially_reversible' | 'irreversible';
  feasible: boolean;
  violatedConstraints?: string[];
  paretoOptimal: boolean;
  rank: number;
  criterionContributions: Record<string, number>;
  humanImpactScore?: number;
}

export interface GameTheoryAnalysis {
  minimaxRegretWinnerId: string;
  maximinRobustWinnerId: string;
  pureNashEquilibria: Array<{ rowOption: string; colState: string; payoff: number }>;
  note: string;
}

export interface DecisionRecord {
  id: string;
  taskId?: string;
  recommendedOptionId: string;
  recommendedOptionLabel: string;
  predictedScore: number;
  createdAt: string;
  evaluated: boolean;
  actualOutcomeScore?: number;
  qualityDelta?: number;
  notes?: string;
  evaluatedAt?: string;
}

export interface StrategicDecisionOutput {
  method: 'mcda_weighted_pareto' | 'mcda_bayesian_expected_utility';
  decisionId?: string;
  recommendedOptionId: string;
  recommendedOptionLabel: string;
  scoreMarginOverRunnerUp: number;
  sensitivityNote: string;
  criteria: DecisionCriterion[];
  rankedOptions: DecisionOptionScore[];
  tradeoffs: string[];
  uncertaintyNote: string;
  executionGate: 'recommend_only' | 'approval_required_before_action';
  flipConditions?: string[];
  evpi?: number;
  gameTheory?: GameTheoryAnalysis;
  workflowSteps?: string[];
  humanImpactSummary?: string;
}

export interface SecurityInspectionOutput {
  passed: boolean;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  role: UserRole;
  effectivePermissions: string[];
  injectionWarnings: string[];
  secretRedactions: string[];
  pathTraversalFlags: string[];
  ssrfFlags: string[];
  blockedReasons: string[];
}

export type LearningScope = 'user_preference' | 'general_knowledge';

export interface FeedbackRecord {
  id: string;
  taskId?: string;
  scope: LearningScope;
  rating: number;
  helpful: boolean;
  comment: string;
  source: string;
  accepted: boolean;
  rejectionReason?: string;
  createdAt: string;
}

export interface LearningProposal {
  id: string;
  scope: LearningScope;
  title: string;
  proposedAdaptation: string;
  rationale: string;
  confidence: number;
  evidenceCount: number;
  status: 'pending' | 'approved' | 'rejected';
  sourceTaskId?: string;
  createdAt: string;
  reviewedAt?: string;
  reviewedBy?: string;
}

export interface AdaptiveLearningOutput {
  stagedProposalsCount: number;
  pendingCount: number;
  approvedCount: number;
  blockedPoisonAttempts: number;
  recentProposals: LearningProposal[];
}

export interface ModuleExecutionSample {
  timestamp: string;
  durationMs: number;
  hadError: boolean;
  status: 'completed' | 'error' | 'skipped' | 'circuit_open';
}

export interface ModuleLatencyMetric {
  calls: number;
  avgMs: number;
  p95Ms?: number;
  errors: number;
  lastStatus?: 'completed' | 'error' | 'skipped' | 'circuit_open';
  recentSamples?: ModuleExecutionSample[];
}

export interface CircuitBreakerSnapshot {
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  openedUntil?: string;
}

export interface ModuleRunTraceSummary {
  calls: number;
  durationMs: number;
  errors: number;
  status: 'completed' | 'error' | 'skipped';
}

export interface TelemetryRunSummary {
  taskId: string;
  intentPreview: string;
  model: BrainModel;
  thinkingMode: ThinkingMode;
  status: 'completed' | 'partial' | 'error';
  durationMs: number;
  verificationScore: number;
  metaQualityScore?: number;
  refinementCycles: number;
  timestamp: string;
  moduleTrace?: Partial<Record<SubmoduleKind, ModuleRunTraceSummary>>;
}

export interface TelemetrySnapshot {
  totalTasks: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRatePct?: number;
  fallbacksTriggered: number;
  totalEstimatedCostUsd: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  successRatePct: number;
  errorCount: number;
  health: 'healthy' | 'degraded';
  moduleLatenciesMs: Partial<Record<SubmoduleKind, ModuleLatencyMetric>>;
  circuitBreakers?: Partial<Record<SubmoduleKind, CircuitBreakerSnapshot>>;
  recentRuns?: TelemetryRunSummary[];
}

export interface EngineDisagreement {
  id: string;
  engines: [SubmoduleKind, SubmoduleKind];
  severity: 'minor' | 'moderate' | 'major';
  topic: string;
  positions: [string, string];
  missingEvidenceToResolve: string[];
  resolutionStatus: 'unresolved_uncertainty' | 'resolved_by_refinement' | 'acknowledged_tradeoff';
}

export interface EngineCollaborationReport {
  participatingEngines: SubmoduleKind[];
  disagreements: EngineDisagreement[];
  consensusReached: boolean;
  unresolvedUncertainties: string[];
  investigationRequests: string[];
  synthesisNote: string;
}

export interface RefinementCycleSnapshot {
  cycle: number;
  confidence: number;
  disagreementsCount: number;
  critiqueTrigger?: CritiqueRecord['trigger'];
  durationMs: number;
}

export interface MetaIntelligenceReport {
  selectedStrategy: IntelligenceStrategy;
  allocatedModel: BrainModel;
  domainReroutedFrom?: BrainModel;
  allocatedMode: ThinkingMode;
  refinementBudget: number;
  reasoningMethodsSelected: ReasoningMode[];
  knowledgeGapsIdentified: string[];
  informationRequests: string[];
  benchmarkScoreUsed: number | null;
  calibrationStatusUsed: OracleCalibrationStats['calibrationStatus'];
  weakConclusionReconsidered: boolean;
  convergenceDelta?: number;
  refinementTrajectory?: RefinementCycleSnapshot[];
  qualityScore: number;
}

export interface BrainResult {
  taskId: string;
  status: 'completed' | 'partial' | 'error';
  output: string;
  deliverable?: {
    type: string;
    content: string;
  };
  structuredOutput: Record<string, unknown>;
  reasoningDetails?: {
    steps: string[];
    counterHypothesis: string;
    causalChain: string[];
    tradeoffs: string[];
    evidence: string[];
    unknowns: string[];
    confidence: number;
    reasoningModesUsed?: ReasoningMode[];
    mathChecks?: MathVerificationCheck[];
    causalGraph?: CausalGraphAnalysis;
    constraintChecks?: ConstraintCheckResult[];
    contradictionsDetected?: string[];
    codeAnalysis?: CodeComplexityAnalysis;
    competingHypotheses?: CompetingHypothesis[];
  };
  oracleDetails?: PredictionOutput;
  securitySummary?: SecurityInspectionOutput;
  multimodalSummary?: MultimodalAnalysisOutput;
  humanSocialDetails?: HumanSocialOutput;
  researchDetails?: ResearchOutput;
  cyberDetails?: CyberAssessmentReport;
  phoenixRecoveryDetails?: PhoenixRecoveryOutput;
  decisionDetails?: StrategicDecisionOutput;
  learningSummary?: AdaptiveLearningOutput;
  collaboration?: EngineCollaborationReport;
  metaIntelligence?: MetaIntelligenceReport;
  verification: VerificationReport;
  routing: RoutingMetadata;
  workflow: {
    createdDynamically: boolean;
    primaryDomain: CapabilityDomain;
    steps: WorkflowStepResult[];
  };
  capabilityAudit: CapabilityAudit;
  groundingSources: GroundingSource[];
  pendingApprovals: ApprovalRequest[];
  refinementCycles: number;
  critiques: CritiqueRecord[];
  trace: SubmoduleResult[];
  memoriesRetrieved: MemoryRecord[];
  memoriesStored: MemoryRecord[];
  actionsExecuted: ActionExecution[];
  evolutionInsights: EvolutionRecord[];
  totalDurationMs: number;
  modelUsed: BrainModel;
  thinkingMode: ThinkingMode;
}

export interface SubmoduleMetadata {
  kind: SubmoduleKind;
  name: string;
  description: string;
  version: string;
  enabled: boolean;
  state: Record<string, unknown>;
}

export interface LLMGenerateOptions {
  systemInstruction?: string;
  model?: BrainModel;
  thinkingMode?: ThinkingMode;
  attachments?: MultimodalAttachment[];
  responseSchema?: Record<string, unknown>;
  seed?: number;
  bypassCache?: boolean;
  permissionsGranted?: Set<string>;
}

export interface GroundedSearchResponse {
  summary: string;
  sources: GroundingSource[];
}

export interface MapsGroundingPlace {
  title: string;
  uri: string;
  reviewSnippets?: string[];
  latLng?: { latitude: number; longitude: number };
}

export interface GroundedMapsResponse {
  summary: string;
  sources: GroundingSource[];
  places: MapsGroundingPlace[];
}

export interface AudioTranscriptionResult {
  transcript: string;
  model: string;
  mimeType: string;
  transcribedAt: string;
}

export type ImageAspectRatio = '1:1' | '3:4' | '4:3' | '9:16' | '16:9' | '1:4' | '1:8' | '4:1' | '8:1';
export type ImageResolutionSize = '1K' | '2K' | '4K';

export interface ImageGenerationResult {
  imageBase64: string;
  mimeType: string;
  dataUrl: string;
  text?: string;
  sources: GroundingSource[];
  model: string;
  aspectRatio: ImageAspectRatio;
  imageSize: ImageResolutionSize;
  generatedAt: string;
}

export type VideoAspectRatio = '16:9' | '9:16';

export interface VideoGenerationResult {
  videoBase64?: string;
  videoUri?: string;
  dataUrl?: string;
  mimeType: string;
  model: string;
  aspectRatio: VideoAspectRatio;
  mode: 'text_to_video' | 'image_to_video';
  generatedAt: string;
}

export interface ChatTurnMessage {
  role: 'user' | 'model';
  text: string;
}

export interface ChatTurnRequest {
  model?: BrainModel;
  thinkingMode?: ThinkingMode;
  systemInstruction?: string;
  history: ChatTurnMessage[];
  message: string;
}

export interface ChatTurnResponse {
  reply: string;
  model: BrainModel;
  thinkingMode: ThinkingMode;
  repliedAt: string;
}

export interface LLMProvider {
  readonly name: string;
  generateText(prompt: string, options?: LLMGenerateOptions): Promise<string>;
  generateJson<T extends Record<string, unknown>>(
    prompt: string,
    schema: Record<string, unknown>,
    options?: LLMGenerateOptions
  ): Promise<T>;
  embed?(text: string): Promise<number[] | undefined>;
  searchGround?(query: string, model?: BrainModel): Promise<GroundedSearchResponse>;
  mapsGround?(
    query: string,
    userLocation?: { latitude: number; longitude: number },
    model?: BrainModel
  ): Promise<GroundedMapsResponse>;
  transcribeAudio?(input: {
    dataBase64: string;
    mimeType: string;
    prompt?: string;
  }): Promise<AudioTranscriptionResult>;
  generateOrEditImage?(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio?: ImageAspectRatio;
    imageSize?: ImageResolutionSize;
    useSearchGrounding?: boolean;
  }): Promise<ImageGenerationResult>;
  generateVideo?(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio: VideoAspectRatio;
  }): Promise<VideoGenerationResult>;
  chatTurn?(request: ChatTurnRequest): Promise<ChatTurnResponse>;
}

export interface CapabilityAvailability {
  available: boolean;
  boundary: CapabilityBoundary;
  missingPermission?: string;
  reason?: string;
}

export interface BrainRuntime {
  readonly llm: LLMProvider;
  readonly defaultModel: BrainModel;
  readonly defaultThinkingMode: ThinkingMode;
  getModule<T extends BrainSubmodule = BrainSubmodule>(kind: SubmoduleKind): T | undefined;
  discoverCapabilities(query: string, domain?: CapabilityDomain): CapabilityDescriptor[];
  checkToolAccess(toolName: string, permissionsGranted?: string[]): CapabilityAvailability;
  sanitizeUntrusted(text: string, source: string): { sanitized: string; warnings: string[] };
  logAudit(entry: Omit<AuditLogEntry, 'id' | 'timestamp'>): AuditLogEntry;
  requestActionApproval(input: {
    taskId: string;
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
    requestedBy: string;
  }): ApprovalRequest;
  isActionApproved(approvalIds: string[] | undefined, toolName: string, args: Record<string, unknown>): boolean;
}

export interface SubmoduleContext {
  readonly task: Required<Pick<BrainTask, 'id' | 'intent'>> & BrainTask;
  readonly runtime: BrainRuntime;
  model: BrainModel;
  readonly thinkingMode: ThinkingMode;
  readonly role: UserRole;
  readonly permissionsGranted: Set<string>;
  cycle: number;
  securityAudit?: SecurityInspectionOutput;
  multimodalAnalysis?: MultimodalAnalysisOutput;
  intelligence?: IntelligencePlan;
  recalledMemories: MemoryRecord[];
  storedMemories: MemoryRecord[];
  humanSocial?: HumanSocialOutput;
  research?: ResearchOutput;
  cyberAssessment?: CyberAssessmentReport;
  phoenixRecovery?: PhoenixRecoveryOutput;
  evolutionDirectives: EvolutionRecord[];
  critiques: CritiqueRecord[];
  reasoning?: ReasoningOutput;
  prediction?: PredictionOutput;
  decision?: StrategicDecisionOutput;
  workflowResults: WorkflowStepResult[];
  actions: ActionExecution[];
  verificationReport?: VerificationReport;
  newEvolutionInsights: EvolutionRecord[];
  learningOutput?: AdaptiveLearningOutput;
  collaboration?: EngineCollaborationReport;
  metaIntelligence?: MetaIntelligenceReport;
  injectionWarnings: string[];
  emit: (event: BrainEvent) => void;
}

export type CyberSector =
  | 'government'
  | 'telecom'
  | 'banking_finance'
  | 'energy_utilities'
  | 'healthcare'
  | 'transportation'
  | 'enterprise'
  | 'cloud'
  | 'ics_ot';

export type CyberSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export type CyberFindingCategory =
  | 'sast'
  | 'crypto'
  | 'pqc'
  | 'soc_siem'
  | 'cti'
  | 'malware_static'
  | 'forensics'
  | 'pentest_scope'
  | 'infra_posture'
  | 'compliance'
  | 'sbom_supply_chain'
  | 'cloud_ai_security'
  | 'zero_trust_iam'
  | 'social_engineering';

export type IocKind = 'ipv4' | 'domain' | 'url' | 'sha256' | 'cve';

export interface IocIndicator {
  id: string;
  kind: IocKind;
  value: string;
  threatActor?: string;
  mitreTechniques: string[];
  severity: CyberSeverity;
  confidence: number;
  tlp: 'CLEAR' | 'GREEN' | 'AMBER' | 'RED';
  source: string;
  verified: boolean;
  firstSeen: string;
  lastSeen: string;
}

export interface CyberFinding {
  id: string;
  category: CyberFindingCategory;
  severity: CyberSeverity;
  cvssEstimate: number;
  title: string;
  description: string;
  location?: string;
  mitreTechnique?: string;
  cweId?: string;
  cveId?: string;
  remediation: string;
  verificationHint: string;
  confidence: number;
}

export interface AuthorizedScope {
  id: string;
  target: string;
  environment: 'lab' | 'staging' | 'production';
  sector: CyberSector;
  authorizedBy: string;
  allowIntrusive: boolean;
  ticketRef: string;
  notes?: string;
  createdAt: string;
  expiresAt?: string;
}

export interface SocEvent {
  id?: string;
  timestamp: string;
  sourceIp?: string;
  destIp?: string;
  user?: string;
  host?: string;
  eventType:
    | 'auth_failure'
    | 'auth_success'
    | 'privilege_escalation'
    | 'process_exec'
    | 'network_outbound'
    | 'file_integrity'
    | 'config_change'
    | 'dns_query'
    | 'data_egress'
    | string;
  outcome?: 'success' | 'failure' | 'blocked' | 'allowed';
  detail?: string;
  severity?: CyberSeverity;
  bytesTransferred?: number;
}

export interface SocAlert {
  id: string;
  ruleId: string;
  title: string;
  severity: CyberSeverity;
  mitreTechnique: string;
  eventCount: number;
  affectedEntities: string[];
  summary: string;
  escalationRecommended: boolean;
  containmentSteps: string[];
  confidenceScore?: number;
  suppressedDuplicates?: number;
  isBehavioralIndicatorOnly?: boolean;
}

export interface ForensicTimelineEntry {
  timestamp: string;
  source: string;
  actor?: string;
  event: string;
  significance: CyberSeverity;
  sha256Digest: string;
}

export interface ChainOfCustodyRecord {
  id: string;
  evidenceLabel: string;
  sha256Hash: string;
  prevRecordHash: string;
  recordHash: string;
  collectedBy: string;
  collectedAt: string;
  action: 'acquired' | 'verified' | 'analyzed' | 'exported';
  notes: string;
}

export interface MalwareStaticReport {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  detectedFormat: string;
  signatureValid: boolean;
  shannonEntropy: number;
  likelyPacked: boolean;
  suspiciousIndicators: string[];
  yaraHeuristicMatches: string[];
  sandboxExecutionNote: string;
}

export interface CryptoAuditSummary {
  findingsCount: number;
  weakAlgorithms: string[];
  weakProtocols: string[];
  pqcReadinessScore: number;
  pqcRecommendations: string[];
}

export interface YaraRuleSpec {
  id: string;
  name: string;
  description: string;
  severity: CyberSeverity;
  patterns: string[];
  minMatches: number;
  createdAt: string;
}

export interface SbomDependencyInput {
  name: string;
  version: string;
  ecosystem?: 'npm' | 'pypi' | 'maven' | 'go' | 'cargo' | 'container' | 'other';
  pinnedDigest?: boolean;
}

export interface SbomAnalysisSummary {
  totalDependencies: number;
  unpinnedCount: number;
  vulnerableDependencies: Array<{
    name: string;
    version: string;
    cveId: string;
    severity: CyberSeverity;
    remediation: string;
  }>;
  supplyChainRiskScore: number;
}

export interface AttackPathNode {
  id: string;
  label: string;
  tier: 'entry_point' | 'pivot' | 'privilege' | 'crown_jewel';
  mitreTechnique?: string;
  severity: CyberSeverity;
}

export interface AttackPathEdge {
  from: string;
  to: string;
  condition: string;
}

export interface AttackPathGraph {
  nodes: AttackPathNode[];
  edges: AttackPathEdge[];
  highestRiskPath: string[];
  chokePointMitigations: string[];
}

export interface CloudAiSecurityFindings {
  cloudIamIssues: string[];
  containerK8sIssues: string[];
  cicdIssues: string[];
  aiModelSecurityIssues: string[];
}

export interface ZeroTrustPosture {
  score: number;
  mfaCoverageSignal: 'verified' | 'partial' | 'gap_detected' | 'unknown';
  segmentationSignal: 'enforced' | 'weak_flat_network' | 'unknown';
  leastPrivilegeViolations: string[];
  secretsRotationNotes: string[];
}

export interface SoarPlaybookAction {
  id: string;
  playbookName: string;
  triggerFindingTitle: string;
  actionType:
    | 'enrich_ioc'
    | 'block_ip_waf'
    | 'isolate_host_edr'
    | 'revoke_sessions'
    | 'rotate_credentials'
    | 'apply_patch'
    | 'notify_stakeholders';
  requiresHumanApproval: boolean;
  approvalId?: string;
  status: 'staged_pending_approval' | 'ready_passive' | 'blocked_emergency_stop' | 'executed';
  steps: string[];
  verificationCheck: string;
}

export interface PurpleTeamExerciseResult {
  id: string;
  target: string;
  sector: CyberSector;
  executedAt: string;
  scopeStatus: CyberAssessmentReport['scopeStatus'];
  simulatedTechniques: Array<{
    mitreTechnique: string;
    name: string;
    expectedTelemetry: string;
    detectedBySoc: boolean;
    coverageGapNote?: string;
  }>;
  detectionCoveragePct: number;
  recommendations: string[];
}

export interface CyberGovernanceState {
  emergencyStop: boolean;
  emergencyStopReason?: string;
  emergencyStopUpdatedAt?: string;
  emergencyStopUpdatedBy?: string;
  maxAssessmentsPerMinute: number;
  recentAssessmentsInWindow: number;
  liveConnectorMode: 'local_verified_analyzers_only';
  externalConnectors: Array<{
    name: string;
    kind: 'siem' | 'edr' | 'ndr' | 'sandbox' | 'scanner' | 'vault';
    status: 'adapter_required';
  }>;
}

export interface CyberAssessmentReport {
  id: string;
  createdAt: string;
  sector: CyberSector;
  nonDisruptiveOnly: boolean;
  target?: string;
  scopeStatus:
    | 'defensive_local_only'
    | 'authorized_passive'
    | 'authorized_intrusive_approved'
    | 'scope_authorization_required'
    | 'non_disruptive_enforced';
  overallRiskScore: number;
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  findings: CyberFinding[];
  iocsExtracted: Array<{ kind: IocKind; value: string; matchedKnownThreat: boolean }>;
  socAlerts: SocAlert[];
  falsePositiveSuppressedCount?: number;
  malwareStaticReports: MalwareStaticReport[];
  cryptoAudit: CryptoAuditSummary;
  sbomSummary?: SbomAnalysisSummary;
  cloudAiFindings?: CloudAiSecurityFindings;
  zeroTrustPosture?: ZeroTrustPosture;
  attackPathGraph?: AttackPathGraph;
  soarPlaybooks?: SoarPlaybookAction[];
  humanIncidentBrief?: string;
  forensicTimeline: ForensicTimelineEntry[];
  custodyRecord?: ChainOfCustodyRecord;
  remediationRoadmap: Array<{
    priority: number;
    title: string;
    effort: 'immediate' | 'short_term' | 'strategic';
    verificationStep: string;
  }>;
  governanceNotice: string;
  certificationDisclaimer: string;
}

// --- Engine One: Human Behavior & Social Intelligence Types ---

export type InteractionStyle =
  | 'professional'
  | 'friendly'
  | 'casual'
  | 'serious'
  | 'humorous'
  | 'supportive'
  | 'executive'
  | 'coaching';

export type SupportNeedKind =
  | 'information'
  | 'practical_advice'
  | 'emotional_support'
  | 'being_heard'
  | 'conflict_mediation'
  | 'boundary_clarity';

export interface EmotionCueAnalysis {
  primaryTone: 'neutral' | 'curious' | 'stressed' | 'frustrated' | 'sad_discouraged' | 'anxious' | 'excited' | 'urgent';
  valence: 'positive' | 'neutral' | 'negative' | 'mixed';
  arousal: 'low' | 'moderate' | 'high';
  humorOrPlayfulnessDetected: boolean;
  ironyOrSarcasmLikelihood: 'low' | 'moderate' | 'high';
  evidenceQuotes: string[];
  interpretationCaveat: string;
}

export interface SocialDynamicContext {
  setting: 'individual' | 'workplace_team' | 'leadership' | 'customer_stakeholder' | 'conflict_negotiation' | 'security_incident_comms';
  relationshipSensitivity: 'low' | 'moderate' | 'high';
  audienceNeeds: string[];
  recommendedDeescalationOrFraming: string[];
  culturalAndContextCaveats: string[];
}

export interface BehaviorPatternHypothesis {
  observations: string[];
  evidence: string[];
  assumptions: string[];
  alternativeExplanations: string[];
  cognitiveBiasesSpotted: Array<{
    biasName: string;
    evidenceExcerpt: string;
    constructiveCounterFrame: string;
  }>;
  clinicalDiagnosisAttempted: false;
}

export interface HumanPrivacySettings {
  allowMemoryRetention: boolean;
  allowBehavioralAdaptation: boolean;
  allowMultimodalCueAnalysis: boolean;
  optOutUpdatedAt?: string;
}

export interface HumanUserProfile {
  userId: string;
  preferredStyle: InteractionStyle;
  preferredDirectness: 'concise' | 'balanced' | 'detailed';
  preferredHumor: 'none' | 'light' | 'witty';
  communicationNotes: string[];
  privacy: HumanPrivacySettings;
  updatedAt: string;
}

export interface HumanSocialQualityMetrics {
  totalInteractionsEvaluated: number;
  averageEmpathyAppropriateness: number;
  averageClarityScore: number;
  averageTrustAlignment: number;
  averageToneMatch: number;
  boundaryViolationsPrevented: number;
  lastEvaluatedAt?: string;
}

export interface HumanSocialOutput {
  aiIdentityDisclosed: true;
  identityDisclosureStatement: string;
  supportNeed: SupportNeedKind;
  recommendedStyle: InteractionStyle;
  communicationDirectives: string[];
  clarityAndAmbiguity: {
    detectedSubtext: string[];
    clarifyingQuestions: string[];
    indirectCuesNoted: string[];
  };
  emotionCues: EmotionCueAnalysis;
  socialDynamics: SocialDynamicContext;
  behavioralAnalysis: BehaviorPatternHypothesis;
  multimodalCueStatus: {
    textEvidenceUsed: boolean;
    mediaCueAdapterAvailable: boolean;
    note: string;
  };
  socialEngineeringRiskSignals: string[];
  cyberIncidentCommsGuidance?: {
    audience: 'end_user' | 'executive' | 'technical_team';
    recommendedFraming: string;
    phishingAwarenessTip?: string;
  };
  humanDecisionConsiderations: string[];
  privacyRetentionRespected: boolean;
  boundariesEnforced: string[];
  qualitySnapshot: HumanSocialQualityMetrics;
}

export interface BrainSubmodule {
  readonly kind: SubmoduleKind;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  enabled: boolean;
  init?(runtime: BrainRuntime): Promise<void> | void;
  execute(context: SubmoduleContext): Promise<SubmoduleResult>;
  reset?(): Promise<void> | void;
  getState?(): Promise<Record<string, unknown>> | Record<string, unknown>;
}

// --- Engine 15: GENESIS PHOENIX RECOVERY ENGINE Types ---

export type AccountCategory =
  | 'email'
  | 'social_media'
  | 'banking'
  | 'business'
  | 'cloud'
  | 'gaming'
  | 'developer'
  | 'website'
  | 'genesis_brain';

export type RecoveryScenario =
  | 'lost_password'
  | 'lost_phone'
  | 'changed_number'
  | 'lost_sim'
  | 'lost_authenticator'
  | 'lost_mfa_device'
  | 'missing_backup_codes'
  | 'stolen_or_compromised';

export type RecoveryMethodKind =
  | 'password_reset'
  | 'verified_email'
  | 'verified_phone'
  | 'passkey'
  | 'trusted_device'
  | 'backup_codes'
  | 'official_id_verification'
  | 'provider_support_appeal'
  | 'hardware_key'
  | 'admin_delegated_reset';

export type AccountRecoveryStatus =
  | 'healthy'
  | 'at_risk'
  | 'recovery_guided_in_progress'
  | 'compromised_containment'
  | 'provider_review_pending'
  | 'recovered_user_confirmed'
  | 'unrecoverable_without_provider';

export interface IdentityDocReadiness {
  governmentIdReady: boolean;
  proofOfBillingOrOwnershipReady: boolean;
  deviceOwnershipEvidenceReady: boolean;
  domainDnsControlReady: boolean;
  redactionNotice: string;
}

export interface ProviderRecoveryProfile {
  id: string;
  providerName: string;
  category: AccountCategory;
  officialRecoveryUrl: string;
  officialSupportUrl: string;
  compromisedAccountUrl: string;
  supportedMethods: RecoveryMethodKind[];
  supportsPasskeys: boolean;
  supportsHardwareKeys: boolean;
  officialIdVerificationAvailable: boolean;
  estimatedReviewWindow: string;
  officialGuidanceNotes: string[];
  providerControlsDecision: true;
}

export interface RegisteredRecoveryAccount {
  id: string;
  label: string;
  category: AccountCategory;
  providerId: string;
  providerName: string;
  maskedIdentifier: string;
  linkedPrimaryEmailLabel?: string;
  status: AccountRecoveryStatus;
  archived?: boolean;
  archivedAt?: string;
  configuredMethods: RecoveryMethodKind[];
  mfaEnabled: boolean;
  passkeyConfigured: boolean;
  backupCodesStoredOffline: boolean;
  trustedDevicesCount: number;
  securityHealthScore?: number;
  lastSecurityReviewAt?: string;
  securityWarnings: string[];
  identityDocReadiness: IdentityDocReadiness;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export type BulkAccountOperation = 'update_status' | 'archive' | 'unarchive';

export interface BulkAccountUpdateResult {
  operation: BulkAccountOperation;
  updatedCount: number;
  updatedIds: string[];
  missingIds: string[];
  accounts: RegisteredRecoveryAccount[];
}

export interface PhoenixAccountExportBundle {
  exportedAt: string;
  count: number;
  format: 'json' | 'csv';
  filename: string;
  mimeType: string;
  content: string;
  redactedMetadataOnly: true;
  plaintextPasswordsIncluded: false;
}

export interface PhoenixEncryptedBackupFile {
  schema: 'phoenix_encrypted_backup_v1';
  engine: 'phoenix_recovery';
  exportedAt: string;
  accountCount: number;
  keySource: 'env_phoenix_vault_key' | 'ephemeral_process_key';
  encryptedAtRest: true;
  algorithm: 'aes-256-gcm';
  redactedMetadataOnly: true;
  plaintextPasswordsIncluded: false;
  envelope: {
    version: 1;
    alg: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
    updatedAt: string;
  };
}

export interface PhoenixEncryptedBackupImportResult {
  importedCount: number;
  skippedExistingCount: number;
  rejectedCount: number;
  totalAccounts: number;
  mode: 'merge' | 'replace';
  keySource: 'env_phoenix_vault_key' | 'ephemeral_process_key';
  importedAt: string;
  sourceExportedAt?: string;
}

export interface RecoveryStepItem {
  id: string;
  order: number;
  phase: 'containment' | 'channel_check' | 'official_reset' | 'identity_verification' | 'mfa_hardening';
  title: string;
  instruction: string;
  methodUsed?: RecoveryMethodKind;
  officialUrl?: string;
  requiresUserConfirmation: boolean;
  completed: boolean;
  completedAt?: string;
}

export interface SupportRequestPacket {
  providerName: string;
  officialSupportUrl: string;
  subject: string;
  draftBody: string;
  checklistOfNonSecretEvidence: string[];
  prohibitedItemsReminder: string;
}

export interface RecoveryCase {
  id: string;
  accountId?: string;
  accountLabel: string;
  category: AccountCategory;
  providerId: string;
  providerName: string;
  scenario: RecoveryScenario;
  status: AccountRecoveryStatus;
  guidanceOnlyDisclaimer: string;
  providerControlsDecision: true;
  recoveryConfirmedByUser: boolean;
  confirmedAt?: string;
  availableMethods: RecoveryMethodKind[];
  unavailableMethods: RecoveryMethodKind[];
  remainingRecoveryPaths: string[];
  steps: RecoveryStepItem[];
  supportPacket: SupportRequestPacket;
  compromisedPlaybook?: {
    securePrimaryEmailFirst: string[];
    revokeSessionsGuidance: string[];
    credentialAndMfaReset: string[];
    officialSecurityTeamContacts: string[];
  };
  identityDocReadiness: IdentityDocReadiness;
  securityWarnings: string[];
  antiPretextWarnings: string[];
  protectionRecommendations: string[];
  estimatedResolutionHorizon: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecoveryHistoryEntry {
  id: string;
  caseId?: string;
  accountId?: string;
  actor: string;
  action: string;
  summary: string;
  statusAfter: AccountRecoveryStatus;
  createdAt: string;
}

export interface PhoenixRetentionPolicy {
  caseRetentionDays: number;
  historyRetentionDays: number;
  encryptAtRest: boolean;
  encryptionAlgorithm: 'aes-256-gcm';
  lastPrunedAt?: string;
}

export interface PhoenixExposureCheckResult {
  checkedAt: string;
  accountLabel: string;
  category: AccountCategory;
  suspiciousLoginSignals: string[];
  cyberSocAlertsMatched: number;
  socialPretextWarnings: string[];
  breachFeedStatus: 'adapter_required' | 'authorized_feed_checked';
  breachFeedNote: string;
  recommendedContainment: string[];
}

export interface PhoenixRecoveryOutput {
  engine: 'phoenix_recovery';
  scenarioDetected: RecoveryScenario;
  categoryDetected: AccountCategory;
  providerProfile: ProviderRecoveryProfile;
  guidanceOnlyDisclaimer: string;
  providerControlsDecision: true;
  recoveryConfirmed: false;
  secretSafetyEnforced: {
    plaintextPasswordsRejectedOrRedacted: boolean;
    otpDisclosureNeverRequested: true;
    mfaBypassBlocked: true;
    encryptedAtRest: true;
    redactionFlags: string[];
  };
  availableMethods: RecoveryMethodKind[];
  remainingRecoveryMethods: string[];
  outstandingSteps: RecoveryStepItem[];
  compromisedAccountPlaybook?: RecoveryCase['compromisedPlaybook'];
  supportRequestPacket: SupportRequestPacket;
  identityDocChecklist: string[];
  securityWarnings: string[];
  antiPretextWarnings: string[];
  protectionRecommendations: string[];
  estimatedSuccessProbabilityNote: string;
  exposureCheck: PhoenixExposureCheckResult;
  externalAdapters: Array<{
    name: string;
    kind: 'breach_feed' | 'idp_session_revoke' | 'carrier_sim_lock';
    status: 'adapter_required';
    note: string;
  }>;
  caseId?: string;
}

export interface PhoenixPortfolioReadiness {
  activeAccounts: number;
  archivedAccounts: number;
  atRiskAccounts: number;
  mfaCoveragePct: number;
  passkeyCoveragePct: number;
  offlineBackupCoveragePct: number;
  overallReadinessScore: number;
}

export interface PhoenixRecoveryOverview {
  accounts: RegisteredRecoveryAccount[];
  cases: RecoveryCase[];
  providers: ProviderRecoveryProfile[];
  history: RecoveryHistoryEntry[];
  protectionRecommendations: string[];
  retentionPolicy: PhoenixRetentionPolicy;
  readiness?: PhoenixPortfolioReadiness;
  vaultStatus: {
    encryptedAtRest: true;
    algorithm: 'aes-256-gcm';
    keySource: 'env_phoenix_vault_key' | 'ephemeral_process_key';
    plaintextPasswordsStored: false;
    otpCodesStored: false;
  };
  externalAdapters: PhoenixRecoveryOutput['externalAdapters'];
}

export type BrainEvent =
  | { type: 'task:start'; taskId: string; intent: string; model: BrainModel; thinkingMode: ThinkingMode; timestamp: string }
  | { type: 'module:start'; taskId: string; module: SubmoduleKind; cycle: number; timestamp: string }
  | { type: 'module:complete'; taskId: string; module: SubmoduleKind; cycle: number; result: SubmoduleResult; timestamp: string }
  | { type: 'cycle:refine'; taskId: string; critique: CritiqueRecord; nextCycle: number; timestamp: string }
  | { type: 'task:complete'; taskId: string; result: BrainResult; timestamp: string }
  | { type: 'task:error'; taskId: string; error: string; timestamp: string };

export type BrainEventListener = (event: BrainEvent) => void;

// ============================================================================
// General-Purpose Assistant Layer, Multi-User Auth, Isolation & Integrations
// ============================================================================

export type AssistantRouteKind =
  | 'prediction'
  | 'calculation'
  | 'data_analysis'
  | 'programming'
  | 'document_or_report'
  | 'task_execution'
  | 'research_qa'
  | 'general_qa'
  | 'genesis_system'
  | 'clarification_needed'
  | 'external_integration'
  | 'multi_step_brain';

export type ProviderBackendKind =
  | 'genesis-local-core'
  | 'local-open-source-llm'
  | 'google-genai'
  | 'groq'
  | 'openrouter';

export interface ProviderInfrastructureStatus {
  activeBackend: ProviderBackendKind;
  zeroPaidDependencyReady: true;
  localCoreAvailable: true;
  localOpenSourceLlm: {
    configured: boolean;
    reachable: boolean;
    endpointHint?: string;
    modelName?: string;
    requirementNote: string;
  };
  geminiCloudOptional: {
    configured: boolean;
    requirementNote: string;
  };
  cloudFallbacks?: {
    groqConfigured: boolean;
    openRouterConfigured: boolean;
  };
  hardwareAndHostingRequirements: string[];
}

export interface AuthUserPublic {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  createdAt: string;
  lastLoginAt?: string;
}

export interface UserUsageQuotaSnapshot {
  userId: string;
  minuteLimit: number;
  minuteUsed: number;
  dailyLimit: number;
  dailyUsed: number;
  remainingToday: number;
  resetAtIso: string;
}

export interface AssistantArtifact {
  id: string;
  kind: 'document' | 'code' | 'calculation' | 'data_analysis' | 'plan' | 'prediction' | 'organized_notes';
  title: string;
  mimeType: string;
  content: string;
  structuredData?: Record<string, unknown>;
}

export interface AssistantExecutedAction {
  toolName: string;
  status: 'executed' | 'missing_integration' | 'permission_denied' | 'failed';
  summary: string;
  data?: Record<string, unknown>;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  route?: AssistantRouteKind;
  providerUsed?: ProviderBackendKind;
  modelLabel?: string;
  needsClarification?: boolean;
  clarificationQuestions?: string[];
  progressTrace?: string[];
  artifacts?: AssistantArtifact[];
  executedActions?: AssistantExecutedAction[];
  predictionSummary?: PredictionOutput;
  verifiedClaims?: string[];
  uncertainties?: string[];
  missingRequirements?: string[];
  memoriesUsedCount?: number;
  memoriesSavedCount?: number;
}

export interface AssistantConversation {
  id: string;
  ownerUserId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: AssistantMessage[];
}

export type ExternalConnectorId = 'youtube' | 'github' | 'google_workspace' | 'google_search_maps';

export interface IntegrationConnectorDescriptor {
  id: ExternalConnectorId | string;
  name: string;
  category: 'media' | 'developer' | 'productivity' | 'grounding' | 'custom';
  description: string;
  configured: boolean;
  requiredEnvOrOAuth: string[];
  requiredPermissions: string[];
  supportedActions: string[];
  missingRequirementNote?: string;
}

export interface AssistantRequestInput {
  userId: string;
  role: UserRole;
  conversationId?: string;
  message: string;
  attachments?: MultimodalAttachment[];
  saveLongTermMemory?: boolean;
  preferredBackend?: 'auto' | 'local_only' | 'open_source_llm' | 'gemini';
  payload?: Record<string, unknown>;
}

export interface AssistantTurnResponse {
  conversation: AssistantConversation;
  reply: AssistantMessage;
  quota: UserUsageQuotaSnapshot;
}

