import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import {
  compactWorkflowBrief,
  datasetReceiptProjectionSchema,
  declaredScheduleMs,
  readResearchReportProjection,
  workflowFreshness,
  workflowObservationSchema,
  workflowRecipeSchema,
  type WorkflowFact,
  type WorkflowObservation,
  type WorkflowStep,
} from "../../infra/domain/systematic/operator-workflow-evidence.ts";
import {
  observeDatasetReceipt,
  observeScheduledTask,
} from "../../infra/domain/systematic/operator-workflow-store.ts";
import { checkedId, isSha256, OperatorError, options, readOperatorJson, refuse } from "./operator-io.ts";

export const workflowHelp = [
  "gordon workflow check --recipe FILE [--as-of UTC] [--brief yes]",
  "gordon workflow explain --recipe FILE [--as-of UTC] [--brief yes]",
  "gordon workflow run --recipe FILE [--as-of UTC] [--brief yes]",
  "gordon workflow scheduled --task ID [--recipe FILE] [--as-of UTC] [--brief yes]",
  "gordon workflow brief --file FILE [--sha256 HEX]",
] as const;

const RECIPE_LIMIT = 128 * 1024;
const REPORT_LIMIT = 8 * 1024 * 1024;
type StepObservation = { fact: WorkflowFact } | { refusal: string };

function asOfTime(value: string | undefined, now: number): number {
  if (value === undefined) return now;
  const parsed = Date.parse(value);
  const expected = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) ||
    !Number.isSafeInteger(parsed) || parsed < 0 || parsed > now ||
    new Date(parsed).toISOString() !== expected
  ) {
    refuse("invalid_as_of", "Use a past or current ISO-8601 UTC timestamp, e.g. 2026-01-02T03:04:05Z.");
  }
  return parsed;
}

function wantsBrief(value: string | undefined): boolean {
  if (value === undefined) return false;
  if (value !== "yes") refuse("invalid_brief", "Use --brief yes for a compact projection.");
  return true;
}

function datasetEvidence(step: Extract<WorkflowStep, { kind: "dataset_receipt" }>, asOf: number): StepObservation {
  const saved = observeDatasetReceipt(step.snapshot);
  if (saved.status === "unavailable") return { refusal: `dataset_${saved.reason}` };
  const { row } = saved;
  const recordedAt = recordedTimestamp(row.created_at);
  if (!recordedAt || row.metadata_json === null ||
      !Number.isSafeInteger(row.candle_count) || row.candle_count < 1 ||
      !Number.isSafeInteger(row.start_time) || !Number.isSafeInteger(row.end_time) ||
      row.start_time < 0 || row.start_time >= row.end_time) {
    return { refusal: "invalid_dataset_receipt" };
  }
  let metadata: unknown;
  try {
    metadata = JSON.parse(row.metadata_json);
  } catch {
    return { refusal: "invalid_dataset_receipt" };
  }
  const parsed = datasetReceiptProjectionSchema.safeParse(metadata);
  if (!parsed.success || row.end_time > parsed.data.observedAt) {
    return { refusal: "invalid_dataset_receipt" };
  }
  const data = parsed.data;
  const recordedAtMs = Date.parse(recordedAt);
  if (recordedAtMs < data.observedAt) return { refusal: "invalid_dataset_receipt" };
  if (data.candleDigest !== step.candleSha256) return { refusal: "dataset_commitment_mismatch" };
  return {
    fact: {
      stepId: step.id,
      kind: step.kind,
      instrument: data.symbol,
      size: { value: row.candle_count, unit: "bars" },
      vintage: { observedAtMs: data.observedAt, recordedAtMs, basis: "recorded_data_observation" },
      timeframe: data.timeframe,
      feed: data.sourceId,
      conclusion: "metadata_matched",
      freshness: workflowFreshness(data.observedAt, asOf, step.maxAgeSeconds),
      evidence: [{ kind: "snapshot_commitment", id: row.snapshot_id, sha256: data.candleDigest }],
      unknowns: [
        "candle_bytes_not_opened",
        "vendor_availability_not_verified",
        ...(data.coverage?.state === "complete" ? [] : ["complete_coverage_not_recorded"]),
      ],
    },
  };
}

