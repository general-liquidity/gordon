import { getGordonContext, type MastraExecutionContext } from "../types.ts";
import { canCaptureToolEvidence, toolEvidenceScope } from "../../../context/toolEvidence.ts";
import {
  evidencePointer, exceedsSizeCap, persistLargeResult, type ToolResultEntry,
} from "../../../context/toolResultStorage.ts";

interface ToolLike {
  id?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  execute?: (...args: unknown[]) => Promise<unknown> | unknown;
  [key: string]: unknown;
}

/** Some callers use the raw all-tools bundle rather than the stream projection. */
export function withSpill<T extends ToolLike>(tool: T): T {
  if (typeof tool.execute !== "function") return tool;
  const originalExecute = tool.execute.bind(tool);
  const toolId = String(tool.id ?? "unknown-tool");
  const wrapped = async (...args: unknown[]): Promise<unknown> => {
    const result = await originalExecute(...args);
    const context = args[1] as (MastraExecutionContext & { toolCallId?: string;
      agent?: { toolCallId?: string } }) | undefined;
    const callId = context?.toolCallId ?? context?.agent?.toolCallId;
    const scope = toolEvidenceScope(getGordonContext(context));
    if (!scope || !callId || !canCaptureToolEvidence(toolId, result)) return result;
    try {
      const body = JSON.stringify(result);
      if (typeof body !== "string" || !exceedsSizeCap(body)) return result;
      return evidencePointer(persistLargeResult(toolId, callId, body, scope));
    } catch {
      return result;
    }
  };
  return { ...tool, execute: wrapped } as T;
}

export function withSpillAll<T extends Record<string, unknown>>(bundle: T): T {
  const out: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(bundle)) out[name] = withSpill(tool as ToolLike);
  return out as T;
}

export type { ToolResultEntry };
