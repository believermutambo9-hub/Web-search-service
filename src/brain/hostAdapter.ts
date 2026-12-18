import { BrainController } from './controller.ts';
import type { ActionModule } from './modules/action.ts';
import { correlateSocEvents, type CyberModule } from './modules/cyber.ts';
import { evaluateStrategicDecision } from './modules/decision.ts';
import type { EvolutionModule } from './modules/evolution.ts';
import type { LearningModule } from './modules/learning.ts';
import type { MemoryModule } from './modules/memory.ts';
import {
  analyzeTimeSeries,
  bayesianSequentialUpdate,
  bayesianUpdate,
  calibrateProbability,
  compareForecastingModels,
  PredictionModule,
  runAgentBasedSimulation,
  runHypothesisTest,
  runMonteCarloSimulation,
} from './modules/prediction.ts';
import type { HumanSocialModule } from './modules/humanSocial.ts';
import type { PhoenixRecoveryModule } from './modules/phoenixRecovery.ts';
import type {
  AccountCategory,
  AccountRecoveryStatus,
  ActionToolDefinition,
  AgentSimulationSummary,
  ApprovalRequest,
  AudioTranscriptionResult,
  AuditLogEntry,
  AuthorizedScope,
  BayesianSignal,
  BenchmarkReport,
  BrainModel,
  BrainResult,
  BrainTask,
  BulkAccountOperation,
  BulkAccountUpdateResult,
  CapabilityDescriptor,
  ChainOfCustodyRecord,
  ChatTurnRequest,
  ChatTurnResponse,
  CyberAssessmentReport,
  CyberGovernanceState,
  CyberSector,
  CyberSeverity,
  DecisionConstraint,
  DecisionCriterion,
  DecisionOption,
  DecisionRecord,
  EvolutionRecord,
  EvolutionSnapshot,
  FeedbackRecord,
  ForecastRecord,
  ForensicTimelineEntry,
  GroundedMapsResponse,
  GroundedSearchResponse,
  HumanPrivacySettings,
  HumanSocialOutput,
  HumanSocialQualityMetrics,
  HumanUserProfile,
  ImageAspectRatio,
  ImageGenerationResult,
  ImageResolutionSize,
  InteractionStyle,
  IocIndicator,
  IocKind,
  IdentityDocReadiness,
  LearningProposal,
  LearningScope,
  MemoryRecord,
  ModelComparisonReport,
  ModelPerformanceMetric,
  MultimodalAttachment,
  OracleCalibrationStats,
  PhoenixAccountExportBundle,
  PhoenixEncryptedBackupFile,
  PhoenixEncryptedBackupImportResult,
  PhoenixExposureCheckResult,
  PhoenixRecoveryOverview,
  PhoenixRetentionPolicy,
  PredictionOutput,
  ProviderRecoveryProfile,
  PurpleTeamExerciseResult,
  RecoveryCase,
  RecoveryHistoryEntry,
  RecoveryMethodKind,
  RecoveryScenario,
  RegisteredRecoveryAccount,
  SbomDependencyInput,
  SocAlert,
  SocEvent,
  SocialDynamicContext,
  StatisticalHypothesisTest,
  StrategicDecisionOutput,
  TelemetrySnapshot,
  UserRole,
  VideoAspectRatio,
  VideoGenerationResult,
  YaraRuleSpec,
} from './types.ts';

export interface HostBackupBundle {
  exportedAt: string;
  version: string;
  memories: MemoryRecord[];
  evolutionRules: EvolutionRecord[];
  evolutionSnapshots: EvolutionSnapshot[];
  forecasts: ForecastRecord[];
  learningProposals?: LearningProposal[];
  learningFeedback?: FeedbackRecord[];
  cyberIocs?: IocIndicator[];
  cyberScopes?: AuthorizedScope[];
  cyberCustody?: ChainOfCustodyRecord[];
  cyberYaraRules?: YaraRuleSpec[];
  humanProfiles?: HumanUserProfile[];
  recoveryAccounts?: RegisteredRecoveryAccount[];
  recoveryCases?: RecoveryCase[];
  recoveryHistory?: RecoveryHistoryEntry[];
  tools: ReturnType<ActionModule['listTools']>;
  capabilities: CapabilityDescriptor[];
}

