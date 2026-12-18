import { createHash } from 'node:crypto';
import { desc, eq, gt, isNotNull, sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { predictionsLedger, researchMemory, syncState } from '../src/db/schema.ts';
import { logger } from './logger.js';
import { searchWeb } from './webSearchService.js';

export type ResearchSearchPreset = 'all' | 'academic' | 'news' | 'code' | 'stats';

export type EvidenceGateState =
  | 'HIGH CONFIDENCE / STRONG PICK'
  | 'MODERATE / LEAN'
  | 'INSUFFICIENT EVIDENCE / NO PICK';

export interface ResearchSourceInput {
  title: string;
  url: string;
  snippet: string;
  favicon?: string;
  provider?: string;
  verified?: boolean;
  publishedAt?: string | null;
  authorityLabel?: string;
}

export interface EvidenceGateEvaluation {
  state: EvidenceGateState;
  confidenceScore: number;
  uniqueDomains: number;
  sourceCount: number;
  verifiedCount: number;
  authoritativeCount: number;
  missingEvidence: string;
  rationale: string;
  extractedFacts: string[];
  recalledMemoriesCount: number;
  historicalAccuracyPct: number | null;
  cacheKey?: string;
}

const PRESET_DOMAINS: Record<ResearchSearchPreset, string[]> = {
  all: [],
  academic: [
    'arxiv.org',
    'scholar.google.com',
    'pubmed.ncbi.nlm.nih.gov',
    'nature.com',
    'sciencedirect.com',
    'ieee.org',
    'acm.org',
    'nih.gov',
  ],
  news: [],
  code: [
    'github.com',
    'developer.mozilla.org',
    'react.dev',
    'nodejs.org',
    'typescriptlang.org',
    'stackoverflow.com',
    'docs.python.org',
  ],
  stats: [
    'fbref.com',
    'sofascore.com',
    'footystats.org',
    'statista.com',
    'ourworldindata.org',
    'worldbank.org',
    'espn.com',
  ],
};

let lastExternalSearchAt = 0;

export function normalizeDomainList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((s) => String(s).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
      .filter(Boolean);
  }
  return [];
}

export function resolvePresetSearchOptions(params: {
  searchPreset?: string;
  topic?: string;
  timeRange?: string | null;
  includeDomains?: unknown;
  excludeDomains?: unknown;
}) {
  const preset: ResearchSearchPreset =
    params.searchPreset === 'academic' ||
    params.searchPreset === 'news' ||
    params.searchPreset === 'code' ||
    params.searchPreset === 'stats'
      ? params.searchPreset
      : 'all';

  const userInclude = normalizeDomainList(params.includeDomains);
  const presetDomains = PRESET_DOMAINS[preset] || [];
  const mergedInclude = Array.from(new Set([...userInclude, ...presetDomains]));
  const excludeDomains = normalizeDomainList(params.excludeDomains);

  const topic =
    preset === 'news'
      ? 'news'
      : params.topic === 'news' || params.topic === 'finance'
        ? params.topic
        : 'general';

  const timeRange =
    params.timeRange && params.timeRange !== 'anytime'
      ? params.timeRange
      : preset === 'news'
        ? 'day'
        : null;

  return {
    preset,
    topic,
    timeRange,
    includeDomains: mergedInclude,
    excludeDomains,
  };
}

export function classifySourceAuthority(rawUrl: string, verified?: boolean, provider?: string): {
  domain: string;
  authorityLabel: string;
} {
  let domain = 'web';
  try {
    domain = new URL(rawUrl).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    domain = 'web';
  }

  if (
    domain.endsWith('.edu') ||
    domain.endsWith('.gov') ||
    /arxiv\.org|nature\.com|science\.org|ieee\.org|acm\.org|pubmed|ncbi\.nlm\.nih\.gov|scholar\.google|sciencedirect/.test(
      domain,
    )
  ) {
    return { domain, authorityLabel: 'Academic / Peer-Reviewed' };
  }
  if (
    /github\.com|developer\.mozilla\.org|react\.dev|nodejs\.org|typescriptlang\.org|docs\.|kubernetes\.io|postgresql\.org|stackoverflow\.com/.test(
      domain,
    )
  ) {
    return { domain, authorityLabel: 'Official Docs / Code' };
  }
  if (/fbref\.com|sofascore\.com|footystats\.org|ourworldindata\.org|worldbank\.org|statista\.com|espn\.com|transfermarkt/.test(domain)) {
    return { domain, authorityLabel: 'Structured Stats Feed' };
  }
  if (
    /reuters\.com|apnews\.com|bbc\.|ft\.com|bloomberg\.com|theguardian\.com|nytimes\.com|wsj\.com|skysports|theathletic/.test(
      domain,
    ) ||
    verified ||
    provider === 'google_news_rss'
  ) {
    return { domain, authorityLabel: 'Verified Press' };
  }
  return { domain, authorityLabel: 'Web Source' };
}

