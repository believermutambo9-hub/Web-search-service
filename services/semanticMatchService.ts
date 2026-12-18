import { createHash } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { getLedgerDashboardSummary } from './calibratedBrainEngine.ts';
import { listUpcomingMatches } from './ingestionPipeline.ts';
import { formatZambiaDateTimeCAT } from './zambiaTime.js';
import { getLiveMatches } from './liveTrackerService.js';
import { logger } from './logger.js';
import { listResearchMemorySummary } from './researchMemoryService.ts';

export type SmartMatchCategory = 'live' | 'upcoming' | 'prediction' | 'research';

export interface SmartMatchCandidate {
  id: string;
  category: SmartMatchCategory;
  title: string;
  subtitle: string;
  homeTeam?: string;
  awayTeam?: string;
  competition?: string;
  statusLabel: string;
  summaryText: string;
  embeddingDocument: string;
  confidenceHint?: string;
}

export interface SmartMatchResultItem extends SmartMatchCandidate {
  similarity: number;
  matchPct: number;
}

export interface SmartMatchResponse {
  ok: true;
  model: 'gemini-embedding-2';
  queryType: 'text' | 'image' | 'audio' | 'multimodal';
  vectorDimensions: number;
  candidateCount: number;
  cachedEmbeddingsUsed: number;
  latencyMs: number;
  matches: SmartMatchResultItem[];
}

let cachedClient: GoogleGenAI | null = null;
const EMBEDDING_CACHE_MAX = 400;
const embeddingCache = new Map<string, number[]>();

function getEmbeddingClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY is not configured on the server.');
    (err as Error & { status?: number }).status = 403;
    throw err;
  }

  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedClient;
}

