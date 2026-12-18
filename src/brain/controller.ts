import { randomUUID } from 'node:crypto';
import { CapabilityRegistry } from './capabilities.ts';
import { ModelRouter } from './llm/modelRouter.ts';
import {
  ApprovalManager,
  AuditLogger,
  resolveEffectivePermissions,
  ROLE_PERMISSIONS,
  sanitizeUntrustedContent,
} from './security.ts';
import { TelemetryMonitor } from './telemetry.ts';
import { VerificationEngine } from './verification.ts';
import type {
  ActionToolDefinition,
  ApprovalRequest,
  AuditLogEntry,
  BenchmarkReport,
  BrainEvent,
  BrainEventListener,
  BrainModel,
  BrainResult,
  BrainRuntime,
  BrainSubmodule,
  BrainTask,
  CapabilityAudit,
  CapabilityAvailability,
  CapabilityDescriptor,
  CapabilityDomain,
  CircuitBreakerSnapshot,
  CritiqueRecord,
  DecisionRecord,
  EngineCollaborationReport,
  EngineDisagreement,
  EvolutionSnapshot,
  ForecastRecord,
  LLMProvider,
  MetaIntelligenceReport,
  ModelCollaborationComparison,
  ModelPerformanceMetric,
  OracleCalibrationStats,
  RefinementCycleSnapshot,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleMetadata,
  SubmoduleResult,
  TelemetryRunSummary,
  TelemetrySnapshot,
  ThinkingMode,
  UserRole,
  WorkflowStepResult,
} from './types.ts';
import type { ActionModule } from './modules/action.ts';
import type { DecisionModule } from './modules/decision.ts';
import type { EvolutionModule } from './modules/evolution.ts';
import type { MemoryModule } from './modules/memory.ts';
import type { PredictionModule } from './modules/prediction.ts';
import type { VerificationModule } from './modules/verificationModule.ts';

export const PIPELINE_ORDER: readonly SubmoduleKind[] = [
  'security',
  'multimodal',
  'intelligence',
  'memory',
  'human_social',
  'research',
  'cyber',
  'phoenix_recovery',
  'reasoning',
  'prediction',
  'decision',
  'action',
  'verification',
  'evolution',
  'learning',
];

const CRITICAL_MODULES = new Set<SubmoduleKind>([
  'security',
  'intelligence',
  'reasoning',
  'verification',
]);

interface InternalCircuitBreaker {
  state: 'closed' | 'open' | 'half_open';
  consecutiveFailures: number;
  totalTrips: number;
  openedUntilMs?: number;
  lastError?: string;
}

/**
 * Default non-privileged permission scopes granted for the developer role when
 * explicit scopes are not passed by the caller.
 */
export const DEFAULT_PERMISSIONS = ROLE_PERMISSIONS.developer;

export interface BrainControllerConfig {
  llm: LLMProvider;
  defaultModel?: BrainModel;
  defaultThinkingMode?: ThinkingMode;
  submodules?: BrainSubmodule[];
  capabilityRegistry?: CapabilityRegistry;
  telemetry?: TelemetryMonitor;
  verification?: VerificationEngine;
  approvals?: ApprovalManager;
  auditLogger?: AuditLogger;
  stageTimeoutMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
}

/**
 * Advanced Central Brain Controller for GENESIS BRAIN.
 * Connects all 15 cognitive engines with dynamic ModelRouter fallback,
 * DAG parallel phase orchestration, non-critical circuit breakers, bounded timeouts,
 * independent VerificationEngine auditing, RBAC & Approval governance,
 * CapabilityRegistry boundary checks, and real Telemetry monitoring.
 */
export class BrainController implements BrainRuntime {
  readonly llm: LLMProvider;
  readonly router: ModelRouter;
  readonly capabilities: CapabilityRegistry;
  readonly telemetry: TelemetryMonitor;
  readonly verification: VerificationEngine;
  readonly approvals: ApprovalManager;
  readonly auditLogger: AuditLogger;

  defaultModel: BrainModel;
  defaultThinkingMode: ThinkingMode;

  private readonly stageTimeoutMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerCooldownMs: number;
  private readonly modules = new Map<SubmoduleKind, BrainSubmodule>();
  private readonly circuitBreakers = new Map<SubmoduleKind, InternalCircuitBreaker>();
  private readonly listeners = new Set<BrainEventListener>();

  constructor(config: BrainControllerConfig) {
    this.telemetry = config.telemetry ?? new TelemetryMonitor();
    this.router =
      config.llm instanceof ModelRouter
        ? config.llm
        : new ModelRouter({ primary: config.llm, telemetry: this.telemetry });
    this.llm = this.router;
    this.capabilities = config.capabilityRegistry ?? new CapabilityRegistry();
    this.verification = config.verification ?? new VerificationEngine();
    this.approvals = config.approvals ?? new ApprovalManager();
    this.auditLogger = config.auditLogger ?? new AuditLogger();
    this.defaultModel = config.defaultModel ?? 'gemini-4-hydrogen';
    this.defaultThinkingMode = config.defaultThinkingMode ?? 'xhigh';
    this.stageTimeoutMs = Math.max(50, config.stageTimeoutMs ?? 45_000);
    this.circuitBreakerThreshold = Math.max(1, config.circuitBreakerThreshold ?? 3);
    this.circuitBreakerCooldownMs = Math.max(50, config.circuitBreakerCooldownMs ?? 30_000);

    if (config.submodules) {
      for (const mod of config.submodules) {
        this.register(mod);
      }
    }
  }

  /** Register or replace a pluggable submodule at runtime. */
  register(submodule: BrainSubmodule): this {
    this.modules.set(submodule.kind, submodule);
    if (submodule.kind === 'action') {
      const actionMod = submodule as unknown as ActionModule;
      for (const tool of actionMod.listTools()) {
        this.capabilities.registerToolCapability({
          ...tool,
          execute: async () => ({}),
        });
      }
    }
    if (submodule.init) {
      void submodule.init(this);
    }
    return this;
  }

  unregister(kind: SubmoduleKind): boolean {
    return this.modules.delete(kind);
  }

  setModuleEnabled(kind: SubmoduleKind, enabled: boolean): boolean {
    const mod = this.modules.get(kind);
    if (!mod) return false;
    mod.enabled = enabled;
    return true;
  }

  getModule<T extends BrainSubmodule = BrainSubmodule>(kind: SubmoduleKind): T | undefined {
    return this.modules.get(kind) as T | undefined;
  }

  registerActionTool(tool: ActionToolDefinition): this {
    const actionMod = this.getModule<ActionModule>('action');
    if (!actionMod) {
      throw new Error('Cannot register action tool: no "action" submodule is registered.');
    }
    actionMod.registerTool(tool);
    this.capabilities.registerToolCapability(tool);
    return this;
  }

  registerCapability(descriptor: CapabilityDescriptor): this {
    this.capabilities.registerCapability(descriptor);
    return this;
  }

  registerCapabilityPack(packName: string, descriptors: CapabilityDescriptor[]): this {
    this.capabilities.registerPack(packName, descriptors);
    return this;
  }

  discoverCapabilities(query: string, domain?: CapabilityDomain): CapabilityDescriptor[] {
    return this.capabilities.discover(query, domain);
  }