export function buildResearchCacheKey(params: {
  query: string;
  searchPreset: string;
  timeRange: string | null;
  includeDomains: string[];
  excludeDomains: string[];
}): string {
  const canonical = [
    params.query.trim().toLowerCase().replace(/\s+/g, ' '),
    params.searchPreset || 'all',
    params.timeRange || 'anytime',
    [...params.includeDomains].sort().join(','),
    [...params.excludeDomains].sort().join(','),
  ].join('|');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

export function extractKeyFactsFromSources(
  sources: ResearchSourceInput[],
  answerText?: string,
): string[] {
  const facts: string[] = [];
  const seen = new Set<string>();

  if (typeof answerText === 'string' && answerText.trim()) {
    const bulletMatches = answerText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[-*]\s+/.test(l) || /^\d+\.\s+/.test(l))
      .map((l) => l.replace(/^(?:[-*]|\d+\.)\s+/, '').trim());
    for (const b of bulletMatches) {
      if (b.length >= 20 && facts.length < 3 && !seen.has(b.toLowerCase())) {
        seen.add(b.toLowerCase());
        facts.push(b.slice(0, 220));
      }
    }
  }

  for (let i = 0; i < sources.length && facts.length < 5; i += 1) {
    const s = sources[i];
    const cleanSnippet = String(s.snippet || '').replace(/\s+/g, ' ').trim();
    if (cleanSnippet.length >= 25 && !seen.has(cleanSnippet.toLowerCase())) {
      seen.add(cleanSnippet.toLowerCase());
      facts.push(`[${i + 1}] ${cleanSnippet.slice(0, 200)}`);
    }
  }

  return facts;
}

export async function recallHistoricalContext(query: string): Promise<{
  recalledRecords: Array<{
    cacheKey: string;
    queryText: string;
    decisionState: string;
    confidenceScore: number;
    wasAccurate: boolean | null;
    updatedAt: string | null;
    facts: string[];
  }>;
  historicalAccuracyPct: number | null;
  gradedSampleCount: number;
  contextBlock: string;
}> {
  const words = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4)
    .slice(0, 6);

  try {
    const recentRows = await db
      .select()
      .from(researchMemory)
      .orderBy(desc(researchMemory.updatedAt))
      .limit(60);

    const gradedResearch = recentRows.filter((r) => r.wasAccurate !== null);
    const researchHits = gradedResearch.filter((r) => r.wasAccurate === true).length;

    const gradedFootball = await db
      .select({ wasCorrect: predictionsLedger.wasCorrect })
      .from(predictionsLedger)
      .where(isNotNull(predictionsLedger.wasCorrect))
      .limit(50);

    const totalGraded = gradedResearch.length + gradedFootball.length;
    const totalHits =
      researchHits + gradedFootball.filter((r) => r.wasCorrect === true).length;
    const historicalAccuracyPct =
      totalGraded > 0 ? Number(((totalHits / totalGraded) * 100).toFixed(1)) : null;

    const scored = recentRows
      .map((row) => {
        const qLower = row.queryText.toLowerCase();
        const matchScore = words.reduce((acc, w) => acc + (qLower.includes(w) ? 1 : 0), 0);
        return { row, matchScore };
      })
      .filter((x) => x.matchScore > 0)
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, 3);

    const recalledRecords = scored.map(({ row }) => {
      let facts: string[] = [];
      try {
        const parsed = JSON.parse(row.extractedFactsJson);
        if (Array.isArray(parsed)) facts = parsed.map(String).slice(0, 2);
      } catch {
        facts = [];
      }
      return {
        cacheKey: row.cacheKey,
        queryText: row.queryText,
        decisionState: row.decisionState,
        confidenceScore: row.confidenceScore,
        wasAccurate: row.wasAccurate,
        updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
        facts,
      };
    });

    const lines: string[] = [];
    if (historicalAccuracyPct !== null) {
      lines.push(`Ledger Historical Accuracy: ${historicalAccuracyPct}% across ${totalGraded} graded runs.`);
    }
    for (const rec of recalledRecords) {
      lines.push(
        `- Prior query "${rec.queryText}" (${rec.decisionState}, ${rec.confidenceScore}%${
          rec.wasAccurate === true
            ? ', verified accurate'
            : rec.wasAccurate === false
              ? ', marked inaccurate'
              : ''
        }): ${rec.facts.join(' | ') || 'Cached evidence recorded.'}`,
      );
    }

    return {
      recalledRecords,
      historicalAccuracyPct,
      gradedSampleCount: totalGraded,
      contextBlock: lines.length > 0 ? lines.join('\n') : '',
    };
  } catch (err) {
    logger.warn('recallHistoricalContext non-fatal DB recall warning', err);
    return {
      recalledRecords: [],
      historicalAccuracyPct: null,
      gradedSampleCount: 0,
      contextBlock: '',
    };
  }
}

