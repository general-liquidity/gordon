import {
  canCaptureToolEvidence, writeToolEvidence, type EvidenceMetadata, type EvidenceScope,
} from "./toolEvidence.ts";

export const MAX_TOOL_RESULT_CHARS = 50_000;
export const MAX_TURN_RESULT_CHARS = 200_000;
export const PREVIEW_CHARS = 1_200;

export interface PersistedResult {
  metadata: EvidenceMetadata;
  preview: string;
}

export function persistLargeResult(
  toolName: string,
  toolCallId: string,
  serialized: string,
  scope: EvidenceScope,
): PersistedResult {
  if (Buffer.byteLength(serialized, "utf8") > 4 * 1024 * 1024 ||
    !canCaptureToolEvidence(toolName, JSON.parse(serialized) as unknown)) {
    throw new Error("Result does not permit a lossy evidence projection.");
  }
  return writeToolEvidence({ tool: toolName, callId: toolCallId, serialized, scope, encoding: "json" });
}

/** JSON suitable for a model or terminal does not contain a file path or imply live state. */
export function evidencePointer(result: PersistedResult) {
  return {
    offloaded: true as const,
    evidenceId: result.metadata.evidenceId,
    scopeId: result.metadata.scopeId,
    digest: result.metadata.digest,
    observedAt: result.metadata.observedAt,
    preview: result.preview,
    status: "historical_redacted_evidence" as const,
    recoverWith: "read_offloaded_result" as const,
  };
}

export function buildPersistedContent(result: PersistedResult): string {
  return "[GORDON_TOOL_EVIDENCE] " + JSON.stringify(evidencePointer(result));
}

export function exceedsSizeCap(content: string): boolean {
  return content.length > MAX_TOOL_RESULT_CHARS;
}

export interface ToolResultEntry {
  toolName: string;
  toolCallId: string;
  content: string;
  scope?: EvidenceScope;
}

export interface SpillDecision {
  entry: ToolResultEntry;
  spilled: boolean;
  replacementContent?: string;
  evidenceId?: string;
}

/** Replacement happens only after a scoped, allowlisted recovery write succeeds. */
export function trySpillToolResult(entry: ToolResultEntry): SpillDecision {
  if (!entry.scope || entry.content.length > 4 * 1024 * 1024) return { entry, spilled: false };
  try {
    const saved = persistLargeResult(entry.toolName, entry.toolCallId, entry.content, entry.scope);
    return {
      entry,
      spilled: true,
      replacementContent: buildPersistedContent(saved),
      evidenceId: saved.metadata.evidenceId,
    };
  } catch {
    return { entry, spilled: false };
  }
}

/** Apply a soft per-turn target. Protected/unavailable results may exceed it. */
export function enforceResultBudget(entries: ToolResultEntry[]): SpillDecision[] {
  return makeSpillDecisions(entries, false);
}

export function spillOversized(entries: ToolResultEntry[]): SpillDecision[] {
  return makeSpillDecisions(entries, true);
}

function makeSpillDecisions(entries: ToolResultEntry[], applyIndividualLimit: boolean): SpillDecision[] {
  let remaining = entries.reduce((sum, entry) => sum + entry.content.length, 0);
  const outputs: SpillDecision[] = entries.map((entry) => ({ entry, spilled: false }));
  const sorted = entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.content.length - a.entry.content.length);
  for (const { entry, index } of sorted) {
    if (remaining <= MAX_TURN_RESULT_CHARS && (!applyIndividualLimit || !exceedsSizeCap(entry.content))) break;
    if (entry.content.length <= PREVIEW_CHARS + 512) break;
    const decision = trySpillToolResult(entry);
    if (!decision.spilled || !decision.replacementContent || decision.replacementContent.length >= entry.content.length) continue;
    outputs[index] = decision;
    remaining -= entry.content.length - decision.replacementContent.length;
  }
  return outputs;
}
