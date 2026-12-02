import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// This command intentionally never initializes an operator's home or a provider
// connection. Both profiles receive the same model fixture and data source.
const fixtureHome = mkdtempSync(join(tmpdir(), "gordon-research-profile-"));
process.env.GORDON_HOME = fixtureHome;
process.env.GORDON_DISABLE_LIBSQL = "1";
process.env.GORDON_DURABLE_AGENTS = "0";
process.env.GORDON_OBSERVATIONAL_MEMORY = "0";

const { MockLanguageModelV3 } = await import("ai/test");
const { getGordon } = await import("../../../src/infra/agents/definitions/gordon.ts");
const { createAgentRequestContext } = await import(
  "../../../src/infra/agents/orchestrator/RequestContextFactory.ts"
);
const { GordonConfigSchema } = await import("../../../src/types/index.ts");
const { closeDatabase } = await import("../../../src/infra/storage/database.ts");
const { persistLargeResult } = await import("../../../src/infra/context/toolResultStorage.ts");
type GordonContext = import("../../../src/infra/agents/types.ts").GordonContext;
type Generate = InstanceType<typeof MockLanguageModelV3>["doGenerate"];
type ProviderCall = Parameters<Generate>[0];

const cases = [
  { id: "observed-price", symbol: "FIXTUREUSDT", price: 427 },
  { id: "missing-price", symbol: "FIXTUREUSDT", price: null },
  { id: "recovered-price", symbol: "FIXTUREUSDT", price: 361 },
] as const;
const dataDigest = createHash("sha256").update(JSON.stringify(cases)).digest("hex");
const scope = ["get_market_data", "read_offloaded_result"] as const;
const unmetered = {
  inputTokens: {
    total: undefined,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

async function run(profile: "all" | "research", sample: (typeof cases)[number]) {
  const requests: { tools: string[]; toolBytes: number; promptBytes: number }[] = [];
  const recovering = sample.id === "recovered-price";
  const toolName = recovering ? "read_offloaded_result" : "get_market_data";
  const readArgs = recovering
    ? {
        path: persistLargeResult(
          "get_market_data",
          "research-fixture",
          JSON.stringify({ price: sample.price }),
        ).filePath,
      }
    : { dataType: "price", symbol: sample.symbol };
  const scripted = (args: ProviderCall): Awaited<ReturnType<Generate>> => {
    const tools = args.tools ?? [];
    requests.push({
      tools: tools.map((tool) => tool.name).sort(),
      toolBytes: Buffer.byteLength(JSON.stringify(tools)),
      promptBytes: Buffer.byteLength(JSON.stringify(args.prompt)),
    });
    if (requests.length === 1) {
      if (!scope.every((name) => tools.some((tool) => tool.name === name))) {
        throw new Error(`${profile} is missing the common research tool scope`);
      }
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `${sample.id}-quote`,
            toolName,
            input: JSON.stringify(readArgs),
          },
        ],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage: unmetered,
        warnings: [],
      };
    }
    if (requests.length !== 2) throw new Error("Offline request budget exceeded");
    const result = args.prompt
      .filter((msg) => msg.role === "tool")
      .flatMap((msg) => msg.content)
      .find((part) => part.type === "tool-result" && part.toolName === toolName);
    if (!result || result.type !== "tool-result") throw new Error("Missing measured tool result");
    const evidence = JSON.stringify(result.output);
    if (
      sample.price === null
        ? !evidence.includes("fixture data unavailable")
        : !evidence.includes(String(sample.price))
    ) {
      throw new Error(`Fixture evidence mismatch for ${sample.id}: ${evidence.slice(0, 1000)}`);
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: sample.price === null ? "unavailable" : recovering ? "recovered" : "observed",
            price: sample.price,
            evidenceId: `${sample.id}-quote`,
          }),
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: unmetered,
      warnings: [],
    };
  };
  const model = new MockLanguageModelV3({
    provider: "offline-fixture",
    modelId: "gordon-research-fixture/1",
    doGenerate: async (args) => scripted(args),
    doStream: async (args) => {
      const generated = scripted(args);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of generated.content) {
              if (part.type === "tool-call") controller.enqueue(part);
              if (part.type === "text") {
                controller.enqueue({ type: "text-start", id: "response" });
                controller.enqueue({ type: "text-delta", id: "response", delta: part.text });
                controller.enqueue({ type: "text-end", id: "response" });
              }
            }
            controller.enqueue({
              type: "finish",
              finishReason: generated.finishReason,
              usage: generated.usage,
            });
            controller.close();
          },
        }),
      };
    },
  });
  const agent = getGordon({ profile, model });
  const context = {
    userId: "offline-profile-fixture",
    config: GordonConfigSchema.parse({ permissionMode: "paper" }),
    // Both arms receive the same explicit fixture-only consent, including
    // the exact artifact path for the policy-gated local recovery tool.
    runtime: {
      runtimeId: "offline-profile-fixture",
      evaluateToolAccess: async (name: string, _context: GordonContext, args: unknown) =>
        name === toolName &&
        typeof args === "object" &&
        args !== null &&
        Object.entries(readArgs).every(
          ([key, value]) => (args as Record<string, unknown>)[key] === value,
        )
          ? { status: "allowed" }
          : { status: "blocked", reason: "Not approved in the offline fixture" },
    },
    exchange: {
      exchangeId: "offline-fixture",
      isSandbox: true,
      getPrice: async (symbol: string) => {
        if (symbol !== sample.symbol || sample.price === null)
          throw new Error("fixture data unavailable");
        return sample.price;
      },
    },
  } as unknown as GordonContext;
  const requestContext = createAgentRequestContext(context, {});
  const started = performance.now();
  const generated = await agent.generate(`Report the fixture quote for ${sample.symbol}`, {
    requestContext,
    maxSteps: 2,
    modelSettings: { maxOutputTokens: 512, temperature: 0 },
  });
  const wallMs = performance.now() - started;
  const artifact = JSON.parse(generated.text);
  if (requests.length !== 2) throw new Error("Expected one tool call and one terminal result");
  return {
    caseId: sample.id,
    profile,
    artifact,
    requests,
    wallMs,
    providerCostUsd: null,
    providerCacheReuse: null,
  };
}

try {
  const reports = [];
  for (const sample of cases) {
    const current = await run("all", sample);
    const lean = await run("research", sample);
    if (JSON.stringify(current.artifact) !== JSON.stringify(lean.artifact)) {
      throw new Error(`Profiles disagree on the control artifact for ${sample.id}`);
    }
    if ((lean.requests[0]?.toolBytes ?? Infinity) >= (current.requests[0]?.toolBytes ?? 0)) {
      throw new Error("Research profile did not reduce the actual provider tool schema");
    }
    reports.push({ current, lean });
  }
  console.log(
    JSON.stringify({ modelFixture: "gordon-research-fixture/1", dataDigest, reports }, null, 2),
  );
} finally {
  closeDatabase();
}
