import { describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import { AuditChain } from "../../../../../core/audit/chain.ts";
import type { StreamEvent } from "../../../../agents/orchestrator/types.ts";
import { buildMockJudgeClient, runEvalSuite } from "../index.ts";
import type { EvalScenario } from "../types.ts";
import {
  type CapturedCohort,
  captureCohort,
  capturePlan,
  parseCapturedCohort,
  prepareScoredCohorts,
} from "./cohort.ts";
import { collectEvalStream } from "./capture.ts";
import { withEvalSandbox } from "./sandbox.ts";

const first: EvalScenario = {
  id: "capture-one",
  tags: [],
  systemPrompt: "Summarize a fixed research result.",
  userInput: "Summarize the result.",
  expectedActions: ["read_fixture"],
};
const second: EvalScenario = { ...first, id: "capture-two", expectedActions: [] };
const cases = [first, second];
const harness = {
  sourceRevision: "1".repeat(40),
  lockfileDigest: "2".repeat(64),
  runtime: "fixture-test",
  settingsDigest: "3".repeat(64),
};
const observed = {
  type: "done",
  content: "Research summary completed.",
  evalEvidence: "observed",
} as const;
const withUsage = {
  ...observed,
  usage: { metered: true, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
};

async function* events(...values: StreamEvent[]) {
  yield* values;
}

function capture(variant: string, omitCallAt = -1): Promise<CapturedCohort> {
  let invocation = 0;
  return withEvalSandbox((sandbox) =>
    captureCohort({
      scenarios: cases,
      variant,
      repeats: 2,
      sandbox,
      harness,
      syntheticStream: () => {
        const index = invocation++;
        if (index % 2 !== 0 || index === omitCallAt) return events(observed);
        return events(
          { type: "tool_call_start", toolCallId: "read", toolName: "read_fixture" },
          {
            type: "tool_call_end",
            toolCallId: "read",
            toolName: "read_fixture",
            toolSucceeded: true,
          },
          withUsage,
        );
      },
    }),
  );
}

describe("bound captured cohorts", () => {
  it("round-trips persisted exact receipts and repeated slots even with identical prompts", async () => {
    const base = await capture("base");
    const cand = await capture("candidate");
    const portable = JSON.parse(JSON.stringify(base));
    const verified = parseCapturedCohort(portable, [...cases].reverse());
    expect(verified.trials).toHaveLength(4);
    expect(new Set(verified.trials.map(({ binding }) => binding.threadId)).size).toBe(4);
    expect(new Set(verified.trials.map(({ binding }) => binding.attemptId)).size).toBe(4);
    expect(new Set(verified.trials.map(({ trace }) => trace.trace_id)).size).toBe(4);
    expect(verified.trials[0]!.binding.caseDigest).not.toBe(verified.trials[1]!.binding.caseDigest);
    expect(verified.trials[0]!.trace.agent_steps[0]!.tool_calls).toHaveLength(1);
    expect(verified.trials[1]!.trace.agent_steps[0]!.tool_calls).toHaveLength(0);
    expect(() => prepareScoredCohorts(base, cand, cases)).toThrow("matching capture pins");
    const groups = prepareScoredCohorts(base, cand, cases, { allowSynthetic: true });
    expect(groups).toHaveLength(2);
    for (const variants of groups) {
      expect(variants[0]!.trajectoriesByScenario.get(first.id)!.cost!.tokens).toBe(0);
      expect(variants[0]!.trajectoriesByScenario.get(second.id)!.cost!.tokens).toBeUndefined();
      const score = await runEvalSuite({
        scenarios: cases,
        variants,
        requireCompleteEvidence: true,
        judgeOptions: {
          client: buildMockJudgeClient({
            responses: {
              [first.id]: [
                { id: "base", score: 0.9, explanation: "Fixture result" },
                { id: "candidate", score: 0.8, explanation: "Fixture result" },
              ],
            },
          }),
        },
      });
      expect(score.skippedScenarios).toHaveLength(0);
      expect(score.results).toHaveLength(2);
      expect(score.results[0]!.cost!.tokens).toBeUndefined();
      expect(score.results[0]!.cost!.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("rejects a matching-looking pin if current case text, assertions or rubric changed", async () => {
    const cohort = await capture("base");
    expect(() => parseCapturedCohort(cohort, [{ ...first, userInput: "Updated" }, second])).toThrow(
      "current case catalog",
    );
    expect(() =>
      parseCapturedCohort(cohort, [first, { ...second, expectedActions: ["read_fixture"] }]),
    ).toThrow("current case catalog");
    expect(() =>
      parseCapturedCohort(cohort, [first, { ...second, extraRubric: "updated" }]),
    ).toThrow("current case catalog");
    expect(() => capturePlan([], "base", 2)).toThrow("nonempty");
    expect(() => capturePlan([first, first], "base", 2)).toThrow("distinct");
    expect(() => capturePlan(cases, "base", -1)).toThrow();
    expect(() => capturePlan(cases, "base", 2.5)).toThrow();
  });

  it("refuses omissions, repeat reuse, mislabeled capture and detached outputs", async () => {
    const captureFile = await capture("base");
    const mutate = (change: (cohort: CapturedCohort) => void, why: string) => {
      const altered = structuredClone(captureFile);
      change(altered);
      expect(() => parseCapturedCohort(altered, cases)).toThrow(why);
    };
    mutate(({ trials }) => trials.pop(), "every case and repeat");
    mutate(({ trials }) => (trials[2] = trials[0]!), "duplicated capture slot");
    mutate(
      ({ trials }) => (trials[2]!.binding.threadId = trials[0]!.binding.threadId),
      "Duplicate capture identity",
    );
    mutate((cohort) => (cohort.source = "orchestrator"), "Invalid or duplicated capture slot");
    mutate(
      ({ trials }) => (trials[0]!.answer.response = "Unrelated answer"),
      "Invalid bound capture",
    );
    mutate(({ trials }) => (trials[0]!.trace = trials[1]!.trace), "Invalid bound capture");
    mutate(({ trials }) => (trials[0]!.binding.threadId = randomUUID()), "Invalid bound capture");
    mutate(
      ({ trials }) => (trials[0]!.trace.agent_steps[0]!.tool_calls[0]!.success = false),
      "Invalid bound capture",
    );
  });

  it("checks required actions on every repeat and does not bless a completed no-action case", async () => {
    const base = await capture("base");
    const cand = await capture("candidate", 2);
    expect(() => prepareScoredCohorts(base, cand, cases, { allowSynthetic: true })).toThrow(
      "candidate/capture-one repeat 2 failed process checks",
    );
  });

  it("does not report an unavailable judge as a scored comparison", async () => {
    const base = await capture("base");
    const cand = await capture("candidate");
    const [variants] = prepareScoredCohorts(base, cand, cases, { allowSynthetic: true });
    await expect(
      runEvalSuite({
        scenarios: cases,
        variants: variants!,
        requireCompleteEvidence: true,
        judgeOptions: { client: buildMockJudgeClient({ responses: {}, throwOnCall: true }) },
      }),
    ).rejects.toThrow("Judge unavailable");
    const row = { id: "base", score: 0.5 };
    for (const invalid of [[], [row], [row, row], [row, { id: "elsewhere", score: 0.5 }]]) {
      await expect(
        runEvalSuite({
          scenarios: cases,
          variants: variants!,
          requireCompleteEvidence: true,
          judgeOptions: {
            client: buildMockJudgeClient({ responses: { [first.id]: invalid } }),
          },
        }),
      ).rejects.toThrow("one measured score per requested trajectory");
    }
  });

  it("requires the exact attempt to read back and does not accept a missing stored trace", async () => {
    const chain = AuditChain.getInstance();
    const read = spyOn(chain, "getTraceById").mockReturnValueOnce(null);
    try {
      await expect(capture("missing")).rejects.toThrow("exact attempt trace did not verify");
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
  });

  it("does not accept interrupted or fallback streams as completed evidence", async () => {
    const strict = { requireObservedResponse: true };
    await expect(
      collectEvalStream(events({ ...observed, evalEvidence: "fallback" }), strict),
    ).rejects.toThrow("complete rich stream");
    await expect(
      collectEvalStream(events({ type: "cancelled" }, observed), strict),
    ).rejects.toThrow("cancelled");
    await expect(
      collectEvalStream(
        events({ type: "tool_call_start", toolCallId: "read", toolName: "read_fixture" }, observed),
        strict,
      ),
    ).rejects.toThrow("not settled");
  });
});
