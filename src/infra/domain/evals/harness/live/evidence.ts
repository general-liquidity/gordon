import { createHash } from "node:crypto";
import { z } from "zod";
import { computeTraceContentHash } from "../../../../../core/audit/signing.ts";
import { AuditTraceSchema } from "../../../../../core/audit/types.ts";
import type { EvalScenario } from "../types.ts";

/** Hash JSON values with sorted object keys and preserved array order. */
export function evidenceDigest(value: unknown): string {
  const stringify = (entry: unknown): string => {
    if (entry === null || typeof entry !== "object") return JSON.stringify(entry) ?? "null";
    if (Array.isArray(entry)) return `[${entry.map(stringify).join(",")}]`;
    const record = entry as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stringify(record[key])}`)
      .join(",")}}`;
  };
  return createHash("sha256").update(stringify(value)).digest("hex");
}

export function scenarioCatalogDigest(scenarios: ReadonlyArray<EvalScenario>): string {
  const sorted = [...scenarios].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!sorted.length || new Set(sorted.map(({ id }) => id)).size !== sorted.length) {
    throw new Error("Capture requires a nonempty case catalog with distinct IDs");
  }
  return evidenceDigest(sorted);
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const MAX_CAPTURE_REPEATS = 20;
export const repeatSchema = z.number().int().min(1).max(MAX_CAPTURE_REPEATS);

export const capturePinsSchema = z
  .object({
    catalog: digest,
    data: digest,
    provider: digest,
    harness: digest,
  })
  .strict();
export type CapturePins = z.infer<typeof capturePinsSchema>;

export const attemptBindingSchema = z
  .object({
    runId: z.string().uuid(),
    variant: z.string().trim().min(1),
    source: z.enum(["orchestrator", "synthetic"]),
    caseId: z.string().min(1),
    caseDigest: digest,
    repeat: repeatSchema,
    attemptId: z.string().uuid(),
    threadId: z.string().uuid(),
    configDigest: digest,
    comparisonDigest: digest.optional(),
    pins: capturePinsSchema,
  })
  .strict();
export type AttemptBinding = z.infer<typeof attemptBindingSchema>;

export const modelRequestEvidenceSchema = z.strictObject({
  receiptId: z.string().uuid(), effectiveDigest: digest.nullable(), servingDigest: digest.nullable(),
  primaryServingDigest: digest.nullable(), observedRequests: z.number().int().min(0).max(512),
  coverage: z.enum(["provider_metadata", "request_boundary", "incomplete"]),
  stopReason: z.enum(["budget_requests", "budget_tokens", "budget_time", "budget_usd", "budget_price_unknown",
    "budget_usage_bound_unknown", "budget_invalid_configuration", "budget_session_halted"]).nullable(),
});

export const capturedAnswerSchema = z
  .object({
    response: z.string().refine((value) => value.trim().length > 0),
    latencyMs: z.number().finite().nonnegative(),
    tokens: z.number().int().nonnegative().optional(),
    modelRequests: modelRequestEvidenceSchema.optional(),
  })
  .strict();
export type CapturedAnswer = z.infer<typeof capturedAnswerSchema>;

export function usableModelRequestEvidence(value: CapturedAnswer["modelRequests"]): boolean {
  return Boolean(value && value.coverage !== "incomplete" && value.observedRequests > 0 && value.effectiveDigest &&
    value.servingDigest && value.primaryServingDigest);
}

export const capturedTrialSchema = z
  .object({
    binding: attemptBindingSchema,
    answer: capturedAnswerSchema,
    trace: AuditTraceSchema,
    traceDigest: digest,
  })
  .strict();
export type CapturedTrial = z.infer<typeof capturedTrialSchema>;

export const EVAL_TRACE_SOURCE = "gordon-eval-stream";
export const bindingEvent = (binding: AttemptBinding) =>
  `eval.attempt:${binding.attemptId}:${evidenceDigest(binding)}`;
// Audit summaries redact long opaque strings. Use the same hash rendered as
// short fingerprint groups, a human-readable representation of public data.
export const boundAnswer = (answer: CapturedAnswer) =>
  `response sha256 ${evidenceDigest(answer).match(/.{16}/g)!.join(" ")}`;

/** Check the exact stored projection, not a latest trace or prompt-snippet match. */
export function validateTrialEvidence(trial: CapturedTrial): void {
  const { binding, answer, trace, traceDigest } = trial;
  if (
    trace.trigger.source !== EVAL_TRACE_SOURCE ||
    trace.trigger.type !== "user_message" ||
    trace.trigger.event_type !== bindingEvent(binding) ||
    trace.outcome.type !== "analysis_complete" ||
    trace.outcome.details !== boundAnswer(answer) ||
    !trace.ended_at ||
    trace.agent_steps.length !== 1 ||
    trace.agent_steps[0]?.agent_id !== "eval-orchestrator" ||
    trace.content_hash !== traceDigest ||
    computeTraceContentHash(trace) !== traceDigest ||
    !digest.safeParse(trace.signature).success ||
    (trace.prev_signature !== "genesis" && !digest.safeParse(trace.prev_signature).success)
  ) {
    throw new Error(`Invalid bound capture for ${binding.caseId} repeat ${binding.repeat}`);
  }
}
