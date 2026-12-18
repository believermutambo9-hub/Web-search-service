import { randomUUID } from 'node:crypto';
import type {
  BrainSubmodule,
  DecisionConstraint,
  DecisionCriterion,
  DecisionOption,
  DecisionOptionScore,
  DecisionRecord,
  GameTheoryAnalysis,
  StrategicDecisionOutput,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';

const RISK_PENALTY: Record<'low' | 'medium' | 'high', number> = {
  low: 0,
  medium: 0.05,
  high: 0.14,
};

const REVERSIBILITY_BONUS: Record<'reversible' | 'partially_reversible' | 'irreversible', number> = {
  reversible: 0.03,
  partially_reversible: 0,
  irreversible: -0.05,
};

/**
 * Evaluates a Bayesian chance-node tree for expected payoff, CARA risk-averse expected utility,
 * and Certainty Equivalent (CE).
 */
export function evaluateOptionChanceTree(
  outcomes: NonNullable<DecisionOption['chanceOutcomes']>,
  riskAversion = 1.2
): { emv: number; expectedUtility: number; certaintyEquivalent: number } {
  const totalProb = outcomes.reduce((s, o) => s + Math.max(0, o.probability), 0) || 1;
  let emv = 0;
  let eu = 0;
  for (const o of outcomes) {
    const p = Math.max(0, o.probability) / totalProb;
    emv += p * o.payoff;
    // Normalized exponential CARA utility u(x) = (1 - exp(-a*x)) / a
    const scaled = Math.max(-5, Math.min(5, o.payoff));
    const u = Math.abs(riskAversion) < 1e-6 ? scaled : (1 - Math.exp(-riskAversion * scaled)) / riskAversion;
    eu += p * u;
  }
  const arg = Math.max(1e-6, 1 - riskAversion * eu);
  const ce = Math.abs(riskAversion) < 1e-6 ? emv : -Math.log(arg) / riskAversion;
  return {
    emv: Number(emv.toFixed(4)),
    expectedUtility: Number(eu.toFixed(4)),
    certaintyEquivalent: Number(ce.toFixed(4)),
  };
}

/**
 * Game-theoretic matrix analyzer computing Maximin (Wald), Minimax Regret (Savage),
 * and Pure-Strategy Nash Equilibria across options (rows) and states/adversary moves (cols).
 */
export function analyzeGameTheoryMatrix(input: {
  optionIds: string[];
  states: string[];
  payoffs: number[][];
}): GameTheoryAnalysis {
  const { optionIds, states, payoffs } = input;
  const rows = Math.min(optionIds.length, payoffs.length);
  const cols = states.length;
  if (rows === 0 || cols === 0) {
    return {
      minimaxRegretWinnerId: optionIds[0] ?? 'none',
      maximinRobustWinnerId: optionIds[0] ?? 'none',
      pureNashEquilibria: [],
      note: 'Insufficient payoff dimensions for game-theoretic matrix.',
    };
  }

  // Wald Maximin: maximize minimum payoff across states
  let bestMaximinIdx = 0;
  let bestMinPayoff = -Infinity;
  for (let r = 0; r < rows; r++) {
    const rowMin = Math.min(...payoffs[r].slice(0, cols));
    if (rowMin > bestMinPayoff) {
      bestMinPayoff = rowMin;
      bestMaximinIdx = r;
    }
  }

  // Column best payoffs for regret and Nash analysis
  const colMax: number[] = [];
  for (let c = 0; c < cols; c++) {
    let m = -Infinity;
    for (let r = 0; r < rows; r++) {
      if (payoffs[r][c] > m) m = payoffs[r][c];
    }
    colMax.push(m);
  }

  // Savage Minimax Regret: minimize maximum regret across states
  let bestMinimaxIdx = 0;
  let lowestMaxRegret = Infinity;
  for (let r = 0; r < rows; r++) {
    let maxRegret = 0;
    for (let c = 0; c < cols; c++) {
      maxRegret = Math.max(maxRegret, colMax[c] - payoffs[r][c]);
    }
    if (maxRegret < lowestMaxRegret) {
      lowestMaxRegret = maxRegret;
      bestMinimaxIdx = r;
    }
  }

  // Pure-strategy saddle/Nash check in two-player zero-sum / payoff view:
  // row r is best response to col c AND col c is worst-case (minimizer) or matching equilibrium
  const pureNashEquilibria: GameTheoryAnalysis['pureNashEquilibria'] = [];
  for (let r = 0; r < rows; r++) {
    const rowMin = Math.min(...payoffs[r].slice(0, cols));
    for (let c = 0; c < cols; c++) {
      if (Math.abs(payoffs[r][c] - colMax[c]) < 1e-6 && Math.abs(payoffs[r][c] - rowMin) < 1e-6) {
        pureNashEquilibria.push({
          rowOption: optionIds[r],
          colState: states[c],
          payoff: Number(payoffs[r][c].toFixed(3)),
        });
      }
    }
  }

  return {
    minimaxRegretWinnerId: optionIds[bestMinimaxIdx],
    maximinRobustWinnerId: optionIds[bestMaximinIdx],
    pureNashEquilibria,
    note: `Maximin robust choice="${optionIds[bestMaximinIdx]}" (floor=${bestMinPayoff.toFixed(3)}); Minimax regret choice="${optionIds[bestMinimaxIdx]}" (maxRegret=${lowestMaxRegret.toFixed(3)}).`,
  };
}

/**
 * Computes Multi-Criteria Decision Analysis (MCDA) with min-max normalization,
 * hard constraint filtering, Expected Utility / Decision-Tree EVPI, game theory,
 * reversibility weighting, Pareto dominance, and runner-up margin sensitivity.
 */
export function evaluateStrategicDecision(input: {
  options: DecisionOption[];
  criteria: DecisionCriterion[];
  constraints?: DecisionConstraint[];
  oracleMeanRiskExposure?: number;
  gameMatrix?: { states: string[]; payoffs: number[][] };
  objectiveLabel?: string;
  hasMissingInfo?: boolean;
  hasActionableSideEffect?: boolean;
  humanConsiderations?: string[];
}): StrategicDecisionOutput {
  if (input.options.length === 0) {
    throw new Error('Strategic Decision analysis requires at least one DecisionOption.');
  }

  const rawCriteria =
    input.criteria.length > 0
      ? input.criteria
      : [
          { name: 'effectiveness', weight: 0.6, direction: 'maximize' as const },
          { name: 'safety', weight: 0.4, direction: 'maximize' as const },
        ];

  const totalWeight = rawCriteria.reduce((acc, c) => acc + Math.max(0.001, c.weight), 0);
  const criteria: DecisionCriterion[] = rawCriteria.map((c) => ({
    name: c.name,
    weight: Number((Math.max(0.001, c.weight) / totalWeight).toFixed(4)),
    direction: c.direction ?? 'maximize',
  }));

  // Compute min/max per criterion across options for bounded [0..1] normalization
  const normMatrix: Record<string, Record<string, number>> = {};
  for (const crit of criteria) {
    const vals = input.options.map((o) =>
      typeof o.scores[crit.name] === 'number' && Number.isFinite(o.scores[crit.name])
        ? o.scores[crit.name]
        : 0.5
    );
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const span = maxVal - minVal;

    normMatrix[crit.name] = {};
    for (let i = 0; i < input.options.length; i++) {
      const raw = vals[i];
      let norm = span > 1e-9 ? (raw - minVal) / span : Math.min(1, Math.max(0, raw <= 1 ? raw : 0.75));
      if (crit.direction === 'minimize') {
        norm = span > 1e-9 ? (maxVal - raw) / span : 1 - norm;
      }
      normMatrix[crit.name][input.options[i].id] = Number(norm.toFixed(4));
    }
  }

  // Pareto dominance: Option A dominates B if A >= B on all criteria and A > B on at least one
  const paretoMap = new Map<string, boolean>();
  for (const candidate of input.options) {
    let dominated = false;
    for (const challenger of input.options) {
      if (candidate.id === challenger.id) continue;
      let allAtLeastAsGood = true;
      let strictlyBetterOnOne = false;
      for (const crit of criteria) {
        const cScore = normMatrix[crit.name][candidate.id];
        const chScore = normMatrix[crit.name][challenger.id];
        if (chScore < cScore) {
          allAtLeastAsGood = false;
          break;
        }
        if (chScore > cScore) {
          strictlyBetterOnOne = true;
        }
      }
      if (allAtLeastAsGood && strictlyBetterOnOne) {
        dominated = true;
        break;
      }
    }
    paretoMap.set(candidate.id, !dominated);
  }

  const oracleRiskFactor =
    typeof input.oracleMeanRiskExposure === 'number' && Number.isFinite(input.oracleMeanRiskExposure)
      ? Math.min(0.25, Math.max(0, input.oracleMeanRiskExposure * 0.2))
      : 0;

  let usedExpectedUtility = false;
  const optionTreeStats = new Map<
    string,
    { emv: number; expectedUtility: number; certaintyEquivalent: number }
  >();

  const scored: DecisionOptionScore[] = input.options.map((opt) => {
    let weighted = 0;
    const contributions: Record<string, number> = {};
    for (const crit of criteria) {
      const contrib = normMatrix[crit.name][opt.id] * crit.weight;
      contributions[crit.name] = Number(contrib.toFixed(4));
      weighted += contrib;
    }

    let expectedUtility: number | undefined;
    let certaintyEquivalent: number | undefined;
    if (opt.chanceOutcomes && opt.chanceOutcomes.length > 0) {
      usedExpectedUtility = true;
      const tree = evaluateOptionChanceTree(opt.chanceOutcomes);
      optionTreeStats.set(opt.id, tree);
      expectedUtility = tree.expectedUtility;
      certaintyEquivalent = tree.certaintyEquivalent;
    }

    const reversibility = opt.reversibility ?? (opt.riskLevel === 'high' ? 'irreversible' : 'reversible');
    const basePenalty = RISK_PENALTY[opt.riskLevel ?? 'low'];
    const dynamicPenalty = opt.riskLevel === 'high' ? basePenalty + oracleRiskFactor : basePenalty;
    const revAdjustment = REVERSIBILITY_BONUS[reversibility];
    const humanImpactScore = opt.humanImpact
      ? Number(
          (
            opt.humanImpact.stakeholderFairnessScore * 0.5 +
            opt.humanImpact.privacyAndConsentScore * 0.5
          ).toFixed(4)
        )
      : undefined;
    const humanBoost = humanImpactScore !== undefined ? (humanImpactScore - 0.5) * 0.08 : 0;
    const utilityBlend =
      certaintyEquivalent !== undefined
        ? weighted * 0.65 + Math.max(0, Math.min(1, certaintyEquivalent)) * 0.35
        : weighted;
    const riskAdjusted = Math.max(0, utilityBlend - dynamicPenalty + revAdjustment + humanBoost);

    // Check hard constraints
    const violatedConstraints: string[] = [];
    for (const con of input.constraints ?? []) {
      if (con.maxCost !== undefined && opt.estimatedCost !== undefined && opt.estimatedCost > con.maxCost) {
        violatedConstraints.push(
          con.label ?? `Cost ${opt.estimatedCost} exceeds budget ${con.maxCost}`
        );
      }
      if (
        con.minScore !== undefined &&
        con.criterion &&
        typeof opt.scores[con.criterion] === 'number' &&
        opt.scores[con.criterion] < con.minScore
      ) {
        violatedConstraints.push(
          con.label ?? `${con.criterion} (${opt.scores[con.criterion]}) below minimum ${con.minScore}`
        );
      }
      if (con.requireReversible && reversibility === 'irreversible') {
        violatedConstraints.push(con.label ?? 'Irreversible option blocked by reversibility policy');
      }
    }

    const benefitToCostRatio =
      typeof opt.estimatedBenefit === 'number' && typeof opt.estimatedCost === 'number' && opt.estimatedCost > 0
        ? Number((opt.estimatedBenefit / opt.estimatedCost).toFixed(3))
        : undefined;

    return {
      id: opt.id,
      label: opt.label,
      weightedScore: Number(weighted.toFixed(4)),
      riskAdjustedScore: Number(riskAdjusted.toFixed(4)),
      expectedUtility,
      certaintyEquivalent,
      benefitToCostRatio,
      reversibility,
      feasible: violatedConstraints.length === 0,
      violatedConstraints: violatedConstraints.length > 0 ? violatedConstraints : undefined,
      paretoOptimal: Boolean(paretoMap.get(opt.id)),
      rank: 0,
      criterionContributions: contributions,
      humanImpactScore,
    };
  });

  // Sort feasible options first, then by risk-adjusted score descending
  scored.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    return b.riskAdjustedScore - a.riskAdjustedScore;
  });
  scored.forEach((item, idx) => {
    item.rank = idx + 1;
  });

  const best = scored[0];
  const runnerUp = scored[1];
  const margin = runnerUp
    ? Number((best.riskAdjustedScore - runnerUp.riskAdjustedScore).toFixed(4))
    : best.riskAdjustedScore;

  // Expected Value of Perfect Information (EVPI) when options share indexed chanceOutcomes
  let evpi: number | undefined;
  const treeOpts = input.options.filter((o) => o.chanceOutcomes && o.chanceOutcomes.length >= 2);
  if (treeOpts.length >= 2) {
    const stateCount = Math.min(...treeOpts.map((o) => o.chanceOutcomes!.length));
    let expectedUnderPerfectInfo = 0;
    const probs = treeOpts[0].chanceOutcomes!.slice(0, stateCount).map((c) => c.probability);
    const pNorm = probs.reduce((a, b) => a + b, 0) || 1;
    for (let s = 0; s < stateCount; s++) {
      const bestStatePayoff = Math.max(...treeOpts.map((o) => o.chanceOutcomes![s].payoff));
      expectedUnderPerfectInfo += (probs[s] / pNorm) * bestStatePayoff;
    }
    const maxEmv = Math.max(...treeOpts.map((o) => optionTreeStats.get(o.id)?.emv ?? 0));
    evpi = Number(Math.max(0, expectedUnderPerfectInfo - maxEmv).toFixed(4));
  }

  // Game-theoretic analysis (explicit payoff matrix OR synthesized favourable/adverse stress matrix)
  const gameTheory = input.gameMatrix
    ? analyzeGameTheoryMatrix({
        optionIds: input.options.map((o) => o.id),
        states: input.gameMatrix.states,
        payoffs: input.gameMatrix.payoffs,
      })
    : analyzeGameTheoryMatrix({
        optionIds: scored.map((s) => s.id),
        states: ['favorable_regime', 'adverse_stress_regime'],
        payoffs: scored.map((s) => [
          s.weightedScore,
          Number(
            Math.max(
              0,
              s.riskAdjustedScore - (s.reversibility === 'irreversible' ? 0.14 : 0.04)
            ).toFixed(4)
          ),
        ]),
      });

  const sensitivityNote = runnerUp
    ? margin < 0.08
      ? `Close decision margin (${margin}) over "${runnerUp.label}"; small criterion weight shifts could flip the ranking.`
      : `Clear lead margin (${margin}) over runner-up "${runnerUp.label}"; ranking is robust across moderate weight shifts.`
    : 'Single feasible option evaluated.';

  const tradeoffs: string[] = [];
  if (runnerUp) {
    for (const crit of criteria) {
      const diff = (best.criterionContributions[crit.name] ?? 0) - (runnerUp.criterionContributions[crit.name] ?? 0);
      if (diff < -0.02) {
        tradeoffs.push(
          `"${best.label}" trades off lower "${crit.name}" (${diff.toFixed(3)}) relative to "${runnerUp.label}" for higher overall risk-adjusted utility.`
        );
      }
    }
  }
  if (!best.feasible && best.violatedConstraints) {
    tradeoffs.push(`Warning: Top-scoring option violates constraint(s): ${best.violatedConstraints.join('; ')}.`);
  }
  if (tradeoffs.length === 0) {
    tradeoffs.push(`"${best.label}" lies on the Pareto-optimal frontier without sacrificing weighted safety/utility criteria.`);
  }

  const flipConditions: string[] = [];
  if (runnerUp) {
    flipConditions.push(
      `Ranking flips to "${runnerUp.label}" if "${best.label}" incurs ≥${(margin + 0.01).toFixed(2)} additional risk penalty or cost degradation.`
    );
  }
  if (input.hasMissingInfo) {
    flipConditions.push('Resolution of open knowledge gaps or missing measurements could shift criterion weights.');
  }
  if (evpi !== undefined && evpi > 0.02) {
    flipConditions.push(`Acquiring resolving evidence has positive Expected Value of Perfect Information (EVPI=${evpi}).`);
  }

  const executionGate: StrategicDecisionOutput['executionGate'] =
    best.reversibility === 'irreversible' || input.hasActionableSideEffect
      ? 'approval_required_before_action'
      : 'recommend_only';

  const workflowSteps: string[] = [
    `1. Objective: ${input.objectiveLabel ?? 'Select optimal risk-adjusted action'}`,
    `2. Evidence & Gaps: ${input.hasMissingInfo ? 'Open information gaps flagged' : 'Sufficient decision inputs present'}`,
    `3. Constraints: ${(input.constraints?.length ?? 0)} constraint(s) evaluated`,
    `4. Alternatives: ${input.options.length} option(s) modeled`,
    `5. Trade-off/Risk/Cost: Oracle risk adjustment ${(oracleRiskFactor * 100).toFixed(1)}% applied`,
    `6. Oracle Forecast Integration: ${typeof input.oracleMeanRiskExposure === 'number' ? `Mean exposure ${input.oracleMeanRiskExposure}` : 'Baseline uncertainty model'}`,
    `7. Reasoning Challenge: Reversibility & Pareto dominance audited`,
    `8. Decision Method: ${usedExpectedUtility ? 'MCDA + Bayesian Expected Utility + Game Theory' : 'MCDA + Pareto + Game Theory'}`,
    `9. Recommendation: "${best.label}" (rank #1, score ${best.riskAdjustedScore}, ${best.reversibility})`,
    `10. Flip Conditions: ${flipConditions[0] ?? 'Monitor sensitivity margin'}`,
    `11. Outcome Monitoring: Decision registered for post-execution outcome scoring`,
    `12. Execution Boundary: ${executionGate}`,
  ];

  return {
    method: usedExpectedUtility ? 'mcda_bayesian_expected_utility' : 'mcda_weighted_pareto',
    recommendedOptionId: best.id,
    recommendedOptionLabel: best.label,
    scoreMarginOverRunnerUp: margin,
    sensitivityNote,
    criteria,
    rankedOptions: scored,
    tradeoffs,
    uncertaintyNote:
      oracleRiskFactor > 0
        ? `Risk penalty incorporates Oracle quantitative exposure adjustment (${(oracleRiskFactor * 100).toFixed(1)}% weight). ${gameTheory.note}`
        : `Scores reflect normalized criterion trade-offs and reversibility; validate real-world cost inputs before irrevocable commitment. ${gameTheory.note}`,
    executionGate,
    flipConditions,
    evpi,
    gameTheory,
    workflowSteps,
    humanImpactSummary:
      input.humanConsiderations && input.humanConsiderations.length > 0
        ? input.humanConsiderations.join(' | ')
        : best.humanImpactScore !== undefined
          ? `Stakeholder/consent human impact score=${best.humanImpactScore}`
          : undefined,
  };
}

