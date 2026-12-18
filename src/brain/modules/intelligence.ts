import { Type } from '@google/genai';
import type {
  BrainModel,
  BrainSubmodule,
  CapabilityDomain,
  GroundingSource,
  IntelligencePlan,
  IntelligenceStrategy,
  MultimodalAttachment,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
  WorkflowStepSpec,
} from '../types.ts';

const INTELLIGENCE_SCHEMA: Record<string, unknown> = {
  type: Type.OBJECT,
  properties: {
    intentCategory: {
      type: Type.STRING,
      description: 'Short category label describing the domain or task type.',
    },
    primaryDomain: {
      type: Type.STRING,
      description:
        'Must be one of: reasoning, programming, research, multimodal, creative, prediction, decision, automation, memory, mathematics, finance, security, cyber, forensics, identity_recovery, science, education, business, communication, external.',
    },
    complexity: {
      type: Type.STRING,
      description: 'Must be one of: low, medium, high.',
    },
    isUnfamiliarOrNovel: {
      type: Type.BOOLEAN,
      description: 'True if the task requires creating a novel multi-step approach rather than a routine response.',
    },
    recommendedMode: {
      type: Type.STRING,
      description: 'Must be one of: fast, balanced, high, xhigh.',
    },
    entities: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Key entities, systems, APIs, or concepts identified in the task.',
    },
    subgoals: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Ordered subgoals needed to resolve the task.',
    },
    requiredModules: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Subset of submodules relevant to this task: security, multimodal, memory, human_social, research, cyber, phoenix_recovery, reasoning, prediction, decision, action, verification, evolution, learning.',
    },
    missingCapabilityGaps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Capabilities, external connectors, or credentials absent from the discovered toolset.',
    },
    knowledgeGaps: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Missing domain facts, constraints, baselines, or measurements needed for higher certainty.',
    },
    synthesizedWorkflow: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING, description: 'Short step ID such as step_1, step_2.' },
          title: { type: Type.STRING, description: 'Concise action title for this workflow step.' },
          domain: {
            type: Type.STRING,
            description:
              'One of: reasoning, programming, research, multimodal, creative, prediction, decision, automation, memory, mathematics, finance, security, cyber, forensics, identity_recovery, science, education, business, communication, external.',
          },
          objective: { type: Type.STRING, description: 'Concrete objective to accomplish in this step.' },
          dependsOn: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'IDs of prior steps this step depends on.',
          },
          parallelGroup: {
            type: Type.STRING,
            description: 'Optional group name for steps that can run concurrently (e.g., research_a).',
          },
          toolName: {
            type: Type.STRING,
            description:
              'Exact name of a registered tool or external tool name if external software/API access is required; empty string otherwise.',
          },
          requiredPermissions: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Permission scopes needed, e.g. code:generate, network:search, automation:execute, sandbox:exec, or empty array.',
          },
        },
        required: ['id', 'title', 'domain', 'objective', 'dependsOn', 'toolName', 'requiredPermissions'],
      },
      description: 'Custom workflow dynamically synthesized for this request (2 to 5 concrete steps).',
    },
    reformulatedPrompt: {
      type: Type.STRING,
      description: 'Clear, unambiguous problem statement enriched with payload and attachment context.',
    },
  },
  required: [
    'intentCategory',
    'primaryDomain',
    'complexity',
    'isUnfamiliarOrNovel',
    'recommendedMode',
    'entities',
    'subgoals',
    'requiredModules',
    'missingCapabilityGaps',
    'synthesizedWorkflow',
    'reformulatedPrompt',
  ],
};

const VALID_DOMAINS = new Set<CapabilityDomain>([
  'reasoning',
  'programming',
  'research',
  'multimodal',
  'creative',
  'prediction',
  'decision',
  'automation',
  'memory',
  'mathematics',
  'finance',
  'security',
  'cyber',
  'forensics',
  'identity_recovery',
  'science',
  'education',
  'business',
  'communication',
  'external',
]);

const VALID_FOLLOWUP_MODULES = new Set<SubmoduleKind>([
  'security',
  'multimodal',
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
]);

function normalizeDomain(value: unknown): CapabilityDomain {
  if (typeof value === 'string' && VALID_DOMAINS.has(value as CapabilityDomain)) {
    return value as CapabilityDomain;
  }
  return 'reasoning';
}

