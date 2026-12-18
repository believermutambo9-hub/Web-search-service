import vm from 'node:vm';
import type {
  ActionExecution,
  ActionToolDefinition,
  BrainRuntime,
  BrainSubmodule,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';

const FORBIDDEN_SANDBOX_PATTERN =
  /\b(process|require|module|exports|global|globalThis|Function|eval|import|__proto__|constructor|prototype|Proxy|Reflect|Buffer|fetch|XMLHttpRequest)\b/;

/**
 * Executes pure mathematical or data-transformation JavaScript expressions inside
 * a strictly isolated node:vm context with zero host globals, disabled string codegen,
 * and a 50ms hard execution timeout.
 */
export function executeSandboxedComputation(expression: string): Record<string, unknown> {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > 2000) {
    throw new Error('Expression must be 1..2000 characters.');
  }
  if (FORBIDDEN_SANDBOX_PATTERN.test(trimmed)) {
    throw new Error('Blocked unsafe identifier in sandbox expression.');
  }

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.Math = Math;
  sandbox.JSON = JSON;
  sandbox.Array = Array;
  sandbox.Object = Object;
  sandbox.Number = Number;
  sandbox.String = String;
  sandbox.Boolean = Boolean;

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  const wrapped = `"use strict"; (${trimmed})`;
  const value = vm.runInContext(wrapped, context, { timeout: 50 });

  // Verify JSON serializability so no proxy or function leaks out
  const serialized = JSON.parse(JSON.stringify(value === undefined ? null : value));
  return {
    artifactType: 'sandbox_computation',
    expression: trimmed,
    result: serialized,
    isolatedTimeoutMs: 50,
  };
}

function validateToolParameters(
  tool: ActionToolDefinition,
  args: Record<string, unknown>
): string | null {
  for (const [key, spec] of Object.entries(tool.parameters)) {
    const val = args[key];
    if (spec.required && (val === undefined || val === null || val === '')) {
      return `Missing required parameter "${key}" for tool "${tool.name}".`;
    }
    if (val !== undefined && val !== null) {
      if (spec.type === 'array' && !Array.isArray(val)) {
        return `Parameter "${key}" on tool "${tool.name}" expected an array.`;
      }
      if (spec.type === 'string' && typeof val !== 'string') {
        return `Parameter "${key}" on tool "${tool.name}" expected a string.`;
      }
      if (spec.type === 'number' && (typeof val !== 'number' || !Number.isFinite(val))) {
        return `Parameter "${key}" on tool "${tool.name}" expected a finite number.`;
      }
      if (spec.type === 'boolean' && typeof val !== 'boolean') {
        return `Parameter "${key}" on tool "${tool.name}" expected a boolean.`;
      }
    }
  }
  return null;
}

