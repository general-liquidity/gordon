import type { StreamEvent } from "../../../../agents/orchestrator/types.ts";
import type { NormalizedToolCall } from "../process/processChecks.ts";
import type { CapturedAnswer } from "./evidence.ts";

export class EvalEvidenceUnavailable extends Error {
  constructor(reason: string, readonly modelRequests?: CapturedAnswer["modelRequests"]) {
    super(`Evaluation evidence unavailable: ${reason}`);
    this.name = "EvalEvidenceUnavailable";
  }
}

/** Project only events belonging to this invocation, in call order. */
export async function collectEvalStream(
  events: AsyncIterable<StreamEvent>,
  opts: { requireObservedResponse?: boolean } = {},
): Promise<{ response: string; toolCalls: NormalizedToolCall[]; tokens?: number; modelRequests?: CapturedAnswer["modelRequests"] }> {
  const calls = new Map<string, { call: NormalizedToolCall; complete: boolean }>();
  let terminal: StreamEvent | undefined;
  for await (const event of events) {
    if (event.type === "error" || event.type === "cancelled") {
      throw new EvalEvidenceUnavailable(`stream ended as ${event.type}`, event.modelEvidence);
    }
    if (event.type === "done") {
      if (terminal) throw new EvalEvidenceUnavailable("multiple terminal events");
      terminal = event;
    }
    if (event.type !== "tool_call_start" && event.type !== "tool_call_end") continue;
    const { toolCallId: id, toolName: name } = event;
    if (!id || !name || terminal) throw new EvalEvidenceUnavailable("unbound tool event");
    const found = calls.get(id);
    if (event.type === "tool_call_start") {
      if (found) throw new EvalEvidenceUnavailable("duplicate tool call identity");
      calls.set(id, { call: { name, order: calls.size, ok: false }, complete: false });
    } else {
      if (
        !found ||
        found.complete ||
        found.call.name !== name ||
        event.toolSucceeded === undefined
      ) {
        throw new EvalEvidenceUnavailable("unmatched or unmeasured tool result");
      }
      found.call.ok = event.toolSucceeded;
      found.complete = true;
    }
  }
  if (!terminal?.content?.trim()) throw new EvalEvidenceUnavailable("no completed response");
  if (opts.requireObservedResponse && terminal.evalEvidence !== "observed") {
    throw new EvalEvidenceUnavailable("terminal response did not come from a complete rich stream", terminal.modelEvidence);
  }
  if ([...calls.values()].some((value) => !value.complete)) {
    throw new EvalEvidenceUnavailable("tool call was not settled", terminal.modelEvidence);
  }
  return {
    response: terminal.content,
    toolCalls: [...calls.values()].map(({ call }) => call),
    ...(terminal.modelEvidence && { modelRequests: terminal.modelEvidence }),
    ...(terminal.usage?.metered &&
      Number.isSafeInteger(terminal.usage.totalTokens) &&
      terminal.usage.totalTokens >= 0 && { tokens: terminal.usage.totalTokens }),
  };
}