export function detectLanguagesInText(text: string): string[] {
  const langs: string[] = [];
  if (/[a-zA-Z]/.test(text)) langs.push('en/latin');
  if (/[\u4e00-\u9fff]/.test(text)) langs.push('cjk');
  if (/[\u3040-\u30ff]/.test(text)) langs.push('japanese');
  if (/[\uac00-\ud7af]/.test(text)) langs.push('korean');
  if (/[\u0400-\u04ff]/.test(text)) langs.push('cyrillic');
  if (/[\u0600-\u06ff]/.test(text)) langs.push('arabic');
  if (/[\u0900-\u097f]/.test(text)) langs.push('devanagari');
  if (/[àâäéèêëïîôùûüÿçñáíóú¿¡]/i.test(text) && !langs.includes('european_diacritics')) {
    langs.push('european_diacritics');
  }
  return langs.length > 0 ? langs : ['en/latin'];
}

export function analyzeAmbiguityAndKnowledgeGaps(
  intent: string,
  payload?: Record<string, unknown>,
  attachments?: MultimodalAttachment[]
): {
  ambiguityScore: number;
  ambiguityFlags: string[];
  informationRequests: string[];
  knowledgeGaps: string[];
} {
  const trimmed = intent.trim();
  const hasPayload = Boolean(payload && Object.keys(payload).length > 0);
  const hasConcreteContext = Boolean(
    attachments?.length ||
      (payload &&
        (payload.code ||
          payload.system ||
          payload.target ||
          payload.description ||
          payload.numericSeries ||
          payload.series ||
          payload.data ||
          payload.url))
  );
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const ambiguityFlags: string[] = [];
  const informationRequests: string[] = [];
  const knowledgeGaps: string[] = [];

  if (trimmed.length < 36 && !hasPayload && !hasAttachments) {
    ambiguityFlags.push('Brief task statement lacks concrete constraints, metrics, or target environment.');
    informationRequests.push('Specify target system, constraints, and measurable success criteria.');
  }

  if (/\b(fix|improve|optimize|handle|analyze|do)\s+(it|this|that|everything|the\s+thing)\b/i.test(trimmed) && !hasConcreteContext) {
    ambiguityFlags.push('Deictic reference ("it"/"this"/"that") without attached context or system identifier.');
    informationRequests.push('Provide the concrete code snippet, dataset, or system identifier referenced.');
  }

  if (/\b(optimize|reduce|improve)\b/i.test(trimmed) && /\b(cost|latency|risk|accuracy|throughput)\b/i.test(trimmed)) {
    const hasNumericConstraint =
      /\d/.test(trimmed) || Boolean(payload?.numericSeries || payload?.baseline || payload?.target);
    if (!hasNumericConstraint) {
      ambiguityFlags.push('Optimization objective stated without numeric baseline or target bounds.');
      knowledgeGaps.push('Quantitative baseline metrics and target SLA bounds absent.');
    }
  }

  if (
    /\b(maximize|fast|fastest|cheap|cheapest|rapid|quick)\b/i.test(trimmed) &&
    /\b(safest|zero\s+risk|highest\s+quality|minimum\s+cost|lowest\s+risk)\b/i.test(trimmed)
  ) {
    ambiguityFlags.push('Potentially competing objectives without explicit priority weights.');
    informationRequests.push('Clarify priority weights across speed, cost, and safety criteria.');
  }

  if (/\b(forecast|predict|project)\b/i.test(trimmed) && !hasPayload && !hasAttachments) {
    knowledgeGaps.push('No historical time-series array or prior probability supplied in payload.');
  }

  const score = Math.min(
    1,
    Number((ambiguityFlags.length * 0.28 + knowledgeGaps.length * 0.16).toFixed(2))
  );

  return {
    ambiguityScore: score,
    ambiguityFlags,
    informationRequests,
    knowledgeGaps,
  };
}

export function selectIntelligenceStrategy(input: {
  primaryDomain: CapabilityDomain;
  isUnfamiliarOrNovel: boolean;
  ambiguityScore: number;
  hasNumericSeries: boolean;
  hasDecisionOptions: boolean;
  hasAttachments: boolean;
}): IntelligenceStrategy {
  if (input.hasDecisionOptions || input.primaryDomain === 'decision') {
    return 'multi_criteria_mcda';
  }
  if (input.hasNumericSeries || input.primaryDomain === 'prediction' || input.primaryDomain === 'finance') {
    return 'quantitative_ensemble';
  }
  if (
    input.primaryDomain === 'security' ||
    input.primaryDomain === 'cyber' ||
    input.primaryDomain === 'forensics' ||
    input.primaryDomain === 'identity_recovery'
  ) {
    return 'adversarial_verification';
  }
  if (input.hasAttachments && input.primaryDomain === 'multimodal') {
    return 'multimodal_synthesis';
  }
  if (input.isUnfamiliarOrNovel || input.ambiguityScore >= 0.4) {
    return 'first_principles_decomposition';
  }
  return 'causal_root_cause';
}