function researchEvidence(
  value: unknown, sha256: string, stepId: string, asOf: number, maxAgeSeconds?: number,
): StepObservation {
  const report = readResearchReportProjection(value);
  if (!report) return { refusal: "verified_research_stage_report_required" };
  const { study, evidence } = report;
  return {
    fact: {
      stepId,
      kind: "research_report",
      instrument: study.symbol,
      size: null,
      vintage: { observedAtMs: study.research.observedAt, basis: "recorded_data_observation" },
      timeframe: study.timeframe,
      feed: study.feed,
      conclusion: evidence.result.scientificStatus === "passed"
        ? "recorded_research_passed" : "recorded_research_failed",
      freshness: workflowFreshness(study.research.observedAt, asOf, maxAgeSeconds),
      evidence: [
        { kind: "report_bytes", id: study.studyId, sha256 },
        { kind: "study_manifest", id: study.studyId, sha256: evidence.manifestDigest },
        { kind: "research_snapshot", id: study.research.snapshotId, sha256: evidence.dataDigest },
        { kind: "research_journal_result", id: evidence.result.journalId, sha256: evidence.result.evidenceDigest },
      ],
      unknowns: [
        "research_result_not_replayed",
        "report_creation_time_unrecorded",
        "vendor_availability_not_verified",
      ],
    },
  };
}

function inspectDeclaredInput(step: WorkflowStep, baseDir: string, asOf: number): StepObservation {
  if (step.kind === "dataset_receipt") return datasetEvidence(step, asOf);
  try {
    const report = readOperatorJson(resolve(baseDir, step.file), REPORT_LIMIT);
    if (report.sha256 !== step.sha256) return { refusal: "research_report_digest_mismatch" };
    return researchEvidence(report.value, report.sha256, step.id, asOf, step.maxAgeSeconds);
  } catch (error) {
    if (error instanceof OperatorError) return { refusal: `research_report_${error.code}` };
    return { refusal: "research_report_unavailable" };
  }
}

function blockersFor(observations: { stepId: string; input: StepObservation }[], asOf: number) {
  return observations.flatMap(({ stepId, input }) => {
    if ("refusal" in input) return [{ stepId, code: input.refusal }];
    const codes: string[] = [];
    if (input.fact.freshness === "future") codes.push("evidence_newer_than_as_of");
    if (input.fact.freshness === "stale") codes.push("evidence_stale");
    const recordedAt = input.fact.vintage.recordedAtMs;
    if (recordedAt !== undefined && recordedAt > asOf) codes.push("receipt_recorded_after_as_of");
    if (input.fact.conclusion === "recorded_research_failed") codes.push("recorded_research_failed");
    return codes.map((code) => ({ stepId, code }));
  });
}

function preflight(path: string, asOf: number) {
  const input = readOperatorJson(path, RECIPE_LIMIT);
  const parsed = workflowRecipeSchema.safeParse(input.value);
  if (!parsed.success) {
    const invalidSchedule = parsed.error.issues.some(({ path }) => path[0] === "schedule");
    refuse(invalidSchedule ? "invalid_schedule" : "invalid_workflow_recipe", invalidSchedule
      ? "Declare a supported interval schedule such as @every 5m, @hourly, @daily or */5 * * * *."
      : "Use gordon.research-workflow/1 with distinct dataset_receipt or research_report steps.");
  }
  const recipe = parsed.data;
  const baseDir = dirname(resolve(path));
  const observations = recipe.steps.map((step) => ({
    stepId: step.id,
    input: inspectDeclaredInput(step, baseDir, asOf),
  }));
  const blockers = blockersFor(observations, asOf);
  const observation: WorkflowObservation = {
    format: "gordon.workflow-evidence/1",
    recipeId: recipe.id,
    recipeSha256: input.sha256,
    asOfMs: asOf,
    status: blockers.length ? "blocked" : "ready",
    ran: false,
    steps: observations.flatMap(({ input }) => "fact" in input ? [input.fact] : []),
    blockers,
    unknowns: ["no_current_market_observation"],
    capitalAuthorized: false,
  };
  return { recipe, observation };
}

