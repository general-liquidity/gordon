import { expect, it } from "bun:test";
import { Agent } from "@mastra/core/agent";
import type { ProcessLLMRequestArgs } from "@mastra/core/processors";
import { MockLanguageModelV3 } from "ai/test";
import type { ModelMessage } from "ai";
import { compactHistoricalResearchResults, GordonHistoryCompactor } from "./history-compaction.ts";
import { persistLargeResult } from "../../context/toolResultStorage.ts";
import { readOffloadedResult } from "../tools/runtime/offloadedResult.ts";

type Prompt = ProcessLLMRequestArgs["prompt"];
const body = "Historical public candle fixture; ".repeat(290);

function fixture(): Prompt {
  const toolResult = (toolName: string, toolCallId: string): Prompt[number] => ({
    role: "tool",
    content: [{ type: "tool-result", toolName, toolCallId, output: { type: "text", value: body } }],
  });
  return [
    { role: "user", content: [{ type: "text", text: "Read price history" }] },
    ...Array.from({ length: 8 }, (_, index) => toolResult("get_market_data", `old-${index}`)),
    toolResult("execute_plan", "historical-action-result"),
    { role: "user", content: [{ type: "text", text: "Continue research with today's data" }] },
    toolResult("get_market_data", "new-0"),
  ];
}

it("shortens serialized history while preserving recent data, result IDs, and recovery artifacts", () => {
  const archived = JSON.stringify(fixture());
  const original = JSON.parse(archived) as Prompt;
  const paths: string[] = [];
  const compacted = compactHistoricalResearchResults(original, (tool, id, result) => {
    const saved = persistLargeResult(tool, id, result);
    paths.push(saved.filePath);
    return saved;
  });
  expect(JSON.stringify(compacted).length).toBeLessThan(archived.length);
  expect(JSON.stringify(original)).toBe(archived);
  expect(compacted[1]).toMatchObject({
    content: [{ toolCallId: "old-0", output: { value: expect.stringContaining(paths[0]!) } }],
  });
  // The checkpoint is a read projection, not a rewrite of the archived evidence.
  expect(readOffloadedResult({ path: paths[0]! }).content).toBe(body);
  expect(compacted.slice(5)).toEqual(original.slice(5));
});

it("does not promise recovery or shrink an entry whose witness could not be saved", () => {
  const original = fixture();
  const projected = compactHistoricalResearchResults(original, () => {
    throw new Error("fixture IO error");
  });
  expect(projected).toEqual(original);
});

it("actually compacts the historical payload in the next provider request", async () => {
  const history: ModelMessage[] = [{ role: "user", content: "Research test history" }];
  for (let i = 0; i < 8; i++) {
    history.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolName: "get_market_data",
            toolCallId: `probe-${i}`,
            input: {},
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "get_market_data",
            toolCallId: `probe-${i}`,
            output: { type: "text", value: body },
          },
        ],
      },
    );
  }
  history.push({ role: "user", content: "Summarize the retained evidence" });
  const serializedBefore = JSON.stringify(history);
  const model = new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: "Summary complete" }],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: {
          total: undefined,
          noCache: undefined,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      warnings: [],
    }),
  });
  const agent = new Agent({
    id: "history-compaction-fixture",
    name: "History Compaction Fixture",
    instructions: "Summarize the synthetic evidence only.",
    model,
    inputProcessors: [new GordonHistoryCompactor()],
  });
  const result = await agent.generate(JSON.parse(serializedBefore) as ModelMessage[]);
  expect(result.text).toBe("Summary complete");
  const request = model.doGenerateCalls[0]?.prompt;
  expect(JSON.stringify(request)).toContain("[GORDON_HISTORICAL_EVIDENCE]");
  expect(JSON.stringify(request).length).toBeLessThan(serializedBefore.length);
  expect(JSON.stringify(history)).toBe(serializedBefore);
});