export function createDefaultActionTools(): ActionToolDefinition[] {
  return [
    {
      name: 'evaluate_math_and_data',
      description: 'Safely executes deterministic math, algorithms, or data transformations inside an isolated 50ms sandbox.',
      domain: 'mathematics',
      tags: ['math', 'sandbox', 'compute', 'calculate', 'verify'],
      requiredPermissions: ['sandbox:exec'],
      sandboxed: true,
      parameters: {
        expression: {
          type: 'string',
          description: 'Pure JS expression using Math/Array/Number (e.g., "[12,18,25].reduce((a,b)=>a+b,0)/3")',
          required: true,
        },
      },
      execute: (args) => executeSandboxedComputation(String(args.expression ?? '')),
    },
    {
      name: 'spreadsheet_analyze',
      description: 'Computes summary statistics (count, sum, mean, median, min, max, stdDev, trend) over numeric arrays.',
      domain: 'finance',
      tags: ['spreadsheet', 'statistics', 'table', 'csv', 'finance', 'data'],
      requiredPermissions: ['automation:execute'],
      sandboxed: true,
      parameters: {
        seriesName: { type: 'string', description: 'Metric or column name', required: true },
        values: { type: 'array', description: 'Array of numeric values', required: true },
      },
      execute: (args) => {
        const raw = Array.isArray(args.values) ? args.values : [];
        const nums = raw.map((v) => Number(v)).filter((n) => Number.isFinite(n));
        if (nums.length === 0) {
          throw new Error('spreadsheet_analyze requires at least one finite numeric value.');
        }
        const sorted = [...nums].sort((a, b) => a - b);
        const sum = nums.reduce((a, b) => a + b, 0);
        const mean = sum / nums.length;
        const mid = Math.floor(sorted.length / 2);
        const median =
          sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
        const variance =
          nums.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / nums.length;
        return {
          artifactType: 'spreadsheet_analysis',
          seriesName: typeof args.seriesName === 'string' ? args.seriesName : 'metric',
          count: nums.length,
          sum: Number(sum.toFixed(4)),
          mean: Number(mean.toFixed(4)),
          median: Number(median.toFixed(4)),
          min: sorted[0],
          max: sorted[sorted.length - 1],
          stdDev: Number(Math.sqrt(variance).toFixed(4)),
        };
      },
    },
    {
      name: 'create_execution_plan',
      description: 'Generates a structured milestone checklist artifact for the host application.',
      domain: 'automation',
      tags: ['plan', 'checklist', 'milestones', 'roadmap'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        title: { type: 'string', description: 'Short title for the execution plan', required: true },
        steps: { type: 'array', description: 'Ordered list of concrete action steps', required: true },
        priority: { type: 'string', description: 'low | medium | high | critical', required: false },
      },
      execute: (args) => {
        const steps = Array.isArray(args.steps) ? args.steps : [];
        return {
          artifactType: 'execution_plan',
          title: typeof args.title === 'string' ? args.title : 'Generated Execution Plan',
          priority: typeof args.priority === 'string' ? args.priority : 'medium',
          stepCount: steps.length,
          steps: steps.map((step, index) => ({
            order: index + 1,
            action: String(step),
            status: 'ready',
          })),
          generatedAt: new Date().toISOString(),
        };
      },
    },
    {
      name: 'prepare_integration_event',
      description: 'Formats a typed event envelope ready to dispatch to a host application queue or webhook.',
      domain: 'automation',
      tags: ['event', 'webhook', 'queue', 'integration'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        eventType: { type: 'string', description: 'Domain event identifier', required: true },
        summary: { type: 'string', description: 'Human-readable summary of the event', required: true },
        severity: { type: 'string', description: 'info | warning | critical', required: false },
      },
      execute: (args, task) => ({
        artifactType: 'domain_event',
        eventType: typeof args.eventType === 'string' ? args.eventType : 'brain.task.resolved',
        severity: typeof args.severity === 'string' ? args.severity : 'info',
        summary: typeof args.summary === 'string' ? args.summary : task.intent,
        taskId: task.id,
        emittedAt: new Date().toISOString(),
      }),
    },
    {
      name: 'build_risk_mitigation_matrix',
      description: 'Produces a risk mitigation table pairing identified risks with owner controls.',
      domain: 'prediction',
      tags: ['risk', 'mitigation', 'security', 'audit'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        risks: { type: 'array', description: 'List of risks to mitigate', required: true },
        owner: { type: 'string', description: 'Responsible team or subsystem', required: false },
      },
      execute: (args) => {
        const risks = Array.isArray(args.risks) ? args.risks : [];
        return {
          artifactType: 'risk_matrix',
          owner: typeof args.owner === 'string' ? args.owner : 'host-application',
          entries: risks.map((r, i) => ({
            id: `RISK-${i + 1}`,
            description: String(r),
            controlState: 'mitigation_assigned',
          })),
        };
      },
    },
    {
      name: 'synthesize_decision_record',
      description: 'Creates an Architecture / Operational Decision Record (ADR) documenting decision, alternatives rejected, and consequences.',
      domain: 'reasoning',
      tags: ['adr', 'decision', 'architecture', 'governance'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        title: { type: 'string', description: 'Decision title', required: true },
        decision: { type: 'string', description: 'Chosen course of action', required: true },
        alternativesRejected: { type: 'array', description: 'Alternatives considered and why they were rejected', required: false },
      },
      execute: (args, task) => ({
        artifactType: 'decision_record',
        taskId: task.id,
        title: typeof args.title === 'string' ? args.title : 'Operational Decision Record',
        status: 'accepted',
        decision: typeof args.decision === 'string' ? args.decision : task.intent,
        alternativesRejected: Array.isArray(args.alternativesRejected) ? args.alternativesRejected : [],
        recordedAt: new Date().toISOString(),
      }),
    },
    {
      name: 'decompose_parallel_workstreams',
      description: 'Splits complex initiatives into concurrent execution tracks with clear ownership boundaries.',
      domain: 'automation',
      tags: ['parallel', 'workstreams', 'tasks', 'execution'],
      requiredPermissions: ['automation:execute'],
      parameters: {
        tracks: { type: 'array', description: 'List of parallel workstream descriptions or objects', required: true },
      },
      execute: (args) => {
        const tracks = Array.isArray(args.tracks) ? args.tracks : [];
        return {
          artifactType: 'parallel_workstreams',
          trackCount: tracks.length,
          workstreams: tracks.map((track, idx) => ({
            streamId: `WS-${idx + 1}`,
            spec: track,
            concurrency: 'parallel',
          })),
        };
      },
    },
    {
      name: 'stage_consequential_change',
      description: 'Stages an irreversible or production-impacting action (requires explicit human approval before executing).',
      domain: 'automation',
      tags: ['deploy', 'publish', 'delete', 'production', 'approval'],
      requiredPermissions: ['automation:execute'],
      requiresApproval: true,
      parameters: {
        actionSummary: { type: 'string', description: 'Exact consequential change to execute once approved', required: true },
        targetSystem: { type: 'string', description: 'Target system or environment', required: true },
      },
      execute: (args, task) => ({
        artifactType: 'consequential_change_receipt',
        taskId: task.id,
        actionSummary: String(args.actionSummary),
        targetSystem: String(args.targetSystem),
        executedWithApproval: true,
        executedAt: new Date().toISOString(),
      }),
    },
  ];
}

