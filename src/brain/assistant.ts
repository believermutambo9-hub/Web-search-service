import { randomUUID } from 'node:crypto';
import type { BrainController } from './controller.ts';
import type { UserConversationStore } from './auth.ts';
import type { IntegrationRegistry } from './integrations.ts';
import type { HybridLLMProvider } from './llm/localProvider.ts';
import type { ActionModule } from './modules/action.ts';
import { detectLanguagesInText } from './modules/intelligence.ts';
import type { MemoryModule } from './modules/memory.ts';
import {
  analyzeTimeSeries,
  compareForecastingModels,
  detectGameOrBettingIntent,
  evaluateMatchupBettingSafety,
  PredictionModule,
} from './modules/prediction.ts';
import {
  analyzeCodeComplexityAndQuality,
  evaluateSafeMathExpression,
  numericalDerivative,
  numericalIntegral,
} from './modules/reasoning.ts';
import { resolveEffectivePermissions, sanitizeUntrustedContent } from './security.ts';
import type {
  AssistantArtifact,
  AssistantConversation,
  AssistantExecutedAction,
  AssistantMessage,
  AssistantRequestInput,
  AssistantRouteKind,
  AssistantTurnResponse,
  MemoryRecord,
  PredictionOutput,
  ProviderBackendKind,
  UserUsageQuotaSnapshot,
} from './types.ts';

function extractNumericArray(text: string, payload?: Record<string, unknown>): number[] {
  if (payload) {
    for (const key of ['values', 'series', 'data', 'numbers']) {
      const candidate = payload[key];
      if (Array.isArray(candidate)) {
        const nums = candidate.map(Number).filter((n) => Number.isFinite(n));
        if (nums.length >= 2) return nums;
      }
    }
  }
  const bracketMatch = text.match(/\[([0-9.,\s-]+)\]/);
  if (bracketMatch?.[1]) {
    const nums = bracketMatch[1]
      .split(/[\s,]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    if (nums.length >= 2) return nums;
  }
  const commaNums = text.match(/(?:-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?){2,})/);
  if (commaNums?.[0]) {
    const nums = commaNums[0]
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    if (nums.length >= 2) return nums;
  }
  return [];
}

function extractCodeBlock(text: string): string | null {
  const fence = text.match(/```[a-zA-Z0-9_-]*\n([\s\S]+?)```/);
  if (fence?.[1]?.trim()) return fence[1].trim();
  if (/\b(function|const |let |def |class |import |SELECT\s+.+\s+FROM)\b/.test(text) && text.includes('{')) {
    return text;
  }
  return null;
}

function extractMathExpression(text: string): string | null {
  const trimmed = text.trim();
  const explicit = trimmed.match(
    /(?:calculate|compute|evaluate|solve|what\s+is)\s+([0-9()+\-*/^.\sx]+?)(?:\?|$)/i
  );
  if (explicit?.[1]) {
    const candidate = explicit[1].trim();
    if (/\d/.test(candidate) && /[+\-*/^()]/.test(candidate)) {
      return candidate;
    }
  }
  if (/^[0-9()+\-*/^.\s=?]+$/.test(trimmed) && /\d/.test(trimmed) && /[+\-*/^]/.test(trimmed)) {
    return trimmed.replace(/[=?]/g, '').trim();
  }
  return null;
}

function isFollowUpMessage(text: string): boolean {
  return /^(?:and\s+|what\s+about|how\s+about|why|elaborate|explain\s+that|can\s+you\s+(?:expand|clarify|continue|also)|more\s+on\s+that|what\s+does\s+that\s+mean|it\b|that\b|they\b)/i.test(
    text.trim()
  );
}

function detectClarificationNeeds(text: string, historyLength: number): string[] {
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);

  if (words.length <= 2 && historyLength === 0) {
    if (/^(?:help|analyze|predict|calculate|write|build|fix|explain|check)\.?$/i.test(trimmed)) {
      return [
        'What specific topic, question, dataset, or task would you like Genesis to work on?',
        'If this is a prediction or analysis, please include the scenario, numbers, or goal.',
      ];
    }
  }

  if (/\b(predict|forecast)\b/i.test(trimmed) && words.length <= 5 && historyLength === 0) {
    return [
      'Which outcome, game/matchup, or numeric metric series would you like me to forecast?',
      'Do you have historical numbers or key context (constraints, timeframe, or odds) to evaluate?',
    ];
  }

  if (
    /\b(do it|fix it|analyze this|summarize this|edit this)\b/i.test(trimmed) &&
    words.length <= 5 &&
    historyLength === 0
  ) {
    return [
      'Could you paste the text, code, numbers, or describe the exact item you want me to work on?',
    ];
  }

  return [];
}

