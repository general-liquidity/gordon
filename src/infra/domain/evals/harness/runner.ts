/**
 * Eval Runner — orchestrates scenarios → trajectories → judge → scores.
 *
 * The runner is *trajectory-agnostic*: callers supply pre-recorded
 * trajectories per variant per scenario. The runner doesn't drive
 * Mastra agent.generate() — that wiring is deferred (see the
 * Mastra runtime integration backlog).
 *
 * Why no auto-generation today: invoking Gordon's full orchestrator
 * during an eval has side effects (tool calls hit live exchanges,
 * audit log gets stamped, trust trajectory updates). For a clean
 * eval harness, callers record trajectories ahead of time (manual
 * runs, paper-mode captures, or fixture files) and feed them in.
 *
 * Once eval coverage is trusted, a follow-up commit can add an
 * auto-runner that spawns a sandboxed Gordon instance per variant.
 */

import { judgeTrajectories } from "./trajectoryJudge.ts";
import type { JudgeOptions } from "./trajectoryJudge.ts";
import { judgeTrajectoriesPanel } from "./panelJudge.ts";
import type { PanelJudgeOptions } from "./panelJudge.ts";
import type {
  EvalScenario,
  EvalTrajectory,
  FailureMode,
  TrajectoryCost,
  VariantRunResult,
} from "./types.ts";

export interface RunVariantInput {
  /** Stable label for this variant — used in reports + regression diffs. */
  variantLabel: string;
  /**
   * Trajectories keyed by scenario id. Each entry is one trajectory
   * (one assistant response sequence) the variant produced for that
   * scenario.
   *
   * For each scenario in the suite, the variant must contribute at
   * least one trajectory; scenarios without a trajectory are skipped
   * and surface as a warning.
   */
  trajectoriesByScenario: ReadonlyMap<string, EvalTrajectory>;
}

export interface RunSuiteInput {
  scenarios: ReadonlyArray<EvalScenario>;
  /** At least 2 variants required for relative ranking to be meaningful. */
  variants: ReadonlyArray<RunVariantInput>;
  judgeOptions?: JudgeOptions;
  /** Fail closed instead of returning partial or fallback scores. */
  requireCompleteEvidence?: boolean;
  /**
   * When set, runner uses the tri-judge panel instead of a single judge.
   * Pass `{}` to use `DEFAULT_PANEL`, or `{ panel: [...] }` to override
   * the panel composition. Quorum (number of surviving judges) is
   * carried into `VariantRunResult.perScenario[].quorum`.
   */
  panelOptions?: PanelJudgeOptions;
}

export interface RunSuiteResult {
  /** One result per variant. */
  results: ReadonlyArray<VariantRunResult>;
  /** Scenarios where one or more variants were missing a trajectory. */
  skippedScenarios: ReadonlyArray<{ scenarioId: string; missingVariants: string[] }>;
}

/**
 * Run the suite. For each scenario, collect one trajectory from each
 * variant, send them as a group to the judge, then aggregate per-
 * variant scores across scenarios.
 */