function runOrInspectRecipe(action: "check" | "explain" | "run", args: readonly string[], now: number) {
  const flags = options(args, ["recipe"], ["as-of", "brief"]);
  const brief = wantsBrief(flags.get("brief"));
  const { recipe, observation } = preflight(flags.need("recipe"), asOfTime(flags.get("as-of"), now));
  if (action === "run" && observation.blockers.length) {
    const reasons = observation.blockers.map(({ stepId, code }) => `${stepId}/${code}`).join(", ");
    refuse("workflow_prerequisite_failed", `No recipe steps ran. ${reasons}. Use workflow explain for details.`, 30);
  }
  const result: WorkflowObservation = action === "run"
    ? { ...observation, ran: true, status: "completed_read_only" }
    : observation;
  const projectionDigest = action === "run"
    ? createHash("sha256").update(JSON.stringify(result)).digest("hex")
    : undefined;
  if (brief) return { ...compactWorkflowBrief(result), projectionDigest };
  return {
    ...result,
    declaredSchedule: recipe.schedule ?? null,
    intervalMs: recipe.schedule ? declaredScheduleMs(recipe.schedule) ?? null : null,
    schedulerRegistered: false,
    ...(action === "run" && {
      localResult: {
        collected: result.steps.length,
        datasetReceipts: result.steps.filter(({ kind }) => kind === "dataset_receipt").length,
        researchReports: result.steps.filter(({ kind }) => kind === "research_report").length,
        projectionDigest,
        evidenceWritten: false,
      },
    }),
    ...(action === "explain" && {
      allowedOperations: ["dataset_receipt", "research_report"],
      prerequisites: recipe.steps.map((step) => ({
        stepId: step.id,
        kind: step.kind,
        maxAgeSeconds: step.maxAgeSeconds ?? null,
        expected: step.kind === "dataset_receipt"
          ? { snapshot: step.snapshot, candleSha256: step.candleSha256 }
          : { reportSha256: step.sha256, stage: "research" },
      })),
      plannedOutput: "gordon.workflow-evidence/1",
      planOnly: true,
    }),
  };
}

function recordedTimestamp(value: string | null): string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}

function recordedSchedulerOutcome(task: ReturnType<typeof observeScheduledTask>) {
  if (task.status === "unavailable") {
    return { status: "unavailable", reason: task.reason } as const;
  }
  const { row } = task;
  if (!row.correlationId || !row.admission) {
    return { status: "unavailable", reason: "no_task_scoped_outcome_receipt" } as const;
  }
  const reference = {
    correlationId: row.correlationId,
    commandType: row.dispatchCommandType,
    domainEffectVerified: false,
  };
  if (row.admission === "rejected") {
    return {
      ...reference,
      status: "rejected",
      source: "gateway_submission",
      terminal: true,
      rejectionCode: row.rejectionCode && /^[A-Z][A-Z0-9_]{0,80}$/.test(row.rejectionCode)
        ? row.rejectionCode : null,
    } as const;
  }
  const status = row.queueStatus;
  if (status === "pending" || status === "running") {
    return { ...reference, status, queueId: row.queueId, source: "gateway_queue", terminal: false } as const;
  }
  const finishedAt = recordedTimestamp(row.finishedAt);
  if ((status === "completed" || status === "failed") && finishedAt) {
    return {
      ...reference, status, finishedAt, queueId: row.queueId, source: "gateway_queue", terminal: true,
    } as const;
  }
  return {
    ...reference,
    status: "unavailable",
    reason: "matching_queue_outcome_not_recorded",
    submissionAccepted: true,
  } as const;
}

