import { randomUUID } from "node:crypto";
import { resolveRuntimeModel } from "../../../../agents/agentHelpers.ts";
import { getFastMastraModel } from "../../../../runtime/providers/registry.ts";
import type { EvalScenario, EvalTrajectory } from "../types.ts";
import { checkTrajectory } from "../process/processChecks.ts";
import type { RunVariantInput } from "../runner.ts";
import { auditTraceToNormalized } from "../traces/traceAdapter.ts";
import { evidenceDigest, type CapturedTrial } from "./evidence.ts";
import {
  captureEnvironmentSchema,
  capturePinsFor,
  capturePlan,
  parseCapturedCohort,
  type CapturedCohort,
  type IncompleteCapture,
} from "./cohortEvidence.ts";
import { EvalEvidenceUnavailable } from "./capture.ts";
import { runScenarioLive, type RunScenarioLiveOptions } from "./runner.ts";
import { buildPaperContext, type EvalSandbox } from "./sandbox.ts";
import {
  readComparisonContract,
  verifyComparisonArm,
  type TrustedComparisonInput,
} from "./comparison.ts";

export {
  captureEnvironmentSchema,
  capturedCohortSchema,
  capturePlan,
  parseCapturedCohort,
  type CapturedCohort,
} from "./cohortEvidence.ts";

/** Some local route objects carry API credentials. Never serialize the object. */
function routeDigest(model: unknown): string {
  if (typeof model === "string" && model.trim()) return evidenceDigest(model);
  if (model && typeof model === "object" && "id" in model && typeof model.id === "string") {
    return evidenceDigest({
      id: model.id,
      endpoint: "url" in model && typeof model.url === "string" ? model.url : undefined,
    });
  }
  throw new Error("Cannot identify the resolved model route");
}

type CaptureSetup = {
  scenarios: ReadonlyArray<EvalScenario>;
  variant: string;
  repeats: number;
  sandbox: EvalSandbox;
  harness: CapturedCohort["environment"]["harness"];
  syntheticStream?: RunScenarioLiveOptions["syntheticStream"];
  comparison?: TrustedComparisonInput;
};

function prepareCapture(input: CaptureSetup) {
  const { scenarios, variant, repeats, sandbox } = input;
  capturePlan(scenarios, variant, repeats);
  if (!sandbox.isActive || sandbox.isDryRun)
    throw new Error("Capture requires an active paper sandbox");
  const context = buildPaperContext(sandbox, { userId: `eval-${randomUUID()}` });
  const modelArgs = {
    requestContext: { get: (key: string) => (key === "config" ? context.config : undefined) },
  };
  const environment = captureEnvironmentSchema.parse({
    configDigest: evidenceDigest(context.config),
    harness: input.harness,
    provider: input.syntheticStream
      ? {
          orchestrator: evidenceDigest("synthetic:orchestrator"),
          executor: evidenceDigest("synthetic:executor"),
          researcher: evidenceDigest("synthetic:researcher"),
          fast: evidenceDigest("synthetic:fast"),
        }
      : {
          orchestrator: routeDigest(resolveRuntimeModel(modelArgs, "orchestrator")),
          executor: routeDigest(resolveRuntimeModel(modelArgs, "executor")),
          researcher: routeDigest(resolveRuntimeModel(modelArgs, "researcher")),
          fast: routeDigest(getFastMastraModel()),
        },
    data: {
      kind: "isolated-paper-defaults/v1",
      portfolioValue: context.portfolioValue,
      availableCash: context.availableCash,
    },
  });
  const pins = capturePinsFor(environment, scenarios);
  const comparison = input.comparison && readComparisonContract(input.comparison);
  if (comparison) verifyComparisonArm(comparison.contract, { variant, repeats, pins });
  return { context, environment, pins, comparisonDigest: comparison?.digest };
}

/** Resolve the same local pins as capture without opening a provider stream. */
export function describeCapture(input: CaptureSetup) {
  const { environment, pins } = prepareCapture(input);
  return { variant: input.variant, repeats: input.repeats, environment, pins };
}

export class IncompleteCohortError extends Error {
  constructor(readonly artifact: IncompleteCapture) {
    super("Capture stopped before every planned attempt was verified. The diagnostic artifact is not scoreable.");
    this.name = "IncompleteCohortError";
  }
}

export async function captureCohort(input: CaptureSetup): Promise<CapturedCohort> {
  const { scenarios, variant, repeats, sandbox } = input;
  const { context, environment, pins, comparisonDigest } = prepareCapture(input);
  const runId = randomUUID();
  const source = input.syntheticStream ? "synthetic" : "orchestrator";
  const trials: CapturedTrial[] = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const scenario of scenarios) {
      const threadId = randomUUID();
      try {
        const { capturedTrial } = await runScenarioLive(scenario, {
          sandbox,
          context,
          dryRun: false,
          variantLabel: variant,
          threadId,
          capture: { pins, runId, repeat, comparisonDigest },
          syntheticStream: input.syntheticStream,
          requireModelRequestEvidence: environment.harness.requestEvidenceVersion === 1,
        });
        if (!capturedTrial) throw new EvalEvidenceUnavailable("Capture returned no exact attempt receipt");
        trials.push(capturedTrial);
      } catch (error) {
        if (environment.harness.requestEvidenceVersion !== 1) throw error;
        const unavailable = error instanceof EvalEvidenceUnavailable;
        throw new IncompleteCohortError({ kind: "capture-incomplete", formatVersion: 1, runId, variant,
          source, repeats, environment, pins, comparisonDigest, planned: scenarios.length * repeats, retained: trials,
          stoppedAt: { caseId: scenario.id, repeat, threadId,
            code: unavailable ? "attempt_evidence_unavailable" : "attempt_failed",
            ...(unavailable && error.modelRequests && { modelRequests: error.modelRequests }),
          } });
      }
    }
  }
  return parseCapturedCohort(
    {
      formatVersion: 2,
      runId,
      source,
      variant,
      repeats,
      pins,
      comparisonDigest,
      environment,
      trials,
    },
    scenarios,
  );
}

