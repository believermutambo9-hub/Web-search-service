import { createHash, randomUUID } from 'node:crypto';
import type {
  BrainRuntime,
  BrainSubmodule,
  MemoryCategory,
  MemoryRecord,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';
import { cosineSimilarity, isMemoryExpired, scoreMemoryRelevance } from '../stores/jsonStores.ts';

export interface MemoryStore {
  add(record: MemoryRecord): Promise<MemoryRecord> | MemoryRecord;
  update?(record: MemoryRecord): Promise<MemoryRecord | null> | MemoryRecord | null;
  query(
    queryText: string,
    options?: { limit?: number; sessionId?: string; ownerUserId?: string; queryEmbedding?: number[] }
  ): Promise<MemoryRecord[]> | MemoryRecord[];
  list(): Promise<MemoryRecord[]> | MemoryRecord[];
  remove(id: string): Promise<boolean> | boolean;
  pruneExpired?(nowMs?: number): Promise<number> | number;
  clear(): Promise<void> | void;
}

const VALID_MEMORY_CATEGORIES = new Set<MemoryCategory>([
  'working',
  'short_term',
  'long_term',
  'episodic',
  'semantic',
  'procedural',
  'project',
  'task_history',
  'preference',
  'knowledge',
]);

export function normalizeMemoryCategory(raw: unknown): MemoryCategory {
  if (typeof raw === 'string' && VALID_MEMORY_CATEGORIES.has(raw as MemoryCategory)) {
    return raw as MemoryCategory;
  }
  return 'semantic';
}

function computeContentHash(text: string): string {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2)
  );
}

function stripEmbedding(rec: MemoryRecord): MemoryRecord {
  if (!rec.embedding) return rec;
  const { embedding: _omitted, ...rest } = rec;
  return rest;
}

function detectPotentialContradiction(aText: string, bText: string, sharedTagsCount: number): boolean {
  if (sharedTagsCount === 0) return false;
  const lowerA = aText.toLowerCase();
  const lowerB = bText.toLowerCase();

  // Opposite polarity keywords
  const oppositePairs: Array<[RegExp, RegExp]> = [
    [/\benabled\b|\ballowed\b|\btrue\b/, /\bdisabled\b|\bblocked\b|\bfalse\b/],
    [/\bshould use\b|\balways\b/, /\bnever\b|\bavoid\b|\bdeprecated\b/],
  ];
  for (const [p1, p2] of oppositePairs) {
    if ((p1.test(lowerA) && p2.test(lowerB)) || (p2.test(lowerA) && p1.test(lowerB))) {
      return true;
    }
  }

  // Different numbers (including unit-suffixed numbers like 250ms vs 900ms) on overlapping subject tokens
  const numsA = lowerA.match(/\d+(?:\.\d+)?/g) ?? [];
  const numsB = lowerB.match(/\d+(?:\.\d+)?/g) ?? [];
  if (numsA.length > 0 && numsB.length > 0 && numsA[0] !== numsB[0]) {
    const tokA = tokenize(lowerA);
    const tokB = tokenize(lowerB);
    let overlap = 0;
    for (const t of tokA) if (tokB.has(t)) overlap++;
    if (overlap >= 3) return true;
  }

  return false;
}

/**
 * Default in-memory store supporting all 10 memory categories, versioning updates,
 * TTL retention pruning, and hybrid vector+lexical retrieval.
 */
export class InMemoryKnowledgeStore implements MemoryStore {
  private records: MemoryRecord[] = [];

  constructor(initialRecords: MemoryRecord[] = []) {
    this.records = initialRecords.map((r) => ({
      ...r,
      version: r.version ?? 1,
      contentHash: r.contentHash ?? computeContentHash(r.content),
    }));
  }

  add(record: MemoryRecord): MemoryRecord {
    this.records.unshift(record);
    return record;
  }

  update(updated: MemoryRecord): MemoryRecord | null {
    const idx = this.records.findIndex((r) => r.id === updated.id);
    if (idx < 0) return null;
    this.records[idx] = updated;
    return updated;
  }

