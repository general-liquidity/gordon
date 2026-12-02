import { randomUUID } from "node:crypto";
import { z } from "zod";
import { resolveRuntimeModel } from "../../../../agents/agentHelpers.ts";
import { getFastMastraModel } from "../../../../runtime/providers/registry.ts";
import type { EvalScenario, EvalTrajectory } from "../types.ts";
import { checkTrajectory } from "../process/processChecks.ts";
import type { RunVariantInput } from "../runner.ts";
import { auditTraceToNormalized } from "../traces/traceAdapter.ts";
import {
  capturedTrialSchema,
  capturePinsSchema,
  evidenceDigest,
  repeatSchema,
  scenarioCatalogDigest,
  validateTrialEvidence,
  type CapturedTrial,
} from "./evidence.ts";
import { runScenarioLive, type RunScenarioLiveOptions } from "./runner.ts";
import { buildPaperContext, type EvalSandbox } from "./sandbox.ts";
import {
  readComparisonContract,
  verifyComparisonArm,
  type TrustedComparisonInput,
} from "./comparison.ts";

const hash = z.string().regex(/^[0-9a-f]{64}$/);

export const captureEnvironmentSchema = z
  .object({
    configDigest: hash,
    harness: z
      .object({
        sourceRevision: z.string().regex(/^[0-9a-f]{40}$/),
        lockfileDigest: hash,
        runtime: z.string().min(1),
        settingsDigest: hash,
      })
      .strict(),
    provider: z
      .object({
        orchestrator: hash,
        executor: hash,
        researcher: hash,
        fast: hash,
      })
      .strict(),
    // This captures local seeded inputs, not an assertion that an external
    // endpoint has returned a point-in-time market-data snapshot.
    data: z
      .object({
        kind: z.literal("isolated-paper-defaults/v1"),
        portfolioValue: z.number().finite(),
        availableCash: z.number().finite(),
      })
      .strict(),
  })
  .strict();

export const capturedCohortSchema = z
  .object({
    formatVersion: z.literal(2),
    runId: z.string().uuid(),
    variant: z.string().trim().min(1),
    source: z.enum(["orchestrator", "synthetic"]),
    repeats: repeatSchema,
    pins: capturePinsSchema,
    comparisonDigest: hash.optional(),
    environment: captureEnvironmentSchema,
    trials: z.array(capturedTrialSchema),
  })
  .strict();
export type CapturedCohort = z.infer<typeof capturedCohortSchema>;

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

function pinsFor(
  environment: CapturedCohort["environment"],
  scenarios: ReadonlyArray<EvalScenario>,
): CapturedCohort["pins"] {
  return {
    catalog: scenarioCatalogDigest(scenarios),
    data: evidenceDigest(environment.data),
    provider: evidenceDigest(environment.provider),
    harness: evidenceDigest({ ...environment.harness, configDigest: environment.configDigest }),
  };
}

export function capturePlan(
  scenarios: ReadonlyArray<EvalScenario>,
  variant: string,
  repeats: number,
) {
  if (!variant.trim() || variant !== variant.trim()) throw new Error("Invalid variant label");
  if (
    scenarios.some(
      (s) => (s.turns?.length ?? 0) > 1 || (s.turns?.[0] && s.turns[0].user !== s.userInput),
    )
  ) {
    throw new Error("Capture does not yet support multistep case transcripts");
  }
  return {
    variant,
    cases: scenarios.length,
    repeats: repeatSchema.parse(repeats),
    catalogDigest: scenarioCatalogDigest(scenarios),
  };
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
  const pins = pinsFor(environment, scenarios);
  const comparison = input.comparison && readComparisonContract(input.comparison);
  if (comparison) verifyComparisonArm(comparison.contract, { variant, repeats, pins });
  return { context, environment, pins, comparisonDigest: comparison?.digest };
}

/** Resolve the same local pins as capture without opening a provider stream. */
export function describeCapture(input: CaptureSetup) {
  const { environment, pins } = prepareCapture(input);
  return { variant: input.variant, repeats: input.repeats, environment, pins };
}

export async function captureCohort(input: CaptureSetup): Promise<CapturedCohort> {
  const { scenarios, variant, repeats, sandbox } = input;
  const { context, environment, pins, comparisonDigest } = prepareCapture(input);
  const runId = randomUUID();
  const trials: CapturedTrial[] = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const scenario of scenarios) {
      const { capturedTrial } = await runScenarioLive(scenario, {
        sandbox,
        context,
        dryRun: false,
        variantLabel: variant,
        threadId: randomUUID(),
        capture: { pins, runId, repeat, comparisonDigest },
        syntheticStream: input.syntheticStream,
      });
      if (!capturedTrial) throw new Error("Capture returned no exact attempt receipt");
      trials.push(capturedTrial);
    }
  }
  return parseCapturedCohort(
    {
      formatVersion: 2,
      runId,
      source: input.syntheticStream ? "synthetic" : "orchestrator",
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

export function parseCapturedCohort(
  input: unknown,
  scenarios: ReadonlyArray<EvalScenario>,
): CapturedCohort {
  const cohort = capturedCohortSchema.parse(input);
  capturePlan(scenarios, cohort.variant, cohort.repeats);
  const expected = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  if (evidenceDigest(cohort.pins) !== evidenceDigest(pinsFor(cohort.environment, scenarios))) {
    throw new Error("Capture pins do not match the current case catalog or captured environment");
  }
  if (cohort.trials.length !== scenarios.length * cohort.repeats) {
    throw new Error("Capture does not contain every case and repeat");
  }
  const slots = new Set<string>();
  const identities = new Set<string>([cohort.runId]);
  for (const trial of cohort.trials) {
    const { binding, trace } = trial;
    const scenario = expected.get(binding.caseId);
    const slot = JSON.stringify([binding.caseId, binding.repeat]);
    if (
      !scenario ||
      binding.repeat > cohort.repeats ||
      slots.has(slot) ||
      binding.runId !== cohort.runId ||
      binding.variant !== cohort.variant ||
      binding.source !== cohort.source ||
      binding.caseDigest !== evidenceDigest(scenario) ||
      binding.configDigest !== cohort.environment.configDigest ||
      binding.comparisonDigest !== cohort.comparisonDigest ||
      evidenceDigest(binding.pins) !== evidenceDigest(cohort.pins)
    ) {
      throw new Error(`Invalid or duplicated capture slot ${slot}`);
    }
    for (const id of [binding.attemptId, binding.threadId, trace.trace_id]) {
      if (identities.has(id)) throw new Error(`Duplicate capture identity in ${slot}`);
      identities.add(id);
    }
    slots.add(slot);
    validateTrialEvidence(trial);
  }
  return cohort;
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