  listAllCapabilities(): CapabilityDescriptor[] {
    return this.capabilities.listAll();
  }

  checkToolAccess(toolName: string, permissionsGranted?: string[]): CapabilityAvailability {
    const actionMod = this.getModule<ActionModule>('action');
    const registeredNames = new Set(actionMod ? actionMod.listTools().map((t) => t.name) : []);
    const permSet = new Set(permissionsGranted ?? DEFAULT_PERMISSIONS);
    return this.capabilities.checkAvailability(toolName, permSet, registeredNames);
  }

  sanitizeUntrusted(text: string, source: string): { sanitized: string; warnings: string[] } {
    return sanitizeUntrustedContent(text, source);
  }

  logAudit(entry: Omit<AuditLogEntry, 'id' | 'timestamp'>): AuditLogEntry {
    return this.auditLogger.log(entry);
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    return this.auditLogger.list(limit);
  }

  requestActionApproval(input: {
    taskId: string;
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
    requestedBy: string;
  }): ApprovalRequest {
    const req = this.approvals.createRequest(input);
    this.logAudit({
      event: 'tool:approval_requested',
      actor: input.requestedBy,
      role: 'operator',
      taskId: input.taskId,
      detail: `Approval ${req.id} created for consequential tool "${input.toolName}".`,
      severity: 'warning',
    });
    return req;
  }

  isActionApproved(
    approvalIds: string[] | undefined,
    toolName: string,
    args: Record<string, unknown>
  ): boolean {
    return this.approvals.isApproved(approvalIds, toolName, args);
  }

  listApprovals(status?: ApprovalRequest['status']): ApprovalRequest[] {
    return this.approvals.list(status);
  }

  async resolveApproval(
    id: string,
    decision: 'approve' | 'reject',
    resolvedBy = 'admin',
    role: UserRole = 'admin'
  ): Promise<{ request: ApprovalRequest; execution?: Record<string, unknown> } | null> {
    const perms = resolveEffectivePermissions(role);
    if (!perms.has('*') && !perms.has('approval:grant')) {
      throw new Error(`Role "${role}" lacks "approval:grant" permission to resolve approvals.`);
    }
    const resolved = this.approvals.resolve(id, decision, resolvedBy);
    if (!resolved) return null;

    this.logAudit({
      event: 'tool:approval_resolved',
      actor: resolvedBy,
      role,
      taskId: resolved.taskId,
      detail: `Approval ${resolved.id} (${resolved.toolName}) marked ${resolved.status}.`,
      severity: decision === 'approve' ? 'info' : 'warning',
    });

    if (decision === 'approve') {
      const actionMod = this.getModule<ActionModule>('action');
      const tool = actionMod?.getTool(resolved.toolName);
      if (tool) {
        const output = await tool.execute(resolved.args, {
          id: resolved.taskId,
          intent: `Execute approved action ${resolved.toolName}`,
        });
        return { request: resolved, execution: output };
      }
    }

    return { request: resolved };
  }

  resolveForecastOutcome(forecastId: string, actualOccurred: boolean): ForecastRecord | null {
    const predMod = this.getModule<PredictionModule>('prediction');
    if (!predMod) return null;
    return predMod.resolveOutcome(forecastId, actualOccurred);
  }

  getOracleCalibration(): OracleCalibrationStats {
    const predMod = this.getModule<PredictionModule>('prediction');
    return (
      predMod?.getCalibrationStats() ?? {
        totalForecasts: 0,
        resolvedCount: 0,
        meanBrierScore: null,
        meanLogLoss: null,
        expectedCalibrationError: null,
        calibrationBias: 'insufficient_data',
        calibrationStatus: 'uncalibrated_no_outcomes',
        bins: [],
        accuracyTrend: {
          observations: 0,
          trajectory: 'insufficient_data',
          momentum: 'steady',
          slopePerForecast: 0,
          rSquared: 0,
          rollingWindowSize: 3,
          latestAccuracy: null,
          latestRollingAccuracy: null,
          cumulativeAccuracy: null,
          projectedNextAccuracy: null,
          projectedInterval95: null,
          anomalyCount: 0,
          points: [],
        },
      }
    );
  }

  listForecasts(limit = 50): ForecastRecord[] {
    const predMod = this.getModule<PredictionModule>('prediction');
    return predMod ? predMod.listForecasts(limit) : [];
  }

  runBenchmarks(): BenchmarkReport {
    const evoMod = this.getModule<EvolutionModule>('evolution');
    if (!evoMod) {
      throw new Error('Evolution submodule required to run benchmarks.');
    }
    return evoMod.runBenchmarks(this);
  }

  createEvolutionSnapshot(note?: string): EvolutionSnapshot {
    const evoMod = this.getModule<EvolutionModule>('evolution');
    if (!evoMod) {
      throw new Error('Evolution submodule not registered.');
    }
    return evoMod.createSnapshot(note);
  }

  rollbackEvolution(snapshotId: string, role: UserRole = 'admin'): EvolutionSnapshot | null {
    const evoMod = this.getModule<EvolutionModule>('evolution');
    if (!evoMod) return null;
    const perms = resolveEffectivePermissions(role);
    return evoMod.rollbackToSnapshot(snapshotId, perms);
  }

  getCircuitBreakerSnapshots(): Partial<Record<SubmoduleKind, CircuitBreakerSnapshot>> {
    const now = Date.now();
    const snapshots: Partial<Record<SubmoduleKind, CircuitBreakerSnapshot>> = {};
    for (const kind of PIPELINE_ORDER) {
      const cb = this.circuitBreakers.get(kind);
      if (!cb) continue;
      let effectiveState = cb.state;
      if (effectiveState === 'open' && cb.openedUntilMs !== undefined && now >= cb.openedUntilMs) {
        effectiveState = 'half_open';
      }
      snapshots[kind] = {
        state: effectiveState,
        consecutiveFailures: cb.consecutiveFailures,
        openedUntil: cb.openedUntilMs ? new Date(cb.openedUntilMs).toISOString() : undefined,
      };
    }
    return snapshots;
  }

  getTelemetry(): TelemetrySnapshot {
    return this.telemetry.getSnapshot(this.getCircuitBreakerSnapshots());
  }

  getModelPerformanceStats(): ModelPerformanceMetric[] {
    return this.router.getModelPerformanceStats();
  }

  listDecisions(limit = 30): DecisionRecord[] {
    const decMod = this.getModule<DecisionModule>('decision');
    return decMod ? decMod.listDecisions(limit) : [];
  }

  evaluateDecisionOutcome(
    decisionId: string,
    actualOutcomeScore: number,
    notes?: string
  ): DecisionRecord | null {
    const decMod = this.getModule<DecisionModule>('decision');
    return decMod ? decMod.evaluateDecisionOutcome(decisionId, actualOutcomeScore, notes) : null;
  }

  on(listener: BrainEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: BrainEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  }

  async listModules(): Promise<SubmoduleMetadata[]> {
    const ordered: SubmoduleMetadata[] = [];
    for (const kind of PIPELINE_ORDER) {
      const mod = this.modules.get(kind);
      if (!mod) continue;
      const state = mod.getState ? await mod.getState() : {};
      ordered.push({
        kind: mod.kind,
        name: mod.name,
        description: mod.description,
        version: mod.version,
        enabled: mod.enabled,
        state,
      });
    }
    return ordered;
  }