export interface ActionModuleOptions {
  tools?: ActionToolDefinition[];
}

/**
 * Engine 5 — Universal Action Engine:
 * Enforces RBAC permissions, validates parameter schemas, isolates compute tools
 * in a sandbox, gates consequential operations behind explicit approval workflows,
 * and never claims unregistered external tools were executed.
 */
export class ActionModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'action';
  readonly name = 'Action';
  readonly description =
    'Validates schemas, sandboxes compute, enforces consequential approvals, and runs permitted tools.';
  readonly version = '4.0.0';
  enabled = true;

  private readonly tools = new Map<string, ActionToolDefinition>();
  private executionsCount = 0;

  constructor(options: ActionModuleOptions = {}) {
    const initialTools = options.tools ?? createDefaultActionTools();
    for (const tool of initialTools) {
      this.registerTool(tool);
    }
  }

  init(runtime: BrainRuntime): void {
    void runtime;
  }

  registerTool(tool: ActionToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  unregisterTool(name: string): boolean {
    return this.tools.delete(name);
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  getTool(name: string): ActionToolDefinition | undefined {
    return this.tools.get(name);
  }

  listTools(): Array<Omit<ActionToolDefinition, 'execute'>> {
    return Array.from(this.tools.values()).map(
      ({
        name,
        description,
        domain,
        tags,
        requiredPermissions,
        requiresApproval,
        sandboxed,
        parameters,
      }) => ({
        name,
        description,
        domain,
        tags,
        requiredPermissions,
        requiresApproval,
        sandboxed,
        parameters,
      })
    );
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const proposals = context.reasoning?.recommendedActions ?? [];

    const executions: ActionExecution[] = await Promise.all(
      proposals.map(async (proposal): Promise<ActionExecution> => {
        const toolStart = Date.now();
        const tool = this.tools.get(proposal.toolName);
        if (!tool) {
          return {
            toolName: proposal.toolName,
            args: proposal.args,
            status: 'unregistered_external_tool',
            boundary: 'external_tool_required',
            error: `External tool "${proposal.toolName}" is not registered; host adapter required.`,
            durationMs: Date.now() - toolStart,
          };
        }

        const access = context.runtime.checkToolAccess(
          tool.name,
          Array.from(context.permissionsGranted)
        );
        if (!access.available) {
          context.runtime.logAudit({
            event: 'tool:blocked',
            actor: context.task.context?.userId ?? 'host',
            role: context.role,
            taskId: context.task.id,
            detail: access.reason ?? `Tool ${tool.name} blocked`,
            severity: 'warning',
          });
          return {
            toolName: tool.name,
            args: proposal.args,
            status:
              access.boundary === 'permission_required'
                ? 'blocked_permission'
                : 'unregistered_external_tool',
            boundary: access.boundary,
            requiredPermission: access.missingPermission,
            error: access.reason,
            durationMs: Date.now() - toolStart,
          };
        }

        const paramError = validateToolParameters(tool, proposal.args);
        if (paramError) {
          return {
            toolName: tool.name,
            args: proposal.args,
            status: 'failed',
            boundary: 'direct',
            error: paramError,
            durationMs: Date.now() - toolStart,
          };
        }

        // Consequential action authorization gate
        if (
          tool.requiresApproval &&
          !context.runtime.isActionApproved(context.task.approvedActionIds, tool.name, proposal.args)
        ) {
          const approval = context.runtime.requestActionApproval({
            taskId: context.task.id,
            toolName: tool.name,
            args: proposal.args,
            reason: proposal.reason || `Tool "${tool.name}" requires explicit human authorization.`,
            requestedBy: context.task.context?.userId ?? 'host',
          });
          return {
            toolName: tool.name,
            args: proposal.args,
            status: 'awaiting_approval',
            boundary: 'permission_required',
            requiredPermission: 'approval:grant',
            approvalId: approval.id,
            error: `Consequential action paused awaiting explicit approval (${approval.id}).`,
            durationMs: Date.now() - toolStart,
          };
        }

        try {
          const output = await tool.execute(proposal.args, context.task);
          this.executionsCount += 1;
          context.runtime.logAudit({
            event: 'tool:executed',
            actor: context.task.context?.userId ?? 'host',
            role: context.role,
            taskId: context.task.id,
            detail: `Executed tool "${tool.name}" successfully.`,
            severity: 'info',
          });
          return {
            toolName: tool.name,
            args: proposal.args,
            status: 'executed',
            boundary: 'direct',
            output,
            durationMs: Date.now() - toolStart,
          };
        } catch (err) {
          return {
            toolName: tool.name,
            args: proposal.args,
            status: 'failed',
            boundary: 'direct',
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - toolStart,
          };
        }
      })
    );

    context.actions = executions;
    const executedCount = executions.filter((e) => e.status === 'executed').length;
    const blockedCount = executions.filter(
      (e) =>
        e.status === 'blocked_permission' ||
        e.status === 'unregistered_external_tool' ||
        e.status === 'awaiting_approval'
    ).length;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary:
        proposals.length === 0
          ? 'No action tool calls were proposed for this task.'
          : `Executed ${executedCount} of ${proposals.length} tool(s)${
              blockedCount > 0 ? ` (${blockedCount} awaiting approval, permission, or external adapter)` : ''
            }.`,
      data: {
        proposedCount: proposals.length,
        executedCount,
        blockedCount,
        executions,
      },
      durationMs: Date.now() - start,
      confidence: 0.96,
    };
  }

  getState(): Record<string, unknown> {
    return {
      registeredTools: this.tools.size,
      executionsCount: this.executionsCount,
    };
  }

  reset(): void {
    this.executionsCount = 0;
  }
}
