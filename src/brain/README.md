# Cortexis / GENESIS Brain Module

A modular, embeddable, general-purpose AI intelligence core (`src/brain/`) built around `BrainController`, `GenesisHostAdapter`, `ModelRouter`, `VerificationEngine`, and six upgraded cognitive engines:

1. **Intelligence Engine (`v4.0.0`)** — Model-independent routing (`ModelRouter` with capability/cost evaluation and automatic transient fallback recovery), multimodal understanding, capability gap detection, DAG parallel workflow synthesis (`parallelGroup`), and prompt-injection boundary sanitization for external grounding sources.
2. **Memory Engine (`v3.0.0`)** — 10 structured memory categories (`working`, `short_term`, `long_term`, `episodic`, `semantic`, `procedural`, `project`, `task_history`, `preference`, `knowledge`), hybrid vector + lexical retrieval, SHA-256 & cosine (`>= 0.93`) deduplication, contradiction detection, source attribution, record versioning (`updateMemory`), and TTL retention pruning (`pruneExpired`).
3. **Reasoning Engine (`v4.0.0`)** — Protected `privateScratchpad` separated from user deliverables, causal chain mapping, adversarial counter-hypothesis critique, and explicit separation of `evidence` vs `unknowns`.
4. **Prediction Engine / GENESIS Oracle (`v2.0.0`)** — Quantitative Monte Carlo simulation (`runMonteCarloSimulation`), Bayesian updating (`bayesianUpdate`), OLS time-series trend & volatility estimation (`analyzeTimeSeries`), persistent Forecast Ledger, and Brier score calibration (`resolveOutcome`). All predictions are framed explicitly with probabilities and uncertainty intervals.
5. **Universal Action Engine (`v4.0.0`)** — Strict runtime argument type checking, isolated `node:vm` sandboxed compute (`evaluate_math_and_data`, `spreadsheet_analyze`), RBAC permission enforcement, human-in-the-loop approval staging (`requiresApproval` -> `ApprovalRequest`), and honest reporting of `unregistered_external_tool` or `blocked_permission` boundaries.
6. **Evolution Engine (`v3.0.0`)** — Security-invariant validation (`assertSecurityInvariant`) preventing unsafe heuristic mutation, versioned snapshots (`createSnapshot`), RBAC-gated rollback (`rollbackToSnapshot`), and deterministic benchmark suite (`runBenchmarks`).

---

## 1. Unified Host Adapter Integration

```ts
import { createGenesisHostIntegration, DEFAULT_PERMISSIONS } from './src/brain/index.ts';

const genesis = createGenesisHostIntegration({
  defaultModel: 'gemini-4-hydrogen',
  defaultThinkingMode: 'xhigh',
  dataDir: '.brain-data',
});

// Bind host tools directly
genesis.bindHostTool({
  name: 'notify_ops_channel',
  description: 'Send a structured escalation payload to the operations channel.',
  domain: 'automation',
  requiredPermissions: ['automation:execute'],
  requiresApproval: true,
  parameters: {
    severity: { type: 'string', description: 'low | medium | high', required: true },
    message: { type: 'string', description: 'Escalation message', required: true },
  },
  execute: async (args) => ({ delivered: true, severity: args.severity }),
});

const result = await genesis.processTask({
  intent: 'Analyze pool latency trend, compute risk percentiles, and build a circuit breaker.',
  payload: { series: [140, 175, 220, 290], poolLimit: 100 },
  role: 'developer',
  permissionsGranted: [...DEFAULT_PERMISSIONS],
  mode: 'xhigh',
  maxRefinementCycles: 3,
  verifyIndependently: true,
});

console.log(result.output);
console.log(result.verification);
console.log(result.oracleDetails);
```

---

## 2. Security, RBAC & Untrusted Input Isolation

- **Role-Based Access Control (`src/brain/security.ts`)**: `viewer`, `operator`, `developer`, and `admin` roles filter effective permissions (`resolveEffectivePermissions`).
- **Injection Firewall**: `sanitizeUntrustedContent()` flags prompt-injection directives inside retrieved web content or external payloads and wraps untrusted text in `<untrusted_external_data>` boundaries.
- **Sandboxed Compute**: `evaluate_math_and_data` runs inside an isolated `node:vm` context (`codeGeneration: { strings: false, wasm: false }`) with prototype/global escape blocks and a 50ms timeout.
- **Approval Gate & Audit Log**: Consequential tools (`requiresApproval: true`) pause as `awaiting_approval` until resolved via `genesis.resolvePendingApproval(...)`, with every security event logged to `.brain-data/audit.json`.

---

## 3. Known Limitations & External Dependencies

- Live LLM calls require `GEMINI_API_KEY` set in the server environment (`.env` / Secrets). Missing keys fail explicitly without synthetic fallback outputs.
- Paid-tier models (`gemini-4-carbon`, `gemini-4-neon`) require a billing-enabled API key (`model:paid_tier`).
- External integrations (GitHub PRs, Jira, Slack, SQL databases, cloud deployers) are declared with `boundary: 'external_tool_required'` until host adapters are explicitly bound via `genesis.bindHostTool(...)`.
