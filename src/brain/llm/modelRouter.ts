import { createHash } from 'node:crypto';
import type {
  AudioTranscriptionResult,
  BrainModel,
  ChatTurnRequest,
  ChatTurnResponse,
  GroundedMapsResponse,
  GroundedSearchResponse,
  ImageAspectRatio,
  ImageGenerationResult,
  ImageResolutionSize,
  LLMGenerateOptions,
  LLMProvider,
  ModelCollaborationComparison,
  ModelPerformanceMetric,
  ThinkingMode,
  VideoAspectRatio,
  VideoGenerationResult,
} from '../types.ts';
import type { TelemetryMonitor } from '../telemetry.ts';

export interface ModelSpec {
  id: BrainModel;
  requiresPaidKey: boolean;
  supportsXHigh: boolean;
  relativeCostPer1kCharsUsd: number;
  strengths: string[];
  fallbackTo?: BrainModel;
}

export const MODEL_CATALOG: Record<BrainModel, ModelSpec> = {
  'gemini-4-hydrogen': {
    id: 'gemini-4-hydrogen',
    requiresPaidKey: false,
    supportsXHigh: true,
    relativeCostPer1kCharsUsd: 0.00025,
    strengths: ['general', 'reasoning', 'multimodal', 'grounding', 'xhigh'],
    fallbackTo: 'gemini-3.1-flash-lite',
  },
  'gemini-3.1-flash-lite': {
    id: 'gemini-3.1-flash-lite',
    requiresPaidKey: false,
    supportsXHigh: false,
    relativeCostPer1kCharsUsd: 0.00008,
    strengths: ['fast', 'classification', 'verification', 'low_cost'],
    fallbackTo: 'gemini-4-hydrogen',
  },
  'gemini-4-neon': {
    id: 'gemini-4-neon',
    requiresPaidKey: true,
    supportsXHigh: true,
    relativeCostPer1kCharsUsd: 0.0012,
    strengths: ['programming', 'mathematics', 'science', 'xhigh'],
    fallbackTo: 'gemini-4-hydrogen',
  },
  'gemini-4-carbon': {
    id: 'gemini-4-carbon',
    requiresPaidKey: true,
    supportsXHigh: false,
    relativeCostPer1kCharsUsd: 0.0024,
    strengths: ['deep_proofs', 'security_audit', 'architecture'],
    fallbackTo: 'gemini-4-hydrogen',
  },
};

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

interface InternalModelStats {
  calls: number;
  successes: number;
  errors: number;
  totalLatencyMs: number;
  totalCostUsd: number;
}

function hashKey(prefix: string, payload: string): string {
  return `${prefix}:${createHash('sha256').update(payload).digest('hex').slice(0, 24)}`;
}

function isFallbackEligibleError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  // Never mask missing GEMINI_API_KEY configuration errors
  if (msg.includes('gemini_api_key is not configured')) return false;
  return (
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('503') ||
    msg.includes('500') ||
    msg.includes('unavailable') ||
    msg.includes('not_found') ||
    msg.includes('404') ||
    msg.includes('permission_denied') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('deadline_exceeded') ||
    msg.includes('econnreset')
  );
}

function tokenizeSignificant(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9.\-_ ]+/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 4)
  );
}

function extractNumbers(text: string): number[] {
  const matches = text.match(/-?\d+(?:\.\d+)?/g) ?? [];
  return matches.map(Number).filter((n) => Number.isFinite(n)).slice(0, 12);
}

/**
 * Multi-Provider & Dynamic Model Router implementing LLMProvider.
 * Evaluates capability, cost, and observed per-model performance benchmarks,
 * supports multi-model collaboration & disagreement detection, executes fallback
 * chains on transient/quota failures, and maintains a bounded TTL cache.
 */
export class ModelRouter implements LLMProvider {
  readonly name = 'genesis-model-router';
  private readonly primary: LLMProvider;
  private readonly adapters = new Map<string, LLMProvider>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly perfStats = new Map<BrainModel, InternalModelStats>();
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly telemetry?: TelemetryMonitor;

  constructor(options: {
    primary: LLMProvider;
    telemetry?: TelemetryMonitor;
    cacheTtlMs?: number;
    maxCacheEntries?: number;
  }) {
    this.primary = options.primary;
    this.adapters.set(options.primary.name, options.primary);
    this.telemetry = options.telemetry;
    this.cacheTtlMs = options.cacheTtlMs ?? 90_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 120;
  }

  registerProviderAdapter(provider: LLMProvider): void {
    this.adapters.set(provider.name, provider);
  }

  listProviders(): string[] {
    return Array.from(this.adapters.keys());
  }

