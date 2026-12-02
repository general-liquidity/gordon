import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { GORDON_DIR } from "../../infra/storage/paths.ts";
import {
  configuredSelection, initSessionEventLedger, isSessionScope, makeSessionScope, readProviderSelectionChange,
  readSessionCommandTurn, readSessionTurn, replaySessionEvents,
} from "../../runtime/session/SessionEvents.ts";
import {
  continuationChallenge, initParkedResearch, inspectParkedResearch, parkResearch, parkedWorkflowSchema,
  recordResearchContinuation, scopedAnswerSchema, type ParkedResearch, type ParkedResearchEvidence,
} from "../../runtime/session/ParkedResearch.ts";
import { checkedId, isSha256, options, readOperatorJson, refuse } from "./operator-io.ts";

export const sessionHelp: readonly string[] = [
  "gordon session scope --thread ID --resource ID --account SHA256|offline",
  "gordon session events --scope ID [--after CURSOR] [--limit N]",
  "gordon session status --scope ID --turn ID",
  "gordon session command-status --session ID --queue-id N --request ID",
  "gordon session transition --scope ID [--selection ID]",
  "gordon session park --thread ID --resource ID --workflow NAME --work ID --wait data|human --requires SHA256|QUESTION_ID [--selection ID]",
  "gordon session inspect --scope ID --park ID",
  "gordon session resume --scope ID --park ID --operator ID (--snapshot ID|--answer FILE) [--provider ID --model ID]",
];

const ledgerPath = join(GORDON_DIR, "runtime", "runtime-state.sqlite");
const gatewayPath = join(GORDON_DIR, "gordon.db");

function exactScope(value: string): string {
  if (!isSessionScope(value)) refuse("invalid_scope", "Use the exact session scope ID.");
  return value;
}

function readLocal<T>(path: string, operation: (db: Database) => T): T {
  if (!existsSync(path)) refuse("session_evidence_unavailable", "No local session evidence store is present.", 20);
  const db = new Database(path, { readonly: true });
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

function writeLedger<T>(operation: (db: Database) => T): T {
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const db = new Database(ledgerPath);
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    initSessionEventLedger(db);
    initParkedResearch(db);
    return operation(db);
  } finally {
    db.close();
  }
}

function integer(value: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) {
    refuse("invalid_integer", `Use a positive integer no greater than ${max}.`);
  }
  return Number(value);
}

function inspectRecord(scope: string, id: string) {
  const result = readLocal(ledgerPath, (db) => inspectParkedResearch(db, scope, id));
  if (!result) refuse("park_not_found", "No parked research matches that scope and ID.", 20);
  return result;
}

async function terminalConfirmation(confirmation: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) refuse("operator_terminal_required", "Resume requires interactive operator confirmation.");
  const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const closed = new Promise<string>((resolve) => input.once("close", () => resolve("")));
    const answer = await Promise.race([closed, input.question(
      `Record a fresh, read-only research continuation. No order, request retry, or model invocation will run.\nType ${confirmation} to confirm: `,
    )]);
    if (answer.trim() !== confirmation) refuse("confirmation_mismatch", "The exact receipt digest was not confirmed. No continuation was written.");
  } finally {
    input.close();
  }
}

async function readPrerequisite(park: ParkedResearch, snapshot?: string, answer?: string): Promise<ParkedResearchEvidence> {
  if (park.blocker.kind === "human") {
    if (!answer || snapshot) refuse("human_answer_required", "Supply only the scoped local answer receipt file with --answer.");
    const { value, sha256 } = readOperatorJson(answer, 64 * 1024);
    const input = scopedAnswerSchema.parse(value);
    if (input.scope !== park.scope || input.parkId !== park.id || input.questionId !== park.blocker.questionId) {
      refuse("answer_scope_mismatch", "The answer belongs to a different scope, park, or question.");
    }
    return { kind: "human", questionId: input.questionId, receiptDigest: sha256 };
  }
  if (!snapshot || answer) refuse("dataset_required", "Supply only a pinned local snapshot ID with --snapshot.");
  const snapshotId = checkedId(snapshot);
  const { getDatasetSnapshot } = await import("../../infra/domain/systematic/store.ts");
  const { backtestCandleDigest } = await import("../../infra/data/backtestReplay.ts");
  const data = getDatasetSnapshot(snapshotId);
  if (!data || !Array.isArray(data.candles) || data.candles.length === 0 || data.candleCount !== data.candles.length ||
      data.metadata.candleDigest !== park.blocker.candleDigest || backtestCandleDigest(data.candles) !== park.blocker.candleDigest) {
    refuse("dataset_commitment_mismatch", "The local snapshot does not match the parked candle commitment.", 30);
  }
  return { kind: "data", snapshotId, candleDigest: park.blocker.candleDigest };
}