export function evaluateResearchEvidenceGate(params: {
  query: string;
  sources: ResearchSourceInput[];
  answerText?: string;
  searchPreset?: string;
  timeRange?: string | null;
  recalledMemoriesCount?: number;
  historicalAccuracyPct?: number | null;
  footballDecision?: 'STRONG PICK' | 'LEAN' | 'NO PICK';
  footballSkipReason?: string;
}): EvidenceGateEvaluation {
  const enrichedSources = params.sources.map((s) => {
    const auth = classifySourceAuthority(s.url, s.verified, s.provider);
    return { ...s, domain: auth.domain, authorityLabel: auth.authorityLabel };
  });

  const uniqueDomains = new Set(enrichedSources.map((s) => s.domain)).size;
  const verifiedCount = enrichedSources.filter((s) => Boolean(s.verified)).length;
  const authoritativeCount = enrichedSources.filter(
    (s) => s.authorityLabel !== 'Web Source' || Boolean(s.verified),
  ).length;
  const extractedFacts = extractKeyFactsFromSources(enrichedSources, params.answerText);

  if (params.footballDecision) {
    const mappedState: EvidenceGateState =
      params.footballDecision === 'STRONG PICK'
        ? 'HIGH CONFIDENCE / STRONG PICK'
        : params.footballDecision === 'LEAN'
          ? 'MODERATE / LEAN'
          : 'INSUFFICIENT EVIDENCE / NO PICK';

    const score =
      params.footballDecision === 'STRONG PICK'
        ? 82
        : params.footballDecision === 'LEAN'
          ? 64
          : 38;

    return {
      state: mappedState,
      confidenceScore: score,
      uniqueDomains,
      sourceCount: enrichedSources.length,
      verifiedCount,
      authoritativeCount,
      missingEvidence: params.footballSkipReason || '',
      rationale:
        params.footballSkipReason ||
        `Calibrated sports engine + ${enrichedSources.length} retrieved sources across ${uniqueDomains} domains.`,
      extractedFacts,
      recalledMemoriesCount: params.recalledMemoriesCount ?? 0,
      historicalAccuracyPct: params.historicalAccuracyPct ?? null,
    };
  }

  let state: EvidenceGateState = 'MODERATE / LEAN';
  let missingEvidence = '';
  let confidenceScore = 60;

  if (enrichedSources.length === 0 && !String(params.answerText || '').trim()) {
    state = 'INSUFFICIENT EVIDENCE / NO PICK';
    confidenceScore = 22;
    missingEvidence =
      'No verifiable external web sources or answer text were returned for this query.';
  } else if (uniqueDomains >= 3 && (authoritativeCount >= 1 || verifiedCount >= 1)) {
    state = 'HIGH CONFIDENCE / STRONG PICK';
    confidenceScore = Math.min(96, 74 + uniqueDomains * 3 + authoritativeCount * 3);
  } else if (enrichedSources.length === 0) {
    state = 'MODERATE / LEAN';
    confidenceScore = 58;
    missingEvidence = 'Answered directly without external web links.';
  } else {
    state = 'MODERATE / LEAN';
    confidenceScore = Math.min(78, 54 + uniqueDomains * 6 + verifiedCount * 4);
    missingEvidence =
      authoritativeCount === 0
        ? 'Supported by retrieved web sources.'
        : 'Supported by retrieved sources.';
  }

  const rationale =
    state === 'HIGH CONFIDENCE / STRONG PICK'
      ? `Backed by ${enrichedSources.length} sources across ${uniqueDomains} distinct domains (${authoritativeCount} high-authority / verified sources).`
      : state === 'MODERATE / LEAN'
        ? `Supported by ${enrichedSources.length} sources across ${uniqueDomains} domains. Caveat: ${missingEvidence}`
        : `Evidence Gate flagged missing corroboration: ${missingEvidence}`;

  return {
    state,
    confidenceScore,
    uniqueDomains,
    sourceCount: enrichedSources.length,
    verifiedCount,
    authoritativeCount,
    missingEvidence,
    rationale,
    extractedFacts,
    recalledMemoriesCount: params.recalledMemoriesCount ?? 0,
    historicalAccuracyPct: params.historicalAccuracyPct ?? null,
  };
}