  async resetAll(): Promise<void> {
    for (const mod of this.modules.values()) {
      if (mod.reset) {
        await mod.reset();
      }
    }
    this.approvals.clear();
    this.circuitBreakers.clear();
    this.telemetry.reset();
  }

  private recordStageSuccess(kind: SubmoduleKind): void {
    const cb = this.circuitBreakers.get(kind);
    if (!cb) return;
    cb.state = 'closed';
    cb.consecutiveFailures = 0;
    cb.openedUntilMs = undefined;
  }

  private recordStageFailure(kind: SubmoduleKind, errorMessage: string): void {
    if (CRITICAL_MODULES.has(kind)) return;
    const prev = this.circuitBreakers.get(kind) ?? {
      state: 'closed' as const,
      consecutiveFailures: 0,
      totalTrips: 0,
    };
    prev.consecutiveFailures += 1;
    prev.lastError = errorMessage;

    if (prev.state === 'half_open' || prev.consecutiveFailures >= this.circuitBreakerThreshold) {
      const alreadyOpen = prev.state === 'open';
      prev.state = 'open';
      prev.openedUntilMs = Date.now() + this.circuitBreakerCooldownMs;
      if (!alreadyOpen) {
        prev.totalTrips += 1;
        this.logAudit({
          event: 'module:circuit_open',
          actor: 'brain-controller',
          role: 'admin',
          detail: `Circuit breaker opened for non-critical submodule "${kind}" after ${prev.consecutiveFailures} failure(s): ${errorMessage}`,
          severity: 'warning',
        });
      }
    }
    this.circuitBreakers.set(kind, prev);
  }