export async function runOperatorSession(action: string, args: readonly string[]): Promise<unknown> {
  if (action === "scope") {
    const input = options(args, ["thread", "resource", "account"]);
    const account = input.need("account");
    if (account !== "offline" && !isSha256(account)) refuse("invalid_account_scope", "Use an exact SHA-256 account reference or offline.");
    return { scope: makeSessionScope(checkedId(input.need("thread")), checkedId(input.need("resource")), account),
      purpose: account === "offline" ? "offline_research" : "account_observations" };
  }
  if (action === "events") {
    const input = options(args, ["scope"], ["after", "limit"]);
    const after = input.get("after");
    const cap = input.get("limit");
    return readLocal(ledgerPath, (db) => replaySessionEvents(db, exactScope(input.need("scope")), after, cap ? integer(cap, 128) : undefined));
  }
  if (action === "status") {
    const input = options(args, ["scope", "turn"]);
    const found = readLocal(ledgerPath, (db) => readSessionTurn(db, exactScope(input.need("scope")), checkedId(input.need("turn"))));
    if (!found) refuse("turn_not_found", "No retained turn matches that scope and ID.", 20);
    return { ...found, meaning: "local runtime outcome, not proof of venue execution" };
  }
  if (action === "command-status") {
    const input = options(args, ["session", "queue-id", "request"]);
    const sessionId = checkedId(input.need("session"));
    const requestId = checkedId(input.need("request"));
    const { readQueueCommandStatus } = await import("../../gateway/store/command-queue-store.ts");
    const found = readLocal(gatewayPath, (db) => readQueueCommandStatus(db, sessionId, integer(input.need("queue-id")), requestId));
    if (!found) refuse("command_not_found", "No command matches that exact session, queue and request identity.", 20);
    let turn: ReturnType<typeof readSessionCommandTurn> = null;
    if (existsSync(ledgerPath)) {
      // Older runtimes or unbound accounts may have no correlated turn.
      try { turn = readLocal(ledgerPath, (db) => readSessionCommandTurn(db, sessionId, requestId)); } catch { /* unavailable */ }
    }
    return { ...found, turn };
  }
  if (action === "transition") {
    const input = options(args, ["scope"], ["selection"]);
    const scope = exactScope(input.need("scope"));
    const selection = input.get("selection");
    const event = readLocal(ledgerPath, (db) => readProviderSelectionChange(db, scope, selection && checkedId(selection)));
    const observed = event?.kind === "provider.selected" ? event : null;
    return { status: observed ? "configured_selection_recorded" : "unavailable", selection: observed,
      effectiveServingIdentity: "unavailable", nativeContinuation: "unavailable",
      regularNextRequest: observed ? "new_invocation_on_existing_logical_thread" : "unknown",
      contextOnlyHandoff: "available_as_separate_offline_research_receipt", priorContentExported: false };
  }
  if (action === "park") {
    const input = options(args, ["thread", "resource", "workflow", "work", "wait", "requires"], ["selection"]);
    const scope = makeSessionScope(checkedId(input.need("thread")), checkedId(input.need("resource")), "offline");
    const wait = input.need("wait");
    const requires = input.need("requires");
    if (wait !== "human" && (wait !== "data" || !isSha256(requires))) refuse("invalid_blocker", "Use data with an exact candle digest or human with an exact question ID.");
    const blocker: ParkedResearch["blocker"] = wait === "data" ? { kind: "data", candleDigest: requires } : { kind: "human", questionId: checkedId(requires) };
    const workflow = parkedWorkflowSchema.parse(input.need("workflow"));
    const workId = checkedId(input.need("work"));
    const selection = input.get("selection");
    return writeLedger((db) => {
      const observed = selection ? readProviderSelectionChange(db, scope, checkedId(selection)) : null;
      if (selection && observed?.kind !== "provider.selected") refuse("selection_not_found", "No selection receipt matches this exact offline scope.", 20);
      return parkResearch(db, { scope, workflow, workId, blocker, previousSelection: observed?.kind === "provider.selected" ? observed.next : null });
    });
  }
  if (action === "inspect") {
    const input = options(args, ["scope", "park"]);
    return inspectRecord(exactScope(input.need("scope")), checkedId(input.need("park")));
  }
  if (action === "resume") {
    const input = options(args, ["scope", "park", "operator"], ["snapshot", "answer", "provider", "model"]);
    const scope = exactScope(input.need("scope"));
    const parkId = checkedId(input.need("park"));
    const operator = checkedId(input.need("operator"));
    const { parked, continuation } = inspectRecord(scope, parkId);
    if (continuation) refuse("already_continued", "This park already has its one-shot continuation receipt. Use inspect.", 20);
    const provider = input.get("provider");
    const model = input.get("model");
    const requestedSelection = provider && model ? configuredSelection({ provider, model }) : null;
    if ((provider || model) && !requestedSelection?.model) refuse("unknown_serving_selection", "Specify both a valid provider ID and model ID, or omit both.");
    const evidence = await readPrerequisite(parked, input.get("snapshot"), input.get("answer"));
    const confirmationDigest = continuationChallenge(parked, evidence, operator, requestedSelection);
    await terminalConfirmation(confirmationDigest);
    const current = await readPrerequisite(parked, input.get("snapshot"), input.get("answer"));
    if (confirmationDigest !== continuationChallenge(parked, current, operator, requestedSelection)) {
      refuse("prerequisite_changed", "The prerequisite changed during confirmation. Reinspect before continuing.", 30);
    }
    const result = writeLedger((db) => recordResearchContinuation(db, { scope, parkId, commitment: parked.commitment,
      evidence: current, operator, requestedSelection, confirmationDigest }));
    if (!result) refuse("continuation_conflict", "The parked work changed or another continuation was already recorded.", 20);
    const nextReadOnlyCommand = parked.workflow === "dataset-review"
      ? ["gordon", "dataset", "inspect", "--snapshot", parked.workId]
      : parked.workflow === "frozen-study-review" ? ["gordon", "research", "status", "--study", parked.workId]
      : parked.workflow === "backtest-report" ? ["gordon", "research", "report", "--run", parked.workId] : null;
    return { ...result, workflow: parked.workflow, workId: parked.workId, nextReadOnlyCommand };
  }
  refuse("unknown_action", "Use gordon session --help for the local event, parking, and transition commands.");
}
