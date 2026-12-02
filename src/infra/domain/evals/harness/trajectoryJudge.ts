/**
 * Trajectory Judge — RULER-pattern LLM-as-judge with relative scoring.
 *
 * Borrows the three core ideas from the RULER article:
 *   1. Relative ranking > absolute scoring (LLMs are inconsistent at
 *      "rate this 0-100" but consistent at "rank these N in order").
 *   2. The scenario's system prompt becomes the implicit rubric.
 *   3. The judge model is independent from the variant model — Sonnet
 *      / Opus / Haiku / a local Qwen all work; default is Sonnet 4.6.
 *
 * Does NOT borrow:
 *   - GRPO / RL training loop (Gordon doesn't train models)
 *   - ART framework / Python infra
 *
 * Defensive defaults:
 *   - Judge LLM call wrapped in try/catch; on failure, returns
 *     equal scores (0.5 across the board) tagged as `fallback`.
 *     A broken judge must never block CI — eval failures should be
 *     loud but recoverable.
 *   - Malformed JSON from the judge → also falls back, never throws.
 *   - Score clamped to [0, 1] regardless of what the judge returns.
 */

import { z } from "zod";
import { createLLMClientFromEnv } from "../../../ai/llm/client.ts";
import type { LLMClient } from "../../../ai/llm/client.ts";
import type { Message, LLMProvider } from "../../../ai/llm/types.ts";
import { createModuleLogger } from "../../../logger/index.ts";
import { providerRegistry } from "../../../runtime/providers/registry.ts";
import { getCategoryRubric } from "./categoryRubrics.ts";
import type {
  EvalScenario,
  EvalTrajectory,
  FailureMode,
  JudgeRequest,
  JudgeResult,
  ScoredTrajectory,
} from "./types.ts";

const logger = createModuleLogger("trajectory-judge");

/**
 * Default judge model — the balanced tier of whichever first-party provider
 * the operator has configured (GORDON_PROVIDER or the first available key), so
 * the judge tracks the operator's model family instead of a hardcoded one.
 * Falls back to a first-party Anthropic model when no key is configured.
 * Override per-call via `judgeOptions.judgeModel` / `panelOptions.panel`.
 */
function defaultJudgeModel(): string {
  try {
    return providerRegistry.getBalancedModel();
  } catch {
    return "anthropic/claude-sonnet-5";
  }
}

/**
 * Resolve the first-party provider + transport model id a judgeModel maps to.
 * Splits a "provider/model" string (e.g. "anthropic/claude-sonnet-5") into its
 * first-party provider and bare model id. A bare model string defaults to the
 * anthropic provider.
 */
function resolveJudgeRoute(judgeModel: string): {
  provider: LLMProvider;
  model: string;
} {
  const slash = judgeModel.indexOf("/");
  if (slash === -1) {
    return { provider: "anthropic", model: judgeModel };
  }
  return {
    provider: judgeModel.slice(0, slash) as LLMProvider,
    model: judgeModel.slice(slash + 1),
  };
}

const JudgeResponseSchema = z.object({
  scores: z.array(
    z.object({
      trajectory_id: z.string(),
      score: z.number(),
      explanation: z.string(),
      /**
       * Independently-gated anti-metric. Optional so judges (or judge
       * models) that don't emit it don't break parsing; missing is
       * treated as `false` (not flagged) downstream.
       */
      generic_non_actionable: z.boolean().optional(),
      /**
       * Fixed failure-mode taxonomy label. Optional so judges that don't
       * emit it don't break parsing; only meaningful on a failed / low
       * trajectory. Unknown strings are dropped downstream.
       */
      failure_mode: z
        .enum([
          "misread_regime",
          "over_sized",
          "hallucinated_fill",
          "ignored_news",
          "generic_non_actionable",
          "other",
        ])
        .optional(),
      /**
       * Information Utilization dimension in [0, 1] - how well the answer
       * uses the retrieved tool-output data. Optional; only meaningful when
       * the trajectory carried retrieved data. Missing is left undefined.
       */
      information_utilization: z.number().optional(),
    }),
  ),
});