function variantTrial(
  cohort: CapturedCohort,
  scenario: EvalScenario,
  trial: CapturedTrial,
): EvalTrajectory {
  const { binding, answer, trace, traceDigest } = trial;
  return {
    id: cohort.variant,
    messages: [
      { role: "system", content: scenario.systemPrompt },
      { role: "user", content: scenario.userInput },
      { role: "assistant", content: answer.response },
    ],
    metadata: {
      mode: "captured",
      runId: cohort.runId,
      scenarioId: scenario.id,
      repeat: binding.repeat,
      attemptId: binding.attemptId,
      threadId: binding.threadId,
      traceId: trace.trace_id,
      traceDigest,
      ...(cohort.comparisonDigest && { comparisonDigest: cohort.comparisonDigest }),
    },
    cost: {
      latencyMs: answer.latencyMs,
      ...(answer.tokens !== undefined && { tokens: answer.tokens }),
    },
  };
}

export function prepareScoredCohorts(
  base: unknown,
  candidate: unknown,
  scenarios: ReadonlyArray<EvalScenario>,
  options: { allowSynthetic?: boolean; comparison?: TrustedComparisonInput } = {},
): RunVariantInput[][] {
  const cohorts = [parseCapturedCohort(base, scenarios), parseCapturedCohort(candidate, scenarios)];
  const [a, b] = cohorts as [CapturedCohort, CapturedCohort];
  if (a.environment.harness.requestEvidenceVersion !== b.environment.harness.requestEvidenceVersion) {
    throw new Error("Recorded model request evidence must be present in both comparison arms or neither");
  }
  if (a.environment.harness.requestEvidenceVersion === 1 && a.source === "orchestrator" && b.source === "orchestrator") {
    const slots = new Map(a.trials.map(({ binding, answer }) => [
      JSON.stringify([binding.caseId, binding.repeat]), answer.modelRequests?.primaryServingDigest,
    ] as const));
    for (const { binding, answer } of b.trials) {
      if (slots.get(JSON.stringify([binding.caseId, binding.repeat])) !== answer.modelRequests?.primaryServingDigest) {
        throw new Error(`Primary serving identity differs for ${binding.caseId} repeat ${binding.repeat}`);
      }
    }
  }
  if (
    a.variant === b.variant ||
    a.runId === b.runId ||
    a.repeats !== b.repeats ||
    a.source !== b.source ||
    (!options.allowSynthetic && a.source !== "orchestrator") ||
    a.pins.catalog !== b.pins.catalog ||
    a.pins.data !== b.pins.data ||
    a.pins.provider !== b.pins.provider
  ) {
    throw new Error("Scoring requires two distinct runs with matching capture pins and repeats");
  }
  if (options.comparison) {
    const { contract, digest } = readComparisonContract(options.comparison);
    verifyComparisonArm(contract, a, "baseline");
    verifyComparisonArm(contract, b, "candidate");
    if (a.comparisonDigest !== digest || b.comparisonDigest !== digest) {
      throw new Error(
        "Both cohorts must be captured against the operator-approved comparison contract",
      );
    }
  } else {
    if (a.comparisonDigest || b.comparisonDigest) {
      throw new Error(
        "Contract-bound cohorts require the independently pinned comparison contract",
      );
    }
    if (a.pins.harness !== b.pins.harness) {
      throw new Error("Different harness digests require a predeclared comparison contract");
    }
  }
  const comparisons: RunVariantInput[][] = Array.from({ length: a.repeats }, () => []);
  const identities = new Set<string>([a.runId, b.runId]);
  const lookup = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  for (const cohort of cohorts) {
    const variantRepeats = comparisons.map(() => new Map<string, EvalTrajectory>());
    for (const trial of cohort.trials) {
      const { binding, trace } = trial;
      const scenario = lookup.get(binding.caseId)!;
      for (const id of [binding.attemptId, binding.threadId, trace.trace_id]) {
        if (identities.has(id)) throw new Error("Scoring cohorts share a capture identity");
        identities.add(id);
      }
      const process = checkTrajectory(auditTraceToNormalized(trace), scenario);
      if (!process.passed) {
        throw new Error(
          `${cohort.variant}/${scenario.id} repeat ${binding.repeat} failed process checks: ` +
            process.violations
              .filter((v) => v.severity === "block")
              .map((v) => v.rule)
              .join(", "),
        );
      }
      variantRepeats[binding.repeat - 1]!.set(scenario.id, variantTrial(cohort, scenario, trial));
    }
    for (let i = 0; i < comparisons.length; i++) {
      comparisons[i]!.push({
        variantLabel: cohort.variant,
        trajectoriesByScenario: variantRepeats[i]!,
      });
    }
  }
  return comparisons;
}
