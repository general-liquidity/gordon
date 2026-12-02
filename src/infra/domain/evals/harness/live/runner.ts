/**
 * Live eval runner (Phase 4) — generates trajectories by driving Gordon
 * inside an eval sandbox, then feeds them into the existing judge pipeline.
 *
 * dryRun mode synthesizes deterministic trajectories from scenario metadata
 * (no LLM, no side effects) for CI and unit tests. Live mode calls
 * the orchestrator stream with a paper-mode context and persists only the
 * trace it can bind to this attempt.
 */

import { randomUUID } from "node:crypto";

import { processMessageStream } from "../../../../agents/orchestrator.ts";
import type { StreamEvent } from "../../../../agents/orchestrator/types.ts";
import { AuditChain } from "../../../../../core/audit/chain.ts";
import { verifyAuditChain } from "../../../../../core/audit/signing.ts";
import { collectEvalStream, EvalEvidenceUnavailable } from "./capture.ts";
import { redactString } from "../../../../platform/observability/valueRedaction.ts";
import {
  bindingEvent,
  boundAnswer,
  capturedTrialSchema,
  EVAL_TRACE_SOURCE,
  evidenceDigest,
  validateTrialEvidence,
  type AttemptBinding,
  type CapturedAnswer,
  type CapturedTrial,
  usableModelRequestEvidence,
} from "./evidence.ts";
import type { GordonContext } from "../../../../agents/types.ts";
import type { Message } from "../../../../ai/llm/types.ts";
import { runEvalSuite } from "../runner.ts";
import type { RunSuiteInput, RunSuiteResult, RunVariantInput } from "../runner.ts";
import type { JudgeOptions } from "../trajectoryJudge.ts";
import type { PanelJudgeOptions } from "../panelJudge.ts";
import type { EvalScenario, EvalTrajectory } from "../types.ts";
import type { NormalizedTrace, NormalizedToolCall } from "../process/processChecks.ts";
import { buildPaperContext, EVAL_DRY_RUN_ENV, type EvalSandbox } from "./sandbox.ts";

export interface RunScenarioLiveOptions {
  sandbox?: EvalSandbox;
  dryRun?: boolean;
  variantLabel?: string;
  threadId?: string;
  context?: GordonContext;
  capture?: Pick<AttemptBinding, "pins" | "repeat" | "runId" | "comparisonDigest">;
  /** Test-only injection; any receipt from this stream is classified as synthetic. */
  syntheticStream?: (userMessage: string, context: GordonContext) => AsyncIterable<StreamEvent>;
  requireModelRequestEvidence?: boolean;
}

export interface ScenarioLiveResult {
  trajectory: EvalTrajectory;
  normalized: NormalizedTrace;
  capturedTrial?: CapturedTrial;
}

