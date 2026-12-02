import { createHash } from "node:crypto";
import type { ProcessLLMRequestArgs, Processor } from "@mastra/core/processors";
import { persistLargeResult } from "../../context/toolResultStorage.ts";

type Prompt = ProcessLLMRequestArgs["prompt"];
const MIN_RESULT_BYTES = 2_000;
const MAX_HISTORICAL_BYTES = 32_000;
const KEEP_RECENT = 4;
const ALLOWLIST = new Set([
  "get_market_data",
  "compute_indicator",
  "compute_regime",
  "get_news",
  "get_fundamentals",
]);
const MARKER = "[GORDON_HISTORICAL_EVIDENCE]";

/** Project history immediately before the provider call, without replacing the stored conversation. */
export function compactHistoricalResearchResults(
  prompt: Prompt,
  persist = persistLargeResult,
): Prompt {
  const activeTurn = prompt.findLastIndex((message) => message.role === "user");
  if (activeTurn < 1) return prompt;

  const candidates: {
    messageIndex: number;
    partIndex: number;
    name: string;
    id: string;
    body: string;
    bytes: number;
  }[] = [];
  for (const [messageIndex, message] of prompt.entries()) {
    if (messageIndex >= activeTurn) break;
    if (message.role !== "tool") continue;
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type !== "tool-result" || !ALLOWLIST.has(part.toolName) || !part.toolCallId)
        continue;
      if (part.output.type !== "json" && part.output.type !== "text") continue;
      const body =
        typeof part.output.value === "string"
          ? part.output.value
          : JSON.stringify(part.output.value);
      if (!body || body.startsWith(MARKER)) continue;
      // Do not hide existing recovery pointers, nor turn structured failures into plain evidence.
      if (/(?:scratchFile|_spilledTo|[Ll]arge tool result spilled to disk)/.test(body)) continue;
      if (
        part.output.type === "json" &&
        part.output.value &&
        typeof part.output.value === "object" &&
        ("error" in part.output.value ||
          ("success" in part.output.value && part.output.value.success === false))
      )
        continue;
      const bytes = Buffer.byteLength(body);
      if (bytes >= MIN_RESULT_BYTES) {
        candidates.push({
          messageIndex,
          partIndex,
          name: part.toolName,
          id: part.toolCallId,
          body,
          bytes,
        });
      }
    }
  }
  if (candidates.length <= KEEP_RECENT) return prompt;

  let totalBytes = candidates.reduce((sum, item) => sum + item.bytes, 0);
  const result = [...prompt];
  for (const candidate of candidates.slice(0, -KEEP_RECENT)) {
    if (totalBytes <= MAX_HISTORICAL_BYTES) break;
    const message = result[candidate.messageIndex];
    if (message?.role !== "tool") continue;
    const part = message.content[candidate.partIndex];
    if (part?.type !== "tool-result") continue;
    const digest = createHash("sha256")
      .update(JSON.stringify([candidate.id, candidate.body]))
      .digest("hex");
    try {
      const artifact = persist(candidate.name, digest, candidate.body);
      const marker = `${MARKER} Historical ${candidate.name} result, not a current observation. Read the redacted snapshot with read_offloaded_result at ${artifact.filePath}.`;
      const content = [...message.content];
      content[candidate.partIndex] = { ...part, output: { type: "text", value: marker } };
      result[candidate.messageIndex] = { ...message, content };
      totalBytes -= candidate.bytes - Buffer.byteLength(marker);
    } catch {
      // If the recovery artifact could not be written, preserve the original.
    }
  }
  return result;
}

export class GordonHistoryCompactor implements Processor<"gordon-history-compactor"> {
  readonly id = "gordon-history-compactor" as const;
  readonly name = "Gordon historical research result compactor";
  processLLMRequest({ prompt }: ProcessLLMRequestArgs) {
    return { prompt: compactHistoricalResearchResults(prompt) };
  }
}