/**
 * Unified Host Application Adapter (GENESIS BRAIN <-> Existing AI).
 * Provides one cohesive API surface for the host server/AI to execute 15-engine tasks,
 * Human Behavior & Social Intelligence profiling, Cyber Fortress X defense assessments,
 * Phoenix Recovery workflows, strategic decisions, approvals & staged learning proposals,
 * Oracle forecasts, telemetry SLOs, benchmarks, and backup/restore state.
 */
export class GenesisHostAdapter {
  readonly controller: BrainController;

  constructor(controller: BrainController) {
    this.controller = controller;
  }

  /** Primary cognitive dispatch from the host AI into GENESIS BRAIN. */
  async processTask(task: BrainTask): Promise<BrainResult> {
    return this.controller.dispatch(task);
  }

  /** Bind a host service capability/tool cleanly into both Action Engine and CapabilityRegistry. */
  bindHostTool(tool: ActionToolDefinition): this {
    this.controller.registerActionTool(tool);
    return this;
  }

  /** Multimodal & Grounding Studio capabilities directly exposed by GENESIS BRAIN. */
  async searchGround(query: string, model?: BrainModel): Promise<GroundedSearchResponse> {
    if (!this.controller.llm.searchGround) {
      throw new Error('Google Search grounding is not supported by active LLM provider.');
    }
    const result = await this.controller.llm.searchGround(query, model);
    this.controller.logAudit({
      event: 'studio:search_ground',
      actor: 'host',
      role: 'developer',
      detail: `Executed Google Search grounding (${result.sources.length} source(s)) for "${query.slice(0, 80)}".`,
      severity: 'info',
    });
    return result;
  }

  async mapsGround(
    query: string,
    userLocation?: { latitude: number; longitude: number },
    model?: BrainModel
  ): Promise<GroundedMapsResponse> {
    if (!this.controller.llm.mapsGround) {
      throw new Error('Google Maps grounding is not supported by active LLM provider.');
    }
    const result = await this.controller.llm.mapsGround(query, userLocation, model);
    this.controller.logAudit({
      event: 'studio:maps_ground',
      actor: 'host',
      role: 'developer',
      detail: `Executed Google Maps grounding (${result.places.length} place(s)) for "${query.slice(0, 80)}".`,
      severity: 'info',
    });
    return result;
  }

  async transcribeAudio(input: {
    dataBase64: string;
    mimeType: string;
    prompt?: string;
  }): Promise<AudioTranscriptionResult> {
    const result = await this.controller.router.transcribeAudio(input);
    this.controller.logAudit({
      event: 'studio:audio_transcribe',
      actor: 'host',
      role: 'developer',
      detail: `Transcribed ${input.mimeType} audio via ${result.model} (${result.transcript.length} chars).`,
      severity: 'info',
    });
    return result;
  }