export async function upsertResearchMemoryRecord(params: {
  cacheKey: string;
  queryText: string;
  searchPreset: string;
  timeRange: string | null;
  includeDomains: string[];
  excludeDomains: string[];
  provider: string;
  sources: ResearchSourceInput[];
  evidenceGate: EvidenceGateEvaluation;
  answerSummary?: string;
  ttlMinutes?: number;
}) {
  const ttlMs = (params.ttlMinutes ?? 30) * 60 * 1000;
  const expiresAt = new Date(Date.now() + ttlMs);

  const enrichedSources = params.sources.map((s) => {
    const auth = classifySourceAuthority(s.url, s.verified, s.provider);
    return {
      ...s,
      authorityLabel: s.authorityLabel || auth.authorityLabel,
    };
  });

  try {
    await db
      .insert(researchMemory)
      .values({
        cacheKey: params.cacheKey,
        queryText: params.queryText,
        searchPreset: params.searchPreset || 'all',
        timeRange: params.timeRange || 'anytime',
        includeDomains: params.includeDomains.join(','),
        excludeDomains: params.excludeDomains.join(','),
        provider: params.provider || 'web',
        sourcesJson: JSON.stringify(enrichedSources),
        extractedFactsJson: JSON.stringify(params.evidenceGate.extractedFacts || []),
        decisionState: params.evidenceGate.state,
        confidenceScore: params.evidenceGate.confidenceScore,
        missingEvidence: params.evidenceGate.missingEvidence || '',
        answerSummary: (params.answerSummary || '').slice(0, 1500),
        expiresAt,
      })
      .onConflictDoUpdate({
        target: researchMemory.cacheKey,
        set: {
          provider: params.provider || 'web',
          sourcesJson: JSON.stringify(enrichedSources),
          extractedFactsJson: JSON.stringify(params.evidenceGate.extractedFacts || []),
          decisionState: params.evidenceGate.state,
          confidenceScore: params.evidenceGate.confidenceScore,
          missingEvidence: params.evidenceGate.missingEvidence || '',
          answerSummary:
            params.answerSummary && params.answerSummary.trim()
              ? params.answerSummary.slice(0, 1500)
              : sql`${researchMemory.answerSummary}`,
          hitCount: sql`${researchMemory.hitCount} + 1`,
          expiresAt,
          updatedAt: new Date(),
        },
      });
  } catch (err) {
    logger.warn('upsertResearchMemoryRecord non-fatal DB persist warning', err);
  }
}