  private recordModelCall(model: BrainModel, latencyMs: number, costUsd: number, ok: boolean): void {
    const cur = this.perfStats.get(model) ?? {
      calls: 0,
      successes: 0,
      errors: 0,
      totalLatencyMs: 0,
      totalCostUsd: 0,
    };
    cur.calls += 1;
    if (ok) cur.successes += 1;
    else cur.errors += 1;
    cur.totalLatencyMs += Math.max(0, latencyMs);
    cur.totalCostUsd += Math.max(0, costUsd);
    this.perfStats.set(model, cur);
  }

  getModelPerformanceStats(): ModelPerformanceMetric[] {
    const models: BrainModel[] = [
      'gemini-4-hydrogen',
      'gemini-3.1-flash-lite',
      'gemini-4-neon',
      'gemini-4-carbon',
    ];
    return models.map((m) => {
      const s = this.perfStats.get(m);
      if (!s || s.calls === 0) {
        return {
          model: m,
          calls: 0,
          successes: 0,
          errors: 0,
          avgLatencyMs: 0,
          avgCostUsd: MODEL_CATALOG[m].relativeCostPer1kCharsUsd,
          qualityScore: 0.9,
        };
      }
      const successRate = s.successes / s.calls;
      const avgLatencyMs = Math.round(s.totalLatencyMs / s.calls);
      const latencyBonus = Math.max(0, 1 - avgLatencyMs / 15_000) * 0.15;
      return {
        model: m,
        calls: s.calls,
        successes: s.successes,
        errors: s.errors,
        avgLatencyMs,
        avgCostUsd: Number((s.totalCostUsd / s.calls).toFixed(6)),
        qualityScore: Number(Math.min(1, Math.max(0.1, successRate * 0.85 + latencyBonus)).toFixed(3)),
      };
    });
  }

  private isModelDegraded(model: BrainModel): boolean {
    const s = this.perfStats.get(model);
    if (!s || s.calls < 3) return false;
    return s.errors / s.calls > 0.4;
  }

  selectOptimalModel(input: {
    requestedModel?: BrainModel;
    defaultModel: BrainModel;
    thinkingMode: ThinkingMode;
    domain?: string;
    hasMultimodal?: boolean;
    permissionsGranted: Set<string>;
  }): { model: BrainModel; reason: string } {
    if (input.requestedModel) {
      const spec = MODEL_CATALOG[input.requestedModel];
      if (
        spec?.requiresPaidKey &&
        !input.permissionsGranted.has('*') &&
        !input.permissionsGranted.has('model:paid_tier')
      ) {
        return {
          model: input.defaultModel,
          reason: `Requested "${input.requestedModel}" requires "model:paid_tier" permission; routed safely to "${input.defaultModel}".`,
        };
      }
      return {
        model: input.requestedModel,
        reason: `Explicitly selected "${input.requestedModel}" by host caller.`,
      };
    }

    const paidAllowed =
      input.permissionsGranted.has('*') || input.permissionsGranted.has('model:paid_tier');

    let candidate: BrainModel = input.defaultModel;
    let reason = `Routed to "${input.defaultModel}" (${input.thinkingMode} depth, multimodal & XHIGH capable).`;

    if (input.thinkingMode === 'fast' && !input.hasMultimodal) {
      candidate = 'gemini-3.1-flash-lite';
      reason = 'Low-latency/fast mode without heavy media routed to cost-efficient flash-lite.';
    } else if (
      paidAllowed &&
      (input.domain === 'programming' || input.domain === 'mathematics' || input.domain === 'science')
    ) {
      candidate = 'gemini-4-neon';
      reason = `Domain "${input.domain}" routed to specialized STEM/coding model gemini-4-neon.`;
    } else if (paidAllowed && (input.domain === 'security' || input.domain === 'cyber')) {
      candidate = 'gemini-4-carbon';
      reason = `Domain "${input.domain}" routed to deep audit model gemini-4-carbon.`;
    }

    if (this.isModelDegraded(candidate)) {
      const healthyFallback = MODEL_CATALOG[candidate]?.fallbackTo ?? input.defaultModel;
      return {
        model: healthyFallback,
        reason: `${reason} Steered to "${healthyFallback}" due to elevated observed failure rate on "${candidate}".`,
      };
    }

    return { model: candidate, reason };
  }