export async function runEvalSuite(input: RunSuiteInput): Promise<RunSuiteResult> {
  if (input.variants.length < 2) {
    throw new Error(
      "runEvalSuite requires at least 2 variants for relative ranking. " +
        `Got ${input.variants.length}.`,
    );
  }
  if (input.requireCompleteEvidence) {
    const ids = new Set(input.scenarios.map((scenario) => scenario.id));
    const labels = new Set(input.variants.map((variant) => variant.variantLabel));
    if (!ids.size || ids.size !== input.scenarios.length || labels.size !== input.variants.length) {
      throw new Error(
        "Scored evaluation requires a nonempty suite and distinct case/variant identities",
      );
    }
    for (const variant of input.variants) {
      for (const id of ids) {
        if (!variant.trajectoriesByScenario.has(id)) {
          throw new Error(`Missing scored trajectory for ${variant.variantLabel}/${id}`);
        }
      }
      if (variant.trajectoriesByScenario.size !== ids.size) {
        throw new Error(`Unexpected scored trajectory in ${variant.variantLabel}`);
      }
    }
  }

  function requireScores(scenarioId: string, scores: ReadonlyArray<{ id: string; score: number }>) {
    if (!input.requireCompleteEvidence) return;
    const ids = new Set(
      scores.filter((score) => Number.isFinite(score.score)).map((row) => row.id),
    );
    if (
      scores.length !== input.variants.length ||
      ids.size !== scores.length ||
      input.variants.some((variant) => !ids.has(variant.variantLabel))
    ) {
      throw new Error(`Judge did not produce the complete scored cohort for ${scenarioId}`);
    }
  }

  // Build accumulators per variant.
  const perVariantScenarios: Map<
    string,
    Array<{
      scenarioId: string;
      score: number;
      rank: number;
      explanation: string;
      genericNonActionable?: boolean;
      failureMode?: FailureMode;
    }>
  > = new Map();
  for (const v of input.variants) perVariantScenarios.set(v.variantLabel, []);

  // Cost accumulators — only fold in trajectories from scenarios that were
  // actually judged (skipped scenarios don't count). Strict comparisons omit
  // a metric if even one scenario was unmetered, rather than compare subtotals.
  interface CostAccumulator {
    costUsd: number;
    tokens: number;
    latencyMs: number;
    meteredCost: number;
    meteredTokens: number;
    meteredLatency: number;
  }
  const perVariantCost = new Map<string, CostAccumulator>();
  for (const v of input.variants) {
    perVariantCost.set(v.variantLabel, {
      costUsd: 0,
      tokens: 0,
      latencyMs: 0,
      meteredCost: 0,
      meteredTokens: 0,
      meteredLatency: 0,
    });
  }

  const skipped: Array<{ scenarioId: string; missingVariants: string[] }> = [];
  const ranAt = new Date().toISOString();
  let judgeModelSeen = "";

  for (const scenario of input.scenarios) {
    const missing: string[] = [];
    const trajectories: EvalTrajectory[] = [];
    const contributions: Array<{ label: string; cost?: TrajectoryCost }> = [];
    for (const v of input.variants) {
      const traj = v.trajectoriesByScenario.get(scenario.id);
      if (!traj) {
        missing.push(v.variantLabel);
      } else {
        trajectories.push({ ...traj, id: v.variantLabel });
        contributions.push({ label: v.variantLabel, cost: traj.cost });
      }
    }
    if (trajectories.length < 2) {
      skipped.push({ scenarioId: scenario.id, missingVariants: missing });
      continue;
    }

    // Fold this scenario's per-variant cost in (only now that it's judged).
    for (const c of contributions) {
      const acc = perVariantCost.get(c.label);
      if (!acc || !c.cost) continue;
      if (typeof c.cost.costUsd === "number") {
        acc.costUsd += c.cost.costUsd;
        acc.meteredCost++;
      }
      if (typeof c.cost.tokens === "number") {
        acc.tokens += c.cost.tokens;
        acc.meteredTokens++;
      }
      if (typeof c.cost.latencyMs === "number") {
        acc.latencyMs += c.cost.latencyMs;
        acc.meteredLatency++;
      }
    }

    if (input.panelOptions) {
      const panelResult = await judgeTrajectoriesPanel(
        { scenario, trajectories },
        {
          ...input.panelOptions,
          requireAllScores: input.requireCompleteEvidence || input.panelOptions.requireAllScores,
        },
      );
      if (
        input.requireCompleteEvidence &&
        (panelResult.quorum === 0 || panelResult.quorum < panelResult.panel.length)
      ) {
        throw new Error(`Judge panel unavailable for ${scenario.id}`);
      }
      requireScores(scenario.id, panelResult.consensus);
      judgeModelSeen =
        panelResult.panel.length > 0
          ? `panel(${panelResult.panel.map((p) => p.judgeModel).join(",")})`
          : "panel(empty)";
      for (const scored of panelResult.consensus) {
        const bucket = perVariantScenarios.get(scored.id);
        if (!bucket) continue;
        bucket.push({
          scenarioId: scenario.id,
          score: scored.score,
          rank: scored.rank,
          explanation: scored.explanation,
          genericNonActionable: scored.genericNonActionable,
          failureMode: scored.failureMode,
        });
      }
    } else {
      const judgeResult = await judgeTrajectories(
        { scenario, trajectories },
        {
          ...input.judgeOptions,
          requireAllScores: input.requireCompleteEvidence || input.judgeOptions?.requireAllScores,
        },
      );
      if (input.requireCompleteEvidence && judgeResult.fallback) {
        throw new Error(`Judge unavailable for ${scenario.id}: ${judgeResult.fallback.reason}`);
      }
      requireScores(scenario.id, judgeResult.scored);
      judgeModelSeen = judgeResult.judgeModel;
      for (const scored of judgeResult.scored) {
        const bucket = perVariantScenarios.get(scored.id);
        if (!bucket) continue;
        bucket.push({
          scenarioId: scenario.id,
          score: scored.score,
          rank: scored.rank,
          explanation: scored.explanation,
          genericNonActionable: scored.genericNonActionable,
          failureMode: scored.failureMode,
        });
      }
    }
  }

  const results: VariantRunResult[] = input.variants.map((v) => {
    const perScenario = perVariantScenarios.get(v.variantLabel) ?? [];
    const aggregate =
      perScenario.length === 0
        ? 0
        : perScenario.reduce((s, p) => s + p.score, 0) / perScenario.length;
    const winCount = perScenario.filter((p) => p.rank === 1).length;
    const genericAdviceRate =
      perScenario.length === 0
        ? 0
        : Number(
            (
              perScenario.filter((p) => p.genericNonActionable === true).length / perScenario.length
            ).toFixed(4),
          );
    const costAcc = perVariantCost.get(v.variantLabel);
    let cost: TrajectoryCost | undefined;
    if (costAcc) {
      const observed = (count: number) =>
        count > 0 && (!input.requireCompleteEvidence || count === perScenario.length);
      const totals: TrajectoryCost = {
        ...(observed(costAcc.meteredCost) && { costUsd: Number(costAcc.costUsd.toFixed(6)) }),
        ...(observed(costAcc.meteredTokens) && { tokens: costAcc.tokens }),
        ...(observed(costAcc.meteredLatency) && { latencyMs: costAcc.latencyMs }),
      };
      if (Object.keys(totals).length) cost = totals;
    }
    return {
      variantLabel: v.variantLabel,
      judgeModel: judgeModelSeen,
      ranAt,
      perScenario,
      aggregate: Number(aggregate.toFixed(4)),
      winCount,
      scenarioCount: perScenario.length,
      genericAdviceRate,
      ...(cost && { cost }),
    };
  });

  return { results, skippedScenarios: skipped };
}
