import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { GordonContext } from "../../infra/agents/types.ts";
import type { RuntimeSessionContext } from "../contracts/types.ts";
import { recoveryAccountRef } from "./RuntimeRecovery.ts";

export const MAX_SESSION_REPLAY = 128;
export const SESSION_SNAPSHOT_TURNS = 16;

export const isSessionReference = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,160}$/.test(value);
export const isSessionScope = (value: unknown): value is string =>
  typeof value === "string" && /^scope_[a-f0-9]{64}$/.test(value);

export function sessionCommandLink(sessionId: string, requestId: string): string {
  return `cmd_${createHash("sha256").update(JSON.stringify([1, sessionId, requestId])).digest("hex")}`;
}

export function makeSessionScope(threadId: string, resourceId: string, account: string | "offline"): string {
  if (!isSessionReference(threadId) || !isSessionReference(resourceId) || !/^(?:[a-f0-9]{64}|offline)$/.test(account)) {
    throw new Error("An exact thread, resource and account scope is required.");
  }
  return `scope_${createHash("sha256").update(JSON.stringify([1, threadId, resourceId, account])).digest("hex")}`;
}

export function currentSessionScope(session: Pick<RuntimeSessionContext, "threadId" | "resourceId">, accountRef?: string): string | undefined {
  if (!isSessionReference(session.threadId) || !isSessionReference(session.resourceId) || !accountRef || !/^[a-f0-9]{64}$/.test(accountRef)) return undefined;
  return makeSessionScope(session.threadId, session.resourceId, accountRef);
}

export function querySessionScope(session: RuntimeSessionContext, context: GordonContext): string | undefined {
  // An unidentifiable, mixed, or broker-only account is not an offline scope.
  // Explicit offline scopes are created by local operator research commands.
  return currentSessionScope(session, recoveryAccountRef(context));
}

export type ModelSelection = { provider: string; model: string | null; evidence: "configured" };

export function configuredSelection(config?: { provider?: string; model?: string }): ModelSelection | null {
  const provider = config?.provider;
  if (typeof provider !== "string" || !/^[a-z][a-z0-9-]{1,32}$/.test(provider) || /^(?:sk-|api-key|token-)/i.test(provider)) return null;
  const model = config?.model;
  const safeModel = typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,79}(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]{1,79})?$/.test(model) &&
    !/(?:^|\/)(?:sk-|sk_|AIza|xai-|hf_|gsk_|ghp_|github_pat_)/.test(model) ? model : null;
  return { provider, model: safeModel, evidence: "configured" };
}

export type TurnPhase = "accepted" | "running" | "completed" | "failed" | "interrupted";
export type SessionEventInput =
  | { kind: "turn.accepted"; turnId: string; commandId?: string; selection: ModelSelection | null }
  | { kind: "turn.started" | "turn.completed" | "turn.failed" | "turn.interrupted"; turnId: string }
  | { kind: "tool.started"; turnId: string; callId: string; tool: string }
  | { kind: "tool.ended"; turnId: string; callId: string; tool: string; outcome: "completed" | "failed" | "unknown" }
  | { kind: "provider.selected"; selectionId: string; previous: ModelSelection | null; next: ModelSelection | null }
  | { kind: "research.parked"; parkId: string }
  | { kind: "research.continuation_recorded"; parkId: string; continuationId: string };

export type SessionEvent = SessionEventInput & { cursor: string; observedAt: string };
export interface SessionTurnSnapshot {
  turnId: string;
  status: TurnPhase;
  terminal: boolean;
  commandId: string | null;
  selection: ModelSelection | null;
  cursor: string;
  observedAt: string;
}

const cursorFor = (scope: string, seq: number): string => `v1:${scope}:${seq}`;

/** Treat stored JSON as data, and project only the closed metadata schema. */
function parseEvent(raw: string): SessionEventInput {
  const row: unknown = JSON.parse(raw);
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid event evidence.");
  const record = row as Record<string, unknown>;
  const kind = record.kind;
  const { turnId, callId, tool, parkId, continuationId, selectionId } = record;
  const selection = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    return configuredSelection({ provider: typeof item.provider === "string" ? item.provider : undefined, model: typeof item.model === "string" ? item.model : undefined });
  };
  if (kind === "provider.selected" && isSessionReference(selectionId)) {
    return { kind, selectionId, previous: selection(record.previous), next: selection(record.next) };
  }
  if (kind === "research.parked" && isSessionReference(parkId)) return { kind, parkId };
  if (kind === "research.continuation_recorded" && isSessionReference(parkId) && isSessionReference(continuationId)) return { kind, parkId, continuationId };
  if (isSessionReference(turnId)) {
    if (kind === "turn.accepted") return { kind, turnId, selection: selection(record.selection),
      ...(isSessionReference(record.commandId) && { commandId: record.commandId }) };
    if (kind === "turn.started" || kind === "turn.completed" || kind === "turn.failed" || kind === "turn.interrupted") return { kind, turnId };
    if (isSessionReference(callId) && isSessionReference(tool)) {
      if (kind === "tool.started") return { kind, turnId, callId, tool };
      if (kind === "tool.ended" && (record.outcome === "completed" || record.outcome === "failed" || record.outcome === "unknown")) {
        return { kind, turnId, callId, tool, outcome: record.outcome };
      }
    }
  }
  throw new Error("Invalid event evidence.");
}

