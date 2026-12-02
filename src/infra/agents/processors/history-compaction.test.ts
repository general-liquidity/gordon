import { afterEach, beforeEach, expect, it } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessLLMRequestArgs } from "@mastra/core/processors";
import { MockLanguageModelV3 } from "ai/test";
import type { ModelMessage } from "ai";
import { compactHistoricalResearchResults, GordonHistoryCompactor } from "./history-compaction.ts";
import { persistLargeResult } from "../../context/toolResultStorage.ts";
import { toolEvidenceScope, type EvidenceScope } from "../../context/toolEvidence.ts";
import { setDatabasePathForTesting } from "../../storage/database.ts";

type Prompt = ProcessLLMRequestArgs["prompt"];
const body = { dataType: "candles", cacheSource: "cache", data: "Historical public candle fixture; ".repeat(290) };
const contextShape = { exchange: null, broker: null, threadId: "historical-thread", userId: "historical-operator" };
const scope = toolEvidenceScope(contextShape)!;
let dir: string;
let database: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gordon-history-evidence-"));
  database = join(dir, "gordon.db");
  setDatabasePathForTesting(database);
});
afterEach(() => {
  setDatabasePathForTesting(null);
  for (const path of [database, database + "-wal", database + "-shm"]) {
    try { rmSync(path, { force: true }); } catch { /* Windows fixture handle. */ }
  }
  try { rmdirSync(dir); } catch { /* Only fixture files may remain. */ }
});

function fixture(): Prompt {
  const toolResult = (toolName: string, toolCallId: string): Prompt[number] => ({
    role: "tool",
    content: [{ type: "tool-result", toolName, toolCallId, output: { type: "json", value: body } }],
  });
  return [
    { role: "user", content: [{ type: "text", text: "Read price history" }] },
    ...Array.from({ length: 8 }, (_, index) => toolResult("get_market_data", `old-${index}`)),
    toolResult("execute_plan", "historical-action-result"),
    { role: "user", content: [{ type: "text", text: "Continue research with today's data" }] },
    toolResult("get_market_data", "new-0"),
  ];
}

function capture(id: string, capturedScope: EvidenceScope = scope) {
  return persistLargeResult("get_market_data", id, JSON.stringify(body), capturedScope).metadata.evidenceId;
}

it("shortens serialized history using only earlier captures in that exact scope", () => {
  const archived = JSON.stringify(fixture());
  const original = JSON.parse(archived) as Prompt;
  const handles = Array.from({ length: 8 }, (_, index) => capture("old-" + index));
  const compacted = compactHistoricalResearchResults(original, scope);
  expect(JSON.stringify(compacted).length).toBeLessThan(archived.length);
  expect(JSON.stringify(original)).toBe(archived);
  expect(compacted[1]).toMatchObject({
    content: [{ toolCallId: "old-0", output: { value: expect.stringContaining(handles[0]!) } }],
  });
  // The checkpoint is a read projection, not a rewrite of the archived evidence.
  expect(compacted.slice(5)).toEqual(original.slice(5));
  expect(compactHistoricalResearchResults(original, { scopeId: "3".repeat(64) })).toEqual(original);
});

it("does not promise recovery or shrink an entry whose witness could not be saved", () => {
  const original = fixture();
  const projected = compactHistoricalResearchResults(original, scope, () => {
    throw new Error("fixture IO error");
  });
  expect(projected).toEqual(original);
  expect(compactHistoricalResearchResults(original, scope)).toEqual(original);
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
            output: { type: "json", value: body },
          },
        ],
      },
    );
    capture("probe-" + i);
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
  const requestContext = new RequestContext();
  requestContext.set("userId", contextShape.userId);
  requestContext.set("threadId", contextShape.threadId);
  const result = await agent.generate(JSON.parse(serializedBefore) as ModelMessage[], { requestContext });
  expect(result.text).toBe("Summary complete");
  const request = model.doGenerateCalls[0]?.prompt;
  expect(JSON.stringify(request)).toContain("[GORDON_HISTORICAL_EVIDENCE]");
  expect(JSON.stringify(request).length).toBeLessThan(serializedBefore.length);
  expect(JSON.stringify(history)).toBe(serializedBefore);
});