function hashDocument(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

function setCachedVector(key: string, vec: number[]) {
  if (embeddingCache.size >= EMBEDDING_CACHE_MAX) {
    const firstKey = embeddingCache.keys().next().value;
    if (firstKey) embeddingCache.delete(firstKey);
  }
  embeddingCache.set(key, vec);
}

export function cosineSimilarity(vecA: number[], vecB: number[]): number {
  if (!vecA.length || !vecB.length || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export async function buildSmartMatchCorpus(
  scope: 'all' | 'fixtures' | 'memory' = 'all',
): Promise<SmartMatchCandidate[]> {
  const candidates: SmartMatchCandidate[] = [];
  const seenKeys = new Set<string>();

  if (scope === 'all' || scope === 'fixtures') {
    try {
      const liveList = getLiveMatches({ includeRecentFinished: true }) as Array<{
        matchId: string;
        homeTeam: string;
        awayTeam: string;
        competition: string;
        country?: string;
        status: string;
        elapsedMinute?: number | null;
        isLive?: boolean;
        score?: { home?: number; away?: number };
        momentum?: { homePressurePct?: number; awayPressurePct?: number; totalCorners?: number };
      }>;

      for (const m of liveList.slice(0, 10)) {
        const key = `${m.homeTeam.toLowerCase()}::${m.awayTeam.toLowerCase()}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const minuteStr = m.isLive
          ? `LIVE ${m.elapsedMinute ?? m.status}' (${m.score?.home ?? 0}-${m.score?.away ?? 0})`
          : `${m.status} (${m.score?.home ?? 0}-${m.score?.away ?? 0})`;
        const cornersText =
          m.momentum?.totalCorners !== undefined ? `, ${m.momentum.totalCorners} corners` : '';
        const pressureText =
          m.momentum?.homePressurePct !== undefined
            ? `, momentum ${m.momentum.homePressurePct}%-${m.momentum.awayPressurePct}%`
            : '';

        candidates.push({
          id: `live_${m.matchId}`,
          category: 'live',
          title: `${m.homeTeam} vs ${m.awayTeam}`,
          subtitle: `${m.competition}${m.country ? ` · ${m.country}` : ''}`,
          homeTeam: m.homeTeam,
          awayTeam: m.awayTeam,
          competition: m.competition,
          statusLabel: minuteStr,
          summaryText: `In-play match: ${m.homeTeam} vs ${m.awayTeam} in ${m.competition}. Current status ${minuteStr}${cornersText}${pressureText}.`,
          embeddingDocument: `Football live match: ${m.homeTeam} versus ${m.awayTeam}. Competition: ${m.competition} ${m.country || ''}. Score and minute: ${minuteStr}${cornersText}${pressureText}.`,
        });
      }
    } catch (err) {
      logger.warn('Smart match live corpus warning', err instanceof Error ? err.message : String(err));
    }

    try {
      const upcoming = await listUpcomingMatches({ limit: 16, refresh: false });
      for (const f of upcoming) {
        const key = `${f.homeTeam.toLowerCase()}::${f.awayTeam.toLowerCase()}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const kickoffStr = f.utcDate
          ? formatZambiaDateTimeCAT(f.utcDate)
          : f.status || 'Upcoming';

        candidates.push({
          id: `upcoming_${f.homeTeam}_${f.awayTeam}`.toLowerCase().replace(/[^a-z0-9_]/g, '_'),
          category: 'upcoming',
          title: `${f.homeTeam} vs ${f.awayTeam}`,
          subtitle: f.competition,
          homeTeam: f.homeTeam,
          awayTeam: f.awayTeam,
          competition: f.competition,
          statusLabel: kickoffStr,
          summaryText: `Upcoming ${f.competition} fixture: ${f.homeTeam} vs ${f.awayTeam} (${kickoffStr}).`,
          embeddingDocument: `Upcoming football fixture: ${f.homeTeam} versus ${f.awayTeam}. League/Competition: ${f.competition}. Kickoff: ${kickoffStr}. Pre-match prediction, goals, double chance, corners, 1X2 analysis candidate.`,
        });
      }
    } catch (err) {
      logger.warn('Smart match upcoming corpus warning', err instanceof Error ? err.message : String(err));
    }
  }

  if (scope === 'all' || scope === 'memory') {
    try {
      const ledger = await getLedgerDashboardSummary();
      const recent = Array.isArray(ledger?.rows) ? ledger.rows : [];
      for (const p of recent.slice(0, 8)) {
        const home = String(p.homeName || '');
        const away = String(p.awayName || '');
        const title = `${home} vs ${away}`.trim();
        if (!home || !away) continue;

        const confPct = typeof p.confidence === 'number' ? p.confidence : 0;
        const pickLabel = p.selectedSelection
          ? `${p.selectedMarket || 'Pick'}: ${p.selectedSelection}`
          : String(p.decision || 'Analyzed');

        candidates.push({
          id: `pred_${p.id}`,
          category: 'prediction',
          title,
          subtitle: `${p.competition || 'Football'} · ${p.decision || 'Analyzed'}`,
          homeTeam: home,
          awayTeam: away,
          competition: String(p.competition || ''),
          statusLabel: p.selectedSelection ? `${p.selectedSelection} (${confPct}%)` : String(p.decision || 'Analyzed'),
          confidenceHint: confPct > 0 ? `${confPct}%` : undefined,
          summaryText: `Calibrated prediction: ${title} (${p.competition}) — ${pickLabel} (${confPct}% confidence).`,
          embeddingDocument: `Calibrated Apex 90 football prediction for ${home} vs ${away} in ${p.competition}. Best pick: ${pickLabel} with ${confPct}% confidence. Decision tier: ${p.decision}. Explanation: ${String(p.explanation || '').slice(0, 220)}`,
        });
      }
    } catch (err) {
      logger.warn('Smart match ledger corpus warning', err instanceof Error ? err.message : String(err));
    }

    try {
      const research = await listResearchMemorySummary(10);
      const records = Array.isArray(research?.rows) ? research.rows : [];
      for (const r of records.slice(0, 6)) {
        const summaryBits = [
          r.searchPreset ? `Preset: ${r.searchPreset}` : '',
          r.provider ? `Provider: ${r.provider}` : '',
          r.actualOutcome ? `Outcome: ${r.actualOutcome}` : '',
          r.factsCount ? `${r.factsCount} verified facts` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        candidates.push({
          id: `mem_${r.cacheKey}`,
          category: 'research',
          title: String(r.queryText || 'Saved Intelligence'),
          subtitle: `Research Memory · ${r.decisionState || 'Verified'}`,
          statusLabel: `${r.confidenceScore ?? 0}% confidence`,
          confidenceHint: `${r.confidenceScore ?? 0}%`,
          summaryText: summaryBits || String(r.queryText).slice(0, 240),
          embeddingDocument: `Football intelligence archive query: ${r.queryText}. Decision: ${r.decisionState}. Confidence: ${r.confidenceScore ?? 0}%. ${summaryBits}.`,
        });
      }
    } catch (err) {
      logger.warn('Smart match research corpus warning', err instanceof Error ? err.message : String(err));
    }
  }

  return candidates.slice(0, 28);
}

async function computeCandidateEmbeddings(
  ai: GoogleGenAI,
  candidates: SmartMatchCandidate[],
): Promise<{ vectors: Map<string, number[]>; cachedCount: number }> {
  const vectors = new Map<string, number[]>();
  const uncached: Array<{ candidate: SmartMatchCandidate; hash: string }> = [];
  let cachedCount = 0;

  for (const cand of candidates) {
    const h = hashDocument(cand.embeddingDocument);
    const hit = embeddingCache.get(h);
    if (hit) {
      vectors.set(cand.id, hit);
      cachedCount += 1;
    } else {
      uncached.push({ candidate: cand, hash: h });
    }
  }

  if (uncached.length > 0) {
    // Embed uncached documents in clean batches using gemini-embedding-2
    const batchSize = 16;
    for (let i = 0; i < uncached.length; i += batchSize) {
      const slice = uncached.slice(i, i + batchSize);
      const result = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents: slice.map((item) => item.candidate.embeddingDocument),
      });

      const returned = Array.isArray(result.embeddings) ? result.embeddings : [];
      if (returned.length === slice.length) {
        slice.forEach((item, idx) => {
          const vals = returned[idx]?.values;
          if (Array.isArray(vals) && vals.length > 0) {
            setCachedVector(item.hash, vals);
            vectors.set(item.candidate.id, vals);
          }
        });
      } else {
        // Fallback one-by-one if a provider wrapper collapses array inputs
        for (const item of slice) {
          const singleRes = await ai.models.embedContent({
            model: 'gemini-embedding-2',
            contents: item.candidate.embeddingDocument,
          });
          const vals = singleRes.embeddings?.[0]?.values;
          if (Array.isArray(vals) && vals.length > 0) {
            setCachedVector(item.hash, vals);
            vectors.set(item.candidate.id, vals);
          }
        }
      }
    }
  }

  return { vectors, cachedCount };
}

export async function runSemanticSmartMatch(params: {
  queryText?: string;
  mediaBase64?: string;
  mediaMimeType?: string;
  topK?: number;
  scope?: 'all' | 'fixtures' | 'memory';
}): Promise<SmartMatchResponse> {
  const startedAt = Date.now();
  const cleanText = typeof params.queryText === 'string' ? params.queryText.trim() : '';
  const rawMedia = typeof params.mediaBase64 === 'string' ? params.mediaBase64.trim() : '';
  const cleanBase64 = rawMedia.includes(',') ? rawMedia.split(',').pop()!.trim() : rawMedia;
  const mediaMimeType =
    typeof params.mediaMimeType === 'string' ? params.mediaMimeType.trim().toLowerCase() : '';

  const hasText = cleanText.length > 0;
  const hasMedia = cleanBase64.length > 0 && mediaMimeType.length > 0;

  if (!hasText && !hasMedia) {
    const err = new Error('Provide a text query, image, or audio clip to run Smart Search & Match.');
    (err as Error & { status?: number }).status = 400;
    throw err;
  }

  if (hasMedia) {
    const allowedPrefix =
      mediaMimeType.startsWith('image/') ||
      mediaMimeType.startsWith('audio/') ||
      mediaMimeType.startsWith('video/');
    if (!allowedPrefix) {
      const err = new Error(`Unsupported media type "${mediaMimeType}". Use an image or audio file.`);
      (err as Error & { status?: number }).status = 400;
      throw err;
    }
  }

  const queryType: SmartMatchResponse['queryType'] =
    hasText && hasMedia
      ? 'multimodal'
      : hasMedia
        ? mediaMimeType.startsWith('audio/')
          ? 'audio'
          : 'image'
        : 'text';

  const ai = getEmbeddingClient();

  let contents:
    | string
    | Array<{ inlineData: { data: string; mimeType: string } }>
    | { role: string; parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> };

  if (hasText && !hasMedia) {
    contents = cleanText;
  } else if (!hasText && hasMedia) {
    contents = [
      {
        inlineData: {
          data: cleanBase64,
          mimeType: mediaMimeType,
        },
      },
    ];
  } else {
    contents = {
      role: 'user',
      parts: [
        { text: cleanText },
        {
          inlineData: {
            data: cleanBase64,
            mimeType: mediaMimeType,
          },
        },
      ],
    };
  }

  const queryEmbedRes = await ai.models.embedContent({
    model: 'gemini-embedding-2',
    contents,
  });

  const queryVector = queryEmbedRes.embeddings?.[0]?.values;
  if (!Array.isArray(queryVector) || queryVector.length === 0) {
    const err = new Error('Embedding model returned an empty vector.');
    (err as Error & { status?: number }).status = 502;
    throw err;
  }

  const scope = params.scope === 'fixtures' || params.scope === 'memory' ? params.scope : 'all';
  const corpus = await buildSmartMatchCorpus(scope);

  if (corpus.length === 0) {
    return {
      ok: true,
      model: 'gemini-embedding-2',
      queryType,
      vectorDimensions: queryVector.length,
      candidateCount: 0,
      cachedEmbeddingsUsed: 0,
      latencyMs: Date.now() - startedAt,
      matches: [],
    };
  }

  const { vectors, cachedCount } = await computeCandidateEmbeddings(ai, corpus);

  const ranked: SmartMatchResultItem[] = [];
  for (const cand of corpus) {
    const vec = vectors.get(cand.id);
    if (!vec) continue;
    const sim = cosineSimilarity(queryVector, vec);
    const matchPct = Number((Math.max(0, sim) * 100).toFixed(1));
    ranked.push({
      ...cand,
      similarity: Number(sim.toFixed(4)),
      matchPct,
    });
  }

  ranked.sort((a, b) => b.similarity - a.similarity);
  const topK = Math.max(1, Math.min(20, Number(params.topK) || 8));

  return {
    ok: true,
    model: 'gemini-embedding-2',
    queryType,
    vectorDimensions: queryVector.length,
    candidateCount: corpus.length,
    cachedEmbeddingsUsed: cachedCount,
    latencyMs: Date.now() - startedAt,
    matches: ranked.slice(0, topK),
  };
}