  /**
   * Independent multi-model collaboration & disagreement detector:
   * compares a primary answer with a secondary specialist/challenger model response.
   */
  async collaborateAndCompare(input: {
    prompt: string;
    primaryModel: BrainModel;
    primaryText: string;
    permissionsGranted: Set<string>;
    systemInstruction?: string;
  }): Promise<ModelCollaborationComparison> {
    const paidAllowed =
      input.permissionsGranted.has('*') || input.permissionsGranted.has('model:paid_tier');
    const secondaryModel: BrainModel =
      input.primaryModel === 'gemini-4-hydrogen'
        ? paidAllowed
          ? 'gemini-4-neon'
          : 'gemini-3.1-flash-lite'
        : 'gemini-4-hydrogen';

    const secondaryProvider =
      Array.from(this.adapters.values()).find((p) => p.name !== this.primary.name) ?? this.primary;

    let secondaryText = '';
    try {
      secondaryText = await secondaryProvider.generateText(input.prompt, {
        model: secondaryModel,
        thinkingMode: secondaryModel === 'gemini-3.1-flash-lite' ? 'fast' : 'balanced',
        bypassCache: true,
        systemInstruction:
          input.systemInstruction ??
          'Provide an independent, concise technical verification and alternative answer.',
      });
    } catch {
      return {
        primaryModel: input.primaryModel,
        secondaryModel,
        agreementScore: 1,
        disagreementDetected: false,
        disagreementTopics: [],
        synthesizedSummary: 'Secondary challenger model unavailable; retained primary model synthesis.',
      };
    }

    const tokA = tokenizeSignificant(input.primaryText);
    const tokB = tokenizeSignificant(secondaryText);
    const union = new Set([...tokA, ...tokB]);
    let intersection = 0;
    for (const t of tokA) {
      if (tokB.has(t)) intersection += 1;
    }
    const jaccard = union.size > 0 ? intersection / union.size : 1;

    const numsA = extractNumbers(input.primaryText);
    const numsB = extractNumbers(secondaryText);
    const disagreementTopics: string[] = [];

    if (numsA.length > 0 && numsB.length > 0) {
      const mismatch = numsA.some((a) => !numsB.some((b) => Math.abs(a - b) <= Math.max(0.05, Math.abs(a) * 0.1)));
      if (mismatch) {
        disagreementTopics.push(
          `Quantitative values diverge between ${input.primaryModel} (${numsA.slice(0, 3).join(', ')}) and ${secondaryModel} (${numsB.slice(0, 3).join(', ')}).`
        );
      }
    }

    const negA = /\b(cannot|impossible|unsafe|false|not feasible|reject)\b/i.test(input.primaryText);
    const negB = /\b(cannot|impossible|unsafe|false|not feasible|reject)\b/i.test(secondaryText);
    if (negA !== negB) {
      disagreementTopics.push(
        `Feasibility/polarity stance differs between ${input.primaryModel} and ${secondaryModel}.`
      );
    }

    const agreementScore = Number(
      Math.max(0, Math.min(1, jaccard * 0.7 + (disagreementTopics.length === 0 ? 0.3 : 0.05))).toFixed(3)
    );
    const disagreementDetected = disagreementTopics.length > 0 || agreementScore < 0.35;

    return {
      primaryModel: input.primaryModel,
      secondaryModel,
      agreementScore,
      disagreementDetected,
      disagreementTopics,
      synthesizedSummary: disagreementDetected
        ? `Cross-model comparison (${input.primaryModel} vs ${secondaryModel}) flagged divergence (agreement ${Math.round(
            agreementScore * 100
          )}%): ${disagreementTopics.join(' ') || 'divergent terminology/framing'}.`
        : `Cross-model comparison (${input.primaryModel} vs ${secondaryModel}) aligned (agreement ${Math.round(
            agreementScore * 100
          )}%).`,
    };
  }