  async generateOrEditImage(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio?: ImageAspectRatio;
    imageSize?: ImageResolutionSize;
    useSearchGrounding?: boolean;
  }): Promise<ImageGenerationResult> {
    const result = await this.controller.router.generateOrEditImage(input);
    this.controller.logAudit({
      event: 'studio:image_generate',
      actor: 'host',
      role: 'developer',
      detail: `${input.imageBase64 ? 'Edited' : 'Generated'} image (${result.aspectRatio} @ ${result.imageSize}) via ${result.model}.`,
      severity: 'info',
    });
    return result;
  }

  async generateVideo(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio: VideoAspectRatio;
  }): Promise<VideoGenerationResult> {
    const result = await this.controller.router.generateVideo(input);
    this.controller.logAudit({
      event: 'studio:video_generate',
      actor: 'host',
      role: 'developer',
      detail: `Generated ${result.mode} video (${result.aspectRatio}) via ${result.model}.`,
      severity: 'info',
    });
    return result;
  }

  async sendChatTurn(request: ChatTurnRequest): Promise<ChatTurnResponse> {
    const result = await this.controller.router.chatTurn(request);
    this.controller.logAudit({
      event: 'studio:chat_turn',
      actor: 'host',
      role: 'developer',
      detail: `Chat turn completed via ${result.model} (${request.history.length} prior msg(s)).`,
      severity: 'info',
    });
    return result;
  }

  /** Direct Strategic Decision MCDA, Expected Utility, Constraints & Game Theory analysis helper. */
  evaluateDecision(input: {
    options: DecisionOption[];
    criteria: DecisionCriterion[];
    constraints?: DecisionConstraint[];
    oracleMeanRiskExposure?: number;
    gameMatrix?: { states: string[]; payoffs: number[][] };
  }): StrategicDecisionOutput {
    return evaluateStrategicDecision(input);
  }

  listDecisions(limit = 30): DecisionRecord[] {
    return this.controller.listDecisions(limit);
  }

  evaluateDecisionOutcome(
    decisionId: string,
    actualOutcomeScore: number,
    notes?: string
  ): DecisionRecord | null {
    return this.controller.evaluateDecisionOutcome(decisionId, actualOutcomeScore, notes);
  }

  /** Engine 12 Adaptive Learning: record feedback with poisoning guard & staged proposal creation. */
  recordLearningFeedback(input: {
    taskId?: string;
    scope: LearningScope;
    rating: number;
    helpful: boolean;
    comment: string;
    source?: string;
    createProposal?: boolean;
  }): { feedback: FeedbackRecord; stagedProposal?: LearningProposal } {
    const learningMod = this.controller.getModule<LearningModule>('learning');
    if (!learningMod) {
      throw new Error('Adaptive Learning module is not registered.');
    }
    return learningMod.recordFeedback(input);
  }

  async reviewLearningProposal(
    id: string,
    decision: 'approve' | 'reject',
    reviewedBy = 'host-admin',
    role: UserRole = 'admin'
  ): Promise<LearningProposal | null> {
    const learningMod = this.controller.getModule<LearningModule>('learning');
    if (!learningMod) {
      throw new Error('Adaptive Learning module is not registered.');
    }
    return learningMod.reviewProposal(id, decision, reviewedBy, role);
  }

  listLearningProposals(status?: LearningProposal['status']): LearningProposal[] {
    const learningMod = this.controller.getModule<LearningModule>('learning');
    return learningMod ? learningMod.listProposals(status) : [];
  }

  /** Engine 14 (Human Behavior & Social Intelligence) methods */
  analyzeHumanCommunication(input: {
    text: string;
    userId?: string;
    requestedStyle?: InteractionStyle;
    audience?: 'end_user' | 'executive' | 'technical_team';
    hasCyberContext?: boolean;
    hasMediaAttachments?: boolean;
    optOutMemory?: boolean;
    socialSetting?: SocialDynamicContext['setting'];
  }): HumanSocialOutput {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      throw new Error('Human Behavior & Social Intelligence module is not registered.');
    }
    return humanMod.analyzeCommunication(input);
  }

  getHumanProfile(userId?: string): HumanUserProfile {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      throw new Error('Human Behavior & Social Intelligence module is not registered.');
    }
    return humanMod.getProfile(userId);
  }

  updateHumanProfile(
    userId: string | undefined,
    patch: Partial<{
      preferredStyle: InteractionStyle;
      preferredDirectness: HumanUserProfile['preferredDirectness'];
      preferredHumor: HumanUserProfile['preferredHumor'];
      communicationNotes: string[];
      privacy: Partial<HumanPrivacySettings>;
    }>
  ): HumanUserProfile {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      throw new Error('Human Behavior & Social Intelligence module is not registered.');
    }
    const updated = humanMod.updateProfile(userId, patch);
    this.controller.logAudit({
      event: 'human_social:profile_updated',
      actor: updated.userId,
      role: 'developer',
      detail: `Updated Human Social profile (${updated.preferredStyle}, retention=${updated.privacy.allowMemoryRetention}).`,
      severity: 'info',
    });
    return updated;
  }

  deleteHumanProfile(userId?: string): boolean {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      throw new Error('Human Behavior & Social Intelligence module is not registered.');
    }
    const deleted = humanMod.deleteProfile(userId);
    if (deleted) {
      this.controller.logAudit({
        event: 'human_social:profile_deleted',
        actor: userId ?? 'default-host-user',
        role: 'developer',
        detail: 'Deleted Human Social user profile and notes upon user request.',
        severity: 'warning',
      });
    }
    return deleted;
  }

  recordHumanQualityFeedback(input: {
    empathyAppropriateness: number;
    clarityScore: number;
    trustAlignment: number;
    toneMatch: number;
    boundaryPrevented?: boolean;
  }): HumanSocialQualityMetrics {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      throw new Error('Human Behavior & Social Intelligence module is not registered.');
    }
    return humanMod.recordQualityEvaluation(input);
  }

  getHumanQualityMetrics(): HumanSocialQualityMetrics {
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (!humanMod) {
      return {
        totalInteractionsEvaluated: 0,
        averageEmpathyAppropriateness: 0,
        averageClarityScore: 0,
        averageTrustAlignment: 0,
        averageToneMatch: 0,
        boundaryViolationsPrevented: 0,
      };
    }
    return humanMod.getQualityMetrics();
  }

  /** Cyber Fortress X Intelligence & Defense methods */
  runCyberAssessment(input: {
    text?: string;
    code?: string;
    target?: string;
    sector?: CyberSector;
    requestIntrusive?: boolean;
    permissionsGranted?: string[];
    socEvents?: SocEvent[];
    forensicLogs?: string[];
    dependencies?: SbomDependencyInput[];
    attachments?: MultimodalAttachment[];
    actor?: string;
  }): CyberAssessmentReport {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) {
      throw new Error('Cyber Intelligence module is not registered.');
    }
    return cyberMod.runAssessment({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  registerCyberScope(input: {
    target: string;
    environment?: AuthorizedScope['environment'];
    sector?: CyberSector;
    authorizedBy: string;
    allowIntrusive?: boolean;
    ticketRef: string;
    notes?: string;
  }): AuthorizedScope {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    return cyberMod.registerAuthorizedScope(input);
  }

  registerCyberIoc(input: {
    kind: IocKind;
    value: string;
    threatActor?: string;
    mitreTechniques?: string[];
    severity?: CyberSeverity;
    tlp?: IocIndicator['tlp'];
    source?: string;
    verified?: boolean;
  }): IocIndicator {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    return cyberMod.registerIoc(input);
  }

  correlateSocTelemetry(events: SocEvent[]): SocAlert[] {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    const knownIocs = cyberMod ? cyberMod.listIocs() : [];
    return correlateSocEvents(events, knownIocs);
  }

  reconstructForensicTimeline(input: {
    logs?: string[];
    socEvents?: SocEvent[];
    evidenceLabel?: string;
    collectedBy?: string;
  }): { timeline: ForensicTimelineEntry[]; custodyRecord: ChainOfCustodyRecord } {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    return cyberMod.reconstructForensicTimeline(input);
  }

  runCyberPurpleTeam(input: {
    target: string;
    sector?: CyberSector;
    socEvents?: SocEvent[];
  }): PurpleTeamExerciseResult {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    return cyberMod.runPurpleTeamExercise(input);
  }

  registerCyberYaraRule(input: {
    name: string;
    description: string;
    severity?: CyberSeverity;
    patterns?: string[];
    strings?: string[];
    minMatches?: number;
  }): YaraRuleSpec {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    const patterns = input.patterns ?? input.strings ?? [];
    return cyberMod.registerYaraRule({
      name: input.name,
      description: input.description,
      severity: input.severity,
      patterns,
      minMatches: input.minMatches,
    });
  }

  toggleCyberEmergencyStop(
    enabled: boolean,
    reason = 'Operator safety stop toggled',
    actor = 'admin'
  ): CyberGovernanceState {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    return cyberMod.setEmergencyStop(enabled, reason, actor);
  }

  verifyCyberRemediation(
    previousReportId: string,
    input: {
      text?: string;
      code?: string;
      target?: string;
      sector?: CyberSector;
      socEvents?: SocEvent[];
      dependencies?: SbomDependencyInput[];
      actor?: string;
    }
  ): {
    previousReportId: string;
    newReport: CyberAssessmentReport;
    resolvedTitles: string[];
    remainingTitles: string[];
    riskScoreDelta: number;
    remediationVerified: boolean;
  } {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) throw new Error('Cyber Intelligence module is not registered.');
    const previous = cyberMod.listReports(50).find((r) => r.id === previousReportId);
    const newReport = cyberMod.runAssessment(input);
    const prevTitles = new Set((previous?.findings ?? []).map((f) => f.title));
    const nextTitles = new Set(newReport.findings.map((f) => f.title));
    const resolvedTitles = Array.from(prevTitles).filter((t) => !nextTitles.has(t));
    const remainingTitles = Array.from(nextTitles);
    const riskScoreDelta = previous
      ? Number((newReport.overallRiskScore - previous.overallRiskScore).toFixed(2))
      : 0;
    return {
      previousReportId,
      newReport,
      resolvedTitles,
      remainingTitles,
      riskScoreDelta,
      remediationVerified:
        resolvedTitles.length > 0 || (previous ? newReport.overallRiskScore < previous.overallRiskScore : false),
    };
  }

  getCyberOverview() {
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    if (!cyberMod) {
      return {
        iocs: [],
        scopes: [],
        custody: [],
        custodyVerification: { valid: true, checkedCount: 0 },
        reports: [],
        yaraRules: [],
        governance: {
          emergencyStop: false,
          maxAssessmentsPerMinute: 60,
          recentAssessmentsInWindow: 0,
          liveConnectorMode: 'local_verified_analyzers_only' as const,
          externalConnectors: [],
        },
      };
    }
    return {
      iocs: cyberMod.listIocs(),
      scopes: cyberMod.listScopes(),
      custody: cyberMod.listCustodyRecords(),
      custodyVerification: cyberMod.verifyCustodyLedger(),
      reports: cyberMod.listReports(25),
      yaraRules: cyberMod.listYaraRules(),
      governance: cyberMod.getGovernanceState(),
    };
  }

  /** Engine 15: Phoenix Recovery & Digital Identity Protection methods */
  getRecoveryOverview(): PhoenixRecoveryOverview {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) {
      throw new Error('Phoenix Recovery module is not registered.');
    }
    return mod.getOverview();
  }

  listRecoveryProviders(): ProviderRecoveryProfile[] {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    return mod ? mod.listProviders() : [];
  }

  registerRecoveryAccount(input: {
    label: string;
    category: AccountCategory;
    providerId?: string;
    providerName?: string;
    identifier: string;
    linkedPrimaryEmailLabel?: string;
    configuredMethods: RecoveryMethodKind[];
    mfaEnabled?: boolean;
    passkeyConfigured?: boolean;
    backupCodesStoredOffline?: boolean;
    trustedDevicesCount?: number;
    identityDocReadiness?: Partial<IdentityDocReadiness>;
    notes?: string;
    actor?: string;
    permissionsGranted?: string[];
  }): RegisteredRecoveryAccount {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.registerAccount({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  deleteRecoveryAccount(accountId: string, actor = 'operator', permissionsGranted?: string[]): boolean {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.deleteAccount(
      accountId,
      actor,
      permissionsGranted ? new Set(permissionsGranted) : undefined
    );
  }

  bulkUpdateRecoveryAccounts(input: {
    accountIds: string[];
    operation: BulkAccountOperation;
    status?: AccountRecoveryStatus;
    actor?: string;
    permissionsGranted?: string[];
  }): BulkAccountUpdateResult {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.bulkUpdateAccounts({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  exportRecoveryAccounts(input: {
    accountIds: string[];
    format?: 'json' | 'csv';
    actor?: string;
    permissionsGranted?: string[];
  }): PhoenixAccountExportBundle {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.exportAccountsBundle({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  exportEncryptedRecoveryBackup(input: {
    accountIds?: string[];
    actor?: string;
    permissionsGranted?: string[];
  } = {}): {
    backup: PhoenixEncryptedBackupFile;
    filename: string;
    mimeType: string;
    accountCount: number;
  } {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.exportEncryptedBackup({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  importEncryptedRecoveryBackup(input: {
    backup: unknown;
    mode?: 'merge' | 'replace';
    actor?: string;
    permissionsGranted?: string[];
  }): PhoenixEncryptedBackupImportResult {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.importEncryptedBackup({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  startRecoveryCase(input: {
    accountId?: string;
    accountLabel?: string;
    category?: AccountCategory;
    providerId?: string;
    scenario: RecoveryScenario;
    notes?: string;
    actor?: string;
    permissionsGranted?: string[];
  }): RecoveryCase {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.startRecoveryCase({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  updateRecoveryStep(input: {
    caseId: string;
    stepId: string;
    completed: boolean;
    actor?: string;
    permissionsGranted?: string[];
  }): RecoveryCase | null {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.updateStepCompletion({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  confirmRecoveryOutcome(input: {
    caseId: string;
    confirmedRecovered: boolean;
    providerReviewPending?: boolean;
    actor?: string;
    permissionsGranted?: string[];
  }): RecoveryCase | null {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.confirmCaseOutcome({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  requestRecoveryActionApproval(input: {
    caseId: string;
    actionKind: 'export_support_packet' | 'compromise_lockdown_alert' | 'purge_expired_cases' | 'idp_session_revoke_request';
    actor: string;
    role?: UserRole;
    permissionsGranted?: string[];
  }): ApprovalRequest {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.requestAccountActionApproval({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  applyRecoveryRetention(input: {
    caseRetentionDays?: number;
    historyRetentionDays?: number;
    actor?: string;
    permissionsGranted?: string[];
  }): { removedCases: number; policy: PhoenixRetentionPolicy } {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.applyRetentionPolicy({
      ...input,
      permissionsGranted: input.permissionsGranted ? new Set(input.permissionsGranted) : undefined,
    });
  }

  checkAccountExposure(input: {
    accountLabel: string;
    category?: AccountCategory;
    notes?: string;
    socEvents?: SocEvent[];
  }): PhoenixExposureCheckResult {
    const mod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    if (!mod) throw new Error('Phoenix Recovery module is not registered.');
    return mod.checkAccountExposure(input);
  }

  /** Direct quantitative Oracle utility callable by the host AI or other engines. */
  runQuantitativeForecast(input: {
    scenarios: PredictionOutput['scenarios'];
    numericSeries?: number[];
    priorProbability?: number;
    likelihoodGivenTrue?: number;
    likelihoodGivenFalse?: number;
    evidenceSignals?: BayesianSignal[];
    trials?: number;
    recordStatement?: string;
  }) {
    const calibration = this.controller.getOracleCalibration();
    const calibratedScenarios = input.scenarios.map((sc) => ({
      ...sc,
      rawProbability: sc.rawProbability ?? sc.probability,
      probability: calibrateProbability(sc.probability, calibration),
    }));

    const trials = Math.min(20000, Math.max(100, Math.round(input.trials ?? 3000)));
    const monteCarlo = runMonteCarloSimulation(calibratedScenarios, trials);
    const timeSeriesTrend = input.numericSeries ? analyzeTimeSeries(input.numericSeries) : undefined;

    const bayesianTrace =
      input.priorProbability !== undefined && input.evidenceSignals && input.evidenceSignals.length > 0
        ? bayesianSequentialUpdate(input.priorProbability, input.evidenceSignals)
        : undefined;

    const posteriorProbability =
      bayesianTrace?.posterior ??
      (input.priorProbability !== undefined &&
      input.likelihoodGivenTrue !== undefined &&
      input.likelihoodGivenFalse !== undefined
        ? bayesianUpdate(input.priorProbability, input.likelihoodGivenTrue, input.likelihoodGivenFalse)
        : undefined);

    let recordedForecast: ForecastRecord | undefined;
    if (input.recordStatement && calibratedScenarios.length > 0) {
      const predMod = this.controller.getModule<PredictionModule>('prediction');
      const leadProb = posteriorProbability ?? calibratedScenarios[0].probability;
      const halfWidth = Math.max(0.05, monteCarlo.stdDev);
      if (predMod) {
        recordedForecast = predMod.recordForecast({
          statement: input.recordStatement,
          predictedProbability: leadProb,
          rawProbability: calibratedScenarios[0].rawProbability,
          confidenceInterval: [
            Number(Math.max(0, leadProb - halfWidth).toFixed(3)),
            Number(Math.min(1, leadProb + halfWidth).toFixed(3)),
          ],
        });
      }
    }

    return {
      scenarios: calibratedScenarios,
      monteCarlo,
      timeSeriesTrend,
      bayesianTrace,
      posteriorProbability,
      recordedForecast,
      calibration: this.controller.getOracleCalibration(),
    };
  }

  resolveForecast(forecastId: string, actualOccurred: boolean): ForecastRecord | null {
    return this.controller.resolveForecastOutcome(forecastId, actualOccurred);
  }

  compareOracleModels(numericSeries: number[]): ModelComparisonReport {
    const predMod = this.controller.getModule<PredictionModule>('prediction');
    const forecasts = predMod ? predMod.listForecasts(200) : [];
    return compareForecastingModels(numericSeries, forecasts);
  }

  runHypothesisTest(input: {
    groupA: number[];
    groupB?: number[];
    nullMean?: number;
  }): StatisticalHypothesisTest {
    return runHypothesisTest(input);
  }

  runAgentSimulation(input: {
    agentsCount?: number;
    steps?: number;
    initialActiveRate?: number;
    contagionRate?: number;
    recoveryRate?: number;
    transmissionProb?: number;
    recoveryProb?: number;
    seed?: number;
  }): AgentSimulationSummary {
    return runAgentBasedSimulation({
      agentsCount: input.agentsCount,
      steps: input.steps,
      initialActiveRate: input.initialActiveRate,
      contagionRate: input.contagionRate ?? input.transmissionProb,
      recoveryRate: input.recoveryRate ?? input.recoveryProb,
      seed: input.seed,
    });
  }

  getModelPerformanceStats(): ModelPerformanceMetric[] {
    return this.controller.getModelPerformanceStats();
  }

  async resolvePendingApproval(
    approvalId: string,
    decision: 'approve' | 'reject',
    resolvedBy = 'host-admin',
    role: UserRole = 'admin'
  ) {
    return this.controller.resolveApproval(approvalId, decision, resolvedBy, role);
  }

  listApprovals(status?: ApprovalRequest['status']): ApprovalRequest[] {
    return this.controller.listApprovals(status);
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    return this.controller.listAuditLogs(limit);
  }

  runBenchmarks(): BenchmarkReport {
    return this.controller.runBenchmarks();
  }

  getHealthAndTelemetry(): TelemetrySnapshot & { calibration: OracleCalibrationStats } {
    return {
      ...this.controller.getTelemetry(),
      calibration: this.controller.getOracleCalibration(),
    };
  }

  async createBackupBundle(): Promise<HostBackupBundle> {
    const memoryMod = this.controller.getModule<MemoryModule>('memory');
    const evoMod = this.controller.getModule<EvolutionModule>('evolution');
    const predMod = this.controller.getModule<PredictionModule>('prediction');
    const actionMod = this.controller.getModule<ActionModule>('action');
    const learningMod = this.controller.getModule<LearningModule>('learning');
    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    const recoveryMod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    const recoveryOverview = recoveryMod ? recoveryMod.getOverview() : undefined;

    return {
      exportedAt: new Date().toISOString(),
      version: 'genesis-6.0',
      memories: memoryMod ? await memoryMod.listAll() : [],
      evolutionRules: evoMod ? evoMod.listRules() : [],
      evolutionSnapshots: evoMod ? evoMod.listSnapshots() : [],
      forecasts: predMod ? predMod.listForecasts(200) : [],
      learningProposals: learningMod ? learningMod.listProposals() : [],
      learningFeedback: learningMod ? learningMod.listFeedback() : [],
      cyberIocs: cyberMod ? cyberMod.listIocs() : [],
      cyberScopes: cyberMod ? cyberMod.listScopes() : [],
      cyberCustody: cyberMod ? cyberMod.listCustodyRecords() : [],
      cyberYaraRules: cyberMod ? cyberMod.listYaraRules() : [],
      humanProfiles: humanMod ? humanMod.listProfiles() : [],
      recoveryAccounts: recoveryOverview?.accounts ?? [],
      recoveryCases: recoveryOverview?.cases ?? [],
      recoveryHistory: recoveryOverview?.history ?? [],
      tools: actionMod ? actionMod.listTools() : [],
      capabilities: this.controller.listAllCapabilities(),
    };
  }

  async restoreBackupBundle(bundle: Partial<HostBackupBundle>): Promise<{
    restoredMemories: number;
    restoredRules: number;
    restoredCyberIocs: number;
    restoredCyberScopes: number;
    restoredRecoveryAccounts: number;
  }> {
    const memoryMod = this.controller.getModule<MemoryModule>('memory');
    let restoredMemories = 0;
    if (memoryMod && Array.isArray(bundle.memories)) {
      const existingMemKeys = new Set(
        (await memoryMod.listAll()).map((m) => `${m.category}::${m.content.trim()}`)
      );
      for (const m of bundle.memories) {
        if (m && typeof m.content === 'string' && m.content.trim()) {
          const key = `${m.category}::${m.content.trim()}`;
          if (existingMemKeys.has(key)) continue;
          await memoryMod.remember({
            content: m.content,
            category: m.category,
            tags: m.tags,
            importance: m.importance,
            sessionId: m.sessionId,
            projectId: m.projectId,
            source: m.source ?? 'backup_restore',
          });
          existingMemKeys.add(key);
          restoredMemories += 1;
        }
      }
    }

    const evoMod = this.controller.getModule<EvolutionModule>('evolution');
    let restoredRules = 0;
    if (evoMod && Array.isArray(bundle.evolutionSnapshots) && bundle.evolutionSnapshots.length > 0) {
      restoredRules = evoMod.listRules().length;
    }

    const humanMod = this.controller.getModule<HumanSocialModule>('human_social');
    if (humanMod && Array.isArray(bundle.humanProfiles)) {
      for (const hp of bundle.humanProfiles) {
        if (hp && typeof hp.userId === 'string') {
          humanMod.updateProfile(hp.userId, {
            preferredStyle: hp.preferredStyle,
            preferredDirectness: hp.preferredDirectness,
            preferredHumor: hp.preferredHumor,
            communicationNotes: hp.communicationNotes,
            privacy: hp.privacy,
          });
        }
      }
    }

    const cyberMod = this.controller.getModule<CyberModule>('cyber');
    let restoredCyberIocs = 0;
    let restoredCyberScopes = 0;
    if (cyberMod) {
      if (Array.isArray(bundle.cyberIocs)) {
        const existingIocKeys = new Set(
          cyberMod.listIocs().map((i) => `${i.kind}:${i.value.toLowerCase()}`)
        );
        for (const ioc of bundle.cyberIocs) {
          if (!ioc || typeof ioc.value !== 'string' || !ioc.kind) continue;
          const key = `${ioc.kind}:${ioc.value.trim().toLowerCase()}`;
          if (existingIocKeys.has(key)) continue;
          cyberMod.registerIoc({
            kind: ioc.kind,
            value: ioc.value,
            threatActor: ioc.threatActor,
            mitreTechniques: ioc.mitreTechniques,
            severity: ioc.severity,
            confidence: ioc.confidence,
            tlp: ioc.tlp,
            source: ioc.source ?? 'backup_restore',
            verified: ioc.verified,
          });
          existingIocKeys.add(key);
          restoredCyberIocs += 1;
        }
      }
      if (Array.isArray(bundle.cyberScopes)) {
        const existingScopes = new Set(
          cyberMod.listScopes().map((s) => s.target.trim().toLowerCase())
        );
        for (const scope of bundle.cyberScopes) {
          if (!scope || typeof scope.target !== 'string' || !scope.target.trim()) continue;
          const targetKey = scope.target.trim().toLowerCase();
          if (existingScopes.has(targetKey)) continue;
          cyberMod.registerAuthorizedScope({
            target: scope.target,
            environment: scope.environment,
            sector: scope.sector,
            authorizedBy: scope.authorizedBy || 'backup-restore',
            allowIntrusive: scope.allowIntrusive,
            ticketRef: scope.ticketRef || 'RESTORE-BUNDLE',
            notes: scope.notes,
            expiresAt: scope.expiresAt,
          });
          existingScopes.add(targetKey);
          restoredCyberScopes += 1;
        }
      }
    }

    const recoveryMod = this.controller.getModule<PhoenixRecoveryModule>('phoenix_recovery');
    let restoredRecoveryAccounts = 0;
    if (recoveryMod && Array.isArray(bundle.recoveryAccounts)) {
      restoredRecoveryAccounts = recoveryMod.restoreAccountSnapshots(bundle.recoveryAccounts);
    }

    this.controller.logAudit({
      event: 'system:backup_restored',
      actor: 'host',
      role: 'admin',
      detail: `Restored ${restoredMemories} memory record(s), ${restoredCyberIocs} cyber IOC(s), ${restoredCyberScopes} authorized scope(s), and ${restoredRecoveryAccounts} recovery account(s) from backup bundle.`,
      severity: 'warning',
    });

    return {
      restoredMemories,
      restoredRules,
      restoredCyberIocs,
      restoredCyberScopes,
      restoredRecoveryAccounts,
    };
  }
}