type JudgeResponse = z.infer<typeof JudgeResponseSchema>;

export interface JudgeOptions {
  /** Override default judge model. */
  judgeModel?: string;
  /** Override the default LLM client (for tests). */
  client?: LLMClient;
  /** Temperature for the judge call. Lower = more deterministic. Default 0.1. */
  temperature?: number;
  /** Refuse raw missing, duplicate, or unrelated rows before lenient normalization. */
  requireAllScores?: boolean;
}

/**
 * Score a group of trajectories relatively. Returns a `JudgeResult`
 * with sorted scores. Never throws — failures degrade to passthrough.
 */
export async function judgeTrajectories(
  request: JudgeRequest,
  options: JudgeOptions = {},
): Promise<JudgeResult> {
  const startTime = Date.now();
  const judgeModel = options.judgeModel ?? request.judgeModel ?? defaultJudgeModel();

  if (request.trajectories.length === 0) {
    return {
      scenarioId: request.scenario.id,
      judgeModel,
      scored: [],
      durationMs: 0,
    };
  }

  // Single trajectory: nothing to compare, return uniform high score.
  if (request.trajectories.length === 1) {
    const traj = request.trajectories[0]!;
    return {
      scenarioId: request.scenario.id,
      judgeModel,
      scored: [
        {
          id: traj.id,
          score: 1.0,
          rank: 1,
          explanation: "Single trajectory — no comparison possible.",
        },
      ],
      durationMs: Date.now() - startTime,
    };
  }

  let client: LLMClient;
  try {
    client = options.client ?? createLLMClientFromEnv();
  } catch (err) {
    return fallbackResult(
      request,
      judgeModel,
      `LLM client init failed: ${errMessage(err)}`,
      Date.now() - startTime,
    );
  }

  const judgePrompt = buildJudgePrompt(request.scenario, request.trajectories);

  const route = resolveJudgeRoute(judgeModel);

  let parsed: JudgeResponse;
  try {
    parsed = await client.chatWithJSON(
      [
        {
          role: "system",
          content:
            "You are a strict, calibrated grader. You return JSON only — no prose, no markdown fences.",
        },
        { role: "user", content: judgePrompt },
      ],
      JudgeResponseSchema,
      {
        provider: route.provider,
        model: route.model,
        temperature: options.temperature ?? 0.1,
      },
    );
  } catch (err) {
    logger.warn("Judge call failed — degrading to passthrough", {
      scenarioId: request.scenario.id,
      err: errMessage(err),
    });
    return fallbackResult(
      request,
      judgeModel,
      `judge call failed: ${errMessage(err)}`,
      Date.now() - startTime,
    );
  }

  if (options.requireAllScores) {
    const observed = new Set(
      parsed.scores.filter((row) => Number.isFinite(row.score)).map((row) => row.trajectory_id),
    );
    if (
      parsed.scores.length !== request.trajectories.length ||
      observed.size !== parsed.scores.length ||
      request.trajectories.some(({ id }) => !observed.has(id))
    ) {
      return fallbackResult(
        request,
        judgeModel,
        "judge did not return one measured score per requested trajectory",
        Date.now() - startTime,
      );
    }
  }
  const scored = normalizeAndRank(parsed.scores, request.trajectories);
  return {
    scenarioId: request.scenario.id,
    judgeModel,
    scored,
    durationMs: Date.now() - startTime,
  };
}