  private getCached<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    // Promote accessed entry to MRU tail for true LRU eviction
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.telemetry?.recordCacheHit();
    return entry.value as T;
  }

  private setCached(key: string, value: unknown): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + this.cacheTtlMs,
    });
  }

  private estimateAndRecordCost(model: BrainModel, inputChars: number, outputChars: number): number {
    const spec = MODEL_CATALOG[model] ?? MODEL_CATALOG['gemini-4-hydrogen'];
    const total1k = Math.max(0.2, (inputChars + outputChars) / 1000);
    const cost = total1k * spec.relativeCostPer1kCharsUsd;
    this.telemetry?.recordCost(cost);
    return cost;
  }

  async generateText(prompt: string, options: LLMGenerateOptions = {}): Promise<string> {
    const targetModel: BrainModel = options.model ?? 'gemini-4-hydrogen';
    const hasBinaryMedia = Boolean(options.attachments?.some((a) => Boolean(a.dataBase64)));
    const key =
      !options.bypassCache && !hasBinaryMedia
        ? hashKey('txt', `${targetModel}:${options.thinkingMode ?? ''}:${options.systemInstruction ?? ''}:${prompt}`)
        : null;

    if (key) {
      const cached = this.getCached<string>(key);
      if (cached !== undefined) return cached;
      this.telemetry?.recordCacheMiss();
    }

    const t0 = Date.now();
    try {
      const text = await this.primary.generateText(prompt, options);
      const cost = this.estimateAndRecordCost(targetModel, prompt.length, text.length);
      this.recordModelCall(targetModel, Date.now() - t0, cost, true);
      if (key) this.setCached(key, text);
      return text;
    } catch (err) {
      this.recordModelCall(targetModel, Date.now() - t0, 0, false);
      const fallback = MODEL_CATALOG[targetModel]?.fallbackTo;
      if (fallback && fallback !== targetModel && isFallbackEligibleError(err)) {
        this.telemetry?.recordFallback();
        const t1 = Date.now();
        const text = await this.primary.generateText(prompt, {
          ...options,
          model: fallback,
        });
        const cost = this.estimateAndRecordCost(fallback, prompt.length, text.length);
        this.recordModelCall(fallback, Date.now() - t1, cost, true);
        return text;
      }
      throw err;
    }
  }

  async generateJson<T extends Record<string, unknown>>(
    prompt: string,
    schema: Record<string, unknown>,
    options: LLMGenerateOptions = {}
  ): Promise<T> {
    const targetModel: BrainModel = options.model ?? 'gemini-4-hydrogen';
    const hasBinaryMedia = Boolean(options.attachments?.some((a) => Boolean(a.dataBase64)));
    const key =
      !options.bypassCache && !hasBinaryMedia
        ? hashKey(
            'json',
            `${targetModel}:${options.thinkingMode ?? ''}:${options.systemInstruction ?? ''}:${JSON.stringify(schema)}:${prompt}`
          )
        : null;

    if (key) {
      const cached = this.getCached<T>(key);
      if (cached !== undefined) return cached;
      this.telemetry?.recordCacheMiss();
    }

    const t0 = Date.now();
    try {
      const parsed = await this.primary.generateJson<T>(prompt, schema, options);
      const cost = this.estimateAndRecordCost(targetModel, prompt.length, JSON.stringify(parsed).length);
      this.recordModelCall(targetModel, Date.now() - t0, cost, true);
      if (key) this.setCached(key, parsed);
      return parsed;
    } catch (err) {
      this.recordModelCall(targetModel, Date.now() - t0, 0, false);
      const fallback = MODEL_CATALOG[targetModel]?.fallbackTo;
      if (fallback && fallback !== targetModel && isFallbackEligibleError(err)) {
        this.telemetry?.recordFallback();
        const t1 = Date.now();
        const parsed = await this.primary.generateJson<T>(prompt, schema, {
          ...options,
          model: fallback,
        });
        const cost = this.estimateAndRecordCost(fallback, prompt.length, JSON.stringify(parsed).length);
        this.recordModelCall(fallback, Date.now() - t1, cost, true);
        return parsed;
      }
      throw err;
    }
  }

  async embed(text: string): Promise<number[] | undefined> {
    if (!this.primary.embed) return undefined;
    const key = hashKey('emb', text.trim());
    const cached = this.getCached<number[]>(key);
    if (cached) return cached;
    this.telemetry?.recordCacheMiss();
    const vec = await this.primary.embed(text);
    if (vec) this.setCached(key, vec);
    return vec;
  }

  async searchGround(query: string, model?: BrainModel): Promise<GroundedSearchResponse> {
    if (!this.primary.searchGround) {
      return { summary: '', sources: [] };
    }
    return this.primary.searchGround(query, model);
  }

  async mapsGround(
    query: string,
    userLocation?: { latitude: number; longitude: number },
    model?: BrainModel
  ): Promise<GroundedMapsResponse> {
    if (!this.primary.mapsGround) {
      return { summary: '', sources: [], places: [] };
    }
    return this.primary.mapsGround(query, userLocation, model);
  }

  async transcribeAudio(input: {
    dataBase64: string;
    mimeType: string;
    prompt?: string;
  }): Promise<AudioTranscriptionResult> {
    if (!this.primary.transcribeAudio) {
      throw new Error('Audio transcription provider method is not configured.');
    }
    return this.primary.transcribeAudio(input);
  }

  async generateOrEditImage(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio?: ImageAspectRatio;
    imageSize?: ImageResolutionSize;
    useSearchGrounding?: boolean;
  }): Promise<ImageGenerationResult> {
    if (!this.primary.generateOrEditImage) {
      throw new Error('Image generation provider method is not configured.');
    }
    return this.primary.generateOrEditImage(input);
  }

  async generateVideo(input: {
    prompt: string;
    imageBase64?: string;
    imageMimeType?: string;
    aspectRatio: VideoAspectRatio;
  }): Promise<VideoGenerationResult> {
    if (!this.primary.generateVideo) {
      throw new Error('Video generation provider method is not configured.');
    }
    return this.primary.generateVideo(input);
  }

  async chatTurn(request: ChatTurnRequest): Promise<ChatTurnResponse> {
    if (!this.primary.chatTurn) {
      throw new Error('Multi-turn chat provider method is not configured.');
    }
    return this.primary.chatTurn(request);
  }
}