function buildOptionsFromContext(context: SubmoduleContext): {
  options: DecisionOption[];
  criteria: DecisionCriterion[];
  constraints: DecisionConstraint[];
  gameMatrix?: { states: string[]; payoffs: number[][] };
} {
  const payload = context.task.payload ?? {};
  const constraints: DecisionConstraint[] = Array.isArray(payload.decisionConstraints)
    ? payload.decisionConstraints
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          criterion: typeof c.criterion === 'string' ? c.criterion : undefined,
          maxCost: typeof c.maxCost === 'number' ? c.maxCost : undefined,
          minScore: typeof c.minScore === 'number' ? c.minScore : undefined,
          requireReversible: Boolean(c.requireReversible),
          label: typeof c.label === 'string' ? c.label : undefined,
        }))
    : [];

  const gameMatrix =
    payload.gameMatrix &&
    typeof payload.gameMatrix === 'object' &&
    Array.isArray((payload.gameMatrix as Record<string, unknown>).states) &&
    Array.isArray((payload.gameMatrix as Record<string, unknown>).payoffs)
      ? (payload.gameMatrix as { states: string[]; payoffs: number[][] })
      : undefined;

  if (Array.isArray(payload.decisionOptions) && payload.decisionOptions.length > 0) {
    const options: DecisionOption[] = payload.decisionOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .slice(0, 8)
      .map((o, idx) => ({
        id: typeof o.id === 'string' && o.id ? o.id : `opt_${idx + 1}`,
        label: typeof o.label === 'string' && o.label ? o.label : `Option ${idx + 1}`,
        description: typeof o.description === 'string' ? o.description : undefined,
        scores:
          o.scores && typeof o.scores === 'object' && !Array.isArray(o.scores)
            ? (o.scores as Record<string, number>)
            : {},
        riskLevel:
          o.riskLevel === 'low' || o.riskLevel === 'medium' || o.riskLevel === 'high'
            ? o.riskLevel
            : 'medium',
        estimatedCost: typeof o.estimatedCost === 'number' ? o.estimatedCost : undefined,
        estimatedBenefit: typeof o.estimatedBenefit === 'number' ? o.estimatedBenefit : undefined,
        reversibility:
          o.reversibility === 'reversible' ||
          o.reversibility === 'partially_reversible' ||
          o.reversibility === 'irreversible'
            ? o.reversibility
            : undefined,
        chanceOutcomes: Array.isArray(o.chanceOutcomes)
          ? (o.chanceOutcomes as DecisionOption['chanceOutcomes'])
          : undefined,
      }));

    const criteria: DecisionCriterion[] = Array.isArray(payload.decisionCriteria)
      ? payload.decisionCriteria
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map((c) => ({
            name: typeof c.name === 'string' ? c.name : 'utility',
            weight: typeof c.weight === 'number' && Number.isFinite(c.weight) ? c.weight : 1,
            direction: c.direction === 'minimize' ? 'minimize' : 'maximize',
          }))
      : Object.keys(options[0]?.scores ?? {}).map((name) => ({
          name,
          weight: 1,
          direction: 'maximize' as const,
        }));

    if (options.length > 0) {
      return { options, criteria, constraints, gameMatrix };
    }
  }

  // Default synthesized decision matrix comparing safe staged rollout vs immediate aggressive execution vs observe-only
  const riskExposure = context.prediction?.monteCarlo?.meanRiskExposure ?? 0.35;
  const confidence = context.reasoning?.confidence ?? 0.85;
  const externalCount = context.intelligence?.missingCapabilityGaps.length ?? 0;

  return {
    constraints,
    gameMatrix,
    criteria: [
      { name: 'goal_impact', weight: 0.45, direction: 'maximize' },
      { name: 'operational_safety', weight: 0.35, direction: 'maximize' },
      { name: 'execution_speed', weight: 0.2, direction: 'maximize' },
    ],
    options: [
      {
        id: 'opt_staged_verified',
        label: 'Verified Staged Execution & Mitigation',
        riskLevel: 'low',
        reversibility: 'reversible',
        estimatedCost: 1.0,
        estimatedBenefit: 3.2,
        scores: {
          goal_impact: Number(Math.min(0.98, 0.72 + confidence * 0.24).toFixed(3)),
          operational_safety: Number(Math.max(0.55, 0.94 - riskExposure * 0.2).toFixed(3)),
          execution_speed: 0.72,
        },
        chanceOutcomes: [
          { label: 'Smooth rollout', probability: 0.78, payoff: 0.9 },
          { label: 'Minor rollback', probability: 0.22, payoff: 0.45 },
        ],
      },
      {
        id: 'opt_direct_aggressive',
        label: 'Immediate Unstaged Rollout',
        riskLevel: riskExposure > 0.45 || externalCount > 0 ? 'high' : 'medium',
        reversibility: 'irreversible',
        estimatedCost: 0.7,
        estimatedBenefit: 2.5,
        scores: {
          goal_impact: 0.85,
          operational_safety: Number(Math.max(0.2, 0.7 - riskExposure * 0.5).toFixed(3)),
          execution_speed: 0.96,
        },
        chanceOutcomes: [
          { label: 'Fast completion', probability: 0.52, payoff: 0.95 },
          { label: 'Incident disruption', probability: 0.48, payoff: 0.1 },
        ],
      },
      {
        id: 'opt_observe_defer',
        label: 'Telemetry Observation Only (Defer)',
        riskLevel: 'low',
        reversibility: 'reversible',
        estimatedCost: 0.3,
        estimatedBenefit: 1.2,
        scores: {
          goal_impact: 0.38,
          operational_safety: 0.95,
          execution_speed: 0.45,
        },
        chanceOutcomes: [
          { label: 'Clarity gained', probability: 0.9, payoff: 0.55 },
          { label: 'Opportunity delay', probability: 0.1, payoff: 0.3 },
        ],
      },
    ],
  };
}

