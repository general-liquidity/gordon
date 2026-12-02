import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appendSessionEventInTransaction, isSessionReference, isSessionScope, type ModelSelection } from "./SessionEvents.ts";

export const parkedWorkflowSchema = z.enum(["dataset-review", "frozen-study-review", "backtest-report", "eval-evidence-review"]);
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const referenceSchema = z.string().refine(isSessionReference);
const providerSchema = z.object({ provider: z.string(), model: z.string().nullable(), evidence: z.literal("configured") });
const blockerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("data"), candleDigest: sha256Schema }),
  z.object({ kind: z.literal("human"), questionId: referenceSchema }),
]);
const parkedSchema = z.object({
  formatVersion: z.literal(1), id: z.string().uuid(), scope: z.string().refine(isSessionScope),
  workflow: parkedWorkflowSchema, workId: referenceSchema, blocker: blockerSchema,
  previousSelection: providerSchema.nullable(), createdAt: z.string(), commitment: sha256Schema,
});
export type ParkedResearch = z.infer<typeof parkedSchema>;

const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("data"), snapshotId: referenceSchema, candleDigest: sha256Schema }),
  z.object({ kind: z.literal("human"), questionId: referenceSchema, receiptDigest: sha256Schema }),
]);
export type ParkedResearchEvidence = z.infer<typeof evidenceSchema>;

export const scopedAnswerSchema = z.strictObject({
  formatVersion: z.literal(1), scope: z.string().refine(isSessionScope), parkId: z.string().uuid(),
  questionId: referenceSchema, answer: z.string().trim().min(1).max(8192),
});

const continuationSchema = z.object({
  formatVersion: z.literal(1), id: z.string().uuid(), parkId: z.string().uuid(), scope: z.string().refine(isSessionScope),
  parkCommitment: sha256Schema, confirmationDigest: sha256Schema, operator: referenceSchema,
  kind: z.literal("new_context_only"), affirmedAt: z.string(), evidence: evidenceSchema,
  nativeContinuation: z.literal("unavailable"), requestedSelection: providerSchema.nullable(),
  priorContentCopied: z.literal(false), approvalReused: z.literal(false), executionStarted: z.literal(false),
});
export type ResearchContinuation = z.infer<typeof continuationSchema>;

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function initParkedResearch(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_parked_research (
      scope TEXT NOT NULL, id TEXT NOT NULL, body_json TEXT NOT NULL, PRIMARY KEY(scope, id)
    );
    CREATE TABLE IF NOT EXISTS operator_research_continuations (
      scope TEXT NOT NULL, park_id TEXT NOT NULL, body_json TEXT NOT NULL, PRIMARY KEY(scope, park_id)
    );
  `);
}

export function parkResearch(db: Database, input: Pick<ParkedResearch, "scope" | "workflow" | "workId" | "blocker" | "previousSelection">): ParkedResearch {
  const record = {
    formatVersion: 1 as const, id: randomUUID(), scope: input.scope, workflow: input.workflow, workId: input.workId,
    blocker: blockerSchema.parse(input.blocker), previousSelection: input.previousSelection,
    createdAt: new Date().toISOString(),
  };
  const parked = parkedSchema.parse({ ...record, commitment: hash(record) });
  return db.transaction(() => {
    db.query("INSERT INTO operator_parked_research VALUES (?, ?, ?)").run(parked.scope, parked.id, JSON.stringify(parked));
    appendSessionEventInTransaction(db, parked.scope, { kind: "research.parked", parkId: parked.id });
    return parked;
  }).immediate();
}

export function inspectParkedResearch(db: Database, scope: string, id: string): { parked: ParkedResearch; continuation: ResearchContinuation | null } | null {
  const row = db.query("SELECT body_json FROM operator_parked_research WHERE scope = ? AND id = ?")
    .get(scope, id) as { body_json: string } | null;
  if (!row) return null;
  const parked = parkedSchema.parse(JSON.parse(row.body_json));
  const { commitment, ...body } = parked;
  if (hash(body) !== commitment || parked.scope !== scope || parked.id !== id) throw new Error("Parked record commitment does not verify.");
  const result = db.query("SELECT body_json FROM operator_research_continuations WHERE scope = ? AND park_id = ?")
    .get(scope, id) as { body_json: string } | null;
  const continuation = result ? continuationSchema.parse(JSON.parse(result.body_json)) : null;
  if (continuation && (continuation.scope !== parked.scope || continuation.parkId !== parked.id ||
      continuation.parkCommitment !== parked.commitment || continuation.confirmationDigest !== continuationChallenge(parked, continuation.evidence, continuation.operator, continuation.requestedSelection))) {
    throw new Error("Continuation record does not verify against the park.");
  }
  return { parked, continuation };
}

export function continuationChallenge(parked: ParkedResearch, evidence: ParkedResearchEvidence, operator: string, requestedSelection: ModelSelection | null): string {
  return hash([1, parked.scope, parked.id, parked.commitment, evidenceSchema.parse(evidence), operator, requestedSelection]);
}

export function recordResearchContinuation(db: Database, input: {
  scope: string; parkId: string; commitment: string; evidence: ParkedResearchEvidence;
  operator: string; requestedSelection: ModelSelection | null; confirmationDigest: string;
}): ResearchContinuation | null {
  return db.transaction(() => {
    const stored = inspectParkedResearch(db, input.scope, input.parkId);
    if (!stored || stored.continuation || stored.parked.commitment !== input.commitment) return null;
    const { parked } = stored;
    const matched = parked.blocker.kind === "data"
      ? input.evidence.kind === "data" && parked.blocker.candleDigest === input.evidence.candleDigest
      : input.evidence.kind === "human" && parked.blocker.questionId === input.evidence.questionId;
    if (!matched || continuationChallenge(parked, input.evidence, input.operator, input.requestedSelection) !== input.confirmationDigest) return null;
    const continuation = continuationSchema.parse({
      formatVersion: 1, id: randomUUID(), parkId: parked.id, scope: parked.scope,
      parkCommitment: parked.commitment, confirmationDigest: input.confirmationDigest,
      kind: "new_context_only", operator: input.operator, affirmedAt: new Date().toISOString(), evidence: input.evidence,
      nativeContinuation: "unavailable", requestedSelection: input.requestedSelection,
      priorContentCopied: false, approvalReused: false, executionStarted: false,
    });
    db.query("INSERT INTO operator_research_continuations VALUES (?, ?, ?)").run(continuation.scope, parked.id, JSON.stringify(continuation));
    appendSessionEventInTransaction(db, continuation.scope, { kind: "research.continuation_recorded", parkId: parked.id, continuationId: continuation.id });
    return continuation;
  }).immediate();
}
