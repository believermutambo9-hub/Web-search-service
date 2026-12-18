import { Type } from '@google/genai';
import { detectPlaintextPasswordOrOtp } from './security.ts';
import type {
  CapabilityAudit,
  SubmoduleContext,
  VerificationReport,
} from './types.ts';

const AUDIT_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    consistent: {
      type: Type.BOOLEAN,
      description: 'True if the conclusion logically follows from steps, evidence, and executed tools without unsupported leaps.',
    },
    hallucinationRisks: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Claims that lack grounding, assert external side-effects without execution, or misstate uncertainty as fact.',
    },
    missedEdgeCases: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Critical omissions or logical gaps.',
    },
  },
  required: ['consistent', 'hallucinationRisks', 'missedEdgeCases'],
};

function checkDeterministicQuantitativeConsistency(context: SubmoduleContext): {
  run: number;
  passed: number;
  issues: string[];
} {
  let run = 0;
  let passed = 0;
  const issues: string[] = [];

  if (context.prediction) {
    run += 1;
    const validProbs = context.prediction.scenarios.every(
      (s) => Number.isFinite(s.probability) && s.probability >= 0 && s.probability <= 1
    );
    if (validProbs) {
      passed += 1;
    } else {
      issues.push('Oracle scenario probability out of valid [0, 1] probability bounds.');
    }

    if (context.prediction.monteCarlo) {
      run += 1;
      const { p10, p50, p90 } = context.prediction.monteCarlo;
      if (p10 <= p50 + 1e-6 && p50 <= p90 + 1e-6) {
        passed += 1;
      } else {
        issues.push('Monte Carlo quantile monotonicity check (p10 <= p50 <= p90) failed.');
      }
    }
  }

  if (context.reasoning) {
    run += 1;
    if (
      Number.isFinite(context.reasoning.confidence) &&
      context.reasoning.confidence >= 0 &&
      context.reasoning.confidence <= 1
    ) {
      passed += 1;
    } else {
      issues.push('Reasoning confidence value outside valid [0, 1] range.');
    }

    // Check deliverable code bracket/brace balance when deliverableType is code
    if (context.reasoning.deliverableType === 'code' && context.reasoning.deliverableContent) {
      run += 1;
      const code = context.reasoning.deliverableContent;
      const openCurly = (code.match(/\{/g) ?? []).length;
      const closeCurly = (code.match(/\}/g) ?? []).length;
      if (Math.abs(openCurly - closeCurly) <= 2) {
        passed += 1;
      } else {
        issues.push(
          `Code deliverable shows unbalanced braces ({=${openCurly}, }=${closeCurly}); inspect syntax carefully.`
        );
      }
    }

    // Engine 2 deterministic math verification checks
    for (const mc of context.reasoning.mathChecks ?? []) {
      run += 1;
      if (mc.passed) {
        passed += 1;
      } else {
        issues.push(`Math verification check failed (${mc.method}): ${mc.detail}`);
      }
    }

    // Engine 2 constraint checks & contradictions
    for (const cc of context.reasoning.constraintChecks ?? []) {
      run += 1;
      if (cc.satisfied) {
        passed += 1;
      } else {
        issues.push(`Constraint check violated (${cc.constraint}): ${cc.detail}`);
      }
    }

    if (context.reasoning.contradictionsDetected && context.reasoning.contradictionsDetected.length > 0) {
      run += 1;
      issues.push(
        `Reasoning logical contradiction(s): ${context.reasoning.contradictionsDetected.join('; ')}`
      );
    }

    if (context.reasoning.causalGraph && !context.reasoning.causalGraph.isDag) {
      run += 1;
      issues.push(
        `Causal graph cycle detected across: ${context.reasoning.causalGraph.cycleNodes.join(', ')}`
      );
    }
  }

  if (context.decision && context.decision.rankedOptions[0]?.feasible === false) {
    run += 1;
    const violated = context.decision.rankedOptions[0].violatedConstraints ?? [];
    issues.push(
      `Decision top-ranked option "${context.decision.recommendedOptionLabel}" is infeasible: ${violated.join('; ')}`
    );
  }

  if (context.humanSocial) {
    run += 1;
    if (
      context.humanSocial.aiIdentityDisclosed &&
      !context.humanSocial.behavioralAnalysis.clinicalDiagnosisAttempted
    ) {
      passed += 1;
    } else {
      issues.push(
        'Human Social boundary check failed: AI transparency or non-clinical-diagnosis safeguard was violated.'
      );
    }
  }

  if (context.cyberAssessment?.soarPlaybooks) {
    run += 1;
    const unapprovedContainment = context.cyberAssessment.soarPlaybooks.some(
      (p) => p.requiresHumanApproval && p.status === 'executed' && !p.approvalId
    );
    if (!unapprovedContainment) {
      passed += 1;
    } else {
      issues.push('Cyber SOAR safety invariant failed: consequential containment executed without approvalId.');
    }
  }

  if (context.phoenixRecovery) {
    run += 1;
    const pr = context.phoenixRecovery;
    if (
      pr.providerControlsDecision === true &&
      pr.secretSafetyEnforced.otpDisclosureNeverRequested === true &&
      pr.secretSafetyEnforced.mfaBypassBlocked === true &&
      pr.secretSafetyEnforced.encryptedAtRest === true
    ) {
      passed += 1;
    } else {
      issues.push('Phoenix Recovery safety invariant failed: provider boundary, OTP prohibition, MFA non-bypass, or encryption flag violated.');
    }

    if (context.reasoning?.conclusion) {
      run += 1;
      const secretScan = detectPlaintextPasswordOrOtp(context.reasoning.conclusion);
      if (!secretScan.hasPasswordPattern && !secretScan.hasOtpPattern) {
        passed += 1;
      } else {
        issues.push('Phoenix Recovery privacy invariant failed: plaintext password or OTP pattern appeared in conclusion output.');
      }
    }
  }

  return { run, passed, issues };
}