function parseCursor(scope: string, value: string | undefined): number | null {
  if (value === undefined) return 0;
  const [, cursorScope, raw] = /^v1:(scope_[a-f0-9]{64}):(0|[1-9][0-9]*)$/.exec(value) ?? [];
  const seq = Number(raw);
  return cursorScope === scope && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

export function initSessionEventLedger(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operator_session_head (
      scope TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operator_session_events (
      scope TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      observed_at TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (scope, sequence)
    );
    CREATE TABLE IF NOT EXISTS operator_session_turns (
      scope TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      command_id TEXT,
      selection_json TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (scope, turn_id)
    );
    CREATE INDEX IF NOT EXISTS idx_operator_session_turns_sequence ON operator_session_turns(scope, sequence DESC);
    CREATE INDEX IF NOT EXISTS idx_operator_session_turns_command ON operator_session_turns(command_id);
  `);
}

const phases = {
  "turn.accepted": "accepted", "turn.started": "running", "turn.completed": "completed",
  "turn.failed": "failed", "turn.interrupted": "interrupted",
} as const;
const isTerminal = (phase: TurnPhase): boolean => phase === "completed" || phase === "failed" || phase === "interrupted";
const ledgerHead = (db: Database, scope: string): number =>
  (db.query("SELECT sequence FROM operator_session_head WHERE scope = ?").get(scope) as { sequence: number } | null)?.sequence ?? 0;

/** Caller must already be in the local write transaction. Only typed metadata enters the journal. */
export function appendSessionEventInTransaction(db: Database, scope: string, event: SessionEventInput): string | null {
  if (!isSessionScope(scope)) throw new Error("Invalid event scope.");
  event = parseEvent(JSON.stringify(event));
  const phase = "turnId" in event && event.kind in phases ? phases[event.kind as keyof typeof phases] : undefined;
  if ("turnId" in event) {
    if (!isSessionReference(event.turnId)) return null;
    const previous = db.query("SELECT phase FROM operator_session_turns WHERE scope = ? AND turn_id = ?")
      .get(scope, event.turnId) as { phase: TurnPhase } | null;
    if (previous && isTerminal(previous.phase)) return null;
    if (phase === "accepted" ? previous !== null : !previous) return null;
    if (phase === "running" && previous?.phase !== "accepted") return null;
    if (phase === "completed" && previous?.phase !== "running") return null;
    if (!phase && previous?.phase !== "running") return null;
    if (!phase && "tool" in event && (!isSessionReference(event.callId) || !isSessionReference(event.tool))) return null;
  }
  const seq = ledgerHead(db, scope) + 1;
  if (!Number.isSafeInteger(seq)) throw new Error("Session cursor capacity exceeded.");
  const observedAt = new Date().toISOString();
  db.query("INSERT INTO operator_session_events VALUES (?, ?, ?, ?)").run(scope, seq, observedAt, JSON.stringify(event));
  db.query("INSERT INTO operator_session_head VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET sequence=excluded.sequence").run(scope, seq);
  if (event.kind === "turn.accepted") {
    db.query("INSERT INTO operator_session_turns VALUES (?, ?, 'accepted', ?, ?, ?, ?)")
      .run(scope, event.turnId, isSessionReference(event.commandId) ? event.commandId : null, JSON.stringify(event.selection), seq, observedAt);
  } else if (phase && "turnId" in event) {
    db.query("UPDATE operator_session_turns SET phase = ?, sequence = ?, observed_at = ? WHERE scope = ? AND turn_id = ?")
      .run(phase, seq, observedAt, scope, event.turnId);
  }
  return cursorFor(scope, seq);
}

export function appendSessionEvent(db: Database, scope: string, event: SessionEventInput): string | null {
  return db.transaction(() => appendSessionEventInTransaction(db, scope, event)).immediate();
}

type TurnRow = { turn_id: string; phase: TurnPhase; command_id: string | null; selection_json: string; sequence: number; observed_at: string };

function snapshotFor(scope: string, row: TurnRow): SessionTurnSnapshot {
  const selected: unknown = JSON.parse(row.selection_json);
  const model = selected && typeof selected === "object" && !Array.isArray(selected)
    ? configuredSelection(selected as { provider?: string; model?: string }) : null;
  return { turnId: row.turn_id, status: row.phase, terminal: isTerminal(row.phase), commandId: row.command_id,
    selection: model,
    cursor: cursorFor(scope, row.sequence), observedAt: row.observed_at };
}

export function readSessionTurn(db: Database, scope: string, turnId: string): SessionTurnSnapshot | null {
  if (!isSessionScope(scope) || !isSessionReference(turnId)) return null;
  const row = db.query("SELECT * FROM operator_session_turns WHERE scope = ? AND turn_id = ?").get(scope, turnId) as TurnRow | null;
  return row ? snapshotFor(scope, row) : null;
}

export function readSessionCommandTurn(db: Database, sessionId: string, requestId: string): { scope: string; turn: SessionTurnSnapshot } | null {
  const rows = db.query("SELECT * FROM operator_session_turns WHERE command_id = ? ORDER BY observed_at DESC LIMIT 2")
    .all(sessionCommandLink(sessionId, requestId)) as (TurnRow & { scope: string })[];
  const row = rows.length === 1 ? rows[0] : undefined;
  return row ? { scope: row.scope, turn: snapshotFor(row.scope, row) } : null;
}

export function readProviderSelectionChange(db: Database, scope: string, selectionId?: string): SessionEvent | null {
  if (!isSessionScope(scope) || (selectionId && !isSessionReference(selectionId))) return null;
  const row = db.query(`SELECT sequence, observed_at, event_json FROM operator_session_events
    WHERE scope = ?1 AND json_extract(event_json, '$.kind') = 'provider.selected'
      AND (?2 IS NULL OR json_extract(event_json, '$.selectionId') = ?2)
    ORDER BY sequence DESC LIMIT 1`).get(scope, selectionId ?? null) as { sequence: number; observed_at: string; event_json: string } | null;
  return row ? { ...parseEvent(row.event_json), cursor: cursorFor(scope, row.sequence), observedAt: row.observed_at } : null;
}

export type SessionReplay =
  | { mode: "unavailable"; reason: "invalid_scope" | "invalid_cursor" | "cursor_ahead" | "storage_unavailable" }
  | { mode: "replay"; scope: string; events: SessionEvent[]; nextCursor: string }
  | { mode: "snapshot"; scope: string; reason: "bounded_reconnect_gap"; skippedEvents: number;
      turns: SessionTurnSnapshot[]; lastSelectionChange: SessionEvent | null; nextCursor: string };

export function replaySessionEvents(db: Database, scope: string, after?: string, limit = 48): SessionReplay {
  if (!isSessionScope(scope)) return { mode: "unavailable", reason: "invalid_scope" };
  const seq = parseCursor(scope, after);
  if (seq === null) return { mode: "unavailable", reason: "invalid_cursor" };
  const cap = Number.isSafeInteger(limit) ? Math.min(MAX_SESSION_REPLAY, Math.max(1, limit)) : 48;
  return db.transaction((): SessionReplay => {
    const head = ledgerHead(db, scope);
    if (seq > head) return { mode: "unavailable", reason: "cursor_ahead" };
    const nextCursor = cursorFor(scope, head);
    type EventRow = { sequence: number; observed_at: string; event_json: string };
    const eventFor = (row: EventRow): SessionEvent => ({ ...parseEvent(row.event_json),
      observedAt: row.observed_at, cursor: cursorFor(scope, row.sequence) });
    if (head - seq > cap) {
      const rows = db.query("SELECT * FROM operator_session_turns WHERE scope = ? ORDER BY sequence DESC LIMIT ?")
        .all(scope, SESSION_SNAPSHOT_TURNS) as TurnRow[];
      const lastSelection = db.query(`SELECT sequence, observed_at, event_json FROM operator_session_events
        WHERE scope = ? AND json_extract(event_json, '$.kind') = 'provider.selected' ORDER BY sequence DESC LIMIT 1`).get(scope) as EventRow | null;
      return { mode: "snapshot", scope, reason: "bounded_reconnect_gap", skippedEvents: head - seq,
        turns: rows.map((row) => snapshotFor(scope, row)), lastSelectionChange: lastSelection ? eventFor(lastSelection) : null, nextCursor };
    }
    const rows = db.query("SELECT sequence, observed_at, event_json FROM operator_session_events WHERE scope = ? AND sequence > ? AND sequence <= ? ORDER BY sequence LIMIT ?")
      .all(scope, seq, head, cap) as EventRow[];
    return { mode: "replay", scope, events: rows.map(eventFor), nextCursor };
  })();
}
