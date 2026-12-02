import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runOperatorEvidence } from "../../../../app/commands/operator-evidence.ts";
import { getDatabase, setDatabasePathForTesting } from "../../../storage/database.ts";
import { readToolEvidenceBatch, writeToolEvidence } from "../../../context/toolEvidence.ts";
import { readOffloadedResult, readOffloadedResultTool } from "./offloadedResult.ts";

const scope = { scopeId: "a".repeat(64) };
const other = { scopeId: "b".repeat(64) };
const observed = 1_767_225_600_000;
let scratch = "";
let database = "";

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "gordon-evidence-"));
  database = join(scratch, "fixture.db");
  setDatabasePathForTesting(database);
});
afterEach(() => {
  setDatabasePathForTesting(null);
  for (const path of [database, database + "-wal", database + "-shm", join(scratch, "batch.json")]) {
    try { rmSync(path, { force: true }); } catch { /* Windows SQLite handle may outlive this fixture. */ }
  }
  try { rmdirSync(scratch); } catch { /* Only fixture files may remain. */ }
});

function artifact() {
  return writeToolEvidence({ tool: "compute_indicator", callId: "call-fixture", scope, encoding: "json",
    serialized: JSON.stringify({
      token: "sk-ant-api01-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
      summary: "x".repeat(10_000) + "🙂" + " close ",
      rows: [{ timestamp: observed, close: 1.23456789012345 },
        { timestamp: observed + 1000, close: 2 }, { timestamp: observed + 3000, close: 3 }],
    }) });
}

test("scope and opaque handles are required, not either former filesystem root", () => {
  const { metadata } = artifact();
  const input = { evidenceId: metadata.evidenceId };
  expect(readOffloadedResult(input)).toMatchObject({ ok: false, code: "scope_required" });
  expect(readOffloadedResult(input, other)).toMatchObject({ ok: false, code: "not_found_or_out_of_scope" });
  expect(readOffloadedResult({ path: "old-offload" }, scope))
    .toMatchObject({ ok: false, code: "legacy_path_unavailable" });
  expect(readOffloadedResultTool.id).toBe("read_offloaded_result");
});

test("bounded text, field, row and time selection each recover only the requested indexed data", () => {
  const { metadata, preview } = artifact();
  expect(preview).not.toContain("sk-ant");
  const evidenceId = metadata.evidenceId;
  expect(readOffloadedResult({ evidenceId, select: { kind: "text", start: 4090, chars: 16 } }, scope))
    .toMatchObject({ ok: true, data: { start: 4090, end: 4106, text: "x".repeat(16) }, nextStart: 4106 });
  expect(readOffloadedResult({ evidenceId, select: { kind: "fields", paths: ["/token", "/missing"] } }, scope))
    .toMatchObject({ ok: true, artifact: { fidelity: "redacted_retained_copy" },
      data: [{ path: "/token", value: "[REDACTED]" }, { path: "/missing", available: false }], omitted: 1 });
  expect(readOffloadedResult({ evidenceId, select: { kind: "rows", path: "/rows", limit: 1 } }, scope))
    .toMatchObject({ ok: true, data: { rows: [{ row: 0, value: { close: 1.23456789012345 } }] },
      omitted: 2, nextStart: 1 });
  expect(readOffloadedResult({
    evidenceId, select: { kind: "time", path: "/rows", since: observed + 1000, until: observed + 3000 },
  }, scope)).toMatchObject({ ok: true, data: { rows: [{ row: 1 }, { row: 2 }] } });
  expect(readOffloadedResult({ evidenceId, select: { kind: "rows", path: "/rows", limit: 100 } }, scope))
    .toMatchObject({ ok: false, code: "invalid_selector" });
});

test("expired, stale and damaged evidence are distinguishable", () => {
  const old = writeToolEvidence({
    tool: "compute_indicator", callId: "old", scope, encoding: "json", serialized: "{}",
    observedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
  });
  expect(readOffloadedResult({ evidenceId: old.metadata.evidenceId }, scope))
    .toMatchObject({ ok: false, code: "expired" });
  const stale = writeToolEvidence({
    tool: "compute_indicator", callId: "stale", scope, encoding: "json", serialized: "{}",
    observedAt: Date.now() - 3000,
  });
  expect(readOffloadedResult({ evidenceId: stale.metadata.evidenceId, maxAgeMs: 100 }, scope))
    .toMatchObject({ ok: true, status: "stale" });
  const { metadata } = artifact();
  getDatabase().run("UPDATE tool_evidence_parts SET body = 'changed' WHERE evidence_id = ? AND kind = 'text' AND ordinal = 0",
    [metadata.evidenceId]);
  expect(readOffloadedResult({ evidenceId: metadata.evidenceId }, scope))
    .toMatchObject({ ok: false, code: "damaged" });
});

test("batch and terminal are bounded, preserve individual refusals, and never invoke a live tool", async () => {
  const { metadata } = artifact();
  const requests = [
    { evidenceId: metadata.evidenceId, select: { kind: "fields" as const, paths: ["/token"] } },
    { evidenceId: "ev1_" + "f".repeat(64), select: { kind: "text" as const } },
  ];
  expect(readToolEvidenceBatch(scope, requests)).toMatchObject({ ok: true, items: [
    { index: 0, result: { ok: true } }, { index: 1, result: { code: "not_found_or_out_of_scope" } },
  ] });
  expect(readToolEvidenceBatch(scope, Array.from({ length: 7 }, () => requests[0]!)))
    .toMatchObject({ ok: false, code: "invalid_batch_size" });
  const file = join(scratch, "batch.json");
  writeFileSync(file, JSON.stringify({ requests }), { flag: "wx" });
  expect(await runOperatorEvidence("batch", ["--scope", scope.scopeId, "--file", file]))
    .toMatchObject({ ok: true, manifestDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(await runOperatorEvidence("show", ["--scope", scope.scopeId, "--id", metadata.evidenceId]))
    .toMatchObject({ ok: true, artifact: { evidenceId: metadata.evidenceId } });
});
