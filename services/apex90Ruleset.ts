import type { Pool } from 'pg';

export interface Apex90RuleItem {
  id: number;
  key: 'grounding' | 'diagnostics' | 'slip_assembly' | 'universal_payload' | 'separation_of_concerns';
  title: string;
  summary: string;
}

export const APEX90_FRESH_RULESET_V1 = {
  version: 'v1',
  name: 'APEX 90 FRESH RULESET (v1)',
  thresholds: {
    strict: { certaintyMin: 76, weightedSampleMin: 8 },
    relaxed: { certaintyMin: 65, weightedSampleMin: 6 },
    windowPresetsHours: [24, 48, 72] as const,
  },
  coverageStatuses: ['FULL', 'PARTIAL', 'EMPTY'] as const,
  rules: [
    {
      id: 1,
      key: 'grounding',
      title: 'Grounding',
      summary:
        'Use only verified fixtures, statuses, odds, and stats. If required inputs are missing or stale, mark the leg ABSTAIN.',
    },
    {
      id: 2,
      key: 'diagnostics',
      title: 'Diagnostics',
      summary:
        'Always reconcile counts (discovered_total, upcoming_eligible, excluded_live_or_ft, excluded_by_gate, quarantined).',
    },
    {
      id: 3,
      key: 'slip_assembly',
      title: 'Slip Assembly',
      summary:
        'Never hard-fail a whole slip solely because N strict legs are unavailable. Return STRICT legs (>=76% certainty & weighted >=8) first, report coverage_status (FULL | PARTIAL | EMPTY), and allow widening the lookahead window (24h/48h/72h) or opting into fallback legs.',
    },
    {
      id: 4,
      key: 'universal_payload',
      title: 'Universal Payload',
      summary:
        'Keep slip legs canonical and vendor-agnostic; attach optional adapter mappings separately.',
    },
    {
      id: 5,
      key: 'separation_of_concerns',
      title: 'Separation of Concerns',
      summary:
        'Keep prediction logic free of CSS/layout rules, and persist threads in messages/conversations while storing distilled facts in agent_memories.',
    },
  ] satisfies Apex90RuleItem[],
};

export function formatRulesetMemoryText(): string {
  const lines = [
    `${APEX90_FRESH_RULESET_V1.name}`,
    ...APEX90_FRESH_RULESET_V1.rules.map((r) => `${r.id}. ${r.title}: ${r.summary}`),
  ];
  return lines.join('\n');
}

export async function ensureRulesetPersistedInMemory(dbPool: Pool): Promise<{
  id: string | number | null;
  inserted: boolean;
}> {
  const content = formatRulesetMemoryText();
  const existing = await dbPool.query<{ id: string | number }>(
    `SELECT id
       FROM agent_memories
      WHERE user_id = $1
        AND memory_type = 'rule'
        AND content = $2
      ORDER BY created_at_utc DESC
      LIMIT 1`,
    ['system', content]
  );

  if (existing.rows.length > 0) {
    return { id: existing.rows[0].id, inserted: false };
  }

  const inserted = await dbPool.query<{ id: string | number }>(
    `INSERT INTO agent_memories (user_id, source_convo_id, memory_type, content)
     VALUES ($1, NULL, 'rule', $2)
     RETURNING id`,
    ['system', content]
  );
  return { id: inserted.rows[0]?.id ?? null, inserted: true };
}