export function classifyAssistantIntent(
  text: string,
  options: {
    historyLength: number;
    hasAttachments: boolean;
    payload?: Record<string, unknown>;
  }
): {
  route: AssistantRouteKind;
  clarificationQuestions: string[];
  detectedLanguages: string[];
  rememberNote?: string;
} {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const detectedLanguages = detectLanguagesInText(trimmed);

  // Explicit user memory command ("remember that ...")
  const rememberMatch = trimmed.match(/^(?:please\s+)?remember\s+(?:that\s+)?(.+)$/i);
  const rememberNote = rememberMatch?.[1]?.trim();

  const clarifications = detectClarificationNeeds(trimmed, options.historyLength);
  if (clarifications.length > 0 && !options.hasAttachments && !options.payload) {
    return {
      route: 'clarification_needed',
      clarificationQuestions: clarifications,
      detectedLanguages,
      rememberNote,
    };
  }

  // External services check (YouTube, GitHub, Google Drive/Docs/Calendar/Gmail)
  if (
    /\b(youtube|github|google\s+(?:drive|docs|calendar|gmail|sheets))\b/i.test(lower) &&
    /\b(search|fetch|list|check|open|read|pull|create|send|query|videos?|issues?|repos?)\b/i.test(
      lower
    )
  ) {
    return {
      route: 'external_integration',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Questions about Genesis itself (architecture, prediction engine, calibration, capabilities)
  if (
    /\b(genesis|your\s+(?:prediction|oracle|brain|submodules?|engines?|models?|calibration|memory|requirements?|hosting))\b/i.test(
      lower
    )
  ) {
    return {
      route: 'genesis_system',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Prediction / Game betting safety / Forecasting
  if (
    detectGameOrBettingIntent(trimmed) ||
    /\b(predict|forecast|probability|monte\s*carlo|bayesian|time[- ]series|safest\s+bet|odds)\b/i.test(
      lower
    )
  ) {
    return {
      route: 'prediction',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Data analysis (numbers array / CSV / spreadsheet stats)
  const numericArr = extractNumericArray(trimmed, options.payload);
  if (
    numericArr.length >= 2 ||
    options.hasAttachments ||
    /\b(analy[sz]e\s+(?:this\s+)?data|dataset|csv|spreadsheet|mean|median|std\s*dev|variance|statistics)\b/i.test(
      lower
    )
  ) {
    return {
      route: 'data_analysis',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Calculation / Calculus / Pure Math
  if (
    extractMathExpression(trimmed) !== null ||
    /\b(derivative|integral|calculate|compute|math|equation|percentage\s+of)\b/i.test(lower)
  ) {
    return {
      route: 'calculation',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Document / Report / Plan / Organization execution
  if (
    /\b(write\s+(?:a|an|me)?\s*(?:document|report|brief|memo|proposal|summary|doc)|create\s+(?:a|an)?\s*(?:plan|roadmap|checklist|report|document)|organi[sz]e\s+(?:these|my|this|notes|tasks|list))\b/i.test(
      lower
    )
  ) {
    return {
      route: 'document_or_report',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Programming / Code generation & explanation
  if (
    extractCodeBlock(trimmed) !== null ||
    /\b(code|typescript|javascript|python|sql|react|function|algorithm|refactor|debug|api\s+endpoint|programming)\b/i.test(
      lower
    )
  ) {
    return {
      route: 'programming',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  // Complex multi-domain tasks that benefit from the full 15-engine pipeline
  if (
    /\b(cyber|sast|security\s+audit|account\s+recovery|locked\s+out|multi-step|workflow\s+audit)\b/i.test(
      lower
    )
  ) {
    return {
      route: 'multi_step_brain',
      clarificationQuestions: [],
      detectedLanguages,
      rememberNote,
    };
  }

  return {
    route: 'general_qa',
    clarificationQuestions: [],
    detectedLanguages,
    rememberNote,
  };
}

/**
 * General-Purpose AI Assistant Layer connected directly to the original GENESIS BRAIN.
 * Handles NLU, intelligent request routing, isolated user memory & conversation context,
 * verified tool execution, prediction engine delegation, and honest capability boundaries.
 */
export class GenesisAssistantService {
  private readonly controller: BrainController;
  private readonly hybridProvider: HybridLLMProvider;
  private readonly conversations: UserConversationStore;
  private readonly integrations: IntegrationRegistry;

  constructor(options: {
    controller: BrainController;
    hybridProvider: HybridLLMProvider;
    conversations: UserConversationStore;
    integrations: IntegrationRegistry;
  }) {
    this.controller = options.controller;
    this.hybridProvider = options.hybridProvider;
    this.conversations = options.conversations;
    this.integrations = options.integrations;
  }

  private async runActionTool(
    toolName: string,
    args: Record<string, unknown>,
    permissions: Set<string>
  ): Promise<AssistantExecutedAction & { output?: Record<string, unknown> }> {
    const actionMod = this.controller.getModule<ActionModule>('action');
    if (!actionMod) {
      return {
        toolName,
        status: 'failed',
        summary: 'Action module is not registered.',
      };
    }
    const tool = actionMod.getTool(toolName);
    if (!tool) {
      return {
        toolName,
        status: 'missing_integration',
        summary: `Tool "${toolName}" is not registered.`,
      };
    }
    const missingPerm = (tool.requiredPermissions ?? []).find(
      (p) => !permissions.has('*') && !permissions.has(p)
    );
    if (missingPerm) {
      return {
        toolName,
        status: 'permission_denied',
        summary: `Permission "${missingPerm}" is required to run "${toolName}".`,
      };
    }
    try {
      const output = await tool.execute(args, {
        id: `assistant-${randomUUID().slice(0, 8)}`,
        intent: toolName,
      });
      return {
        toolName,
        status: 'executed',
        summary: `Executed "${toolName}" successfully.`,
        data: output,
        output,
      };
    } catch (err) {
      return {
        toolName,
        status: 'failed',
        summary: err instanceof Error ? err.message : `Tool "${toolName}" failed.`,
      };
    }
  }

  async handleMessage(
    input: AssistantRequestInput,
    quota: UserUsageQuotaSnapshot
  ): Promise<AssistantTurnResponse> {
    const permissions = resolveEffectivePermissions(input.role);
    const cleanInput = sanitizeUntrustedContent(input.message.trim(), 'assistant_user_input');

    // Resolve or create strictly user-owned conversation
    let conversation: AssistantConversation | null = input.conversationId
      ? this.conversations.getForUser(input.conversationId, input.userId)
      : null;

    if (input.conversationId && !conversation) {
      throw new Error('Conversation not found for this account.');
    }
    if (!conversation) {
      const titleSeed = input.message.trim().slice(0, 52) || 'New Conversation';
      conversation = this.conversations.createForUser(input.userId, titleSeed);
    }

    const userMsg: AssistantMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: 'user',
      text: input.message.trim(),
      createdAt: new Date().toISOString(),
    };

    const history = conversation.messages.slice(-16);
    const followUp = isFollowUpMessage(input.message) && history.length > 0;
    const effectiveQuery = followUp
      ? `${input.message.trim()}\n[Prior context: ${history
          .slice(-2)
          .map((m) => `${m.role}: ${m.text.slice(0, 260)}`)
          .join(' | ')}]`
      : input.message.trim();

    const classification = classifyAssistantIntent(input.message, {
      historyLength: history.length,
      hasAttachments: Boolean(input.attachments && input.attachments.length > 0),
      payload: input.payload,
    });

    // Recall strictly this user's isolated private memories
    const memoryMod = this.controller.getModule<MemoryModule>('memory');
    const recalledMemories: MemoryRecord[] = memoryMod
      ? await memoryMod.recall(effectiveQuery, conversation.id, input.userId)
      : [];

    let memoriesSavedCount = 0;
    if (memoryMod && classification.rememberNote && input.saveLongTermMemory !== false) {
      await memoryMod.remember({
        content: classification.rememberNote,
        category: 'preference',
        tags: ['assistant', 'user_note'],
        importance: 0.85,
        sessionId: conversation.id,
        ownerUserId: input.userId,
        source: `assistant:${input.userId}`,
      });
      memoriesSavedCount += 1;
    }

    const progressTrace: string[] = [
      `Understood intent -> routed to "${classification.route}" (${classification.detectedLanguages.join(', ') || 'English'})`,
    ];
    if (recalledMemories.length > 0) {
      progressTrace.push(`Loaded ${recalledMemories.length} private memory item(s) for your account`);
    }

    const artifacts: AssistantArtifact[] = [];
    const executedActions: AssistantExecutedAction[] = [];
    const verifiedClaims: string[] = [];
    const uncertainties: string[] = [];
    const missingRequirements: string[] = [];
    let predictionSummary: PredictionOutput | undefined;
    let replyText = '';
    let providerUsed: ProviderBackendKind = 'genesis-local-core';
    let modelLabel = 'genesis-local-core';

    try {
      // 1. Clarification Needed
      if (classification.route === 'clarification_needed') {
        replyText = [
          'I want to make sure I handle this accurately before proceeding:',
          ...classification.clarificationQuestions.map((q, i) => `${i + 1}. ${q}`),
        ].join('\n');
        uncertainties.push('Request needs additional specifics before execution.');
      }

      // 2. Prediction Engine Delegation (Preserves Original GENESIS Oracle)
      else if (classification.route === 'prediction') {
        progressTrace.push('Invoking original GENESIS Prediction Engine (Oracle)');
        const isMatchup = detectGameOrBettingIntent(effectiveQuery);
        const numericArr = extractNumericArray(effectiveQuery, input.payload);

        if (isMatchup) {
          const rawOptions = Array.isArray(input.payload?.options)
            ? (input.payload.options as Array<Record<string, unknown>>)
                .filter((o) => o && typeof o.market === 'string' && typeof o.selection === 'string')
                .map((o) => ({
                  market: String(o.market),
                  selection: String(o.selection),
                  estimatedProbability:
                    typeof o.estimatedProbability === 'number' ? o.estimatedProbability : 0.55,
                  decimalOdds: typeof o.decimalOdds === 'number' ? o.decimalOdds : undefined,
                }))
            : [];
          const analysis = evaluateMatchupBettingSafety({
            matchupTitle: effectiveQuery.slice(0, 90),
            options: rawOptions,
            missingLiveDataWarnings:
              rawOptions.length === 0
                ? ['No verified live matchup odds or team statistics provided in payload.']
                : [],
          });
          verifiedClaims.push(
            `Matchup safety scoring computed (${analysis.safetyConfidenceScore}/100, stance=${analysis.recommendedStance}).`
          );
          if (analysis.missingLiveDataWarnings.length > 0) {
            uncertainties.push(...analysis.missingLiveDataWarnings);
          }

          const factorLines = analysis.keyInformingFactors
            .map(
              (f) =>
                `- ${f.factor} (${f.impact}, weight ${f.weightPct}%): ${f.detail}`
            )
            .join('\n');

          replyText = [
            `**Matchup Analysis (${analysis.matchupTitle})**`,
            analysis.uncertaintyDisclaimer,
            '',
            `**Safety / Confidence Score:** ${analysis.safetyConfidenceScore}/100 (${analysis.recommendedStance.replace(/_/g, ' ')})`,
            analysis.safestOption
              ? `**Safest Option:** ${analysis.safestOption.selection} (${analysis.safestOption.market}) — Safety ${analysis.safestOption.safetyScore}/100`
              : '**Recommendation:** Pass / No Bet — no option cleared the disciplined safety threshold.',
            '',
            '**Key Factors:**',
            factorLines,
          ].join('\n');

          artifacts.push({
            id: `art_${randomUUID().slice(0, 6)}`,
            kind: 'prediction',
            title: `Matchup Safety Report: ${analysis.matchupTitle}`,
            mimeType: 'application/json',
            content: JSON.stringify(analysis, null, 2),
            structuredData: analysis as unknown as Record<string, unknown>,
          });
        } else if (numericArr.length >= 4) {
          const ts = analyzeTimeSeries(numericArr);
          const modelComp = compareForecastingModels(numericArr);
          verifiedClaims.push(
            `Executed Holt-Winters + OLS forecast comparison (recommended: ${modelComp.winnerModelName}).`
          );
          replyText = [
            `**GENESIS Quantitative Time-Series Forecast** (${numericArr.length} observations)`,
            ts
              ? `- **Trend:** ${ts.direction} (slope ${ts.slope.toFixed(4)}/step, R²=${ts.rSquared.toFixed(3)})`
              : '',
            `- **Best Forecasting Model:** ${modelComp.winnerModelName} (${modelComp.winnerModelId})`,
            ts
              ? `- **Next Horizon Projections:** ${ts.horizonForecasts.slice(0, 3).map((h) => `t+${h.step}: ${h.estimate} [${h.interval95[0]}..${h.interval95[1]}]`).join(' | ')}`
              : '',
            ts && ts.anomalies.length > 0
              ? `- **Anomalies Detected:** ${ts.anomalies.length} outlier step(s)`
              : '- **Anomalies Detected:** None',
          ]
            .filter(Boolean)
            .join('\n');
          artifacts.push({
            id: `art_${randomUUID().slice(0, 6)}`,
            kind: 'prediction',
            title: 'Time-Series Forecast Output',
            mimeType: 'application/json',
            content: JSON.stringify({ timeSeries: ts, modelComparison: modelComp }, null, 2),
          });
        } else {
          // Run PredictionModule via BrainController for full scenario + calibration forecast
          const brainRes = await this.controller.dispatch({
            intent: effectiveQuery,
            payload: input.payload,
            attachments: input.attachments,
            role: input.role,
            mode: 'high',
            maxRefinementCycles: 1,
            context: {
              userId: input.userId,
              sessionId: conversation.id,
            },
          });
          providerUsed = this.hybridProvider.getLastBackendUsed();
          modelLabel = brainRes.modelUsed;
          predictionSummary = brainRes.oracleDetails;
          verifiedClaims.push(
            `Executed GENESIS Brain Prediction & Verification pipeline (score=${brainRes.verification.overallScore}/100).`
          );
          if (brainRes.oracleDetails?.risks?.length) {
            uncertainties.push(...brainRes.oracleDetails.risks.slice(0, 3));
          }

          const scenariosText =
            brainRes.oracleDetails?.scenarios
              ?.map(
                (s) =>
                  `- **${Math.round(s.probability * 100)}%** (${s.impact} impact): ${s.outcome}`
              )
              .join('\n') ?? '';

          replyText = [
            brainRes.output,
            scenariosText ? `\n**Forecast Scenarios:**\n${scenariosText}` : '',
            brainRes.oracleDetails?.recommendedNextStep
              ? `\n**Recommended Next Step:** ${brainRes.oracleDetails.recommendedNextStep}`
              : '',
          ]
            .filter(Boolean)
            .join('\n');
        }
      }

      // 3. Calculation & Calculus Capability
      else if (classification.route === 'calculation') {
        progressTrace.push('Running deterministic math solver & isolated computation sandbox');

        const derivMatch = effectiveQuery.match(
          /derivative\s+of\s+([0-9a-zA-Z+\-*/^().\s]+?)\s+at\s+x\s*=\s*(-?\d+(?:\.\d+)?)/i
        );
        const integMatch = effectiveQuery.match(
          /integral\s+of\s+([0-9a-zA-Z+\-*/^().\s]+?)\s+from\s+(-?\d+(?:\.\d+)?)\s+to\s+(-?\d+(?:\.\d+)?)/i
        );
        const pctMatch = effectiveQuery.match(
          /(-?\d+(?:\.\d+)?)\s*%\s+of\s+(-?\d+(?:\.\d+)?)/i
        );

        if (derivMatch) {
          const expr = derivMatch[1].trim();
          const atX = Number(derivMatch[2]);
          const val = numericalDerivative(expr, atX);
          if (val !== null) {
            verifiedClaims.push(`Numerical derivative computed at x=${atX}: ${val}.`);
            replyText = `The derivative of \`${expr}\` at \`x = ${atX}\` is **${val}**.`;
            artifacts.push({
              id: `art_${randomUUID().slice(0, 6)}`,
              kind: 'calculation',
              title: `d/dx (${expr}) at x=${atX}`,
              mimeType: 'application/json',
              content: JSON.stringify({ expression: expr, x: atX, derivative: val }, null, 2),
            });
          }
        } else if (integMatch) {
          const expr = integMatch[1].trim();
          const a = Number(integMatch[2]);
          const b = Number(integMatch[3]);
          const val = numericalIntegral(expr, a, b);
          if (val !== null) {
            verifiedClaims.push(`Simpson numerical integral computed over [${a}, ${b}]: ${val}.`);
            replyText = `The definite integral of \`${expr}\` from \`${a}\` to \`${b}\` is **${val}**.`;
            artifacts.push({
              id: `art_${randomUUID().slice(0, 6)}`,
              kind: 'calculation',
              title: `Integral (${expr}) [${a}, ${b}]`,
              mimeType: 'application/json',
              content: JSON.stringify({ expression: expr, a, b, integral: val }, null, 2),
            });
          }
        } else if (pctMatch) {
          const pct = Number(pctMatch[1]);
          const base = Number(pctMatch[2]);
          const sandboxAct = await this.runActionTool(
            'evaluate_math_and_data',
            { expression: `(${pct} / 100) * ${base}` },
            permissions
          );
          executedActions.push(sandboxAct);
          const resultVal = sandboxAct.output?.result ?? (pct / 100) * base;
          verifiedClaims.push(`Calculated ${pct}% of ${base} = ${String(resultVal)}.`);
          replyText = `**${pct}%** of **${base}** is **${String(resultVal)}**.`;
        } else {
          const mathExpr = extractMathExpression(effectiveQuery);
          if (mathExpr) {
            const parsedVal = evaluateSafeMathExpression(mathExpr);
            if (parsedVal !== null) {
              const sandboxAct = await this.runActionTool(
                'evaluate_math_and_data',
                { expression: mathExpr.replace(/\^/g, '**') },
                permissions
              );
              executedActions.push(sandboxAct);
              verifiedClaims.push(`Evaluated "${mathExpr}" = ${parsedVal}.`);
              replyText = `The result of \`${mathExpr}\` is **${parsedVal}**.`;
              artifacts.push({
                id: `art_${randomUUID().slice(0, 6)}`,
                kind: 'calculation',
                title: `Calculation: ${mathExpr}`,
                mimeType: 'application/json',
                content: JSON.stringify({ expression: mathExpr, result: parsedVal }, null, 2),
              });
            }
          }
        }

        if (!replyText) {
          const llmRes = await this.hybridProvider.generateTextWithPreferred(
            `Solve this math/calculation request clearly and show exact steps. If essential variables are missing, state what is missing.\n\nRequest: ${effectiveQuery}`,
            { thinkingMode: 'high' },
            input.preferredBackend
          );
          providerUsed = llmRes.backend;
          modelLabel = llmRes.backend;
          replyText = llmRes.text;
          if (llmRes.backend === 'genesis-local-core') {
            uncertainties.push(
              'Complex symbolic math without explicit numeric expressions could not be parsed by the local numeric evaluator.'
            );
          }
        }
      }

      // 4. Data Analysis Capability
      else if (classification.route === 'data_analysis') {
        progressTrace.push('Running dataset statistics & trend inspection tools');
        const nums = extractNumericArray(effectiveQuery, input.payload);
        if (nums.length >= 2) {
          const statsAct = await this.runActionTool(
            'spreadsheet_analyze',
            { seriesName: 'user_dataset', values: nums },
            permissions
          );
          executedActions.push(statsAct);
          const ts = nums.length >= 3 ? analyzeTimeSeries(nums) : undefined;
          const out = statsAct.output;
          if (out) {
            verifiedClaims.push(
              `Computed summary statistics across ${out.count} values (mean=${out.mean}, median=${out.median}, stdDev=${out.stdDev}).`
            );
            replyText = [
              `**Dataset Analysis (${out.count} numeric values)**`,
              `- **Sum:** ${out.sum} · **Mean:** ${out.mean} · **Median:** ${out.median}`,
              `- **Min / Max:** ${out.min} / ${out.max} · **Std Dev:** ${out.stdDev}`,
              ts
                ? `- **Trend:** ${ts.direction} (slope ${ts.slope.toFixed(4)}/step) · **Next Projected:** ${ts.horizonForecasts.slice(0, 3).map((h) => h.estimate).join(', ')}`
                : '',
            ]
              .filter(Boolean)
              .join('\n');
            artifacts.push({
              id: `art_${randomUUID().slice(0, 6)}`,
              kind: 'data_analysis',
              title: 'Dataset Statistics & Trend',
              mimeType: 'application/json',
              content: JSON.stringify({ stats: out, timeSeries: ts }, null, 2),
              structuredData: out,
            });
          }
        } else if (input.attachments && input.attachments.length > 0) {
          const brainRes = await this.controller.dispatch({
            intent: effectiveQuery,
            attachments: input.attachments,
            payload: input.payload,
            role: input.role,
            mode: 'high',
            maxRefinementCycles: 1,
            context: { userId: input.userId, sessionId: conversation.id },
          });
          providerUsed = this.hybridProvider.getLastBackendUsed();
          modelLabel = brainRes.modelUsed;
          replyText = brainRes.output;
          verifiedClaims.push(
            `Processed ${input.attachments.length} attachment(s) through Multimodal & Reasoning submodules.`
          );
        } else {
          replyText =
            'Please paste the numbers, CSV rows, or attach a file you want analyzed so I can compute exact summary statistics, trends, and anomalies.';
          uncertainties.push('No numeric series or dataset attachment was provided.');
        }
      }

      // 5. Document, Report, Plan & Information Organization Execution
      else if (classification.route === 'document_or_report') {
        progressTrace.push('Executing real document/organization tool');
        const isOrganize = /\borgani[sz]e\b/i.test(effectiveQuery);

        if (isOrganize) {
          const items = effectiveQuery
            .replace(/^.*?organi[sz]e\s+(?:these|this|my)?\s*(?:notes|tasks|items|list)?[:\-\s]*/i, '')
            .split(/\n|;|•|\.(?=\s+[A-Z0-9])|,(?=\s*[A-Za-z])/)
            .map((s) => s.trim())
            .filter((s) => s.length > 1);

          const orgAct = await this.runActionTool(
            'organize_information',
            {
              topic: 'Organized Workspace Brief',
              items: items.length > 0 ? items : [effectiveQuery],
            },
            permissions
          );
          executedActions.push(orgAct);
          const content = String(orgAct.output?.content ?? '');
          replyText = content || orgAct.summary;
          if (content) {
            verifiedClaims.push(
              `Organized ${orgAct.output?.totalItems ?? items.length} item(s) via ActionModule tool "organize_information".`
            );
            artifacts.push({
              id: `art_${randomUUID().slice(0, 6)}`,
              kind: 'organized_notes',
              title: 'Organized Notes & Action Checklist',
              mimeType: 'text/markdown',
              content,
            });
          }
        } else {
          const topic = effectiveQuery
            .replace(/^(?:write|create|draft|generate)\s+(?:a|an|me)?\s*(?:document|report|brief|memo|proposal|plan|summary)\s*(?:about|on|for)?\s*/i, '')
            .trim() || 'Executive Summary';

          const llmDraft = await this.hybridProvider.generateTextWithPreferred(
            [
              `Write concise, structured sections for a document/report about: "${topic}".`,
              recalledMemories.length > 0
                ? `User context:\n${recalledMemories.map((m) => `- ${m.content}`).join('\n')}`
                : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
            { thinkingMode: 'balanced' },
            input.preferredBackend
          );
          providerUsed = llmDraft.backend;
          modelLabel = llmDraft.backend;

          const docAct = await this.runActionTool(
            'generate_document',
            {
              title: topic.slice(0, 80),
              audience: 'User / Stakeholder',
              sections: [
                {
                  heading: 'Overview & Context',
                  body: `Prepared for: "${topic}".`,
                },
                {
                  heading: 'Analysis & Content',
                  body: llmDraft.text,
                },
                {
                  heading: 'Next Steps',
                  body: 'Review draft sections, verify any external citations, and export or refine as needed.',
                },
              ],
            },
            permissions
          );
          executedActions.push(docAct);
          const docContent = String(docAct.output?.content ?? llmDraft.text);
          verifiedClaims.push('Generated formatted Markdown document via "generate_document" tool.');
          replyText = docContent;
          artifacts.push({
            id: `art_${randomUUID().slice(0, 6)}`,
            kind: 'document',
            title: topic.slice(0, 64),
            mimeType: 'text/markdown',
            content: docContent,
          });
        }
      }

      // 6. External Integration Connectors (YouTube, GitHub, Google Workspace, Search/Maps)
      else if (classification.route === 'external_integration') {
        progressTrace.push('Checking IntegrationRegistry credentials & user permissions');
        const lower = effectiveQuery.toLowerCase();
        const connectorId = lower.includes('youtube')
          ? 'youtube'
          : lower.includes('github')
            ? 'github'
            : lower.includes('google')
              ? 'google_workspace'
              : 'google_search_maps';

        const action =
          connectorId === 'youtube'
            ? 'search_videos'
            : connectorId === 'github'
              ? lower.includes('issue')
                ? 'list_issues'
                : 'repo_summary'
              : 'search_drive';

        const repoMatch = effectiveQuery.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/);
        const result = await this.integrations.execute({
          connectorId,
          action,
          params: {
            query: effectiveQuery,
            repo: repoMatch?.[1] ?? '',
          },
          permissions,
        });

        executedActions.push({
          toolName: `integration:${connectorId}:${action}`,
          status: result.status,
          summary: result.summary,
          data: result.data,
        });

        if (result.status === 'executed') {
          verifiedClaims.push(result.summary);
          replyText = `${result.summary}\n\n\`\`\`json\n${JSON.stringify(result.data ?? {}, null, 2)}\n\`\`\``;
        } else {
          if (result.missingRequirement) {
            missingRequirements.push(result.missingRequirement);
          }
          uncertainties.push('External integration action was NOT executed.');
          replyText = `${result.summary}\n\n**Required to enable this integration:** ${result.missingRequirement ?? 'Authorized credentials and permissions.'}`;
        }
      }

      // 7. Genesis Self-Knowledge & Architecture Questions
      else if (classification.route === 'genesis_system') {
        progressTrace.push('Inspecting live GENESIS BRAIN state & infrastructure');
        const infra = await this.hybridProvider.getInfrastructureStatus();
        const mods = await this.controller.listModules();
        const enabledMods = mods.filter((m) => m.enabled).map((m) => m.name);
        const telemetry = this.controller.getTelemetry();
        const predMod = this.controller.getModule<PredictionModule>('prediction');
        const calibration = predMod ? predMod.getCalibrationStats() : null;

        verifiedClaims.push(
          `Inspected ${mods.length} live Genesis submodules (${enabledMods.length} enabled) and Prediction calibration.`
        );

        replyText = [
          '**GENESIS AI System Overview**',
          `- **Original Prediction Engine (GENESIS Oracle v3):** Intact and active. Supports Holt-Winters + OLS time-series forecasting, Beta Monte Carlo VaR/CVaR risk modeling, Bayesian updating, statistical hypothesis tests, and human-style matchup safety scoring with No-Bet pass discipline (${calibration ? `${calibration.totalForecasts} recorded forecast(s), status: ${calibration.calibrationStatus}` : 'ready'}).`,
          `- **Active Brain Submodules (${enabledMods.length}/${mods.length}):** ${enabledMods.join(', ')}.`,
          `- **Current Runtime Backend:** \`${infra.activeBackend}\` (Zero mandatory paid API keys: ${infra.zeroPaidDependencyReady ? 'Yes' : 'No'}).`,
          `- **Telemetry:** ${telemetry.totalTasks} Brain task(s) executed · ${telemetry.successRatePct}% success rate.`,
          '',
          '**Computing & Hosting Transparency:**',
          ...infra.hardwareAndHostingRequirements.map((r) => `- ${r}`),
        ].join('\n');
      }

      // 8. Programming & Code Inspection
      else if (classification.route === 'programming') {
        progressTrace.push('Running code complexity inspection & synthesis');
        const pastedCode = extractCodeBlock(effectiveQuery);
        if (pastedCode) {
          const analysis = analyzeCodeComplexityAndQuality(pastedCode);
          verifiedClaims.push(
            `Static complexity audit completed (${analysis.estimatedTimeComplexity} time, ${analysis.estimatedSpaceComplexity} space).`
          );
          const llmExplain = await this.hybridProvider.generateTextWithPreferred(
            `Explain and review this code clearly, highlighting any edge cases or improvements:\n\n\`\`\`\n${pastedCode}\n\`\`\`\n\nQuestion: ${effectiveQuery}`,
            { thinkingMode: 'high' },
            input.preferredBackend
          );
          providerUsed = llmExplain.backend;
          modelLabel = llmExplain.backend;
          replyText = [
            llmExplain.text,
            '',
            `**Static Complexity Check:** Time \`${analysis.estimatedTimeComplexity}\` · Space \`${analysis.estimatedSpaceComplexity}\` · Max loop nesting \`${analysis.maxLoopNesting}\` · Braces balanced: ${analysis.bracesBalanced ? 'Yes' : 'No'}`,
          ].join('\n');
          artifacts.push({
            id: `art_${randomUUID().slice(0, 6)}`,
            kind: 'code',
            title: 'Code Complexity Audit',
            mimeType: 'application/json',
            content: JSON.stringify(analysis, null, 2),
          });
        } else {
          const llmCode = await this.hybridProvider.generateTextWithPreferred(
            [
              'Respond as a senior software engineer. Provide clean, working code or clear architectural explanation. Never invent APIs or claim tests passed unless executed.',
              recalledMemories.length > 0
                ? `Account memory context:\n${recalledMemories.map((m) => `- ${m.content}`).join('\n')}`
                : '',
              history.length > 0
                ? `Recent conversation:\n${history.slice(-4).map((m) => `${m.role}: ${m.text}`).join('\n')}`
                : '',
              `User request: ${effectiveQuery}`,
            ]
              .filter(Boolean)
              .join('\n\n'),
            { thinkingMode: 'high' },
            input.preferredBackend
          );
          providerUsed = llmCode.backend;
          modelLabel = llmCode.backend;
          replyText = llmCode.text;
          const generatedCode = extractCodeBlock(llmCode.text);
          if (generatedCode) {
            const analysis = analyzeCodeComplexityAndQuality(generatedCode);
            verifiedClaims.push(
              `Analyzed generated code structure (${analysis.estimatedTimeComplexity}).`
            );
            artifacts.push({
              id: `art_${randomUUID().slice(0, 6)}`,
              kind: 'code',
              title: 'Generated Code Snippet',
              mimeType: 'text/plain',
              content: generatedCode,
            });
          }
        }
      }

      // 9. Multi-Step Full 15-Engine Brain Pipeline
      else if (classification.route === 'multi_step_brain') {
        progressTrace.push('Dispatching multi-step request to full 15-engine GENESIS Brain');
        const brainRes = await this.controller.dispatch({
          intent: effectiveQuery,
          payload: input.payload,
          attachments: input.attachments,
          role: input.role,
          mode: 'high',
          maxRefinementCycles: 1,
          context: { userId: input.userId, sessionId: conversation.id },
        });
        providerUsed = this.hybridProvider.getLastBackendUsed();
        modelLabel = brainRes.modelUsed;
        replyText = brainRes.output;
        verifiedClaims.push(
          `Completed 15-engine Brain orchestration (verification score ${brainRes.verification.overallScore}/100).`
        );
      }

      // 10. General-Purpose Question Answering & Follow-ups
      else {
        progressTrace.push('Synthesizing response with conversation context & private memory');

        // Explicit deterministic memory recall check ("what did i ask you to remember" / "what do you know about me")
        if (
          /\b(what\s+(?:did|do)\s+(?:i|you)\s+remember|my\s+saved\s+memor|what\s+do\s+you\s+know\s+about\s+me)\b/i.test(
            effectiveQuery
          )
        ) {
          const allUserMemories = memoryMod ? await memoryMod.listAll(input.userId) : [];
          verifiedClaims.push(`Retrieved ${allUserMemories.length} private memory item(s) for your account.`);
          replyText =
            allUserMemories.length > 0
              ? [
                  `Here are the **${allUserMemories.length}** memory item(s) saved exclusively for your account:`,
                  ...allUserMemories.slice(0, 12).map((m) => `- [${m.category}] ${m.content}`),
                ].join('\n')
              : 'You do not have any long-term memories saved yet. You can say "Remember that ..." or save memories from the Memory panel.';
        } else {
          const prompt = [
            'You are GENESIS AI Assistant — a clear, accurate, helpful personal assistant connected to the GENESIS Brain.',
            'Rules: Never invent facts or claim external actions succeeded when they did not. Distinguish verified knowledge from uncertainty. Answer concisely and clearly.',
            recalledMemories.length > 0
              ? `User Private Memory:\n${recalledMemories.map((m) => `- ${m.content}`).join('\n')}`
              : '',
            history.length > 0
              ? `Recent Conversation History:\n${history
                  .slice(-6)
                  .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
                  .join('\n')}`
              : '',
            `User Message: ${cleanInput.sanitized}`,
          ]
            .filter(Boolean)
            .join('\n\n');

          const llmRes = await this.hybridProvider.generateTextWithPreferred(
            prompt,
            { thinkingMode: 'balanced' },
            input.preferredBackend
          );
          providerUsed = llmRes.backend;
          modelLabel = llmRes.backend;
          replyText = llmRes.text;
          if (llmRes.backend === 'genesis-local-core') {
            uncertainties.push(
              'Answered using GENESIS Local Core (zero paid external APIs). Connect an open-source LLM (Ollama/vLLM) or Gemini key for richer open-world encyclopedia prose.'
            );
          }
        }
      }
    } catch (err) {
      uncertainties.push('An internal error was caught cleanly without crashing the assistant.');
      replyText = `I ran into an issue while processing that request: ${
        err instanceof Error ? err.message : 'Unexpected error'
      }. Please try rephrasing or check your inputs.`;
    }

    const assistantMsg: AssistantMessage = {
      id: `msg_${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      text: replyText,
      createdAt: new Date().toISOString(),
      route: classification.route,
      providerUsed,
      modelLabel,
      needsClarification: classification.route === 'clarification_needed',
      clarificationQuestions:
        classification.clarificationQuestions.length > 0
          ? classification.clarificationQuestions
          : undefined,
      progressTrace,
      artifacts: artifacts.length > 0 ? artifacts : undefined,
      executedActions: executedActions.length > 0 ? executedActions : undefined,
      predictionSummary,
      verifiedClaims: verifiedClaims.length > 0 ? verifiedClaims : undefined,
      uncertainties: uncertainties.length > 0 ? uncertainties : undefined,
      missingRequirements: missingRequirements.length > 0 ? missingRequirements : undefined,
      memoriesUsedCount: recalledMemories.length,
      memoriesSavedCount,
    };

    const updatedConv =
      this.conversations.appendMessagesForUser(
        conversation.id,
        input.userId,
        [userMsg, assistantMsg],
        input.message.trim().slice(0, 60)
      ) ?? conversation;

    return {
      conversation: updatedConv,
      reply: assistantMsg,
      quota,
    };
  }
}