/**
 * Engine 1 — GENESIS Supreme Intelligence Engine:
 * Model-independent orchestration planner with dynamic capability discovery,
 * multilingual & ambiguity detection, knowledge-gap analysis, adaptive strategy
 * selection, multimodal context comprehension, and DAG workflow synthesis.
 */
export class IntelligenceModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'intelligence';
  readonly name = 'Intelligence';
  readonly description =
    'Dynamic model routing, ambiguity & knowledge-gap detection, strategy selection, capability discovery, and DAG workflow synthesis.';
  readonly version = '5.0.0';
  enabled = true;
  private tasksProcessed = 0;

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const { task, runtime, model, permissionsGranted } = context;

    const detectedLanguages = detectLanguagesInText(task.intent);
    const ambiguityAnalysis = analyzeAmbiguityAndKnowledgeGaps(
      task.intent,
      task.payload,
      task.attachments
    );

    const discovered = runtime.discoverCapabilities(task.intent);
    const capabilityListText = discovered
      .map(
        (c) =>
          `- ${c.name} [${c.domain} | pack=${c.pack ?? 'core'} | boundary=${c.boundary} | perms=${
            c.requiredPermissions.join(',') || 'none'
          }]: ${c.description}`
      )
      .join('\n');

    const evolutionContext =
      context.evolutionDirectives.length > 0
        ? `\nLearned heuristics to consider:\n${context.evolutionDirectives
            .slice(0, 6)
            .map((e, i) => `${i + 1}. (${e.domain}) ${e.rule}`)
            .join('\n')}`
        : '';

    const attachmentSummary = context.multimodalAnalysis?.items.length
      ? `Profiled Multimodal Inputs: ${context.multimodalAnalysis.items
          .map((a) => `${a.name} [${a.modality}: ${a.summary}]`)
          .join('; ')}`
      : task.attachments && task.attachments.length > 0
        ? `Attached Multimodal Inputs: ${task.attachments
            .map((a) => `${a.name} (${a.mimeType})`)
            .join(', ')}`
        : '';

    // Treat external text attachments safely inside data-only boundaries if Security pre-screen hasn't run
    if (!context.securityAudit) {
      const sanitizedIntentCheck = runtime.sanitizeUntrusted(task.intent, 'task_intent');
      if (sanitizedIntentCheck.warnings.length > 0) {
        context.injectionWarnings.push(...sanitizedIntentCheck.warnings);
        runtime.logAudit({
          event: 'security:injection_detected',
          actor: context.task.context?.userId ?? 'host',
          role: context.role,
          taskId: task.id,
          detail: sanitizedIntentCheck.warnings.join('; '),
          severity: 'security',
        });
      }
    }

    const prompt = [
      'Analyze the incoming task, detect ambiguity and knowledge gaps, discover relevant capability packs & tools, and synthesize a tailored DAG workflow.',
      `Task Intent: ${task.intent}`,
      `Detected Script/Language Signals: ${detectedLanguages.join(', ')}`,
      ambiguityAnalysis.ambiguityFlags.length > 0
        ? `Pre-Screened Ambiguity Signals: ${ambiguityAnalysis.ambiguityFlags.join('; ')}`
        : '',
      task.payload && Object.keys(task.payload).length > 0
        ? `Structured Payload: ${JSON.stringify(task.payload)}`
        : '',
      attachmentSummary,
      `Discovered Capabilities & Registered Tools:\n${capabilityListText}`,
      `Permissions Granted (${context.role}): ${Array.from(permissionsGranted).join(', ')}`,
      evolutionContext,
      'IMPORTANT: If a step genuinely requires an external system or tool NOT listed as available above (e.g., querying a live private database, sending real emails, modifying a remote cluster), specify that toolName honestly and set domain="external", and record it in missingCapabilityGaps.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const canSearchGround =
      Boolean(task.groundWithSearch) &&
      (permissionsGranted.has('*') || permissionsGranted.has('network:search')) &&
      Boolean(runtime.llm.searchGround);

    const canMapsGround =
      Boolean(task.groundWithMaps) &&
      (permissionsGranted.has('*') || permissionsGranted.has('network:search')) &&
      Boolean(runtime.llm.mapsGround);

    const [rawPlan, grounded, mapsGrounded] = await Promise.all([
      runtime.llm.generateJson<Record<string, unknown>>(prompt, INTELLIGENCE_SCHEMA, {
        model,
        thinkingMode: 'fast',
        attachments: task.attachments,
        systemInstruction:
          'You are the Intelligence & Dynamic Workflow Synthesizer (Intelligence Engine) of GENESIS BRAIN. Analyze unfamiliar requests from first principles, classify domain/ambiguity, propose novel multi-domain approaches, mark parallelGroup when independent steps can run concurrently, and honestly identify missing external tools, knowledge gaps, or permission boundaries.',
      }),
      canSearchGround && runtime.llm.searchGround
        ? runtime.llm.searchGround(task.intent, model).catch(() => undefined)
        : Promise.resolve(undefined),
      canMapsGround && runtime.llm.mapsGround
        ? runtime.llm.mapsGround(task.intent, task.userLocation, model).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const summarySegments: string[] = [];
    if (grounded?.summary) {
      const sanitizedGround = runtime.sanitizeUntrusted(grounded.summary, 'google_search_grounding');
      summarySegments.push(sanitizedGround.sanitized);
      if (sanitizedGround.warnings.length > 0) {
        context.injectionWarnings.push(...sanitizedGround.warnings);
      }
    }
    if (mapsGrounded?.summary) {
      const sanitizedMaps = runtime.sanitizeUntrusted(mapsGrounded.summary, 'google_maps_grounding');
      summarySegments.push(`[Google Maps Grounding]\n${sanitizedMaps.sanitized}`);
      if (sanitizedMaps.warnings.length > 0) {
        context.injectionWarnings.push(...sanitizedMaps.warnings);
      }
    }
    const groundingSummary = summarySegments.length > 0 ? summarySegments.join('\n\n') : undefined;

    const complexity =
      rawPlan.complexity === 'low' || rawPlan.complexity === 'medium' || rawPlan.complexity === 'high'
        ? rawPlan.complexity
        : 'high';

    const recommendedMode =
      rawPlan.recommendedMode === 'fast' ||
      rawPlan.recommendedMode === 'balanced' ||
      rawPlan.recommendedMode === 'high' ||
      rawPlan.recommendedMode === 'xhigh'
        ? rawPlan.recommendedMode
        : complexity === 'high'
          ? 'xhigh'
          : 'balanced';

    const requiredModules = Array.isArray(rawPlan.requiredModules)
      ? (rawPlan.requiredModules.filter((m): m is SubmoduleKind =>
          typeof m === 'string' && VALID_FOLLOWUP_MODULES.has(m as SubmoduleKind)
        ) as SubmoduleKind[])
      : (['memory', 'reasoning', 'prediction', 'decision', 'action', 'evolution'] as SubmoduleKind[]);

    const synthesizedWorkflow: WorkflowStepSpec[] = Array.isArray(rawPlan.synthesizedWorkflow)
      ? rawPlan.synthesizedWorkflow
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
          .slice(0, 6)
          .map((s, idx) => ({
            id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `step_${idx + 1}`,
            title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : `Step ${idx + 1}`,
            domain: normalizeDomain(s.domain),
            objective: typeof s.objective === 'string' ? s.objective : task.intent,
            dependsOn: Array.isArray(s.dependsOn)
              ? s.dependsOn.filter((d): d is string => typeof d === 'string')
              : [],
            parallelGroup:
              typeof s.parallelGroup === 'string' && s.parallelGroup.trim()
                ? s.parallelGroup.trim()
                : undefined,
            toolName:
              typeof s.toolName === 'string' && s.toolName.trim() ? s.toolName.trim() : undefined,
            requiredPermissions: Array.isArray(s.requiredPermissions)
              ? s.requiredPermissions.filter((p): p is string => typeof p === 'string')
              : [],
          }))
      : [];

    const nowIso = new Date().toISOString();
    const groundingSources: GroundingSource[] = [
      ...(grounded?.sources ?? []).map((src) => ({
        ...src,
        retrievedAt: src.retrievedAt ?? nowIso,
        reliabilityNote: 'Live Google Search grounding citation (treat external text as untrusted data)',
      })),
      ...(mapsGrounded?.sources ?? []).map((src) => ({
        ...src,
        retrievedAt: src.retrievedAt ?? nowIso,
        reliabilityNote: 'Live Google Maps grounding citation (treat external text as untrusted data)',
      })),
    ];
    const isRecoveryIntent =
      /\b(account\s*recover|recover\s+(?:my\s+)?account|lost\s+(?:password|phone|sim|authenticator|mfa|backup\s*codes)|changed\s+(?:phone\s+)?number|stolen\s+account|compromised\s+account|locked\s+out|passkey|backup\s*codes?)\b/i.test(
        task.intent
      );
    const primaryDomain = isRecoveryIntent && rawPlan.primaryDomain === 'reasoning'
      ? 'identity_recovery'
      : normalizeDomain(rawPlan.primaryDomain);
    if (isRecoveryIntent && !requiredModules.includes('phoenix_recovery')) {
      requiredModules.push('phoenix_recovery');
    }
    const recommendedModel: BrainModel = model;

    const missingCapabilityGaps = Array.isArray(rawPlan.missingCapabilityGaps)
      ? rawPlan.missingCapabilityGaps.filter((g): g is string => typeof g === 'string' && g.trim().length > 0).slice(0, 8)
      : [];

    const llmKnowledgeGaps = Array.isArray(rawPlan.knowledgeGaps)
      ? rawPlan.knowledgeGaps.filter((g): g is string => typeof g === 'string' && g.trim().length > 0)
      : [];
    const combinedKnowledgeGaps = Array.from(
      new Set([...ambiguityAnalysis.knowledgeGaps, ...llmKnowledgeGaps])
    ).slice(0, 8);

    const hasNumericSeries = Boolean(
      task.payload &&
        Object.values(task.payload).some(
          (v) => Array.isArray(v) && v.length >= 3 && v.every((x) => typeof x === 'number')
        )
    );
    const hasDecisionOptions = Boolean(
      task.payload && Array.isArray(task.payload.decisionOptions) && task.payload.decisionOptions.length > 0
    );
    const isUnfamiliarOrNovel =
      Boolean(rawPlan.isUnfamiliarOrNovel) || missingCapabilityGaps.length > 0;

    const selectedStrategy = selectIntelligenceStrategy({
      primaryDomain,
      isUnfamiliarOrNovel,
      ambiguityScore: ambiguityAnalysis.ambiguityScore,
      hasNumericSeries,
      hasDecisionOptions,
      hasAttachments: Boolean(task.attachments && task.attachments.length > 0),
    });

    const plan: IntelligencePlan = {
      intentCategory: typeof rawPlan.intentCategory === 'string' ? rawPlan.intentCategory : 'general',
      primaryDomain,
      complexity,
      isUnfamiliarOrNovel,
      recommendedMode,
      recommendedModel,
      detectedLanguages,
      ambiguityScore: ambiguityAnalysis.ambiguityScore,
      ambiguityFlags: ambiguityAnalysis.ambiguityFlags,
      informationRequests: ambiguityAnalysis.informationRequests,
      selectedStrategy,
      knowledgeGaps: combinedKnowledgeGaps,
      entities: Array.isArray(rawPlan.entities)
        ? rawPlan.entities.filter((e): e is string => typeof e === 'string').slice(0, 14)
        : [],
      subgoals: Array.isArray(rawPlan.subgoals)
        ? rawPlan.subgoals.filter((s): s is string => typeof s === 'string').slice(0, 10)
        : [task.intent],
      requiredModules:
        requiredModules.length > 0
          ? requiredModules
          : ['memory', 'reasoning', 'prediction', 'decision', 'action', 'evolution'],
      discoveredCapabilities: discovered.map((d) => d.name),
      missingCapabilityGaps,
      synthesizedWorkflow,
      reformulatedPrompt:
        typeof rawPlan.reformulatedPrompt === 'string' && rawPlan.reformulatedPrompt.trim()
          ? rawPlan.reformulatedPrompt
          : task.intent,
      groundingSummary,
      groundingSources,
      injectionWarnings: context.injectionWarnings.length > 0 ? [...context.injectionWarnings] : undefined,
    };

    context.intelligence = plan;
    this.tasksProcessed += 1;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Domain "${plan.primaryDomain}" (${plan.complexity}, strategy=${selectedStrategy}, ambiguity=${Math.round(
        ambiguityAnalysis.ambiguityScore * 100
      )}%) — ${plan.synthesizedWorkflow.length}-step DAG workflow from ${discovered.length} capabilities${
        missingCapabilityGaps.length > 0 ? ` (${missingCapabilityGaps.length} gap(s))` : ''
      }.`,
      data: { ...plan },
      durationMs: Date.now() - start,
      confidence: Number(Math.max(0.55, 0.94 - ambiguityAnalysis.ambiguityScore * 0.25).toFixed(2)),
    };
  }

  getState(): Record<string, unknown> {
    return {
      tasksProcessed: this.tasksProcessed,
    };
  }

  reset(): void {
    this.tasksProcessed = 0;
  }
}