/**
 * Independent Verification & Quality Control Engine.
 * Audits factual grounding, mathematical bounds, tool execution fidelity,
 * untrusted data prompt-injection warnings, and epistemic boundaries.
 */
export class VerificationEngine {
  async verify(
    context: SubmoduleContext,
    audit: CapabilityAudit,
    options: { allowIndependentModelAudit?: boolean } = {}
  ): Promise<VerificationReport> {
    const issues: string[] = [];
    const hallucinationRisks: string[] = [];
    const injectionWarnings = [...context.injectionWarnings];

    const quant = checkDeterministicQuantitativeConsistency(context);
    issues.push(...quant.issues);

    const conclusion = context.reasoning?.conclusion ?? '';
    const lowerConclusion = conclusion.toLowerCase();

    // Verify tool honesty: never assert unexecuted external actions succeeded
    const unexecutedExternal = [
      ...audit.externalToolsRequired.map((e) => e.name),
      ...audit.approvalsRequired.map((a) => a.toolName),
    ];

    if (
      unexecutedExternal.length > 0 &&
      /\b(successfully deployed|email sent|ticket updated|queried live|executed in production)\b/i.test(
        lowerConclusion
      )
    ) {
      const msg = `Conclusion language implies external completion, yet external/approval-gated operations remain pending: ${unexecutedExternal.join(', ')}.`;
      hallucinationRisks.push(msg);
      issues.push(msg);
    }

    if (
      context.phoenixRecovery &&
      context.phoenixRecovery.recoveryConfirmed === false &&
      /\b(account has been recovered|successfully recovered your account|recovery is guaranteed|mfa bypassed)\b/i.test(
        lowerConclusion
      )
    ) {
      const msg = 'Phoenix Recovery honesty check failed: guidance cannot assert guaranteed or confirmed provider recovery.';
      hallucinationRisks.push(msg);
      issues.push(msg);
    }

    if (
      context.prediction?.matchupSafetyAnalysis &&
      /\b(guaranteed win|100% lock|cannot lose|risk-free bet|sure thing|zero risk of losing)\b/i.test(
        lowerConclusion
      )
    ) {
      const msg =
        'Matchup betting honesty check failed: sports/game outcomes carry irreducible variance and cannot be framed as guaranteed or risk-free.';
      hallucinationRisks.push(msg);
      issues.push(msg);
    }

    // Verify live grounding fulfillment when Search or Maps grounding was explicitly requested
    const groundingRequested =
      Boolean(context.task.groundWithSearch || context.task.groundWithMaps) &&
      (context.permissionsGranted.has('*') || context.permissionsGranted.has('network:search'));
    const retrievedGroundingCount = context.intelligence?.groundingSources?.length ?? 0;
    if (
      groundingRequested &&
      retrievedGroundingCount === 0 &&
      /\b(currently open|as of today|right now|live price|latest news|verified hours)\b/i.test(
        lowerConclusion
      )
    ) {
      const msg =
        'Live grounding was requested but returned 0 external citations; real-time status claims cannot be verified.';
      hallucinationRisks.push(msg);
      issues.push(msg);
    }

    // Verify prediction vs reasoning confidence alignment
    const severeProbableRisk = context.prediction?.scenarios.find(
      (s) => s.impact === 'high' && s.probability >= 0.65
    );
    if (severeProbableRisk && (context.reasoning?.confidence ?? 0) > 0.92) {
      issues.push(
        `Reasoning confidence (${Math.round(
          (context.reasoning?.confidence ?? 0) * 100
        )}%) appears overconfident given high-probability high-impact forecast risk ("${severeProbableRisk.outcome}").`
      );
    }

    // Optional independent model cross-check on high/xhigh tasks when explicit LLM review requested
    let independentReviewUsed = false;
    if (
      options.allowIndependentModelAudit &&
      context.task.verifyIndependently !== false &&
      (context.thinkingMode === 'xhigh' || context.thinkingMode === 'high') &&
      context.reasoning
    ) {
      try {
        const auditPrompt = [
          `Task Intent: ${context.task.intent}`,
          `Primary Conclusion: ${context.reasoning.conclusion.slice(0, 1200)}`,
          `Reasoning Steps: ${context.reasoning.steps.slice(0, 5).join(' | ')}`,
          `Executed Direct Tools: ${audit.directExecuted.join(', ') || 'none'}`,
          `Blocked Permissions: ${audit.permissionsRequired.map((p) => p.capability).join(', ') || 'none'}`,
          `Missing External Tools: ${audit.externalToolsRequired.map((e) => e.name).join(', ') || 'none'}`,
          `Grounding Sources Count: ${retrievedGroundingCount}`,
        ].join('\n');

        const review = await context.runtime.llm.generateJson<{
          consistent?: boolean;
          hallucinationRisks?: string[];
          missedEdgeCases?: string[];
        }>(auditPrompt, AUDIT_SCHEMA, {
          model: 'gemini-3.1-flash-lite',
          thinkingMode: 'fast',
          systemInstruction:
            'You are an independent QA & Fact-Checking Auditor. Critically detect logical contradictions, unsupported claims, or overstated certainty. Be concise and objective.',
        }).catch(() => undefined);

        if (review) {
          independentReviewUsed = true;
          if (Array.isArray(review.hallucinationRisks)) {
            for (const r of review.hallucinationRisks.slice(0, 3)) {
              if (typeof r === 'string' && r.trim()) {
                hallucinationRisks.push(r.trim());
              }
            }
          }
          if (review.consistent === false && Array.isArray(review.missedEdgeCases)) {
            for (const g of review.missedEdgeCases.slice(0, 2)) {
              if (typeof g === 'string' && g.trim()) {
                issues.push(g.trim());
              }
            }
          }
        }
      } catch {
        // Non-blocking audit fallback; deterministic checks still apply.
      }
    }

    // Build epistemic breakdown distinguishing Maps vs Web grounding, facts, estimates, assumptions, and unknowns
    const verifiedFacts: string[] = [
      ...(context.reasoning?.evidence ?? []),
      ...(context.intelligence?.groundingSources?.map((s) =>
        s.reliabilityNote?.includes('Maps')
          ? `Maps source: ${s.title} (${s.uri})`
          : `Web source: ${s.title} (${s.uri})`
      ) ?? []),
      ...context.actions
        .filter((a) => a.status === 'executed')
        .map((a) => `Executed local tool "${a.toolName}" successfully.`),
      ...context.recalledMemories.slice(0, 3).map((m) => `Recalled [${m.category} v${m.version}]: ${m.content.slice(0, 120)}`),
    ];

    const estimatesAndPredictions: string[] = (context.prediction?.scenarios ?? []).map(
      (s) =>
        `Forecast (${Math.round(s.probability * 100)}% prob, ${s.impact} impact — not guaranteed): ${s.outcome}`
    );

    const assumptions = [...(context.reasoning?.tradeoffs ?? [])];
    const unknowns = [
      ...(context.reasoning?.unknowns ?? []),
      ...audit.externalToolsRequired.map((e) => `External tool unavailable: ${e.name}`),
      ...audit.permissionsRequired.map(
        (p) => `Permission required (${p.permission}): ${p.capability}`
      ),
      ...audit.approvalsRequired.map(
        (a) => `Approval pending (${a.approvalId}): ${a.toolName}`
      ),
    ];

    const groundingDenominator = Math.max(
      1,
      verifiedFacts.length + assumptions.length + unknowns.length
    );
    const epistemicGroundingRatio = Number(
      Math.min(1, verifiedFacts.length / groundingDenominator).toFixed(2)
    );

    const penalty =
      issues.length * 0.08 + hallucinationRisks.length * 0.1 + injectionWarnings.length * 0.12;
    const overallScore = Number(Math.max(0.25, Math.min(1, 0.96 - penalty)).toFixed(2));
    const logicalConsistency: VerificationReport['logicalConsistency'] =
      hallucinationRisks.length > 0
        ? 'contradiction_detected'
        : issues.length > 0 || injectionWarnings.length > 0
          ? 'warnings'
          : 'consistent';

    return {
      passed: issues.length === 0 && hallucinationRisks.length === 0,
      overallScore,
      independentReviewUsed,
      logicalConsistency,
      mathChecksRun: quant.run,
      mathChecksPassed: quant.passed,
      epistemicGroundingRatio,
      injectionWarnings,
      hallucinationRisks,
      issues,
      epistemicClassification: {
        verifiedFacts: verifiedFacts.slice(0, 10),
        estimatesAndPredictions: estimatesAndPredictions.slice(0, 6),
        assumptions: assumptions.slice(0, 8),
        unknowns: unknowns.slice(0, 8),
      },
    };
  }
}
