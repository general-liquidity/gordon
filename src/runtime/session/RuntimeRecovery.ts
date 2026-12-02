import { createHash } from "node:crypto";
import type { GordonContext } from "../../infra/agents/types.ts";
import { exchangePortfolioIdentity } from "../../infra/safety/portfolioIdentity.ts";
import type { RuntimeTranscriptEntry } from "../contracts/types.ts";
import type { RuntimeStreamState } from "../state/StreamState.ts";

export interface RecoveryScope {
  threadId: string;
  resourceId: string;
  accountRef: string;
}

export type RecoveryToolEvidence = {
  entryId: string;
  callId: string;
  tool: string;
  outcome: "completed" | "failed" | "unknown";
  endRecorded: boolean;
  evidenceId?: string;
};

export interface RuntimeRecoveryView {
  status: "completed" | "interrupted" | "unknown";
  reason: string;
  turnId?: string;
  runtimeId?: string;
  savedAt?: string;
  accountTag?: string;
  evidence: RecoveryToolEvidence[];
}

/** Use only the adapter's existing account identity, never credentials or a new connection. */
export function recoveryAccountRef(context: Pick<GordonContext, "exchange" | "broker">): string | undefined {
  // Broker identity is async, and an exchange label alone cannot bind a mixed
  // account turn. Never guess based on a broker ID or adapter display name.
  if (!context.exchange || context.broker) return undefined;
  const identity = exchangePortfolioIdentity(context.exchange);
  return identity ? createHash("sha256").update(identity).digest("hex") : undefined;
}

const isReference = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,140}$/.test(value);

export function projectRecoveryEvidence(input: {
  runtimeId: string;
  savedAt: string;
  stream: RuntimeStreamState;
  transcript: RuntimeTranscriptEntry[];
  scope: RecoveryScope;
}): RuntimeRecoveryView {
  const { runtimeId, savedAt, stream, transcript, scope } = input;
  if (!isReference(stream.turnId) || !isReference(runtimeId) || !isReference(savedAt) ||
      stream.threadId !== scope.threadId || stream.resourceId !== scope.resourceId ||
      stream.recoveryAccountRef !== scope.accountRef) {
    return { status: "unknown", reason: "The persisted checkpoint does not match this thread and account.", evidence: [] };
  }
  const calls = new Map<string, RecoveryToolEvidence>();
  const ambiguous = new Set<string>();
  for (const entry of transcript) {
    const meta = entry.metadata;
    if (entry.role !== "tool" || !meta || meta.turnId !== stream.turnId || meta.threadId !== scope.threadId ||
        meta.resourceId !== scope.resourceId || meta.recoveryAccountRef !== scope.accountRef || !isReference(entry.id)) continue;
    const separator = entry.content.indexOf(":");
    if (separator <= 0) continue;
    const eventType = entry.content.slice(0, separator);
    const tool = entry.content.slice(separator + 1);
    const callId = meta.toolCallId;
    if (!isReference(callId) || !isReference(tool) || ambiguous.has(callId) ||
        (eventType !== "tool_call_start" && eventType !== "tool_call_end")) continue;
    const previous = calls.get(callId);
    const endRecorded = eventType === "tool_call_end";
    if (previous && (previous.tool !== tool || previous.endRecorded)) {
      ambiguous.add(callId);
      calls.delete(callId);
      continue;
    }
    // Replace a start with its subsequent terminal event. A recorded tool
    // success is local completion evidence, not proof of a fill or remote state.
    calls.set(callId, {
      entryId: entry.id, callId, tool, endRecorded,
      ...(endRecorded && typeof meta.toolEvidenceId === "string" && /^ev1_[a-f0-9]{64}$/.test(meta.toolEvidenceId)
        && { evidenceId: meta.toolEvidenceId }),
      outcome: endRecorded && meta.toolSucceeded === true ? "completed"
        : endRecorded && meta.toolSucceeded === false ? "failed" : "unknown",
    });
  }
  const completed = stream.status === "completed" && stream.lastEventType === "done";
  const interrupted = stream.lastEventType === "interrupted" || stream.lastEventType === "cancelled";
  return {
    status: completed ? "completed" : interrupted ? "interrupted" : "unknown",
    reason: completed ? "A terminal turn completion was recorded."
      : interrupted ? "The runtime recorded an interruption before clean completion."
      : stream.status === "running" ? "The last checkpoint has no terminal outcome. The turn may still be active or may have stopped."
      : "No trustworthy completion or interruption marker is available.",
    runtimeId, savedAt, turnId: stream.turnId, accountTag: scope.accountRef.slice(0, 12),
    evidence: [...calls.values()].slice(-12),
  };
}