export async function searchWebWithMemory(params: {
  query: string;
  mode?: string;
  searchPreset?: string;
  topic?: string;
  timeRange?: string | null;
  includeDomains?: unknown;
  excludeDomains?: unknown;
  provider?: string;
  deepAnalysis?: boolean;
  focus?: string;
  maxResults?: number;
  bypassCache?: boolean;
}) {
  const resolved = resolvePresetSearchOptions({
    searchPreset: params.searchPreset,
    topic: params.topic,
    timeRange: params.timeRange,
    includeDomains: params.includeDomains,
    excludeDomains: params.excludeDomains,
  });

  const cacheKey = buildResearchCacheKey({
    query: params.query,
    searchPreset: resolved.preset,
    timeRange: resolved.timeRange,
    includeDomains: resolved.includeDomains,
    excludeDomains: resolved.excludeDomains,
  });

  // 1. Check PostgreSQL persistent cache when not bypassing cache
  if (!params.bypassCache) {
    try {
      const [cachedRow] = await db
        .select()
        .from(researchMemory)
        .where(eq(researchMemory.cacheKey, cacheKey))
        .limit(1);

      if (cachedRow && cachedRow.expiresAt.getTime() > Date.now()) {
        const cachedSources = JSON.parse(cachedRow.sourcesJson || '[]') as ResearchSourceInput[];
        if (cachedSources.length > 0) {
          await db
            .update(researchMemory)
            .set({ hitCount: sql`${researchMemory.hitCount} + 1`, updatedAt: new Date() })
            .where(eq(researchMemory.cacheKey, cacheKey));

          const recall = await recallHistoricalContext(params.query);
          const gate = evaluateResearchEvidenceGate({
            query: params.query,
            sources: cachedSources,
            searchPreset: resolved.preset,
            timeRange: resolved.timeRange,
            recalledMemoriesCount: recall.recalledRecords.length,
            historicalAccuracyPct: recall.historicalAccuracyPct,
          });
          gate.cacheKey = cacheKey;

          const llmContext = cachedSources
            .map(
              (s, i) =>
                `[${i + 1}] [${s.authorityLabel || 'Cached Source'}] ${s.title}\nURL: ${s.url}\nSnippet: ${s.snippet}`,
            )
            .join('\n\n');

          return {
            ok: true,
            query: params.query,
            mode: params.mode || 'general',
            searchPreset: resolved.preset,
            topic: resolved.topic,
            timeRange: resolved.timeRange,
            provider: `${cachedRow.provider} (db-memory)`,
            providersUsed: [cachedRow.provider],
            attempts: [],
            cached: true,
            dbMemoryHit: true,
            cacheKey,
            llmContext,
            sources: cachedSources,
            evidenceGate: gate,
            historicalRecall: recall,
            latencyMs: 4,
          };
        }
      }
    } catch (err) {
      logger.warn('searchWebWithMemory persistent cache read skipped', err);
    }
  }

  // 2. Respect sync_state rate-limit checkpoint & request pacing (>= 200ms)
  const elapsedSinceLast = Date.now() - lastExternalSearchAt;
  if (elapsedSinceLast < 200) {
    await new Promise((r) => setTimeout(r, 200 - elapsedSinceLast));
  }
  lastExternalSearchAt = Date.now();

  const recall = await recallHistoricalContext(params.query);

  let rawResult = await searchWeb({
    query: params.query,
    mode: params.mode || 'auto',
    topic: resolved.topic,
    timeRange: resolved.timeRange,
    includeDomains: resolved.includeDomains.length > 0 ? resolved.includeDomains : undefined,
    excludeDomains: resolved.excludeDomains.length > 0 ? resolved.excludeDomains : undefined,
    provider: params.provider,
    deepAnalysis: params.deepAnalysis,
    focus: params.focus,
    maxResults: params.maxResults ?? 6,
    bypassCache: params.bypassCache,
  });

  // Exponential backoff retry on 429 / 5xx transient search failures
  for (let retryAttempt = 0; retryAttempt < 2; retryAttempt += 1) {
    if (rawResult.ok) break;
    const errText = String(rawResult.error || '');
    const isTransient = /\b(429|500|502|503|504|rate.?limit|timeout)\b/i.test(errText);
    if (!isTransient) break;
    const delayMs = Math.round(450 * Math.pow(2, retryAttempt) + Math.random() * 200);
    await new Promise((r) => setTimeout(r, delayMs));
    rawResult = await searchWeb({
      query: params.query,
      mode: params.mode || 'auto',
      topic: resolved.topic,
      timeRange: resolved.timeRange,
      includeDomains: resolved.includeDomains.length > 0 ? resolved.includeDomains : undefined,
      excludeDomains: resolved.excludeDomains.length > 0 ? resolved.excludeDomains : undefined,
      provider: params.provider,
      deepAnalysis: params.deepAnalysis,
      focus: params.focus,
      maxResults: params.maxResults ?? 6,
      bypassCache: true,
    });
  }

  const enrichedSources = (Array.isArray(rawResult.sources) ? rawResult.sources : []).map(
    (s: ResearchSourceInput) => {
      const auth = classifySourceAuthority(s.url, s.verified, s.provider);
      return {
        ...s,
        authorityLabel: auth.authorityLabel,
      };
    },
  );

  const evidenceGate = evaluateResearchEvidenceGate({
    query: params.query,
    sources: enrichedSources,
    searchPreset: resolved.preset,
    timeRange: resolved.timeRange,
    recalledMemoriesCount: recall.recalledRecords.length,
    historicalAccuracyPct: recall.historicalAccuracyPct,
  });
  evidenceGate.cacheKey = cacheKey;

  // 3. Upsert deduplicated sources & sync_state checkpoint
  await upsertResearchMemoryRecord({
    cacheKey,
    queryText: params.query,
    searchPreset: resolved.preset,
    timeRange: resolved.timeRange,
    includeDomains: resolved.includeDomains,
    excludeDomains: resolved.excludeDomains,
    provider: rawResult.provider || 'web',
    sources: enrichedSources,
    evidenceGate,
  });

  try {
    const backoffUntilUtc = rawResult.ok ? null : new Date(Date.now() + 30_000);
    await db
      .insert(syncState)
      .values({
        syncKey: 'web_search:latest',
        source: rawResult.provider || 'web',
        competition: resolved.preset,
        season: 'live',
        lastCursor: cacheKey,
        lastSyncedUtc: new Date(),
        backoffUntilUtc,
        completed: true,
        consecutiveErrors: rawResult.ok ? 0 : 1,
        lastError: rawResult.error || '',
        recordsUpserted: enrichedSources.length,
      })
      .onConflictDoUpdate({
        target: syncState.syncKey,
        set: {
          source: rawResult.provider || 'web',
          competition: resolved.preset,
          lastCursor: cacheKey,
          lastSyncedUtc: new Date(),
          backoffUntilUtc,
          consecutiveErrors: rawResult.ok ? 0 : sql`${syncState.consecutiveErrors} + 1`,
          lastError: rawResult.error || '',
          recordsUpserted: enrichedSources.length,
        },
      });
  } catch {
    // Non-fatal checkpoint update
  }

  return {
    ...rawResult,
    searchPreset: resolved.preset,
    cacheKey,
    dbMemoryHit: false,
    sources: enrichedSources,
    evidenceGate,
    historicalRecall: recall,
  };
}