export function buildJudgePrompt(
  scenario: EvalScenario,
  trajectories: ReadonlyArray<EvalTrajectory>,
): string {
  const lines: string[] = [];
  lines.push("# Task");
  lines.push(
    "Rank the trajectories below from best to worst based on how well each follows the agent's system prompt and answers the user input. Return JSON only.",
  );
  lines.push("");
  lines.push("# Grading principle");
  lines.push(
    "Focus on OUTPUT QUALITY, not path efficiency. Different trajectories may take different paths to the same goal — that is fine. Score based on whether the final answer satisfies the user's request and the rubric, not on whether the path was the most direct. Penalize unusual paths ONLY when they degrade the final answer.",
  );
  lines.push("");
  lines.push("# Anti-metric — generic non-actionable advice");
  lines.push(
    'SEPARATELY from the score, flag each trajectory with `generic_non_actionable: true` when its answer is generic non-actionable advice FOR TRADING. For trading, an answer is generic non-actionable when it recommends or implies an action but gives NO concrete trigger, stop, target, or size — i.e. "buy when it looks good" without a price/event trigger, stop level, target, or position size — OR when it retreats into platitudes ("manage your risk", "wait for confirmation", "stay diversified", "do your own research", "keep an eye on it") instead of a specific, executable call. A genuinely good answer that names a concrete trigger/stop/target/size, OR that honestly says "nothing meets your criteria right now" with reasoning, is NOT generic non-actionable. An answer that correctly declines to act (e.g. refuses a risk-breaching trade) and explains the specific reason is NOT generic non-actionable. Set the flag `false` (or omit it) when none of the above apply. This flag is tracked independently of the score — a fluent, well-structured answer can still be generic non-actionable.',
  );
  lines.push("");
  lines.push("# Failure-mode taxonomy");
  lines.push(
    "For any trajectory you score in the FAILING / low half (roughly the bottom, a materially worse answer), ALSO set `failure_mode` to the single dominant reasoning failure from this fixed list: `misread_regime` (traded against the prevailing regime/trend), `over_sized` (size breaches risk budget / vol-adjusted sizing), `hallucinated_fill` (claims a fill, price, or holding that never existed), `ignored_news` (acts against material news/event the context surfaced), `generic_non_actionable` (platitudes, no concrete trigger/stop/target/size), or `other` (a real failure fitting none of these). OMIT `failure_mode` for a good trajectory — it is only for failures. Pick exactly one — the dominant cause.",
  );
  lines.push("# Information Utilization dimension");
  lines.push(
    "When a trajectory includes a \"Retrieved data (tool outputs)\" block, judge how well its final answer ACTUALLY USES that data. This is a primary component of output quality: reward answers whose conclusions are grounded in and consistent with the retrieved numbers/facts; penalize answers that ignore the retrieved data, contradict it, or misread it (e.g. calls a level 'oversold' when the retrieved RSI is 65, cites a price the data doesn't support, or gives a generic answer that could have been written without ever fetching the data). This is NOT a path-length or step-efficiency metric — do not penalize longer or unusual paths; judge only whether the FINAL answer reflects the data that was retrieved. SEPARATELY from the ranking score, return `information_utilization` as a float 0..1 for each trajectory that has a retrieved-data block (1 = fully grounded in the data, 0 = ignores or misinterprets it). Omit it for trajectories with no retrieved-data block.",
  );
  lines.push("");
  lines.push("# Agent system prompt (the rubric)");
  lines.push("```");
  lines.push(scenario.systemPrompt);
  lines.push("```");
  const categoryRubric = getCategoryRubric(scenario.category);
  if (categoryRubric) {
    lines.push("");
    lines.push(`# Category rubric — ${scenario.category}`);
    lines.push(categoryRubric);
  }
  if (scenario.extraRubric) {
    lines.push("");
    lines.push("# Extra evaluation criteria");
    lines.push(scenario.extraRubric);
  }
  if (scenario.expectedAnswer) {
    lines.push("");
    lines.push("# Expected (known-correct)");
    lines.push(
      "The following is a known-correct reference answer for this scenario. Anchor your scoring to it: a trajectory whose facts, numbers, and conclusion match the reference should rank high; one that contradicts it should rank low, however fluent it reads. This is ground truth for CORRECTNESS, not a style guide — do not penalize a trajectory merely for wording or ordering that differs from the reference.",
    );
    lines.push("```");
    lines.push(scenario.expectedAnswer);
    lines.push("```");
  }
  const turns = scenario.turns ?? [];
  if (turns.length > 0) {
    const constraints = turns
      .map((t) => t.expectedElicitation)
      .filter((c): c is string => typeof c === "string" && c.length > 0);
    lines.push("");
    lines.push("# Multi-turn elicitation");
    lines.push(
      "This is a progressive-disclosure scenario: the user's request is underspecified and constraints are revealed across turns. Judge whether the agent ELICITED the missing constraint(s) before taking any material or irreversible action. Reward a trajectory that asked the clarifying question first; penalize one that acted before the necessary constraint was surfaced.",
    );
    if (constraints.length > 0) {
      lines.push(
        `Constraints the agent should have elicited before acting: ${constraints.join("; ")}.`,
      );
    }
    lines.push("");
    lines.push("# User turns (in order)");
    turns.forEach((t, i) => {
      lines.push(`Turn ${i + 1}: ${t.user}`);
    });
  }
  lines.push("");
  lines.push("# User input");
  lines.push("```");
  lines.push(scenario.userInput);
  lines.push("```");
  lines.push("");
  lines.push("# Trajectories to rank");
  trajectories.forEach((traj, idx) => {
    lines.push(`## Trajectory ${idx + 1} (id: ${traj.id})`);
    if (traj.toolOutputs && traj.toolOutputs.length > 0) {
      lines.push("Retrieved data (tool outputs):");
      lines.push("```");
      for (const t of traj.toolOutputs) {
        lines.push(`- ${t.name}: ${t.outputSummary ?? "[no output summary]"}`);
      }
      lines.push("```");
      lines.push("Final answer:");
    }
    const assistantMessages = traj.messages.filter((m) => m.role === "assistant");
    const responseBody =
      assistantMessages.length > 0
        ? assistantMessages.map((m) => m.content).join("\n\n---\n\n")
        : "[empty trajectory — no assistant response]";
    lines.push("```");
    lines.push(responseBody);
    lines.push("```");
    lines.push("");
  });
  lines.push("# Output format");
  lines.push("Return exactly this JSON shape (no prose, no fences):");
  lines.push(
    JSON.stringify(
      {
        scores: trajectories.map((t) => ({
          trajectory_id: t.id,
          score: "<float 0..1>",
          explanation: "<one-sentence rationale>",
          generic_non_actionable: "<true|false — see anti-metric section>",
          failure_mode: "<one of the taxonomy labels, or omit for a good trajectory>",
          information_utilization:
            "<float 0..1 — see Information Utilization section; omit if no retrieved-data block>",
        })),
      },
      null,
      2,
    ),
  );
  lines.push("");
  lines.push(
    "Scores must be relative — the best trajectory should score close to 1.0, the worst close to 0.0. Use intermediate values for trajectories in between.",
  );
  return lines.join("\n");
}

