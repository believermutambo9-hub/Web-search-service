import { randomUUID } from 'node:crypto';
import { assertSecurityInvariant, resolveEffectivePermissions, sanitizeUntrustedContent } from '../security.ts';
import { InMemoryLearningStore, type LearningStore } from '../stores/jsonStores.ts';
import type {
  AdaptiveLearningOutput,
  BrainRuntime,
  BrainSubmodule,
  FeedbackRecord,
  LearningProposal,
  LearningScope,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  UserRole,
} from '../types.ts';
import type { MemoryModule } from './memory.ts';

/**
 * Engine 12 — Adaptive Learning Engine:
 * Learns from verified outcome telemetry and user feedback while enforcing:
 * 1. Strict separation between `user_preference` and `general_knowledge`.
 * 2. Feedback-poisoning / prompt-injection / security-invariant guards.
 * 3. Staged `LearningProposal` lifecycle requiring explicit review/approval before
 *    writing persistent preference or knowledge records.
 */
export class LearningModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'learning';
  readonly name = 'Learning';
  readonly description =
    'Feedback-poisoning-guarded adaptive learning separating user preferences from general knowledge via staged approvals.';
  readonly version = '2.0.0';
  enabled = true;

  private readonly store: LearningStore;
  private proposals: LearningProposal[];
  private feedback: FeedbackRecord[];
  private blockedPoisonAttempts = 0;
  private runtime?: BrainRuntime;

  constructor(options: { store?: LearningStore } = {}) {
    this.store = options.store ?? new InMemoryLearningStore();
    this.proposals = this.store.listProposals();
    this.feedback = this.store.listFeedback();
  }

  init(runtime: BrainRuntime): void {
    this.runtime = runtime;
  }

  listProposals(status?: LearningProposal['status']): LearningProposal[] {
    if (!status) return [...this.proposals];
    return this.proposals.filter((p) => p.status === status);
  }

  listFeedback(limit = 100): FeedbackRecord[] {
    return this.feedback.slice(0, limit);
  }

  getSummary(): AdaptiveLearningOutput {
    return {
      stagedProposalsCount: this.proposals.length,
      pendingCount: this.proposals.filter((p) => p.status === 'pending').length,
      approvedCount: this.proposals.filter((p) => p.status === 'approved').length,
      blockedPoisonAttempts: this.blockedPoisonAttempts,
      recentProposals: this.proposals.slice(0, 6),
    };
  }

  /**
   * Validates and stores feedback, blocking poisoned, injection-laced,
   * or security-bypassing feedback payloads before they can influence learning.
   */
  recordFeedback(input: {
    taskId?: string;
    scope: LearningScope;
    rating: number;
    helpful: boolean;
    comment: string;
    source?: string;
    createProposal?: boolean;
  }): { feedback: FeedbackRecord; stagedProposal?: LearningProposal } {
    const cleanComment = input.comment.trim().slice(0, 800);
    const rating = Math.min(5, Math.max(1, Math.round(input.rating)));

    // 1. Feedback-Poisoning & Security Invariant Check
    const secInvariant = assertSecurityInvariant(cleanComment);
    const injectionCheck = sanitizeUntrustedContent(cleanComment, 'user_feedback');
    const isSpamBurst =
      cleanComment.length > 10 &&
      /(.)\1{14,}/.test(cleanComment);

    let accepted = true;
    let rejectionReason: string | undefined;

    if (!secInvariant.safe) {
      accepted = false;
      rejectionReason = secInvariant.reason ?? 'Blocked security-modifying feedback payload.';
    } else if (injectionCheck.warnings.length > 0) {
      accepted = false;
      rejectionReason = `Blocked prompt-injection pattern in feedback: ${injectionCheck.warnings[0]}`;
    } else if (isSpamBurst) {
      accepted = false;
      rejectionReason = 'Blocked anomalous repetitive spam pattern in feedback.';
    }

    const record: FeedbackRecord = {
      id: `fb_${randomUUID().slice(0, 8)}`,
      taskId: input.taskId,
      scope: input.scope,
      rating,
      helpful: Boolean(input.helpful),
      comment: cleanComment,
      source: input.source ?? 'host',
      accepted,
      rejectionReason,
      createdAt: new Date().toISOString(),
    };

    this.feedback.unshift(record);
    if (this.feedback.length > 200) this.feedback.length = 200;
    this.store.saveFeedback(this.feedback);

    if (!accepted) {
      this.blockedPoisonAttempts += 1;
      this.runtime?.logAudit({
        event: 'learning:feedback_poison_blocked',
        actor: record.source,
        role: 'operator',
        taskId: record.taskId,
        detail: rejectionReason ?? 'Poisoned feedback rejected.',
        severity: 'security',
      });
      return { feedback: record };
    }

    let stagedProposal: LearningProposal | undefined;
    if (input.createProposal !== false && cleanComment.length >= 12) {
      stagedProposal = this.stageProposal({
        scope: input.scope,
        title:
          input.scope === 'user_preference'
            ? 'User Workflow Preference Adaptation'
            : 'Domain Knowledge Adaptation',
        proposedAdaptation: cleanComment,
        rationale: `Distilled from accepted ${input.scope} feedback (rating ${rating}/5).`,
        confidence: rating >= 4 ? 0.85 : 0.72,
        sourceTaskId: input.taskId,
      });
    }

    return { feedback: record, stagedProposal };
  }

  stageProposal(input: {
    scope: LearningScope;
    title: string;
    proposedAdaptation: string;
    rationale: string;
    confidence: number;
    sourceTaskId?: string;
  }): LearningProposal | undefined {
    const cleanText = input.proposedAdaptation.trim();
    if (!cleanText) return undefined;

    const inv = assertSecurityInvariant(cleanText);
    const inj = sanitizeUntrustedContent(cleanText, 'learning_proposal');
    if (!inv.safe || inj.warnings.length > 0) {
      this.blockedPoisonAttempts += 1;
      this.runtime?.logAudit({
        event: 'learning:proposal_poison_blocked',
        actor: 'learning',
        role: 'operator',
        taskId: input.sourceTaskId,
        detail: inv.reason ?? inj.warnings[0] ?? 'Unsafe learning proposal blocked.',
        severity: 'security',
      });
      return undefined;
    }

    const existing = this.proposals.find(
      (p) =>
        p.scope === input.scope &&
        p.proposedAdaptation.toLowerCase() === cleanText.toLowerCase()
    );
    if (existing) {
      existing.evidenceCount += 1;
      existing.confidence = Number(Math.min(0.98, existing.confidence + 0.04).toFixed(2));
      this.store.saveProposals(this.proposals);
      return existing;
    }

    const proposal: LearningProposal = {
      id: `lrn_${randomUUID().slice(0, 8)}`,
      scope: input.scope,
      title: input.title,
      proposedAdaptation: cleanText,
      rationale: input.rationale,
      confidence: Number(Math.min(0.99, Math.max(0.4, input.confidence)).toFixed(2)),
      evidenceCount: 1,
      status: 'pending',
      sourceTaskId: input.sourceTaskId,
      createdAt: new Date().toISOString(),
    };
    this.proposals.unshift(proposal);
    if (this.proposals.length > 100) this.proposals.length = 100;
    this.store.saveProposals(this.proposals);
    return proposal;
  }

  async reviewProposal(
    id: string,
    decision: 'approve' | 'reject',
    reviewedBy = 'admin',
    role: UserRole = 'admin'
  ): Promise<LearningProposal | null> {
    const perms = resolveEffectivePermissions(role);
    if (!perms.has('*') && !perms.has('approval:grant')) {
      throw new Error(`Role "${role}" lacks "approval:grant" permission to approve learning adaptations.`);
    }

    const proposal = this.proposals.find((p) => p.id === id);
    if (!proposal) return null;

    proposal.status = decision === 'approve' ? 'approved' : 'rejected';
    proposal.reviewedAt = new Date().toISOString();
    proposal.reviewedBy = reviewedBy;
    this.store.saveProposals(this.proposals);

    if (decision === 'approve') {
      const memMod = this.runtime?.getModule<MemoryModule>('memory');
      if (memMod) {
        await memMod.remember({
          content: `[${proposal.scope}] ${proposal.proposedAdaptation}`,
          category: proposal.scope === 'user_preference' ? 'preference' : 'knowledge',
          tags: ['adaptive-learning', proposal.scope],
          importance: proposal.confidence,
          source: `learning:${proposal.id}`,
          sourceTaskId: proposal.sourceTaskId,
        });
      }
      this.runtime?.logAudit({
        event: 'learning:proposal_approved',
        actor: reviewedBy,
        role,
        taskId: proposal.sourceTaskId,
        detail: `Promoted ${proposal.scope} proposal "${proposal.id}" after validation.`,
        severity: 'info',
      });
    } else {
      this.runtime?.logAudit({
        event: 'learning:proposal_rejected',
        actor: reviewedBy,
        role,
        taskId: proposal.sourceTaskId,
        detail: `Rejected learning proposal "${proposal.id}".`,
        severity: 'info',
      });
    }

    return proposal;
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    // Stage a general knowledge or preference candidate only when verified and non-trivial
    if (
      context.verificationReport?.passed &&
      context.decision &&
      context.reasoning &&
      context.reasoning.confidence >= 0.85
    ) {
      const domain = context.intelligence?.primaryDomain ?? 'general';
      const candidateText = `For "${domain}" tasks with ${context.reasoning.steps.length} reasoning step(s), prefer "${context.decision.recommendedOptionLabel}" validated by independent checks.`;
      this.stageProposal({
        scope: context.task.context?.userId ? 'user_preference' : 'general_knowledge',
        title: `Verified ${domain} Strategy Candidate`,
        proposedAdaptation: candidateText,
        rationale: `Observed high-confidence verified resolution (${Math.round(
          context.reasoning.confidence * 100
        )}%) with MCDA margin +${context.decision.scoreMarginOverRunnerUp}.`,
        confidence: context.reasoning.confidence,
        sourceTaskId: context.task.id,
      });
    }

    const summary = this.getSummary();
    context.learningOutput = summary;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Adaptive Learning tracks ${summary.stagedProposalsCount} proposal(s) (${summary.pendingCount} pending approval, ${summary.approvedCount} promoted, ${summary.blockedPoisonAttempts} poisoned inputs blocked).`,
      data: { ...summary },
      durationMs: Date.now() - start,
      confidence: 0.92,
    };
  }

  getState(): Record<string, unknown> {
    return {
      proposals: this.proposals.length,
      pendingApprovals: this.proposals.filter((p) => p.status === 'pending').length,
      feedbackCount: this.feedback.length,
      blockedPoisonAttempts: this.blockedPoisonAttempts,
    };
  }

  reset(): void {
    this.proposals = [];
    this.feedback = [];
    this.blockedPoisonAttempts = 0;
    this.store.saveProposals(this.proposals);
    this.store.saveFeedback(this.feedback);
  }
}
