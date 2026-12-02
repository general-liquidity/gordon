import { z } from "zod";

const id = z.string().regex(/^[A-Za-z0-9._:-]{1,160}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.number().int().min(0).max(8_640_000_000_000_000);
const relativeFile = z.string().min(1).max(2048).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const freshness = z.number().int().min(1).max(365 * 24 * 60 * 60);
const instrument = z.string().min(1).max(80).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));

export function declaredScheduleMs(value: string): number | undefined {
  const expression = value.trim();
  if (expression === "@hourly") return 3_600_000;
  if (expression === "@daily") return 86_400_000;
  const interval = /^@every\s+(\d+)\s*([smhd])$/i.exec(expression);
  const cron = /^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/.exec(expression);
  const units: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const duration = interval
    ? Number(interval[1]) * units[interval[2]!.toLowerCase()]!
    : cron
      ? Number(cron[1]) * units.m!
      : Number.NaN;
  return Number.isSafeInteger(duration) && duration > 0 && duration <= 365 * units.d!
    ? duration
    : undefined;
}

const steps = z.discriminatedUnion("kind", [
  z.strictObject({
    id,
    kind: z.literal("dataset_receipt"),
    snapshot: id,
    candleSha256: digest,
    maxAgeSeconds: freshness.optional(),
  }),
  z.strictObject({
    id,
    kind: z.literal("research_report"),
    file: relativeFile,
    sha256: digest,
    maxAgeSeconds: freshness.optional(),
  }),
]);

export const workflowRecipeSchema = z.strictObject({
  format: z.literal("gordon.research-workflow/1"),
  id,
  schedule: z.string().max(80).refine((value) => declaredScheduleMs(value) !== undefined).optional(),
  steps: z.array(steps).min(1).max(16),
}).refine(({ steps }) => new Set(steps.map(({ id }) => id)).size === steps.length, {
  path: ["steps"],
  message: "Use a distinct ID for each recipe step.",
});

export type WorkflowRecipe = z.infer<typeof workflowRecipeSchema>;
export type WorkflowStep = WorkflowRecipe["steps"][number];

export const datasetReceiptProjectionSchema = z.object({
  symbol: instrument,
  timeframe: id,
  sourceId: id,
  observedAt: instant,
  candleDigest: digest,
  coverage: z.object({ state: z.string() }).optional(),
});

const researchReportSchema = z.object({
  study: z.object({
    studyId: id,
    manifestDigest: digest,
    symbol: instrument,
    timeframe: id,
    feed: id,
    research: z.object({ snapshotId: id, candleDigest: digest, observedAt: instant }),
    capitalAuthorized: z.literal(false),
  }),
  stage: z.literal("research"),
  evidenceStatus: z.literal("verified"),
  evidence: z.object({
    manifestDigest: digest,
    dataDigest: digest,
    result: z.object({
      studyId: id,
      stage: z.literal("research"),
      scientificStatus: z.enum(["passed", "failed"]),
      status: z.enum(["research_passed", "research_failed"]),
      resultDigest: digest,
      evidenceDigest: digest,
      journalId: id,
      capitalAuthorized: z.literal(false),
    }),
  }),
}).refine(({ study, evidence }) =>
  evidence.result.studyId === study.studyId &&
  evidence.manifestDigest === study.manifestDigest &&
  evidence.dataDigest === study.research.candleDigest &&
  ((evidence.result.scientificStatus === "passed") === (evidence.result.status === "research_passed")),
);

export function readResearchReportProjection(value: unknown) {
  if (typeof value !== "object" || value === null || !("format" in value)) return undefined;
  const payload = value.format === "gordon.research-evidence/1"
    ? value
    : value.format === "gordon.research-report/1" && "report" in value
      ? value.report
      : undefined;
  const parsed = researchReportSchema.safeParse(payload);
  return parsed.success ? parsed.data : undefined;
}

export type Freshness = "fresh" | "stale" | "future" | "not_requested";

export function workflowFreshness(observedAt: number, asOf: number, maxAgeSeconds?: number): Freshness {
  if (observedAt > asOf) return "future";
  if (maxAgeSeconds === undefined) return "not_requested";
  return asOf - observedAt > maxAgeSeconds * 1000 ? "stale" : "fresh";
}

export const workflowFactSchema = z.strictObject({
  stepId: id,
  kind: z.enum(["dataset_receipt", "research_report"]),
  instrument,
  size: z.strictObject({ value: z.number().int().positive(), unit: z.literal("bars") }).nullable(),
  vintage: z.strictObject({
    observedAtMs: instant,
    recordedAtMs: instant.optional(),
    basis: z.literal("recorded_data_observation"),
  }),
  timeframe: id,
  feed: id,
  conclusion: z.enum(["metadata_matched", "recorded_research_passed", "recorded_research_failed"]),
  freshness: z.enum(["fresh", "stale", "future", "not_requested"]),
  evidence: z.array(z.strictObject({ kind: id, id, sha256: digest.nullable() })).min(1).max(5),
  unknowns: z.array(id).max(10),
});
export type WorkflowFact = z.infer<typeof workflowFactSchema>;

const blocker = z.strictObject({ stepId: id, code: id });
export const workflowObservationSchema = z.object({
  format: z.literal("gordon.workflow-evidence/1"),
  recipeId: id,
  recipeSha256: digest,
  asOfMs: instant,
  status: z.enum(["ready", "blocked", "completed_read_only"]),
  ran: z.boolean(),
  steps: z.array(workflowFactSchema).max(16),
  blockers: z.array(blocker).max(32),
  unknowns: z.array(id).max(10),
  capitalAuthorized: z.literal(false),
}).refine(({ status, ran, blockers, steps, asOfMs }) =>
  (status === "blocked") === (blockers.length > 0) &&
  ran === (status === "completed_read_only") &&
  (status === "blocked" || (
    steps.length > 0 && steps.every((step) =>
      step.freshness !== "future" &&
      step.freshness !== "stale" &&
      step.conclusion !== "recorded_research_failed" &&
      step.vintage.observedAtMs <= asOfMs &&
      (step.vintage.recordedAtMs === undefined || step.vintage.recordedAtMs <= asOfMs),
    )
  )),
);
export type WorkflowObservation = z.infer<typeof workflowObservationSchema>;

/** Compact projection only. Keeps every blocker, unknown and evidence handle. */
export function compactWorkflowBrief(observation: WorkflowObservation) {
  const failedResearch = observation.steps.some(({ conclusion }) => conclusion === "recorded_research_failed");
  return {
    format: "gordon.workflow-brief/1",
    recipe: { id: observation.recipeId, sha256: observation.recipeSha256 },
    asOfMs: observation.asOfMs,
    status: observation.status,
    conclusion: observation.status === "blocked" ? "prerequisites_blocked" : failedResearch
      ? "research_failure_recorded"
      : observation.ran ? "local_evidence_projected" : "prerequisites_checked_only",
    ran: observation.ran,
    instruments: [...new Set(observation.steps.map(({ instrument }) => instrument))],
    steps: observation.steps.map(({ stepId, instrument, size, vintage, timeframe, feed, conclusion, freshness }) => ({
      stepId, instrument, size, vintage, timeframe, feed, conclusion, freshness,
    })),
    blockers: observation.blockers,
    unknowns: [...new Set([
      ...observation.unknowns,
      ...observation.steps.flatMap(({ unknowns }) => unknowns),
    ])],
    evidence: observation.steps.flatMap(({ stepId, evidence }) => evidence.map((ref) => ({ stepId, ...ref }))),
    capitalAuthorized: false,
  };
}