/**
 * Engine 4 — GENESIS Supreme Decision Engine:
 * Evaluates competing strategies with Multi-Criteria Decision Analysis (MCDA),
 * Bayesian Expected Utility & Decision-Tree EVPI, Hard Constraint Checking,
 * Game-Theoretic Minimax/Nash analysis, Reversibility & Approval Gating,
 * 12-Step Decision Workflow tracing, and Post-Decision Outcome Monitoring.
 */
export class DecisionModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'decision';
  readonly name = 'Decision';
  readonly description =
    'MCDA Pareto ranking, Bayesian expected utility, EVPI, game-theoretic minimax/Nash, reversibility gating, and outcome tracking.';
  readonly version = '3.0.0';
  enabled = true;

  private decisionsEvaluated = 0;
  private decisionHistory: DecisionRecord[] = [];

  recordDecision(taskId: string | undefined, decision: StrategicDecisionOutput): DecisionRecord {
    const rec: DecisionRecord = {
      id: `dec_${randomUUID().slice(0, 8)}`,
      taskId,
      recommendedOptionId: decision.recommendedOptionId,
      recommendedOptionLabel: decision.recommendedOptionLabel,
      predictedScore: decision.rankedOptions[0]?.riskAdjustedScore ?? 0,
      createdAt: new Date().toISOString(),
      evaluated: false,
    };
    this.decisionHistory.unshift(rec);
    if (this.decisionHistory.length > 100) {
      this.decisionHistory.length = 100;
    }
    return rec;
  }

  evaluateDecisionOutcome(
    decisionId: string,
    actualOutcomeScore: number,
    notes?: string
  ): DecisionRecord | null {
    const target = this.decisionHistory.find((d) => d.id === decisionId);
    if (!target) return null;
    const bounded = Math.min(1, Math.max(0, actualOutcomeScore));
    target.evaluated = true;
    target.actualOutcomeScore = Number(bounded.toFixed(4));
    target.qualityDelta = Number((bounded - target.predictedScore).toFixed(4));
    target.notes = notes;
    target.evaluatedAt = new Date().toISOString();
    return target;
  }

  listDecisions(limit = 30): DecisionRecord[] {
    return this.decisionHistory.slice(0, limit);
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const { options, criteria, constraints, gameMatrix } = buildOptionsFromContext(context);
    const hasMissingInfo =
      (context.reasoning?.unknowns.length ?? 0) > 0 ||
      (context.intelligence?.knowledgeGaps?.length ?? 0) > 0;
    const hasActionableSideEffect = (context.reasoning?.recommendedActions.length ?? 0) > 0;

    const decision = evaluateStrategicDecision({
      options,
      criteria,
      constraints,
      oracleMeanRiskExposure: context.prediction?.monteCarlo?.meanRiskExposure,
      gameMatrix,
      objectiveLabel: context.task.intent.slice(0, 100),
      hasMissingInfo,
      hasActionableSideEffect,
      humanConsiderations: context.humanSocial?.humanDecisionConsiderations,
    });

    const record = this.recordDecision(context.task.id, decision);
    decision.decisionId = record.id;

    context.decision = decision;
    this.decisionsEvaluated += 1;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary: `Recommended "${decision.recommendedOptionLabel}" (score ${decision.rankedOptions[0]?.riskAdjustedScore}, margin +${decision.scoreMarginOverRunnerUp}, gate=${decision.executionGate}).`,
      data: { ...decision },
      durationMs: Date.now() - start,
      confidence: Math.min(0.95, 0.78 + decision.scoreMarginOverRunnerUp * 0.5),
    };
  }

  getState(): Record<string, unknown> {
    return {
      decisionsEvaluated: this.decisionsEvaluated,
      trackedDecisions: this.decisionHistory.length,
    };
  }

  reset(): void {
    this.decisionsEvaluated = 0;
    this.decisionHistory = [];
  }
}