  query(
    queryText: string,
    options: { limit?: number; sessionId?: string; ownerUserId?: string; queryEmbedding?: number[] } = {}
  ): MemoryRecord[] {
    const limit = options.limit ?? 8;
    const queryTokens = tokenize(queryText);

    return this.records
      .filter((rec) =>
        options.ownerUserId ? rec.ownerUserId === options.ownerUserId : !rec.ownerUserId
      )
      .map((rec) => ({
        rec,
        ...scoreMemoryRelevance(rec, queryTokens, options.queryEmbedding, options.sessionId),
      }))
      .filter((item) => item.matched)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.rec);
  }

  list(): MemoryRecord[] {
    return [...this.records];
  }

  remove(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    return this.records.length < before;
  }

  pruneExpired(nowMs = Date.now()): number {
    const before = this.records.length;
    this.records = this.records.filter((r) => !isMemoryExpired(r, nowMs));
    return before - this.records.length;
  }

  clear(): void {
    this.records = [];
  }
}

export interface MemoryModuleOptions {
  store?: MemoryStore;
  maxRecall?: number;
}

/**
 * Engine 2 — Advanced Memory Engine:
 * Supports 10 memory categories, deduplication, contradiction detection, source attribution,
 * versioned updates, TTL/controlled forgetting, and focused context retrieval.
 */
