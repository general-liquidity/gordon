import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { getGordonContext, type MastraExecutionContext } from "../types.ts";
import { getGordonToolProfile } from "../../profiles/toolProfile.ts";
import {
  readToolEvidence, readToolEvidenceBatch, toolEvidenceScope, type EvidenceReadRequest, type EvidenceScope,
} from "../../../context/toolEvidence.ts";
import {
  evidenceBatchSchema, evidenceIdentifierSchema, evidenceMaxAgeSchema, evidenceSelectionSchema,
} from "../../../context/toolEvidenceSchemas.ts";

export function readOffloadedResult(
  input: Partial<EvidenceReadRequest> & { path?: string },
  scope?: EvidenceScope,
) {
  // Old transcripts may have printed a path. Explicitly refuse instead of
  // falling back to unscoped per-user or temporary filesystem roots.
  if (input.path !== undefined) return { ok: false as const, code: "legacy_path_unavailable" };
  if (!input.evidenceId) return { ok: false as const, code: "invalid_identifier" };
  return readToolEvidence(scope, input.evidenceId, input.select ?? { kind: "text" }, input.maxAgeMs);
}

export const readOffloadedResultTool = createTool({
  id: "read_offloaded_result",
  description: [
    "Select a bounded part of a redacted historical result using its evidenceId.",
    "This is not a current observation, trade approval, or a filesystem read.",
    "Use text start/chars, fields with JSON pointers, rows from an indexed array,",
    "or time with an indexed array and inclusive millisecond time bounds.",
    "The runtime's current thread, resource and account decide access.",
  ].join(" "),
  inputSchema: z.strictObject({
    evidenceId: evidenceIdentifierSchema.optional(),
    select: evidenceSelectionSchema.optional(),
    maxAgeMs: evidenceMaxAgeSchema,
    path: z.string().max(1024).optional().describe("Legacy paths are refused. Use an evidence ID."),
  }),
  outputSchema: z.unknown(),
  execute: async (input, context?: MastraExecutionContext) =>
    readOffloadedResult(input, toolEvidenceScope(getGordonContext(context))),
});

export const researchEvidenceBatchTool = createTool({
  id: "research_evidence_batch",
  description: "Select from up to six already frozen, scoped research artifacts. Independent requests with individual refusals. No tool execution, scripts or venue calls.",
  inputSchema: evidenceBatchSchema,
  outputSchema: z.unknown(),
  execute: async ({ requests }, context?: MastraExecutionContext) => {
    if (getGordonToolProfile() !== "research") return { ok: false, code: "research_profile_required" };
    return readToolEvidenceBatch(toolEvidenceScope(getGordonContext(context)), requests);
  },
});

export const offloadedResultTools = {
  read_offloaded_result: readOffloadedResultTool,
  research_evidence_batch: researchEvidenceBatchTool,
};