function inspectSchedule(args: readonly string[], now: number) {
  const flags = options(args, ["task"], ["recipe", "as-of", "brief"]);
  const brief = wantsBrief(flags.get("brief"));
  const taskId = checkedId(flags.need("task"));
  const asOf = asOfTime(flags.get("as-of"), now);
  const task = observeScheduledTask(taskId);
  const recipePath = flags.get("recipe");
  const recipe = recipePath ? preflight(recipePath, asOf) : undefined;
  const freshness = recipe?.observation.steps.map(({ freshness }) => freshness);
  const freshnessStatus = !recipe ? "unavailable"
    : freshness?.includes("stale") ? "stale"
    : recipe.observation.status === "blocked" ? "unavailable"
    : freshness?.includes("fresh") ? "fresh"
    : "not_requested";
  const persisted = task.status === "observed" ? {
    enabled: task.row.enabled === 1 ? true : task.row.enabled === 0 ? false : null,
    commandType: task.row.commandType,
    schedule: task.row.cronExpr,
    nextRunAt: recordedTimestamp(task.row.nextRunAt),
    lastDispatchAt: recordedTimestamp(task.row.lastRunAt),
    updatedAt: recordedTimestamp(task.row.updatedAt),
  } : null;
  return {
    format: "gordon.workflow-scheduled-observation/1",
    taskId,
    status: task.status,
    reason: task.status === "unavailable" ? task.reason : null,
    persisted,
    lastOutcome: recordedSchedulerOutcome(task),
    recipeStaleness: recipe ? {
      status: freshnessStatus,
      readiness: recipe.observation.status,
      relation: "operator_supplied_not_attributed_to_task",
      view: brief ? compactWorkflowBrief(recipe.observation) : recipe.observation,
    } : { status: "unavailable", reason: "no_recipe_supplied" },
    startedRun: false,
    capitalAuthorized: false,
  };
}

function briefFromFile(args: readonly string[], now: number) {
  const flags = options(args, ["file"], ["sha256"]);
  const requested = flags.get("sha256");
  if (requested !== undefined && !isSha256(requested)) {
    refuse("invalid_sha256", "Use a lowercase SHA-256 digest.");
  }
  const file = readOperatorJson(flags.need("file"), REPORT_LIMIT);
  if (requested !== undefined && file.sha256 !== requested) {
    refuse("input_digest_mismatch", "The source file does not match the given SHA-256 digest.");
  }
  const input = file.value;
  const envelope = typeof input === "object" && input !== null &&
    "formatVersion" in input && input.formatVersion === 1 && "status" in input &&
    "command" in input && typeof input.command === "string" && /^(workflow|research) [a-z-]+$/.test(input.command);
  if (envelope && input.status === "error") {
    const error = "error" in input ? input.error : undefined;
    const code = typeof error === "object" && error !== null && "code" in error &&
      typeof error.code === "string" && /^[a-z][a-z0-9_]{0,80}$/.test(error.code)
      ? error.code : "operator_error_recorded";
    // Keep an observed refusal without echoing a foreign or untrusted message.
    return {
      format: "gordon.workflow-brief/1",
      status: "blocked",
      conclusion: "recorded_operator_refusal",
      steps: [],
      blockers: [{ stepId: "source", code }],
      unknowns: ["error_message_not_projected"],
      evidence: [{ stepId: "source", kind: "brief_input", id: "local_file", sha256: file.sha256 }],
      capitalAuthorized: false,
    };
  }
  const payload = envelope && "data" in input ? input.data : input;
  const observation = workflowObservationSchema.safeParse(payload);
  if (observation.success) {
    const brief = compactWorkflowBrief(observation.data);
    return {
      ...brief,
      source: { sha256: file.sha256, pinConfirmed: requested !== undefined },
      unknowns: [...new Set([
        ...brief.unknowns,
        ...(requested === undefined ? ["source_digest_not_predeclared"] : []),
      ])],
    };
  }
  const report = researchEvidence(payload, file.sha256, "source", now);
  if ("fact" in report) {
    const blockers = blockersFor([{ stepId: "source", input: report }], now);
    return compactWorkflowBrief({
      format: "gordon.workflow-evidence/1", recipeId: "research-report", recipeSha256: file.sha256,
      asOfMs: now, status: blockers.length ? "blocked" : "ready", ran: false,
      steps: [report.fact], blockers, capitalAuthorized: false,
      unknowns: requested === undefined ? ["source_digest_not_predeclared"] : [],
    });
  }
  refuse("brief_input_unavailable", "Use a structured workflow observation or a research-stage evidence report.", 30);
}

export async function runOperatorWorkflow(action: string, args: readonly string[]): Promise<unknown> {
  const now = Date.now();
  switch (action) {
    case "check":
    case "explain":
    case "run":
      return runOrInspectRecipe(action, args, now);
    case "scheduled":
      return inspectSchedule(args, now);
    case "brief":
      return briefFromFile(args, now);
    default:
      refuse("unknown_action", "Expected workflow check, explain, run, scheduled or brief.");
  }
}
