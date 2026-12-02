import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getDatabase, setDatabasePathForTesting } from "../storage/database.ts";
import { readToolEvidence } from "./toolEvidence.ts";
import { persistLargeResult, trySpillToolResult } from "./toolResultStorage.ts";

const scope = { scopeId: "1".repeat(64) };
let dir = "";
let database = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gordon-evidence-redaction-"));
  database = join(dir, "gordon.db");
  setDatabasePathForTesting(database);
});
afterEach(() => {
  setDatabasePathForTesting(null);
  for (const path of [database, database + "-wal", database + "-shm"]) {
    try { rmSync(path, { force: true }); } catch { /* Windows fixture handle. */ }
  }
  try { rmdirSync(dir); } catch { /* Only fixture files may remain. */ }
});

test("redacts key and value matches before touching the preview or stored indexes", () => {
  const token = "sk-ant-api01-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const payload = JSON.stringify({ text: "prefix " + token, password: "tiny_password", precision: 1.23456789012345 });
  const saved = persistLargeResult("compute_indicator", "call-redacted", payload, scope);
  expect(saved.preview).not.toContain(token);
  expect(saved.preview).not.toContain("tiny_password");
  const rows = getDatabase().query<{ body: string }, [string]>(
    "SELECT body FROM tool_evidence_parts WHERE evidence_id = ?",
  ).all(saved.metadata.evidenceId);
  expect(JSON.stringify(rows)).not.toContain(token);
  expect(JSON.stringify(rows)).not.toContain("tiny_password");
  expect(readToolEvidence(scope, saved.metadata.evidenceId, { kind: "fields", paths: ["/precision"] }))
    .toMatchObject({ ok: true, data: [{ value: 1.23456789012345 }] });
});

test("failed secondary write and protected receipts never replace an original", () => {
  const good = { scope, toolName: "compute_indicator", toolCallId: "fixture",
    content: JSON.stringify({ value: "x".repeat(3000) }) };
  // Initialize schema, then cause a real SQLite write failure rather than a synthetic success-shaped receipt.
  persistLargeResult(good.toolName, "init-fixture", good.content, scope);
  getDatabase().run("DROP TABLE tool_evidence_parts");
  expect(trySpillToolResult(good)).toEqual({ entry: good, spilled: false });
  const guarded = { ...good, content: JSON.stringify({ receipt: { stopLoss: 0.000123456 } }) };
  expect(trySpillToolResult(guarded)).toEqual({ entry: guarded, spilled: false });
});
