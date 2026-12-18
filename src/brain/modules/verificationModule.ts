import type {
  BrainSubmodule,
  CapabilityAudit,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  VerificationReport,
} from '../types.ts';
import { VerificationEngine } from '../verification.ts';

/**
 * Engine 10 — Independent Verification Engine Submodule:
 * Exposes independent quality, math/syntax verification, epistemic classification,
 * security-boundary honesty checks, and multi-model QA auditing as a first-class
 * registered BrainSubmodule.
 */
export class VerificationModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'verification';
  readonly name = 'Verification';
  readonly description =
    'Independent math/syntax invariants, citation grounding, scratchpad isolation, and hallucination checks.';
  readonly version = '2.0.0';
  enabled = true;

  private readonly engine: VerificationEngine;
  private auditsRun = 0;
  private failuresFlagged = 0;

  constructor(engine = new VerificationEngine()) {
    this.engine = engine;
  }

  getEngine(): VerificationEngine {
    return this.engine;
  }

  async runVerification(
    context: SubmoduleContext,
    audit: CapabilityAudit,
    options: { allowIndependentModelAudit?: boolean } = {}
  ): Promise<VerificationReport> {
    const report = await this.engine.verify(context, audit, options);

    // Cross-verify Research citations & Security audit invariants
    if (context.research && context.research.contradictions.length > 0) {
      report.issues.push(
        `${context.research.contradictions.length} source/memory contradiction(s) surfaced by Research Engine require resolution.`
      );
      if (report.logicalConsistency === 'consistent') {
        report.logicalConsistency = 'warnings';
      }
      report.overallScore = Number(Math.max(0.3, report.overallScore - 0.08).toFixed(2));
    }

    if (context.securityAudit && !context.securityAudit.passed) {
      report.issues.push(...context.securityAudit.blockedReasons);
      report.logicalConsistency = 'contradiction_detected';
      report.passed = false;
      report.overallScore = Number(Math.max(0.2, report.overallScore - 0.25).toFixed(2));
    }

    if (context.cyberAssessment) {
      if (context.cyberAssessment.scopeStatus === 'scope_authorization_required') {
        report.issues.push(
          `Target "${context.cyberAssessment.target ?? 'external'}" lacks a registered AuthorizedScope; active/intrusive verification halted.`
        );
        if (report.logicalConsistency === 'consistent') {
          report.logicalConsistency = 'warnings';
        }
        report.overallScore = Number(Math.max(0.3, report.overallScore - 0.08).toFixed(2));
      }
      report.epistemicClassification.verifiedFacts.push(
        `Cyber audit (${context.cyberAssessment.sector}, ${context.cyberAssessment.scopeStatus}): ${context.cyberAssessment.findings.length} finding(s), risk ${context.cyberAssessment.riskLevel} (${context.cyberAssessment.overallRiskScore}/100).`
      );
    }

    if (context.research) {
      for (const f of context.research.facts.slice(0, 4)) {
        if (!report.epistemicClassification.verifiedFacts.includes(f)) {
          report.epistemicClassification.verifiedFacts.push(f);
        }
      }
      for (const a of context.research.assumptions.slice(0, 4)) {
        if (!report.epistemicClassification.assumptions.includes(a)) {
          report.epistemicClassification.assumptions.push(a);
        }
      }
      for (const u of context.research.unknowns.slice(0, 4)) {
        if (!report.epistemicClassification.unknowns.includes(u)) {
          report.epistemicClassification.unknowns.push(u);
        }
      }
    }

    context.verificationReport = report;
    this.auditsRun += 1;
    if (!report.passed) {
      this.failuresFlagged += 1;
    }
    return report;
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    // If controller already computed the full audit during dispatch, reuse it; otherwise evaluate minimal safe audit
    const report =
      context.verificationReport ??
      (await this.runVerification(
        context,
        {
          directExecuted: context.actions.filter((a) => a.status === 'executed').map((a) => a.toolName),
          externalToolsRequired: [],
          permissionsRequired: [],
          approvalsRequired: [],
        },
        { allowIndependentModelAudit: context.task.verifyIndependently !== false }
      ));

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Verification ${report.passed ? 'passed' : 'flagged issues'} (${Math.round(
        report.overallScore * 100
      )}% · ${report.mathChecksPassed}/${report.mathChecksRun} math checks · ${report.logicalConsistency}).`,
      data: { ...report },
      durationMs: Date.now() - start,
      confidence: report.overallScore,
    };
  }

  getState(): Record<string, unknown> {
    return {
      auditsRun: this.auditsRun,
      failuresFlagged: this.failuresFlagged,
    };
  }

  reset(): void {
    this.auditsRun = 0;
    this.failuresFlagged = 0;
  }
}
