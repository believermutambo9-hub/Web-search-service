import type {
  BrainSubmodule,
  ResearchCitation,
  ResearchOutput,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';

function computeFreshness(isoTimestamp: string | undefined): ResearchCitation['freshness'] {
  if (!isoTimestamp) return 'timeless';
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return 'timeless';
  const ageHours = (Date.now() - parsed) / 3_600_000;
  if (ageHours <= 24 * 7) return 'fresh';
  if (ageHours <= 24 * 90) return 'aging';
  return 'stale';
}

/**
 * Engine 7 — Knowledge & Research Engine:
 * Aggregates evidence from live search citations, verified recalled memories,
 * attached primary artifacts, and host payloads; evaluates source credibility
 * & freshness; detects contradictions; and strictly classifies facts,
 * estimates, assumptions, and unknowns.
 */
export class ResearchModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'research';
  readonly name = 'Research';
  readonly description =
    'Evaluates multi-source credibility, freshness, citations, contradictions, and epistemic boundaries.';
  readonly version = '2.0.0';
  enabled = true;

  private briefsGenerated = 0;

  synthesizeResearch(context: SubmoduleContext): ResearchOutput {
    const citations: ResearchCitation[] = [];
    const facts: string[] = [];
    const estimates: string[] = [];
    const assumptions: string[] = [];
    const unknowns: string[] = [];
    const contradictions: string[] = [];

    // 1. Live Google Search & Google Maps Grounding sources
    const groundingSources = context.intelligence?.groundingSources ?? [];
    for (let i = 0; i < groundingSources.length; i++) {
      const src = groundingSources[i];
      citations.push({
        id: `cite_web_${i + 1}`,
        title: src.title,
        sourceType: 'web_grounded',
        credibilityScore: 0.74,
        freshness: computeFreshness(src.retrievedAt),
        uri: src.uri,
        retrievedAt: src.retrievedAt,
        excerpt: src.reliabilityNote ?? 'Live Google grounding citation.',
      });
    }
    if (context.intelligence?.groundingSummary) {
      facts.push(`Grounded lookup retrieved ${groundingSources.length} live web/Maps source(s).`);
    }

    // 2. Host Payload Primary Telemetry/Config
    if (context.task.payload && Object.keys(context.task.payload).length > 0) {
      const keys = Object.keys(context.task.payload);
      citations.push({
        id: 'cite_payload_1',
        title: 'Host Application Structured Payload',
        sourceType: 'host_payload',
        credibilityScore: 0.86,
        freshness: 'fresh',
        retrievedAt: new Date().toISOString(),
        excerpt: `Provided fields: ${keys.join(', ')}`,
      });
      facts.push(`Host supplied structured telemetry/context keys: ${keys.join(', ')}.`);
    }

    // 3. Multimodal Primary Attachments
    if (context.multimodalAnalysis && context.multimodalAnalysis.items.length > 0) {
      for (let i = 0; i < context.multimodalAnalysis.items.length; i++) {
        const item = context.multimodalAnalysis.items[i];
        citations.push({
          id: `cite_att_${i + 1}`,
          title: item.name,
          sourceType: 'primary_data',
          credibilityScore: item.validSignature ? 0.92 : 0.45,
          freshness: 'fresh',
          excerpt: item.summary,
        });
        facts.push(`Primary attachment "${item.name}": ${item.summary}`);
      }
    }

    // 4. Recalled Memory Evidence & Contradiction Check
    for (let i = 0; i < context.recalledMemories.length; i++) {
      const mem = context.recalledMemories[i];
      const hasContradiction = Boolean(mem.contradictsIds && mem.contradictsIds.length > 0);
      const credibility = hasContradiction
        ? 0.48
        : Number(Math.min(0.9, 0.65 + mem.importance * 0.22).toFixed(2));
      citations.push({
        id: `cite_mem_${i + 1}`,
        title: `Memory [${mem.category} v${mem.version}] (${mem.id})`,
        sourceType: hasContradiction ? 'unverified_claim' : 'memory_verified',
        credibilityScore: credibility,
        freshness: computeFreshness(mem.updatedAt ?? mem.createdAt),
        retrievedAt: mem.updatedAt ?? mem.createdAt,
        excerpt: mem.content.slice(0, 180),
      });

      if (hasContradiction) {
        contradictions.push(
          `Memory ${mem.id} conflicts with ${mem.contradictsIds!.length} prior record(s): "${mem.content.slice(0, 110)}"`
        );
      } else {
        facts.push(`Prior memory (${mem.category}, v${mem.version}): ${mem.content.slice(0, 140)}`);
      }
    }

    // 5. Identify Missing Capability Gaps & Unverified Assumptions
    if ((context.intelligence?.missingCapabilityGaps.length ?? 0) > 0) {
      for (const gap of context.intelligence!.missingCapabilityGaps) {
        unknowns.push(`Live system state behind missing external tool/gap: ${gap}`);
      }
    }

    if (!context.task.groundWithSearch && !context.task.groundWithMaps && groundingSources.length === 0) {
      assumptions.push(
        'Live external web/Maps lookup was not requested; time-sensitive external facts remain unverified.'
      );
    }

    if (Array.isArray(context.task.payload?.historicLatencyMs) || Array.isArray(context.task.payload?.numericSeries)) {
      estimates.push('Statistical trend & risk exposure projections will be quantified with confidence bounds by Oracle.');
    }

    const avgCredibility =
      citations.length > 0
        ? Number(
            (
              citations.reduce((acc, c) => acc + c.credibilityScore, 0) / citations.length
            ).toFixed(2)
          )
        : 0.7;

    const summary =
      citations.length > 0
        ? `Synthesized ${citations.length} cited source(s) (avg credibility ${Math.round(
            avgCredibility * 100
          )}%), ${facts.length} verified fact(s), ${unknowns.length} unknown(s)${
            contradictions.length > 0 ? `, ${contradictions.length} contradiction(s)` : ''
          }.`
        : 'Baseline research brief built from task specification; no external or memory citations attached.';

    return {
      citations,
      facts,
      estimates,
      assumptions,
      unknowns,
      contradictions,
      averageCredibility: avgCredibility,
      summary,
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const research = this.synthesizeResearch(context);
    context.research = research;
    this.briefsGenerated += 1;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: research.summary,
      data: { ...research },
      durationMs: Date.now() - start,
      confidence: research.averageCredibility,
    };
  }

  getState(): Record<string, unknown> {
    return {
      briefsGenerated: this.briefsGenerated,
    };
  }

  reset(): void {
    this.briefsGenerated = 0;
  }
}
