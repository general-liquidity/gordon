import { z } from "zod";
import type { EvalScenario } from "../types.ts";
import {
  capturedTrialSchema,
  capturePinsSchema,
  evidenceDigest,
  modelRequestEvidenceSchema,
  repeatSchema,
  scenarioCatalogDigest,
  validateTrialEvidence,
  usableModelRequestEvidence,
} from "./evidence.ts";

export class CaptureValidationError extends Error {
  constructor(
    readonly code:
      | "capture_pin_mismatch"
      | "capture_incomplete"
      | "capture_slot_invalid"
      | "capture_identity_reused"
      | "capture_receipt_invalid",
    message: string,
    readonly scope?: {
      caseId?: string;
      repeat?: number;
      mismatchedPins?: ReadonlyArray<"catalog" | "data" | "provider" | "harness">;
    },
  ) {
    super(message);
    this.name = "CaptureValidationError";
  }
}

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
        buildDigest: hash.optional(),
        requestEvidenceVersion: z.literal(1).optional(),
      })
      .strict()
      .refine((value) => value.requestEvidenceVersion !== 1 || value.buildDigest !== undefined,
        { message: "Observed-request capture requires a runnable-build digest" }),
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

/** Distinct from a scored cohort. Failed artifacts retain receipt diagnostics, not raw failure text. */
export const incompleteCaptureSchema = z.strictObject({
  kind: z.literal("capture-incomplete"), formatVersion: z.literal(1), runId: z.string().uuid(),
  variant: z.string().min(1), repeats: repeatSchema, source: z.enum(["orchestrator", "synthetic"]),
  pins: capturePinsSchema, environment: captureEnvironmentSchema, comparisonDigest: hash.optional(),
  planned: z.number().int().positive(),
  retained: z.array(capturedTrialSchema),
  stoppedAt: z.strictObject({ caseId: z.string().min(1), repeat: repeatSchema, threadId: z.string().uuid(),
    code: z.enum(["attempt_evidence_unavailable", "attempt_failed"]), modelRequests: modelRequestEvidenceSchema.optional(),
  }),
});
export type IncompleteCapture = z.infer<typeof incompleteCaptureSchema>;

const capturePreflightSchema = z
  .object({
    kind: z.literal("capture-preflight"),
    variant: z.string().min(1).refine((value) => value === value.trim()),
    repeats: repeatSchema,
    pins: capturePinsSchema,
    environment: captureEnvironmentSchema,
  })
  .strict();

export function parseCapturePreflight(input: unknown, scenarios: ReadonlyArray<EvalScenario>) {
  const preflight = capturePreflightSchema.parse(input);
  capturePlan(scenarios, preflight.variant, preflight.repeats);
  assertCapturePins(preflight, scenarios);
  return preflight;
}

export function capturePinsFor(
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

function assertCapturePins(
  input: Pick<CapturedCohort, "environment" | "pins">,
  scenarios: ReadonlyArray<EvalScenario>,
): void {
  const expected = capturePinsFor(input.environment, scenarios);
  const keys = ["catalog", "data", "provider", "harness"] as const;
  const mismatchedPins = keys.filter((key) => expected[key] !== input.pins[key]);
  if (mismatchedPins.length) {
    throw new CaptureValidationError(
      "capture_pin_mismatch",
      "Capture pins do not match the current case catalog or captured environment",
      { mismatchedPins },
    );
  }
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

export function parseCapturedCohort(
  input: unknown,
  scenarios: ReadonlyArray<EvalScenario>,
): CapturedCohort {
  const cohort = capturedCohortSchema.parse(input);
  capturePlan(scenarios, cohort.variant, cohort.repeats);
  const expected = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  assertCapturePins(cohort, scenarios);
  if (cohort.trials.length !== scenarios.length * cohort.repeats) {
    throw new CaptureValidationError(
      "capture_incomplete",
      "Capture does not contain every case and repeat",
    );
  }
  const slots = new Set<string>();
  const identities = new Set<string>([cohort.runId]);
  for (const trial of cohort.trials) {
    if (cohort.source === "orchestrator" && cohort.environment.harness.requestEvidenceVersion === 1 &&
        !usableModelRequestEvidence(trial.answer.modelRequests)) {
      throw new CaptureValidationError("capture_receipt_invalid", "Observed model request evidence is incomplete", {
        caseId: trial.binding.caseId, repeat: trial.binding.repeat,
      });
    }
    const { binding, trace } = trial;
    const scenario = expected.get(binding.caseId);
    const slot = JSON.stringify([binding.caseId, binding.repeat]);
    const scope = { caseId: scenario?.id, repeat: binding.repeat };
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
      throw new CaptureValidationError(
        "capture_slot_invalid",
        `Invalid or duplicated capture slot ${slot}`,
        scope,
      );
    }
    const modelReceipt = trial.answer.modelRequests?.receiptId;
    for (const id of [binding.attemptId, binding.threadId, trace.trace_id, ...(modelReceipt ? [modelReceipt] : [])]) {
      if (identities.has(id)) {
        throw new CaptureValidationError(
          "capture_identity_reused",
          `Duplicate capture identity in ${slot}`,
          scope,
        );
      }
      identities.add(id);
    }
    slots.add(slot);
    try {
      validateTrialEvidence(trial);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new CaptureValidationError("capture_receipt_invalid", error.message, scope);
    }
  }
  return cohort;
}
