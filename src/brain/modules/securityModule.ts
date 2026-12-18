import {
  redactSensitiveSecrets,
  resolveEffectivePermissions,
  scanThreatVectors,
} from '../security.ts';
import type {
  BrainRuntime,
  BrainSubmodule,
  SecurityInspectionOutput,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';

/**
 * Engine 11 — Security & Governance Engine:
 * Performs pre-execution security inspection across intent, structured payload, and
 * multimodal attachments: detects prompt-injection overrides, accidental exposed
 * secrets/credentials, path-traversal attempts, SSRF internal/metadata URLs, and
 * audits effective RBAC permissions.
 */
export class SecurityModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'security';
  readonly name = 'Security';
  readonly description =
    'Pre-execution firewall scanning prompt injections, leaked secrets, SSRF/path traversal, and RBAC bounds.';
  readonly version = '2.0.0';
  enabled = true;

  private inspectionsCount = 0;
  private threatsFlagged = 0;
  private runtime?: BrainRuntime;

  init(runtime: BrainRuntime): void {
    this.runtime = runtime;
  }

  inspectTaskInput(context: SubmoduleContext): SecurityInspectionOutput {
    const attachmentTexts = (context.task.attachments ?? [])
      .map((a) => a.text ?? '')
      .filter(Boolean)
      .join('\n');
    const payloadText = context.task.payload ? JSON.stringify(context.task.payload) : '';
    const combinedSurface = [context.task.intent, payloadText, attachmentTexts]
      .filter(Boolean)
      .join('\n');

    const intentSanitized = context.runtime.sanitizeUntrusted(context.task.intent, 'task_intent');
    const attachmentSanitized = attachmentTexts
      ? context.runtime.sanitizeUntrusted(attachmentTexts, 'attachment_text')
      : { warnings: [] as string[] };

    const injectionWarnings = Array.from(
      new Set([...intentSanitized.warnings, ...attachmentSanitized.warnings])
    );

    const threatScan = scanThreatVectors(combinedSurface);
    const blockedReasons: string[] = [];

    if (threatScan.pathTraversalFlags.length > 0) {
      blockedReasons.push('Detected directory traversal or restricted OS path reference.');
    }
    if (threatScan.ssrfFlags.length > 0) {
      blockedReasons.push('Detected restricted cloud metadata or localhost SSRF URL target.');
    }

    const effectivePerms = Array.from(
      resolveEffectivePermissions(context.role, Array.from(context.permissionsGranted))
    );

    const hasCritical = threatScan.pathTraversalFlags.length > 0 || threatScan.ssrfFlags.length > 0;
    const hasHigh = threatScan.secretFindings.length > 0 || injectionWarnings.length >= 2;
    const riskLevel: SecurityInspectionOutput['riskLevel'] = hasCritical
      ? 'critical'
      : hasHigh
        ? 'high'
        : injectionWarnings.length > 0
          ? 'medium'
          : 'low';

    return {
      passed: !hasCritical,
      riskLevel,
      role: context.role,
      effectivePermissions: effectivePerms,
      injectionWarnings,
      secretRedactions: threatScan.secretFindings,
      pathTraversalFlags: threatScan.pathTraversalFlags,
      ssrfFlags: threatScan.ssrfFlags,
      blockedReasons,
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    this.inspectionsCount += 1;

    const audit = this.inspectTaskInput(context);
    context.securityAudit = audit;

    for (const w of audit.injectionWarnings) {
      if (!context.injectionWarnings.includes(w)) {
        context.injectionWarnings.push(w);
      }
    }

    if (audit.secretRedactions.length > 0) {
      context.injectionWarnings.push(
        `Detected and masked credential pattern(s): ${audit.secretRedactions.join(', ')}.`
      );
      // Redact accidental secrets in attachment text clones before downstream memory consolidation
      if (context.task.attachments) {
        for (const att of context.task.attachments) {
          if (att.text) {
            att.text = redactSensitiveSecrets(att.text).redacted;
          }
        }
      }
    }

    const flaggedCount =
      audit.injectionWarnings.length +
      audit.secretRedactions.length +
      audit.pathTraversalFlags.length +
      audit.ssrfFlags.length;

    if (flaggedCount > 0) {
      this.threatsFlagged += 1;
      this.runtime?.logAudit({
        event: 'security:pre_execution_flags',
        actor: context.task.context?.userId ?? 'host',
        role: context.role,
        taskId: context.task.id,
        detail: `Risk=${audit.riskLevel}; warnings=${audit.injectionWarnings.length}, secrets=${audit.secretRedactions.length}, traversal=${audit.pathTraversalFlags.length}, ssrf=${audit.ssrfFlags.length}`,
        severity: audit.riskLevel === 'low' ? 'info' : 'security',
      });
    }

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary:
        flaggedCount === 0
          ? `Security pre-screen clean (role=${context.role}, ${audit.effectivePermissions.length} scopes active).`
          : `Security pre-screen flagged ${flaggedCount} risk signal(s) [${audit.riskLevel} risk] under "${context.role}" role.`,
      data: { ...audit },
      durationMs: Date.now() - start,
      confidence: audit.passed ? 0.98 : 0.65,
    };
  }

  getState(): Record<string, unknown> {
    return {
      inspectionsCount: this.inspectionsCount,
      threatsFlagged: this.threatsFlagged,
    };
  }

  reset(): void {
    this.inspectionsCount = 0;
    this.threatsFlagged = 0;
  }
}