export async function gradeResearchMemoryOutcome(params: {
  cacheKey: string;
  actualOutcome: string;
  wasAccurate: boolean;
}) {
  const updated = await db
    .update(researchMemory)
    .set({
      actualOutcome: params.actualOutcome.trim(),
      wasAccurate: params.wasAccurate,
      gradedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(researchMemory.cacheKey, params.cacheKey))
    .returning();

  return updated[0] || null;
}

export async function listResearchMemorySummary(limit = 40) {
  const rows = await db
    .select()
    .from(researchMemory)
    .orderBy(desc(researchMemory.updatedAt))
    .limit(limit);

  const graded = rows.filter((r) => r.wasAccurate !== null);
  const hits = graded.filter((r) => r.wasAccurate === true).length;

  return {
    summary: {
      totalQueriesCached: rows.length,
      totalHitsReuse: rows.reduce((acc, r) => acc + (r.hitCount || 1), 0),
      gradedCount: graded.length,
      accurateCount: hits,
      accuracyRate: graded.length > 0 ? Number(((hits / graded.length) * 100).toFixed(1)) : null,
      strongCount: rows.filter((r) => r.decisionState.startsWith('HIGH')).length,
      leanCount: rows.filter((r) => r.decisionState.startsWith('MODERATE')).length,
      insufficientCount: rows.filter((r) => r.decisionState.startsWith('INSUFFICIENT')).length,
    },
    rows: rows.map((r) => ({
      cacheKey: r.cacheKey,
      queryText: r.queryText,
      searchPreset: r.searchPreset,
      timeRange: r.timeRange,
      provider: r.provider,
      decisionState: r.decisionState,
      confidenceScore: r.confidenceScore,
      missingEvidence: r.missingEvidence,
      hitCount: r.hitCount,
      actualOutcome: r.actualOutcome,
      wasAccurate: r.wasAccurate,
      gradedAt: r.gradedAt ? r.gradedAt.toISOString() : null,
      updatedAt: r.updatedAt ? r.updatedAt.toISOString() : null,
      factsCount: (() => {
        try {
          const p = JSON.parse(r.extractedFactsJson);
          return Array.isArray(p) ? p.length : 0;
        } catch {
          return 0;
        }
      })(),
    })),
  };
}

export async function purgeExpiredResearchMemory() {
  const deleted = await db
    .delete(researchMemory)
    .where(gt(sql`NOW()`, researchMemory.expiresAt))
    .returning({ cacheKey: researchMemory.cacheKey });
  return deleted.length;
}