export class MemoryModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'memory';
  readonly name = 'Memory';
  readonly description =
    '10-category hybrid semantic memory with deduplication, contradiction detection, versioning, and TTL retention.';
  readonly version = '3.0.0';
  enabled = true;

  private readonly store: MemoryStore;
  private readonly maxRecall: number;
  private runtime?: BrainRuntime;

  constructor(options: MemoryModuleOptions = {}) {
    this.store = options.store ?? new InMemoryKnowledgeStore();
    this.maxRecall = options.maxRecall ?? 8;
  }

  init(runtime: BrainRuntime): void {
    this.runtime = runtime;
  }

  async remember(input: {
    content: string;
    category?: MemoryCategory;
    tags?: string[];
    importance?: number;
    sessionId?: string;
    projectId?: string;
    ownerUserId?: string;
    source?: string;
    sourceTaskId?: string;
    ttlHours?: number;
  }): Promise<MemoryRecord> {
    const cleanContent = input.content.trim();
    const contentHash = computeContentHash(cleanContent);
    const category = normalizeMemoryCategory(input.category ?? 'episodic');
    const tags = Array.from(new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean)));
    const nowIso = new Date().toISOString();

    const allStored = await this.store.list();
    // Scope deduplication & contradiction checks strictly to the same owner partition
    const existingList = allStored.filter((r) =>
      input.ownerUserId ? r.ownerUserId === input.ownerUserId : !r.ownerUserId
    );

    // 1. Exact content deduplication
    const exactMatch = existingList.find((r) => r.contentHash === contentHash && !isMemoryExpired(r));
    if (exactMatch) {
      const bumped: MemoryRecord = {
        ...exactMatch,
        importance: Math.min(1, Math.max(exactMatch.importance, input.importance ?? 0.65) + 0.03),
        tags: Array.from(new Set([...exactMatch.tags, ...tags])),
        updatedAt: nowIso,
      };
      if (this.store.update) {
        await this.store.update(bumped);
      }
      return stripEmbedding(bumped);
    }

    // 2. Contradiction detection across overlapping tag domains (run before semantic merge)
    const contradictsIds: string[] = [];
    const tagSet = new Set(tags.map((t) => t.toLowerCase()));
    for (const candidate of existingList) {
      if (isMemoryExpired(candidate)) continue;
      const sharedTags = candidate.tags.filter((t) => tagSet.has(t.toLowerCase())).length;
      if (detectPotentialContradiction(cleanContent, candidate.content, sharedTags)) {
        contradictsIds.push(candidate.id);
      }
    }

    const embedding = this.runtime?.llm.embed
      ? await this.runtime.llm.embed(`${cleanContent} ${tags.join(' ')}`)
      : undefined;

    // 3. Semantic near-duplicate deduplication (cosine >= 0.93 within same category, excluding contradictions)
    if (embedding) {
      const semanticDup = existingList.find(
        (r) =>
          !isMemoryExpired(r) &&
          r.category === category &&
          !contradictsIds.includes(r.id) &&
          r.embedding &&
          cosineSimilarity(embedding, r.embedding) >= 0.93
      );
      if (semanticDup) {
        const merged: MemoryRecord = {
          ...semanticDup,
          importance: Math.min(1, semanticDup.importance + 0.04),
          tags: Array.from(new Set([...semanticDup.tags, ...tags])),
          updatedAt: nowIso,
        };
        if (this.store.update) {
          await this.store.update(merged);
        }
        return stripEmbedding(merged);
      }
    }

    const expiresAt =
      typeof input.ttlHours === 'number' && input.ttlHours > 0
        ? new Date(Date.now() + input.ttlHours * 3_600_000).toISOString()
        : undefined;

    const record: MemoryRecord = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      content: cleanContent,
      category,
      tags,
      importance: Math.min(1, Math.max(0.1, input.importance ?? 0.65)),
      embedding,
      sessionId: input.sessionId,
      projectId: input.projectId,
      ownerUserId: input.ownerUserId,
      source: input.source ?? 'host',
      sourceTaskId: input.sourceTaskId,
      version: 1,
      contentHash,
      contradictsIds: contradictsIds.length > 0 ? contradictsIds : undefined,
      ttlHours: input.ttlHours,
      expiresAt,
      createdAt: nowIso,
    };

    const saved = await this.store.add(record);
    return stripEmbedding(saved);
  }

  async updateMemory(
    id: string,
    newContent: string,
    source = 'host'
  ): Promise<MemoryRecord | null> {
    const all = await this.store.list();
    const existing = all.find((r) => r.id === id);
    if (!existing || !this.store.update) return null;

    const clean = newContent.trim();
    const nowIso = new Date().toISOString();
    const embedding = this.runtime?.llm.embed
      ? await this.runtime.llm.embed(`${clean} ${existing.tags.join(' ')}`)
      : existing.embedding;

    const prevHistory = existing.previousVersions ?? [];
    const updated: MemoryRecord = {
      ...existing,
      content: clean,
      contentHash: computeContentHash(clean),
      embedding,
      version: (existing.version ?? 1) + 1,
      previousVersions: [
        ...prevHistory.slice(-9),
        {
          version: existing.version ?? 1,
          content: existing.content,
          updatedAt: existing.updatedAt ?? existing.createdAt,
          source: existing.source,
        },
      ],
      source,
      updatedAt: nowIso,
    };

    const saved = await this.store.update(updated);
    return saved ? stripEmbedding(saved) : null;
  }

  async pruneExpired(): Promise<number> {
    if (this.store.pruneExpired) {
      return await this.store.pruneExpired(Date.now());
    }
    return 0;
  }

  async recall(
    queryText: string,
    sessionId?: string,
    ownerUserId?: string
  ): Promise<MemoryRecord[]> {
    await this.pruneExpired();
    const queryEmbedding = this.runtime?.llm.embed
      ? await this.runtime.llm.embed(queryText)
      : undefined;
    const found = await this.store.query(queryText, {
      limit: this.maxRecall,
      sessionId,
      ownerUserId,
      queryEmbedding,
    });
    return found.map(stripEmbedding);
  }

  async listAll(ownerUserId?: string): Promise<MemoryRecord[]> {
    await this.pruneExpired();
    const all = await this.store.list();
    return all
      .filter((r) => (ownerUserId ? r.ownerUserId === ownerUserId : !r.ownerUserId))
      .map(stripEmbedding);
  }

  async forget(id: string): Promise<boolean> {
    return await this.store.remove(id);
  }

  async forgetForUser(id: string, ownerUserId: string): Promise<boolean> {
    const all = await this.store.list();
    const target = all.find((r) => r.id === id);
    if (!target || target.ownerUserId !== ownerUserId) {
      return false;
    }
    return await this.store.remove(id);
  }

  async updateMemoryForUser(
    id: string,
    ownerUserId: string,
    newContent: string,
    source = 'assistant'
  ): Promise<MemoryRecord | null> {
    const all = await this.store.list();
    const target = all.find((r) => r.id === id);
    if (!target || target.ownerUserId !== ownerUserId) {
      return null;
    }
    return this.updateMemory(id, newContent, source);
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const querySeed = [
      context.task.intent,
      ...(context.intelligence?.entities ?? []),
      ...(context.intelligence?.subgoals ?? []),
    ].join(' ');

    const ownerUserId = context.task.context?.userId;
    const recalled = await this.recall(querySeed, context.task.context?.sessionId, ownerUserId);
    context.recalledMemories = recalled;

    const allList = (await this.store.list()).filter((r) =>
      ownerUserId ? r.ownerUserId === ownerUserId : !r.ownerUserId
    );
    const contradictionCount = recalled.filter(
      (r) => r.contradictsIds && r.contradictsIds.length > 0
    ).length;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary:
        recalled.length > 0
          ? `Recalled ${recalled.length} focused memory record(s) across ${allList.length} stored${
              contradictionCount > 0 ? ` (${contradictionCount} contradiction flag(s) noted)` : ''
            }.`
          : `No matching prior memories found across ${allList.length} stored record(s).`,
      data: {
        recalledCount: recalled.length,
        totalStored: allList.length,
        contradictionCount,
        recalled,
      },
      durationMs: Date.now() - start,
      confidence: recalled.length > 0 ? 0.92 : 0.74,
    };
  }

  async consolidate(context: SubmoduleContext): Promise<MemoryRecord[]> {
    if (!this.enabled || !context.reasoning?.conclusion) {
      return [];
    }

    const canWriteMemory =
      context.permissionsGranted.has('*') ||
      context.permissionsGranted.has('memory:write') ||
      context.role !== 'viewer';

    if (!canWriteMemory) {
      return [];
    }

    const ownerUserId = context.task.context?.userId;
    const summaryContent = `Task "${context.task.intent.slice(0, 120)}" resolved (conf ${Math.round(
      context.reasoning.confidence * 100
    )}%): ${context.reasoning.conclusion.slice(0, 260)}`;

    const record = await this.remember({
      content: summaryContent,
      category: 'task_history',
      tags: [
        context.intelligence?.intentCategory ?? 'general',
        context.intelligence?.primaryDomain ?? 'reasoning',
        ...(context.intelligence?.entities.slice(0, 4) ?? []),
      ],
      importance: context.reasoning.confidence,
      sessionId: context.task.context?.sessionId,
      projectId: context.task.context?.projectId,
      ownerUserId,
      source: `task:${context.task.id}`,
      sourceTaskId: context.task.id,
      ttlHours: 720,
    });

    const savedRecords: MemoryRecord[] = [record];
    context.storedMemories.push(record);

    if (
      context.reasoning.confidence >= 0.85 &&
      context.verificationReport?.passed &&
      context.reasoning.causalChain.length > 0
    ) {
      const causalSummary = `Verified causal pattern (${context.intelligence?.primaryDomain ?? 'reasoning'}): ${context.reasoning.causalChain.slice(0, 2).join(' ; ')}`;
      const semanticRecord = await this.remember({
        content: causalSummary,
        category: 'semantic',
        tags: [
          'causal_pattern',
          context.intelligence?.primaryDomain ?? 'reasoning',
          ...(context.intelligence?.entities.slice(0, 3) ?? []),
        ],
        importance: Math.min(0.95, context.reasoning.confidence),
        sessionId: context.task.context?.sessionId,
        projectId: context.task.context?.projectId,
        ownerUserId,
        source: `task:${context.task.id}:causal`,
        sourceTaskId: context.task.id,
        ttlHours: 2160,
      });
      if (semanticRecord.id !== record.id) {
        savedRecords.push(semanticRecord);
        context.storedMemories.push(semanticRecord);
      }
    }

    return savedRecords;
  }

  async getState(): Promise<Record<string, unknown>> {
    const list = await this.store.list();
    return {
      totalRecords: list.length,
      vectorIndexed: list.filter((r) => Array.isArray(r.embedding) && r.embedding.length > 0).length,
      contradictionsFlagged: list.filter((r) => r.contradictsIds && r.contradictsIds.length > 0)
        .length,
    };
  }

  async reset(): Promise<void> {
    await this.store.clear();
  }
}