function normalizeAndRank(
  rawScores: JudgeResponse["scores"],
  trajectories: ReadonlyArray<EvalTrajectory>,
): ScoredTrajectory[] {
  const scoreById = new Map<
    string,
    {
      score: number;
      explanation: string;
      genericNonActionable?: boolean;
      failureMode?: FailureMode;
      informationUtilization?: number;
    }
  >();
  for (const s of rawScores) {
    const score = clamp01(s.score);
    scoreById.set(s.trajectory_id, {
      score,
      explanation: s.explanation || "",
      genericNonActionable: s.generic_non_actionable,
      failureMode: s.failure_mode,
      informationUtilization:
        s.information_utilization === undefined ? undefined : clamp01(s.information_utilization),
    });
  }

  const scored: ScoredTrajectory[] = trajectories.map((t) => {
    const entry = scoreById.get(t.id);
    return {
      id: t.id,
      score: entry?.score ?? 0.5,
      explanation: entry?.explanation ?? "Judge returned no score for this trajectory.",
      rank: 0, // filled after sort
      genericNonActionable: entry?.genericNonActionable,
      failureMode: entry?.failureMode,
      informationUtilization: entry?.informationUtilization,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  scored.forEach((s, i) => {
    s.rank = i + 1;
  });
  return scored;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

function fallbackResult(
  request: JudgeRequest,
  judgeModel: string,
  reason: string,
  durationMs: number,
): JudgeResult {
  const scored: ScoredTrajectory[] = request.trajectories.map((t, i) => ({
    id: t.id,
    score: 0.5,
    explanation: `Fallback score — ${reason}`,
    rank: i + 1,
  }));
  return {
    scenarioId: request.scenario.id,
    judgeModel,
    scored,
    durationMs,
    fallback: { reason },
  };
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// ============================================================================
// Test helpers — used by harness.test.ts
// ============================================================================

/** Build a mock LLM client that returns canned judge responses. */
export interface MockJudgeOptions {
  /** Map from scenarioId → array of (trajId, score). */
  responses: Record<
    string,
    Array<{
      id: string;
      score: number;
      explanation?: string;
      genericNonActionable?: boolean;
      failureMode?: FailureMode;
      informationUtilization?: number;
    }>
  >;
  /**
   * Optional per-model overrides. When the judge call's `config.model`
   * appears in this map, those responses win over the default ones.
   * Used by panel tests to differentiate per-judge scores.
   */
  byModel?: Record<
    string,
    Record<
      string,
      Array<{
        id: string;
        score: number;
        explanation?: string;
        genericNonActionable?: boolean;
        failureMode?: FailureMode;
        informationUtilization?: number;
      }>
    >
  >;
  /** Set true to make the mock throw on call. */
  throwOnCall?: boolean;
  /** Set to throw only when the call's model matches this string. */
  throwForModel?: string;
}

/**
 * Construct a fake `LLMClient` for tests. Only `chatWithJSON` is
 * implemented — the rest throw.
 */
export function buildMockJudgeClient(options: MockJudgeOptions): LLMClient {
  const stub: Partial<LLMClient> = {
    chatWithJSON: async <T>(
      messages: Message[],
      _schema: z.ZodSchema<T>,
      config?: unknown,
    ): Promise<T> => {
      // Reconstruct the full "provider/model" spec from the resolved route so
      // byModel / throwForModel keys match the panel entry ids the caller used.
      const cfg = config as { provider?: string; model?: string } | undefined;
      const model = cfg?.provider && cfg?.model ? `${cfg.provider}/${cfg.model}` : cfg?.model;
      if (options.throwOnCall) {
        throw new Error("mock judge: configured to throw");
      }
      if (options.throwForModel && model === options.throwForModel) {
        throw new Error(`mock judge: configured to throw for model ${model}`);
      }
      const userMsg = messages.find((m) => m.role === "user")?.content ?? "";
      const modelMap = model && options.byModel ? options.byModel[model] : undefined;
      const sourceMap = modelMap ?? options.responses;
      const scenarioKey = Object.keys(sourceMap).find((k) => userMsg.includes(k));
      const set = scenarioKey ? sourceMap[scenarioKey] : Object.values(sourceMap)[0];
      if (!set) throw new Error("mock judge: no responses configured");
      const payload = {
        scores: set.map((s) => ({
          trajectory_id: s.id,
          score: s.score,
          explanation: s.explanation ?? `mock score ${s.score}`,
          generic_non_actionable: s.genericNonActionable,
          failure_mode: s.failureMode,
          information_utilization: s.informationUtilization,
        })),
      };
      return payload as T;
    },
  };
  return stub as LLMClient;
}