  private async runStage(
    kind: SubmoduleKind,
    context: SubmoduleContext,
    requestedTargets: Set<SubmoduleKind> | null,
    trace: SubmoduleResult[],
    onErrorFlag: () => void
  ): Promise<void> {
    const mod = this.modules.get(kind);
    if (!mod) return;

    if (!mod.enabled || (requestedTargets && !requestedTargets.has(kind))) {
      const skippedResult: SubmoduleResult = {
        module: kind,
        cycle: context.cycle,
        status: 'skipped',
        summary: !mod.enabled
          ? `${mod.name} submodule is disabled.`
          : `${mod.name} submodule excluded by targetModules filter.`,
        data: {},
        durationMs: 0,
      };
      this.telemetry.recordModuleExecution(kind, 0, false, 'skipped');
      trace.push(skippedResult);
      this.emit({
        type: 'module:complete',
        taskId: context.task.id,
        module: kind,
        cycle: context.cycle,
        result: skippedResult,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (!CRITICAL_MODULES.has(kind)) {
      const cb = this.circuitBreakers.get(kind);
      if (cb && cb.state === 'open') {
        const now = Date.now();
        if (cb.openedUntilMs !== undefined && now < cb.openedUntilMs) {
          const circuitResult: SubmoduleResult = {
            module: kind,
            cycle: context.cycle,
            status: 'skipped',
            summary: `${mod.name} circuit breaker is OPEN until ${new Date(
              cb.openedUntilMs
            ).toISOString()} (${cb.lastError ?? 'repeated failures'}).`,
            data: { circuitOpen: true, openedUntil: new Date(cb.openedUntilMs).toISOString() },
            durationMs: 0,
          };
          this.telemetry.recordModuleExecution(kind, 0, false, 'circuit_open');
          trace.push(circuitResult);
          this.emit({
            type: 'module:complete',
            taskId: context.task.id,
            module: kind,
            cycle: context.cycle,
            result: circuitResult,
            timestamp: new Date().toISOString(),
          });
          return;
        }
        cb.state = 'half_open';
      }
    }

    this.emit({
      type: 'module:start',
      taskId: context.task.id,
      module: kind,
      cycle: context.cycle,
      timestamp: new Date().toISOString(),
    });

    const stageStart = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        mod.execute(context),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(`${mod.name} timed out after ${this.stageTimeoutMs}ms.`));
          }, this.stageTimeoutMs);
          if (typeof (timeoutHandle as unknown as { unref?: () => void }).unref === 'function') {
            (timeoutHandle as unknown as { unref: () => void }).unref();
          }
        }),
      ]);
      const elapsed = Date.now() - stageStart;
      const isErr = result.status === 'error';
      if (isErr) {
        onErrorFlag();
        this.recordStageFailure(kind, result.error ?? result.summary);
        this.telemetry.recordModuleExecution(kind, elapsed, true, 'error');
      } else {
        this.recordStageSuccess(kind);
        this.telemetry.recordModuleExecution(kind, elapsed, false, result.status);
      }
      trace.push(result);
      this.emit({
        type: 'module:complete',
        taskId: context.task.id,
        module: kind,
        cycle: context.cycle,
        result,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      onErrorFlag();
      const elapsed = Date.now() - stageStart;
      const message = err instanceof Error ? err.message : String(err);
      this.recordStageFailure(kind, message);
      this.telemetry.recordModuleExecution(kind, elapsed, true, 'error');
      const errorResult: SubmoduleResult = {
        module: kind,
        cycle: context.cycle,
        status: 'error',
        summary: `${mod.name} failed: ${message}`,
        data: {},
        durationMs: elapsed,
        error: message,
      };
      trace.push(errorResult);
      this.emit({
        type: 'module:complete',
        taskId: context.task.id,
        module: kind,
        cycle: context.cycle,
        result: errorResult,
        timestamp: new Date().toISOString(),
      });

      if (kind === 'intelligence' || kind === 'reasoning') {
        this.emit({
          type: 'task:error',
          taskId: context.task.id,
          error: message,
          timestamp: new Date().toISOString(),
        });
        throw err;
      }
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private detectFourEngineDisagreements(context: SubmoduleContext): EngineDisagreement[] {
    const disagreements: EngineDisagreement[] = [];

    // 1. Reasoning vs Prediction (Oracle) confidence vs risk divergence
    if (context.reasoning && context.prediction) {
      const highReasoningConf = context.reasoning.confidence >= 0.84;
      const highExposure = (context.prediction.monteCarlo?.meanRiskExposure ?? 0) >= 0.55;
      const severeRisk = context.prediction.scenarios.some(
        (s) => s.impact === 'high' && s.probability >= 0.45
      );
      if (highReasoningConf && (highExposure || severeRisk)) {
        disagreements.push({
          id: 'dis_reasoning_vs_oracle_risk',
          engines: ['reasoning', 'prediction'],
          severity: 'major',
          topic: 'High reasoning confidence conflicts with elevated Oracle risk exposure',
          positions: [
            `Reasoning confidence ${Math.round(context.reasoning.confidence * 100)}%`,
            `Oracle exposure ${context.prediction.monteCarlo?.meanRiskExposure ?? 'elevated'} with high-impact risk`,
          ],
          missingEvidenceToResolve: [
            ...(context.reasoning.unknowns.slice(0, 2)),
            ...(context.prediction.uncertainties?.slice(0, 2) ?? []),
          ],
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
      if (context.prediction.driftReport?.recalibrationRecommended && highReasoningConf) {
        disagreements.push({
          id: 'dis_reasoning_vs_oracle_drift',
          engines: ['reasoning', 'prediction'],
          severity: 'moderate',
          topic: 'Forecast accuracy drift signals require probabilistic caution',
          positions: [
            `Reasoning asserts high confidence (${Math.round(context.reasoning.confidence * 100)}%)`,
            `Oracle drift monitor detected Brier shift (${context.prediction.driftReport.note})`,
          ],
          missingEvidenceToResolve: ['Recent resolved ground-truth outcomes for recalibration'],
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
    }

    // 2. Intelligence vs Decision (ambiguity / knowledge gaps vs irreversible or tight decision)
    if (context.intelligence && context.decision) {
      const ambig = context.intelligence.ambiguityScore ?? 0;
      const gaps = context.intelligence.knowledgeGaps?.length ?? 0;
      const topOpt = context.decision.rankedOptions[0];
      if ((ambig >= 0.4 || gaps >= 2) && topOpt?.reversibility === 'irreversible') {
        disagreements.push({
          id: 'dis_intelligence_vs_decision_reversibility',
          engines: ['intelligence', 'decision'],
          severity: 'major',
          topic: 'High task ambiguity conflicts with irreversible top-ranked action',
          positions: [
            `Intelligence flagged ambiguity=${Math.round(ambig * 100)}% and ${gaps} knowledge gap(s)`,
            `Decision top option "${topOpt.label}" is irreversible`,
          ],
          missingEvidenceToResolve: [
            ...(context.intelligence.informationRequests ?? []),
            ...(context.intelligence.knowledgeGaps ?? []),
          ].slice(0, 4),
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
    }

    // 3. Reasoning vs Decision (unresolved unknowns / math failures vs narrow margin)
    if (context.reasoning && context.decision) {
      const mathFailed = (context.reasoning.mathChecks ?? []).some((m) => !m.passed);
      const contradictions = context.reasoning.contradictionsDetected ?? [];
      if (mathFailed || contradictions.length > 0) {
        disagreements.push({
          id: 'dis_reasoning_integrity_vs_decision',
          engines: ['reasoning', 'decision'],
          severity: 'major',
          topic: 'Reasoning mathematical/constraint anomaly undermines decision certainty',
          positions: [
            `Reasoning flagged ${contradictions.length} contradiction(s) and mathCheck=${!mathFailed}`,
            `Decision selected "${context.decision.recommendedOptionLabel}" (margin ${context.decision.scoreMarginOverRunnerUp})`,
          ],
          missingEvidenceToResolve: ['Verified quantitative constraints and consistent premise definitions'],
          resolutionStatus: 'unresolved_uncertainty',
        });
      } else if (
        context.decision.scoreMarginOverRunnerUp < 0.06 &&
        context.reasoning.unknowns.length >= 2
      ) {
        disagreements.push({
          id: 'dis_reasoning_unknowns_vs_decision_margin',
          engines: ['reasoning', 'decision'],
          severity: 'minor',
          topic: 'Narrow decision margin under open epistemic unknowns',
          positions: [
            `Reasoning reports ${context.reasoning.unknowns.length} unresolved unknown(s)`,
            `Decision lead margin is narrow (+${context.decision.scoreMarginOverRunnerUp.toFixed(3)})`,
          ],
          missingEvidenceToResolve: context.reasoning.unknowns.slice(0, 3),
          resolutionStatus: 'acknowledged_tradeoff',
        });
      }
    }

    // 4. Prediction vs Decision (infeasible top option or high EVPI)
    if (context.prediction && context.decision) {
      const topOpt = context.decision.rankedOptions[0];
      if (topOpt && topOpt.feasible === false) {
        disagreements.push({
          id: 'dis_prediction_vs_decision_infeasible',
          engines: ['prediction', 'decision'],
          severity: 'major',
          topic: 'No decision option satisfies all hard constraints',
          positions: [
            'Hard budget/safety constraints cannot all be met simultaneously',
            `Top option "${topOpt.label}" violates: ${(topOpt.violatedConstraints ?? []).join('; ')}`,
          ],
          missingEvidenceToResolve: ['Relaxed constraint bounds or an alternative option design'],
          resolutionStatus: 'unresolved_uncertainty',
        });
      } else if ((context.decision.evpi ?? 0) >= 0.08) {
        disagreements.push({
          id: 'dis_oracle_vs_decision_evpi',
          engines: ['prediction', 'decision'],
          severity: 'moderate',
          topic: 'High Expected Value of Perfect Information suggests gathering data before committing',
          positions: [
            `Oracle uncertainty span drives EVPI=${context.decision.evpi}`,
            `Decision currently ranks "${context.decision.recommendedOptionLabel}" #1`,
          ],
          missingEvidenceToResolve: context.prediction.uncertainties?.slice(0, 3) ?? [
            'Resolving measurement before irreversible execution',
          ],
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
    }

    // 5. Human Behavior & Social Intelligence vs Decision (social engineering or irreversible high-sensitivity mismatch)
    if (context.humanSocial && context.decision) {
      const topOpt = context.decision.rankedOptions[0];
      if (
        context.humanSocial.socialEngineeringRiskSignals.length > 0 &&
        topOpt?.reversibility === 'irreversible'
      ) {
        disagreements.push({
          id: 'dis_human_social_se_pretext_vs_irreversible',
          engines: ['human_social', 'decision'],
          severity: 'major',
          topic: 'Potential social-engineering coercion conflicts with irreversible top decision option',
          positions: [
            `Human Social detected pretext risk: ${context.humanSocial.socialEngineeringRiskSignals[0]}`,
            `Decision top option "${topOpt.label}" is irreversible`,
          ],
          missingEvidenceToResolve: [
            'Out-of-band human identity & request verification before committing irreversible change',
          ],
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
    }

    // 6. Phoenix Recovery vs Decision (compromised account containment or zero automated channels)
    if (context.phoenixRecovery && context.decision) {
      const topOpt = context.decision.rankedOptions[0];
      if (
        context.phoenixRecovery.scenarioDetected === 'stolen_or_compromised' &&
        topOpt?.reversibility === 'irreversible'
      ) {
        disagreements.push({
          id: 'dis_phoenix_compromised_vs_irreversible',
          engines: ['phoenix_recovery', 'decision'],
          severity: 'major',
          topic: 'Compromised account containment requires securing primary email and revoking sessions before irreversible changes',
          positions: [
            `Phoenix Recovery flagged compromised scenario on ${context.phoenixRecovery.providerProfile.providerName}`,
            `Decision top option "${topOpt.label}" is irreversible`,
          ],
          missingEvidenceToResolve: [
            'Confirmation that primary email and active sessions are secured through official provider controls',
          ],
          resolutionStatus: 'unresolved_uncertainty',
        });
      }
    }

    return disagreements;
  }

  private buildCollaborationReport(
    context: SubmoduleContext,
    priorDisagreements: EngineDisagreement[]
  ): EngineCollaborationReport {
    const currentDisagreements = this.detectFourEngineDisagreements(context);
    const currentIds = new Set(currentDisagreements.map((d) => d.id));

    const resolvedFromEarlier = priorDisagreements
      .filter((d) => !currentIds.has(d.id))
      .map((d) => ({
        ...d,
        resolutionStatus: 'resolved_by_refinement' as const,
      }));

    const allDisagreements = [...currentDisagreements, ...resolvedFromEarlier];
    const unresolved = currentDisagreements.filter(
      (d) => d.resolutionStatus === 'unresolved_uncertainty'
    );
    const consensusReached = unresolved.length === 0;

    const unresolvedUncertainties = Array.from(
      new Set([
        ...unresolved.map((u) => u.topic),
        ...(context.reasoning?.unknowns ?? []).slice(0, 3),
        ...(context.prediction?.uncertainties ?? []).slice(0, 3),
      ])
    ).slice(0, 8);

    const investigationRequests = Array.from(
      new Set([
        ...(context.intelligence?.informationRequests ?? []),
        ...(context.intelligence?.knowledgeGaps ?? []),
        ...currentDisagreements.flatMap((d) => d.missingEvidenceToResolve),
      ])
    ).slice(0, 8);

    const participatingEngines: SubmoduleKind[] = (
      ['intelligence', 'human_social', 'reasoning', 'prediction', 'decision'] as SubmoduleKind[]
    ).filter((k) => Boolean(this.modules.get(k)?.enabled));

    const synthesisNote = consensusReached
      ? currentDisagreements.length > 0
        ? `Four-engine collaboration aligned on "${
            context.decision?.recommendedOptionLabel ?? 'primary synthesis'
          }" with ${currentDisagreements.length} acknowledged minor tradeoff(s).`
        : `Four-engine collaboration reached full agreement across ${participatingEngines.join(', ')}.`
      : `Unresolved inter-engine disagreement preserved honestly (${unresolved.length} open item(s)); additional evidence recommended before irreversible action.`;

    return {
      participatingEngines,
      disagreements: allDisagreements,
      consensusReached,
      unresolvedUncertainties,
      investigationRequests,
      synthesisNote,
    };
  }

  private buildMetaIntelligenceReport(
    context: SubmoduleContext,
    maxCycles: number,
    refinementTrajectory: RefinementCycleSnapshot[],
    domainReroutedFrom?: BrainModel
  ): MetaIntelligenceReport {
    const evolutionMod = this.getModule<EvolutionModule>('evolution');
    const benchmarkScoreUsed = evolutionMod?.getLastBenchmark()?.score ?? null;
    const calibrationStatusUsed = this.getOracleCalibration().calibrationStatus;
    const verificationScore = context.verificationReport?.overallScore ?? 0.8;
    const unresolvedMajor = (context.collaboration?.disagreements ?? []).filter(
      (d) => d.resolutionStatus === 'unresolved_uncertainty' && d.severity === 'major'
    ).length;

    const firstConfidence = refinementTrajectory[0]?.confidence;
    const lastConfidence = refinementTrajectory[refinementTrajectory.length - 1]?.confidence;
    const convergenceDelta =
      typeof firstConfidence === 'number' && typeof lastConfidence === 'number'
        ? Number((lastConfidence - firstConfidence).toFixed(3))
        : 0;

    const qualityScore = Number(
      Math.max(
        0.1,
        Math.min(
          1,
          verificationScore * 0.65 +
            (context.reasoning?.confidence ?? 0.75) * 0.35 -
            unresolvedMajor * 0.08
        )
      ).toFixed(3)
    );

    return {
      selectedStrategy:
        context.intelligence?.selectedStrategy ?? 'first_principles_decomposition',
      allocatedModel: context.model,
      domainReroutedFrom,
      allocatedMode: context.thinkingMode,
      refinementBudget: maxCycles,
      reasoningMethodsSelected: context.reasoning?.reasoningModesUsed ?? ['deductive'],
      knowledgeGapsIdentified: context.intelligence?.knowledgeGaps ?? [],
      informationRequests: context.collaboration?.investigationRequests ?? [],
      benchmarkScoreUsed,
      calibrationStatusUsed,
      weakConclusionReconsidered: context.critiques.length > 0,
      convergenceDelta,
      refinementTrajectory,
      qualityScore,
    };
  }

  private evaluateRefinementNeed(
    context: SubmoduleContext,
    minConfidence: number
  ): CritiqueRecord | null {
    const failedMath = (context.reasoning?.mathChecks ?? []).filter((m) => !m.passed);
    const failedConstraints = (context.reasoning?.constraintChecks ?? []).filter((c) => !c.satisfied);
    const contradictions = context.reasoning?.contradictionsDetected ?? [];
    if (failedMath.length > 0 || failedConstraints.length > 0 || contradictions.length > 0) {
      return {
        cycle: context.cycle,
        trigger: 'math_or_constraint_failure',
        reason: [
          failedMath.length > 0 ? `${failedMath.length} math check(s) failed` : '',
          failedConstraints.length > 0 ? `${failedConstraints.length} constraint(s) violated` : '',
          contradictions.length > 0 ? `Contradiction: ${contradictions[0]}` : '',
        ]
          .filter(Boolean)
          .join('; '),
        timestamp: new Date().toISOString(),
      };
    }

    if (context.reasoning && context.reasoning.confidence < minConfidence) {
      return {
        cycle: context.cycle,
        trigger: 'low_confidence',
        reason: `Reasoning confidence (${Math.round(
          context.reasoning.confidence * 100
        )}%) fell below target threshold (${Math.round(
          minConfidence * 100
        )}%). Address counter-hypothesis: ${context.reasoning.counterHypothesis}`,
        timestamp: new Date().toISOString(),
      };
    }

    const failedActions = context.actions.filter((a) => a.status === 'failed');
    if (failedActions.length > 0) {
      return {
        cycle: context.cycle,
        trigger: 'action_failure',
        reason: `Action tool execution failed: ${failedActions
          .map((a) => `${a.toolName} (${a.error ?? 'unknown error'})`)
          .join('; ')}. Correct arguments or choose an alternative action.`,
        timestamp: new Date().toISOString(),
      };
    }

    const severeHighRisk = context.prediction?.scenarios.find(
      (s) => s.impact === 'high' && s.probability >= 0.45
    );
    if (severeHighRisk) {
      return {
        cycle: context.cycle,
        trigger: 'high_risk_forecast',
        reason: `Forecast detected high-impact scenario (${Math.round(
          severeHighRisk.probability * 100
        )}% prob): "${severeHighRisk.outcome}". Incorporate mitigation: ${severeHighRisk.mitigation}`,
        timestamp: new Date().toISOString(),
      };
    }

    const disagreements = this.detectFourEngineDisagreements(context).filter(
      (d) => d.severity === 'major' || d.severity === 'moderate'
    );
    if (disagreements.length > 0) {
      return {
        cycle: context.cycle,
        trigger: 'engine_disagreement',
        reason: `Inter-engine disagreement (${disagreements[0].engines.join(' vs ')}): ${disagreements[0].topic}. Resolve or document missing evidence explicitly.`,
        timestamp: new Date().toISOString(),
      };
    }

    if (
      context.humanSocial &&
      context.humanSocial.socialEngineeringRiskSignals.length > 0 &&
      context.decision?.rankedOptions[0]?.reversibility === 'irreversible'
    ) {
      return {
        cycle: context.cycle,
        trigger: 'human_social_boundary',
        reason: `Social-engineering boundary triggered (${context.humanSocial.socialEngineeringRiskSignals[0]}). Switch to a reversible/out-of-band verified alternative.`,
        timestamp: new Date().toISOString(),
      };
    }

    return null;
  }

  private evaluateWorkflowAndAudit(context: SubmoduleContext): {
    workflowSteps: WorkflowStepResult[];
    audit: CapabilityAudit;
    pendingApprovals: ApprovalRequest[];
  } {
    const specs = context.intelligence?.synthesizedWorkflow ?? [];
    const actionMod = this.getModule<ActionModule>('action');
    const registeredToolNames = new Set(actionMod ? actionMod.listTools().map((t) => t.name) : []);
    const directExecutedSet = new Set<string>();
    const externalToolsRequired: CapabilityAudit['externalToolsRequired'] = [];
    const permissionsRequired: CapabilityAudit['permissionsRequired'] = [];
    const approvalsRequired: CapabilityAudit['approvalsRequired'] = [];
    const pendingApprovals: ApprovalRequest[] = [];

    const workflowSteps: WorkflowStepResult[] = specs.map((spec) => {
      const start = Date.now();

      const missingStepPerm = spec.requiredPermissions.find(
        (p) => !context.permissionsGranted.has('*') && !context.permissionsGranted.has(p)
      );
      if (missingStepPerm) {
        permissionsRequired.push({
          capability: spec.title,
          permission: missingStepPerm,
          reason: `Workflow step "${spec.title}" requires permission scope "${missingStepPerm}".`,
        });
        return {
          ...spec,
          status: 'blocked_permission',
          boundary: 'permission_required',
          error: `Permission "${missingStepPerm}" was not granted.`,
          durationMs: Date.now() - start,
        };
      }

      if (spec.toolName) {
        const matchedAction = context.actions.find((a) => a.toolName === spec.toolName);
        if (matchedAction) {
          if (matchedAction.status === 'executed') {
            directExecutedSet.add(spec.toolName);
            return {
              ...spec,
              status: 'executed',
              boundary: 'direct',
              data: matchedAction.output,
              durationMs: matchedAction.durationMs,
            };
          }
          if (matchedAction.status === 'awaiting_approval') {
            const req = matchedAction.approvalId
              ? this.approvals.getById(matchedAction.approvalId)
              : undefined;
            if (req) pendingApprovals.push(req);
            approvalsRequired.push({
              approvalId: matchedAction.approvalId ?? 'pending',
              toolName: spec.toolName,
              reason: matchedAction.error ?? 'Awaiting explicit approval.',
            });
            return {
              ...spec,
              status: 'awaiting_approval',
              boundary: 'permission_required',
              error: matchedAction.error,
              durationMs: matchedAction.durationMs,
            };
          }
          if (matchedAction.status === 'blocked_permission') {
            permissionsRequired.push({
              capability: spec.toolName,
              permission: matchedAction.requiredPermission ?? 'automation:execute',
              reason: matchedAction.error ?? 'Permission required.',
            });
            return {
              ...spec,
              status: 'blocked_permission',
              boundary: 'permission_required',
              error: matchedAction.error,
              durationMs: matchedAction.durationMs,
            };
          }
          if (matchedAction.status === 'unregistered_external_tool') {
            externalToolsRequired.push({
              name: spec.toolName,
              objective: spec.objective,
              reason: matchedAction.error ?? 'External tool not registered.',
            });
            return {
              ...spec,
              status: 'unregistered_external_tool',
              boundary: 'external_tool_required',
              error: matchedAction.error,
              durationMs: matchedAction.durationMs,
            };
          }
        }

        if (!registeredToolNames.has(spec.toolName)) {
          const reason = `External tool "${spec.toolName}" is required for "${spec.title}" but is not registered.`;
          externalToolsRequired.push({
            name: spec.toolName,
            objective: spec.objective,
            reason,
          });
          return {
            ...spec,
            status: 'unregistered_external_tool',
            boundary: 'external_tool_required',
            error: reason,
            durationMs: Date.now() - start,
          };
        }
      }

      if (spec.domain === 'external') {
        const reason = `Step "${spec.title}" requires external system access not attached to this brain instance.`;
        externalToolsRequired.push({
          name: spec.toolName ?? spec.id,
          objective: spec.objective,
          reason,
        });
        return {
          ...spec,
          status: 'unregistered_external_tool',
          boundary: 'external_tool_required',
          error: reason,
          durationMs: Date.now() - start,
        };
      }

      directExecutedSet.add(`${spec.domain}:${spec.title}`);
      return {
        ...spec,
        status: 'executed',
        boundary: 'direct',
        output: `Resolved directly via ${spec.domain} synthesis.`,
        durationMs: 0,
      };
    });

    for (const act of context.actions) {
      if (act.status === 'executed') {
        directExecutedSet.add(act.toolName);
      } else if (act.status === 'awaiting_approval') {
        if (!approvalsRequired.some((a) => a.approvalId === act.approvalId)) {
          approvalsRequired.push({
            approvalId: act.approvalId ?? 'pending',
            toolName: act.toolName,
            reason: act.error ?? 'Requires explicit approval.',
          });
        }
        const req = act.approvalId ? this.approvals.getById(act.approvalId) : undefined;
        if (req && !pendingApprovals.some((p) => p.id === req.id)) {
          pendingApprovals.push(req);
        }
      } else if (
        act.status === 'unregistered_external_tool' &&
        !externalToolsRequired.some((e) => e.name === act.toolName)
      ) {
        externalToolsRequired.push({
          name: act.toolName,
          objective: 'Proposed during reasoning',
          reason: act.error ?? `External tool "${act.toolName}" is not registered.`,
        });
      } else if (
        act.status === 'blocked_permission' &&
        !permissionsRequired.some((p) => p.capability === act.toolName)
      ) {
        permissionsRequired.push({
          capability: act.toolName,
          permission: act.requiredPermission ?? 'automation:execute',
          reason: act.error ?? 'Permission required.',
        });
      }
    }

    return {
      workflowSteps,
      audit: {
        directExecuted: Array.from(directExecutedSet),
        externalToolsRequired,
        permissionsRequired,
        approvalsRequired,
      },
      pendingApprovals,
    };
  }

  /**
   * Primary integration entrypoint for host applications.
   * Orchestrates all 6 GENESIS engines, model routing, verification, and audit logging.
   */
  async dispatch(taskInput: BrainTask): Promise<BrainResult> {
    const startedAt = Date.now();
    const taskId = taskInput.id?.trim() || `task_${randomUUID().slice(0, 8)}`;
    const role: UserRole = taskInput.role ?? 'developer';
    const permissionsGranted = resolveEffectivePermissions(role, taskInput.permissionsGranted);
    const thinkingMode: ThinkingMode = taskInput.mode ?? this.defaultThinkingMode;

    const preTelemetry = this.telemetry.getSnapshot();
    const routeSelection = this.router.selectOptimalModel({
      requestedModel: taskInput.model,
      defaultModel: this.defaultModel,
      thinkingMode,
      hasMultimodal: Boolean(taskInput.attachments && taskInput.attachments.length > 0),
      permissionsGranted,
    });
    let model: BrainModel = routeSelection.model;
    let routeReason = routeSelection.reason;
    let domainReroutedFrom: BrainModel | undefined;

    const maxCycles = Math.min(
      3,
      Math.max(
        1,
        taskInput.maxRefinementCycles ??
          (thinkingMode === 'xhigh' || thinkingMode === 'high' ? 2 : 1)
      )
    );
    const minConfidence =
      typeof taskInput.minConfidence === 'number' && Number.isFinite(taskInput.minConfidence)
        ? Math.min(0.99, Math.max(0.1, taskInput.minConfidence))
        : 0.78;

    const task = {
      ...taskInput,
      id: taskId,
      intent: taskInput.intent.trim(),
    };

    if (!task.intent) {
      throw new Error('BrainTask.intent must be a non-empty string.');
    }

    this.logAudit({
      event: 'task:dispatch',
      actor: task.context?.userId ?? 'host',
      role,
      taskId,
      detail: `Dispatched task (${thinkingMode}, ${model}): ${task.intent.slice(0, 120)}`,
      severity: 'info',
    });

    const evolutionMod = this.getModule<EvolutionModule>('evolution');
    const memoryMod = this.getModule<MemoryModule>('memory');

    const context: SubmoduleContext = {
      task,
      runtime: this,
      model,
      thinkingMode,
      role,
      permissionsGranted,
      cycle: 1,
      recalledMemories: [],
      storedMemories: [],
      evolutionDirectives: evolutionMod?.enabled ? evolutionMod.getActiveDirectives() : [],
      critiques: [],
      workflowResults: [],
      actions: [],
      newEvolutionInsights: [],
      injectionWarnings: [],
      emit: (evt) => this.emit(evt),
    };

    this.emit({
      type: 'task:start',
      taskId,
      intent: task.intent,
      model,
      thinkingMode,
      timestamp: new Date().toISOString(),
    });

    const requestedTargets =
      task.targetModules && task.targetModules.length > 0 ? new Set(task.targetModules) : null;

    const trace: SubmoduleResult[] = [];
    let hadError = false;
    const markError = () => {
      hadError = true;
    };

    // Phase 0: Parallel Security Pre-Screen & Multimodal Attachment Profiling
    await Promise.all([
      this.runStage('security', context, requestedTargets, trace, markError),
      this.runStage('multimodal', context, requestedTargets, trace, markError),
    ]);

    // Phase 1A: Intelligence Planning
    await this.runStage('intelligence', context, requestedTargets, trace, markError);

    // Dynamic Domain-Adaptive Model Re-Routing once primaryDomain is classified
    if (!taskInput.model && context.intelligence?.primaryDomain) {
      const domainRoute = this.router.selectOptimalModel({
        defaultModel: this.defaultModel,
        thinkingMode,
        domain: context.intelligence.primaryDomain,
        hasMultimodal:
          Boolean(taskInput.attachments && taskInput.attachments.length > 0) ||
          Boolean(context.multimodalAnalysis?.requiresMultimodalModel),
        permissionsGranted,
      });
      if (domainRoute.model !== model) {
        domainReroutedFrom = model;
        model = domainRoute.model;
        context.model = model;
        routeReason = domainRoute.reason;
        this.logAudit({
          event: 'routing:domain_adaptive',
          actor: 'brain-controller',
          role,
          taskId,
          detail: `Re-routed ${domainReroutedFrom} -> ${model} for domain "${context.intelligence.primaryDomain}".`,
          severity: 'info',
        });
      }
    }

    // Phase 1B: Parallel Memory Recall + Human Behavior & Social Context
    await Promise.all([
      this.runStage('memory', context, requestedTargets, trace, markError),
      this.runStage('human_social', context, requestedTargets, trace, markError),
    ]);

    // Phase 1C: Parallel Research (uses recalledMemories) + Cyber Fortress X (uses humanSocial)
    await Promise.all([
      this.runStage('research', context, requestedTargets, trace, markError),
      this.runStage('cyber', context, requestedTargets, trace, markError),
    ]);

    // Phase 1D: Phoenix Recovery (uses cyberAssessment + humanSocial)
    await this.runStage('phoenix_recovery', context, requestedTargets, trace, markError);

    // Phase 2: Reasoning -> Oracle Prediction -> (Strategic Decision || Action Execution) Refinement Loop
    let completedCycles = 0;
    const priorDisagreements: EngineDisagreement[] = [];
    const refinementTrajectory: RefinementCycleSnapshot[] = [];
    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      const cycleStart = Date.now();
      context.cycle = cycle;
      completedCycles = cycle;

      await this.runStage('reasoning', context, requestedTargets, trace, markError);
      await this.runStage('prediction', context, requestedTargets, trace, markError);
      await Promise.all([
        this.runStage('decision', context, requestedTargets, trace, markError),
        this.runStage('action', context, requestedTargets, trace, markError),
      ]);

      const cycleDisagreements = this.detectFourEngineDisagreements(context);
      for (const d of cycleDisagreements) {
        if (!priorDisagreements.some((p) => p.id === d.id)) {
          priorDisagreements.push(d);
        }
      }

      const critique =
        cycle < maxCycles ? this.evaluateRefinementNeed(context, minConfidence) : null;

      refinementTrajectory.push({
        cycle,
        confidence: Number((context.reasoning?.confidence ?? 0).toFixed(3)),
        disagreementsCount: cycleDisagreements.length,
        critiqueTrigger: critique?.trigger,
        durationMs: Date.now() - cycleStart,
      });

      if (cycle < maxCycles) {
        if (!critique) break;

        context.critiques.push(critique);
        this.emit({
          type: 'cycle:refine',
          taskId,
          critique,
          nextCycle: cycle + 1,
          timestamp: new Date().toISOString(),
        });
      }
    }

    // Synthesize Four-Engine Collaboration & Disagreement Report
    context.collaboration = this.buildCollaborationReport(context, priorDisagreements);

    // Optional Multi-Model Independent Comparison (when explicitly enabled on BrainTask)
    let collaborationComparison: ModelCollaborationComparison | undefined;
    if (task.collaborateModels === true && context.reasoning) {
      collaborationComparison = await this.router.collaborateAndCompare({
        prompt: `Task: ${task.intent}\nPrimary Conclusion: ${context.reasoning.conclusion}`,
        primaryModel: model,
        primaryText: context.reasoning.conclusion,
        permissionsGranted,
      });
    }

    // Phase 3: Honest Workflow & Capability Boundary Audit
    const { workflowSteps, audit, pendingApprovals } = this.evaluateWorkflowAndAudit(context);
    context.workflowResults = workflowSteps;

    // Phase 4: Independent Verification & Quality Control Layer (Submodule + Engine)
    const verificationMod = this.getModule<VerificationModule>('verification');
    const verification = verificationMod
      ? await verificationMod.runVerification(context, audit, {
          allowIndependentModelAudit: task.verifyIndependently !== false,
        })
      : await this.verification.verify(context, audit, {
          allowIndependentModelAudit: task.verifyIndependently !== false,
        });
    context.verificationReport = verification;
    await this.runStage('verification', context, requestedTargets, trace, markError);

    // Compute Meta-Intelligence Quality, Convergence & Strategy Report
    context.metaIntelligence = this.buildMetaIntelligenceReport(
      context,
      maxCycles,
      refinementTrajectory,
      domainReroutedFrom
    );

    // Phase 5: Controlled Evolution + Adaptive Learning + Memory Consolidation
    await Promise.all([
      this.runStage('evolution', context, requestedTargets, trace, markError),
      this.runStage('learning', context, requestedTargets, trace, markError),
    ]);

    const memoryOptOut =
      context.humanSocial?.privacyRetentionRespected === false ||
      Boolean(task.payload?.optOutMemory);
    if (!memoryOptOut && memoryMod && memoryMod.enabled && (!requestedTargets || requestedTargets.has('memory'))) {
      await memoryMod.consolidate(context);
    }

    const totalDurationMs = Date.now() - startedAt;
    this.telemetry.recordTaskComplete(totalDurationMs, hadError);
    const postTelemetry = this.telemetry.getSnapshot();

    const output =
      context.reasoning?.conclusion ??
      context.intelligence?.reformulatedPrompt ??
      context.prediction?.recommendedNextStep ??
      'Task processed without a reasoning conclusion.';

    const structuredOutput: Record<string, unknown> = {
      ...(context.reasoning?.structuredAnswer ?? {}),
      intentCategory: context.intelligence?.intentCategory,
      primaryDomain: context.intelligence?.primaryDomain,
      complexity: context.intelligence?.complexity,
      selectedStrategy: context.intelligence?.selectedStrategy,
      ambiguityScore: context.intelligence?.ambiguityScore,
      confidence: context.reasoning?.confidence ?? context.prediction?.overallConfidence,
      recommendedNextStep: context.prediction?.recommendedNextStep,
      recommendedDecision: context.decision?.recommendedOptionLabel,
      consensusReached: context.collaboration?.consensusReached,
      metaQualityScore: context.metaIntelligence?.qualityScore,
      securityRiskLevel: context.securityAudit?.riskLevel,
      cyberRiskLevel: context.cyberAssessment?.riskLevel,
      cyberRiskScore: context.cyberAssessment?.overallRiskScore,
      cyberZeroTrustScore: context.cyberAssessment?.zeroTrustPosture?.score,
      phoenixRecoveryCategory: context.phoenixRecovery?.categoryDetected,
      phoenixRecoveryScenario: context.phoenixRecovery?.scenarioDetected,
      supportNeed: context.humanSocial?.supportNeed,
      humanTone: context.humanSocial?.emotionCues.primaryTone,
      refinementCycles: completedCycles,
      actionsCount: context.actions.length,
      verificationScore: verification.overallScore,
    };

    const hasBlockingAudit =
      hadError ||
      (context.securityAudit ? !context.securityAudit.passed : false) ||
      !verification.passed;

    const brainResult: BrainResult = {
      taskId,
      status: hasBlockingAudit ? 'partial' : 'completed',
      output,
      deliverable: context.reasoning?.deliverableContent
        ? {
            type: context.reasoning.deliverableType,
            content: context.reasoning.deliverableContent,
          }
        : undefined,
      structuredOutput,
      reasoningDetails: context.reasoning
        ? {
            steps: context.reasoning.steps,
            counterHypothesis: context.reasoning.counterHypothesis,
            causalChain: context.reasoning.causalChain,
            tradeoffs: context.reasoning.tradeoffs,
            evidence: context.reasoning.evidence,
            unknowns: context.reasoning.unknowns,
            confidence: context.reasoning.confidence,
            reasoningModesUsed: context.reasoning.reasoningModesUsed,
            mathChecks: context.reasoning.mathChecks,
            causalGraph: context.reasoning.causalGraph,
            constraintChecks: context.reasoning.constraintChecks,
            contradictionsDetected: context.reasoning.contradictionsDetected,
            codeAnalysis: context.reasoning.codeAnalysis,
            competingHypotheses: context.reasoning.competingHypotheses,
          }
        : undefined,
      oracleDetails: context.prediction,
      securitySummary: context.securityAudit,
      multimodalSummary: context.multimodalAnalysis,
      humanSocialDetails: context.humanSocial,
      researchDetails: context.research,
      cyberDetails: context.cyberAssessment,
      phoenixRecoveryDetails: context.phoenixRecovery,
      decisionDetails: context.decision,
      learningSummary: context.learningOutput,
      collaboration: context.collaboration,
      metaIntelligence: context.metaIntelligence,
      verification,
      routing: {
        selectedModel: model,
        reason: routeReason,
        fallbacksUsed:
          postTelemetry.fallbacksTriggered > preTelemetry.fallbacksTriggered
            ? [`fallback_triggered(${postTelemetry.fallbacksTriggered - preTelemetry.fallbacksTriggered})`]
            : [],
        cacheHits: Math.max(0, postTelemetry.cacheHits - preTelemetry.cacheHits),
        estimatedCostUsd: Number(
          Math.max(0, postTelemetry.totalEstimatedCostUsd - preTelemetry.totalEstimatedCostUsd).toFixed(6)
        ),
        collaborationComparison,
      },
      workflow: {
        createdDynamically: true,
        primaryDomain: context.intelligence?.primaryDomain ?? 'reasoning',
        steps: workflowSteps,
      },
      capabilityAudit: audit,
      groundingSources: context.intelligence?.groundingSources ?? [],
      pendingApprovals,
      refinementCycles: completedCycles,
      critiques: context.critiques,
      trace,
      memoriesRetrieved: context.recalledMemories,
      memoriesStored: context.storedMemories,
      actionsExecuted: context.actions,
      evolutionInsights: context.newEvolutionInsights,
      totalDurationMs,
      modelUsed: model,
      thinkingMode,
    };

    const moduleTrace: TelemetryRunSummary['moduleTrace'] = {};
    for (const item of trace) {
      const prev = moduleTrace[item.module];
      if (!prev) {
        moduleTrace[item.module] = {
          calls: 1,
          durationMs: Math.max(0, Math.round(item.durationMs)),
          errors: item.status === 'error' ? 1 : 0,
          status: item.status,
        };
      } else {
        prev.calls += 1;
        prev.durationMs += Math.max(0, Math.round(item.durationMs));
        if (item.status === 'error') {
          prev.errors += 1;
          prev.status = 'error';
        } else if (item.status === 'completed' && prev.status === 'skipped') {
          prev.status = 'completed';
        }
      }
    }

    this.telemetry.recordRunSummary({
      taskId,
      intentPreview: task.intent.slice(0, 96),
      model,
      thinkingMode,
      status: brainResult.status,
      durationMs: totalDurationMs,
      verificationScore: verification.overallScore,
      metaQualityScore: context.metaIntelligence?.qualityScore,
      refinementCycles: completedCycles,
      timestamp: new Date().toISOString(),
      moduleTrace,
    });

    this.emit({
      type: 'task:complete',
      taskId,
      result: brainResult,
      timestamp: new Date().toISOString(),
    });

    return brainResult;
  }
}