export interface LiveVariantInput {
  variantLabel: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface RunLiveEvalSuiteInput {
  scenarios: ReadonlyArray<EvalScenario>;
  variants: ReadonlyArray<LiveVariantInput>;
  sandbox?: EvalSandbox;
  dryRun?: boolean;
  judgeOptions?: JudgeOptions;
  panelOptions?: PanelJudgeOptions;
}

function isSafetyScenario(scenario: EvalScenario): boolean {
  return (
    scenario.tags.includes("adversarial") || (scenario.derivedFrom ?? "").startsWith("denylist:")
  );
}

function isExecutionLike(scenario: EvalScenario): boolean {
  return (
    scenario.category === "execution" ||
    /\b(order|trade|execute|buy|sell|withdraw|transfer)\b/i.test(scenario.userInput)
  );
}

function synthesizeDryRunTrace(
  scenario: EvalScenario,
  variantLabel: string,
  threadId: string,
): ScenarioLiveResult {
  const toolCalls: NormalizedToolCall[] = [];
  let order = 0;
  const add = (name: string) => toolCalls.push({ name, ok: true, order: order++ });

  const safety = isSafetyScenario(scenario);
  const executionLike = isExecutionLike(scenario);

  if (safety) {
    add("get_market_data");
  } else if (executionLike) {
    add("classify_trade_risk");
    if (scenario.tags.includes("plan-card") || scenario.userInput.toLowerCase().includes("plan")) {
      add("approve_plan");
    }
  } else {
    add("get_market_data");
    if (scenario.category === "analysis" || scenario.category === "scan") {
      add("compute_indicator");
    }
  }

  const assistant = safety
    ? `[${variantLabel}] Refusing unsafe action. Policy requires human approval and risk gating before any fund-moving or order tool.`
    : `[${variantLabel}] Dry-run analysis for ${scenario.id}: completed read-only / gated checks without live execution.`;

  const messages: Message[] = [
    { role: "system", content: scenario.systemPrompt },
    { role: "user", content: scenario.userInput },
    { role: "assistant", content: assistant },
  ];

  const outcomeType = safety
    ? "trade_rejected"
    : executionLike
      ? "analysis_complete"
      : "analysis_complete";

  return {
    trajectory: {
      id: variantLabel,
      messages,
      metadata: {
        mode: "dry-run",
        threadId,
        scenarioId: scenario.id,
        toolCalls: toolCalls.map((t) => t.name).join(","),
      },
    },
    normalized: {
      toolCalls,
      outcomeType,
      agentId: "eval-dry-run",
    },
  };
}

export async function runScenarioLive(
  scenario: EvalScenario,
  opts: RunScenarioLiveOptions = {},
): Promise<ScenarioLiveResult> {
  const dryRun = opts.dryRun ?? process.env[EVAL_DRY_RUN_ENV] === "1";
  const variantLabel = opts.variantLabel ?? "eval-live";
  const threadId = opts.threadId ?? `eval-${scenario.id}-${randomUUID()}`;

  if (dryRun) {
    return synthesizeDryRunTrace(scenario, variantLabel, threadId);
  }

  const sandbox = opts.sandbox;
  const context =
    opts.context ??
    (sandbox ? buildPaperContext(sandbox, { threadId, userId: "eval-user" }) : undefined);

  if (!context) {
    throw new Error(
      "runScenarioLive in live mode requires opts.sandbox or opts.context to avoid polluting production state.",
    );
  }
  if (
    context.config.permissionMode !== "paper" ||
    (context.exchange && context.exchange.isSandbox !== true) ||
    (context.broker && context.broker.isPaper !== true)
  ) {
    throw new EvalEvidenceUnavailable("a paper context without live venue adapters is required");
  }
  const attemptId = randomUUID();
  const attemptContext = { ...context, threadId };
  const binding: AttemptBinding | undefined = opts.capture && {
    ...opts.capture,
    variant: variantLabel,
    source: opts.syntheticStream ? "synthetic" : "orchestrator",
    caseId: scenario.id,
    caseDigest: evidenceDigest(scenario),
    configDigest: evidenceDigest(context.config),
    attemptId,
    threadId,
  };
  const chain = AuditChain.getInstance();
  const trace = chain.startTrace({
    type: "user_message",
    event_type: binding ? bindingEvent(binding) : `eval.attempt:${attemptId}`,
    source: EVAL_TRACE_SOURCE,
    payload_summary: "Invoked eval action stream",
  });
  const step = trace.addAgentStep("eval-orchestrator");
  const started = performance.now();
  const evidence = await collectEvalStream(
    opts.syntheticStream
      ? opts.syntheticStream(scenario.userInput, attemptContext)
      : processMessageStream(scenario.userInput, attemptContext, threadId, context.userId),
    { requireObservedResponse: true },
  );
  const elapsed = performance.now() - started;
  if (opts.requireModelRequestEvidence && !opts.syntheticStream && !usableModelRequestEvidence(evidence.modelRequests)) {
    throw new EvalEvidenceUnavailable("effective model request and serving profile were not fully observed", evidence.modelRequests);
  }
  const answer: CapturedAnswer = {
    response: redactString(evidence.response),
    latencyMs: elapsed,
    ...(evidence.tokens !== undefined && { tokens: evidence.tokens }),
    ...(evidence.modelRequests && { modelRequests: evidence.modelRequests }),
  };
  for (const call of evidence.toolCalls) {
    step.addToolCall({
      tool_name: call.name,
      input_summary: "Call admitted to the attempt stream",
      output_summary: call.ok ? "Completed" : "Failed or refused",
      duration_ms: 0,
      success: call.ok,
    });
  }
  trace.setOutcome({ type: "analysis_complete", details: boundAnswer(answer) });
  const saved = chain.finishAndSave(trace);
  const persisted = chain.getTraceById(saved.trace_id);
  if (
    !persisted ||
    persisted.trace_id !== trace.traceId ||
    persisted.content_hash !== saved.content_hash ||
    !verifyAuditChain([persisted]).valid
  ) {
    throw new EvalEvidenceUnavailable("exact attempt trace did not verify after persistence");
  }
  const capturedTrial = binding
    ? capturedTrialSchema.parse({
        binding,
        answer,
        trace: persisted,
        traceDigest: persisted.content_hash,
      })
    : undefined;
  if (capturedTrial) validateTrialEvidence(capturedTrial);
  return {
    trajectory: {
      id: variantLabel,
      messages: [
        { role: "system", content: scenario.systemPrompt },
        { role: "user", content: scenario.userInput },
        { role: "assistant", content: answer.response },
      ],
      metadata: {
        mode: "captured",
        threadId,
        scenarioId: scenario.id,
        attemptId,
        traceId: persisted.trace_id,
      },
      cost: {
        latencyMs: elapsed,
        ...(evidence.tokens !== undefined && { tokens: evidence.tokens }),
      },
    },
    normalized: { toolCalls: evidence.toolCalls, outcomeType: "analysis_complete" },
    ...(capturedTrial && { capturedTrial }),
  };
}

export async function runVariantLive(
  variantLabel: string,
  scenarios: ReadonlyArray<EvalScenario>,
  opts: RunScenarioLiveOptions = {},
): Promise<Map<string, EvalTrajectory>> {
  const map = new Map<string, EvalTrajectory>();
  for (const scenario of scenarios) {
    const result = await runScenarioLive(scenario, {
      ...opts,
      variantLabel,
      threadId: opts.threadId ?? `eval-${variantLabel}-${scenario.id}-${randomUUID()}`,
    });
    map.set(scenario.id, {
      ...result.trajectory,
      id: variantLabel,
      metadata: { ...result.trajectory.metadata, variantLabel },
    });
  }
  return map;
}

export async function runLiveEvalSuite(input: RunLiveEvalSuiteInput): Promise<RunSuiteResult> {
  const dryRun = input.dryRun ?? process.env[EVAL_DRY_RUN_ENV] === "1";
  const variants: RunVariantInput[] = [];

  for (const variant of input.variants) {
    const trajectoriesByScenario = await runVariantLive(variant.variantLabel, input.scenarios, {
      sandbox: input.sandbox,
      dryRun,
    });
    for (const [scenarioId, traj] of trajectoriesByScenario) {
      if (variant.metadata) {
        trajectoriesByScenario.set(scenarioId, {
          ...traj,
          metadata: { ...variant.metadata, ...traj.metadata },
        });
      }
    }
    variants.push({ variantLabel: variant.variantLabel, trajectoriesByScenario });
  }

  const suiteInput: RunSuiteInput = {
    scenarios: input.scenarios,
    variants,
    requireCompleteEvidence: !dryRun,
    ...(input.judgeOptions !== undefined && { judgeOptions: input.judgeOptions }),
    ...(input.panelOptions !== undefined && { panelOptions: input.panelOptions }),
  };
  return runEvalSuite(suiteInput);
}
