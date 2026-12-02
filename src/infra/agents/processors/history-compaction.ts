import type { ProcessLLMRequestArgs, Processor } from "@mastra/core/processors";
import {
  canCaptureToolEvidence, findToolEvidence, toolEvidenceScope, type EvidenceScope,
} from "../../context/toolEvidence.ts";
import { getGordonContext } from "../tools/types.ts";

type Prompt = ProcessLLMRequestArgs["prompt"];
const MIN_RESULT_BYTES = 2_000;
const MAX_HISTORICAL_BYTES = 32_000;
const KEEP_RECENT = 4;
const MARKER = "[GORDON_HISTORICAL_EVIDENCE]";

/** Project request history only. An older response is never attributed to the current account. */
export function compactHistoricalResearchResults(
  prompt: Prompt,
  scope?: EvidenceScope,
  lookup = findToolEvidence,
): Prompt {
  if (!scope) return prompt;
  const activeTurn = prompt.findLastIndex((message) => message.role === "user");
  if (activeTurn < 1) return prompt;
  const candidates: {
    messageIndex: number; partIndex: number; tool: string; callId: string; body: string; bytes: number;
  }[] = [];
  for (const [messageIndex, message] of prompt.entries()) {
    if (messageIndex >= activeTurn) break;
    if (message.role !== "tool") continue;
    for (const [partIndex, part] of message.content.entries()) {
      if (part.type !== "tool-result" || part.output.type !== "json" || !part.toolCallId ||
          !canCaptureToolEvidence(part.toolName, part.output.value)) continue;
      try {
        const body = JSON.stringify(part.output.value);
        const bytes = Buffer.byteLength(body, "utf8");
        if (bytes >= MIN_RESULT_BYTES) {
          candidates.push({ messageIndex, partIndex, tool: part.toolName, callId: part.toolCallId, body, bytes });
        }
      } catch {
        // A non-serializable part remains unchanged.
      }
    }
  }
  if (candidates.length <= KEEP_RECENT) return prompt;
  let retainedBytes = candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
  const projected = [...prompt];
  for (const candidate of candidates.slice(0, -KEEP_RECENT)) {
    if (retainedBytes <= MAX_HISTORICAL_BYTES) break;
    const message = projected[candidate.messageIndex];
    if (message?.role !== "tool") continue;
    const part = message.content[candidate.partIndex];
    if (part?.type !== "tool-result") continue;
    try {
      const evidence = lookup({
        scope, tool: candidate.tool, callId: candidate.callId, serialized: candidate.body, encoding: "json",
      });
      if (!evidence || evidence.scopeId !== scope.scopeId || evidence.toolCallId !== candidate.callId) continue;
      const marker = MARKER + " Historical redacted copy, not a current observation. " +
        "Use read_offloaded_result with evidenceId " + evidence.evidenceId + ". " +
        "Captured at " + new Date(evidence.observedAt).toISOString() + ".";
      const content = [...message.content];
      content[candidate.partIndex] = { ...part, output: { type: "text", value: marker } };
      projected[candidate.messageIndex] = { ...message, content };
      retainedBytes -= candidate.bytes - Buffer.byteLength(marker, "utf8");
    } catch {
      // Missing or damaged evidence, including a failed earlier write, leaves
      // the original result intact. Never shrink it to a fake checkpoint.
    }
  }
  return projected;
}

export class GordonHistoryCompactor implements Processor<"gordon-history-compactor"> {
  readonly id = "gordon-history-compactor" as const;
  readonly name = "Gordon historical research result compactor";
  processLLMRequest({ prompt, requestContext }: ProcessLLMRequestArgs) {
    return { prompt: compactHistoricalResearchResults(prompt, toolEvidenceScope(getGordonContext({ requestContext }))) };
  }
}
