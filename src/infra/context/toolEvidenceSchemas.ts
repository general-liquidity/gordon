import { z } from "zod";
import {
  MAX_EVIDENCE_BATCH, MAX_EVIDENCE_FIELDS, MAX_EVIDENCE_ROWS, MAX_EVIDENCE_TEXT_CHARS,
} from "./toolEvidence.ts";

const rowStart = z.number().int().min(0).max(12_000).optional();
const rowLimit = z.number().int().min(1).max(MAX_EVIDENCE_ROWS).optional();
const pathSelector = z.string().max(280);
const clock = z.number().int().nonnegative().max(9_999_999_999_999);
export const evidenceMaxAgeSchema = z.number().int().positive().max(7 * 24 * 60 * 60 * 1000).optional();
export const evidenceIdentifierSchema = z.string().regex(/^ev1_[a-f0-9]{64}$/);

export const evidenceSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"), start: z.number().int().min(0).max(4 * 1024 * 1024).optional(),
    chars: z.number().int().min(1).max(MAX_EVIDENCE_TEXT_CHARS).optional(),
  }),
  z.strictObject({ kind: z.literal("fields"), paths: z.array(pathSelector).min(1).max(MAX_EVIDENCE_FIELDS) }),
  z.strictObject({ kind: z.literal("rows"), path: pathSelector, start: rowStart, limit: rowLimit }),
  z.strictObject({ kind: z.literal("time"), path: pathSelector, since: clock, until: clock,
    start: rowStart, limit: rowLimit }),
]);

export const evidenceBatchSchema = z.strictObject({
  requests: z.array(z.strictObject({ evidenceId: evidenceIdentifierSchema,
    select: evidenceSelectionSchema, maxAgeMs: evidenceMaxAgeSchema }))
    .min(1).max(MAX_EVIDENCE_BATCH),
});
