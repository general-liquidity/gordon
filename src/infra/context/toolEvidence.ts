import { createHash } from "node:crypto";
import type { GordonContext } from "../agents/types.ts";
import { exchangePortfolioIdentity } from "../safety/portfolioIdentity.ts";
import { getDatabase, getDatabaseGeneration, withTransaction } from "../storage/database.ts";
import { redactString } from "../platform/observability/valueRedaction.ts";

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
function encoded(value: unknown): string {
  const json = JSON.stringify(value);
  if (typeof json !== "string") throw new Error("Cannot encode evidence value.");
  return json;
}
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_NODES = 120_000;
const MAX_INDEX_CELLS = 24_000;
const CHARS_PER_CHUNK = 2048;
const MAX_CELL_BYTES = 24_000;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const validId = /^[A-Za-z0-9._:-]{1,200}$/;
const validHandle = /^ev1_[a-f0-9]{64}$/;
const validScope = /^[a-f0-9]{64}$/;

export const MAX_EVIDENCE_TEXT_CHARS = 8_000;
export const MAX_EVIDENCE_READ_BYTES = 24_000;
export const MAX_EVIDENCE_BATCH_BYTES = 42_000;
export const MAX_EVIDENCE_ROWS = 32;
export const MAX_EVIDENCE_FIELDS = 12;
export const MAX_EVIDENCE_BATCH = 6;

export type EvidenceScope = Readonly<{ scopeId: string }>;
type ScopeInput = Pick<GordonContext, "threadId" | "userId" | "runtime" | "exchange" | "broker" | "credentialProfile">;

/** Never obtains credentials or contacts an adapter. Broker/mixed scope is unavailable. */
export function toolEvidenceScope(context: ScopeInput | null | undefined): EvidenceScope | undefined {
  const thread = context?.threadId;
  const resource = context?.runtime?.resourceId ?? context?.userId;
  if (!context || !thread || !resource || !validId.test(thread) || !validId.test(resource) ||
      context.broker || (context.runtime?.threadId && context.runtime.threadId !== thread)) return undefined;
  const identity = context.exchange ? exchangePortfolioIdentity(context.exchange) : null;
  if (context.exchange && !identity) return undefined;
  return { scopeId: hash(encoded([1, thread, resource, identity ? hash(identity) : null,
    context.credentialProfile ?? "default"])) };
}

const researchNames = new Set([
  "get_market_data", "fetch_historical_data", "get_historical_prices", "get_fundamentals",
  "get_news", "get_filing_text", "compute_indicator", "compute_regime", "backtest",
  "run_backtest", "compare_strategies", "optimize_strategy", "get_research_artifact",
]);
const protectedKey = /(?:receipt|approval|authorize|authorization|risk[_-]?warning|refusal|verification|protective|stop[_-]?loss|take[_-]?profit|plan[_-]?id|routing[_-]?policy|live[_-]?eligible|current[_-]?price|live[_-]?quote|best[_-]?(?:bid|ask))/i;
const sensitiveKey = /^(?:api[_-]?key|api[_-]?secret|secret|access[_-]?token|refresh[_-]?token|auth(?:orization)?|bearer|password|passphrase|private[_-]?key|credential[s]?|cookie|set-cookie|email|address|phone|account[_-]?(?:number|id))$/i;
const badKey = /^(?:__proto__|constructor|prototype)$/;
const warningKeys = /^(?:error|errors|warnings?|blockers?)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function nonempty(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== "" &&
    (!Array.isArray(value) || value.length > 0) && (!isRecord(value) || Object.keys(value).length > 0);
}

/** Unknown/opaque output never authorizes a lossy replacement. */
export function canCaptureToolEvidence(tool: string, value: unknown): boolean {
  if (!researchNames.has(tool) || (!isRecord(value) && !Array.isArray(value))) return false;
  // Price, ticker, and order book responses (even local PIT ones) retain exact
  // fields. Candle history must be explicitly classified by its producer.
  if (tool === "get_market_data" &&
      (!isRecord(value) || value.dataType !== "candles" || value.cacheSource !== "cache")) return false;
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  let scanned = 0;
  while (pending.length) {
    const node = pending.pop();
    if (++scanned > MAX_NODES) return false;
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (isRecord(node)) {
      if (node.success === false || node.ok === false ||
          node.status === "failed" || node.status === "blocked" ||
          typeof node.evidenceId === "string" || node.offloaded === true) return false;
      for (const [key, field] of Object.entries(node)) {
        if ((protectedKey.test(key) || warningKeys.test(key)) && nonempty(field)) return false;
        pending.push(field);
      }
    } else if (Array.isArray(node)) {
      if (node.length > MAX_NODES) return false;
      for (const field of node) pending.push(field);
    }
    if (pending.length > MAX_NODES) return false;
  }
  return true;
}

type Capture = {
  scope: EvidenceScope;
  tool: string;
  callId: string;
  serialized: string;
  encoding: "json" | "text";
  observedAt?: number;
  schemaDigest?: string;
};
type StoredPart = { kind: "text" | "field" | "row"; path: string; ordinal: number; timeMs: number | null;
  charEnd: number | null; body: string };
type EvidenceRow = {
  id: string; scope_id: string; tool: string; call_id: string; digest: string;
  schema_digest: string; schema_basis: "provided" | "observed_redacted_shape"; encoding: "json" | "text";
  observed_at: number; expires_at: number; chars: number; bytes: number;
  index_limited: number; header_digest: string;
};
type IndexRow = { path: string; rows: number; indexed_rows: number; timed_rows: number };
type PartRow = { path: string; ordinal: number; time_ms: number | null;
  char_end: number | null; body: string; digest: string };

export type EvidenceMetadata = ReturnType<typeof publicMetadata>;
export type EvidenceSelection =
  | { kind: "text"; start?: number; chars?: number }
  | { kind: "fields"; paths: string[] }
  | { kind: "rows"; path: string; start?: number; limit?: number }
  | { kind: "time"; path: string; since: number; until: number; start?: number; limit?: number };
export type EvidenceRead = { ok: true; status: "retained" | "stale"; artifact: EvidenceMetadata;
  selection: EvidenceSelection["kind"]; data: unknown; omitted: number; nextStart?: number }
  | { ok: false; code: "invalid_selector" | "scope_required" | "not_found_or_out_of_scope" | "expired" |
      "damaged" | "unavailable" | "not_indexed" | "slice_too_large" };

let generation: number | undefined;
function database() {
  const db = getDatabase();
  if (generation === getDatabaseGeneration()) return db;
  db.run(`
    CREATE TABLE IF NOT EXISTS tool_evidence (
      id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, tool TEXT NOT NULL, call_id TEXT NOT NULL,
      digest TEXT NOT NULL, schema_digest TEXT NOT NULL, schema_basis TEXT NOT NULL,
      encoding TEXT NOT NULL, observed_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      chars INTEGER NOT NULL, bytes INTEGER NOT NULL, index_limited INTEGER NOT NULL, header_digest TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_evidence_scope ON tool_evidence(scope_id, observed_at DESC, id)");
  db.run(`
    CREATE TABLE IF NOT EXISTS tool_evidence_parts (
      evidence_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, ordinal INTEGER NOT NULL,
      time_ms INTEGER, char_end INTEGER, body TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY (evidence_id, kind, path, ordinal)
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_tool_evidence_time ON tool_evidence_parts(evidence_id, kind, path, time_ms, ordinal)");
  db.run(`
    CREATE TABLE IF NOT EXISTS tool_evidence_arrays (
      evidence_id TEXT NOT NULL, path TEXT NOT NULL, rows INTEGER NOT NULL,
      indexed_rows INTEGER NOT NULL, timed_rows INTEGER NOT NULL, PRIMARY KEY (evidence_id, path)
    )
  `);
  generation = getDatabaseGeneration();
  return db;
}

/** URI-free, RFC 6901-style path. Empty string denotes the whole artifact/root array. */
function pointer(parts: readonly string[]): string {
  return parts.map((part) => "/" + part.replaceAll("~", "~0").replaceAll("/", "~1")).join("");
}
function validPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 280 &&
    (value === "" || (value.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(value) &&
      !/~(?![01])/.test(value) && value.split("/").slice(1).length <= 8 &&
      value.split("/").slice(1).every((part) => !badKey.test(part))));
}

function shape(parsed: unknown, depth = 0): unknown {
  if (depth > 4) return "deeper";
  if (Array.isArray(parsed)) return ["array", parsed.length ? shape(parsed[0], depth + 1) : "empty"];
  if (!isRecord(parsed)) return parsed === null ? "null" : typeof parsed;
  return Object.keys(parsed).sort().slice(0, 36).map((key) => [key, shape(parsed[key], depth + 1)]);
}

function redactedPayload(input: Capture): { text: string; parsed?: unknown } {
  if (!validScope.test(input.scope.scopeId) || !validId.test(input.callId) || !validId.test(input.tool) ||
      typeof input.serialized !== "string" || Buffer.byteLength(input.serialized, "utf8") > MAX_SOURCE_BYTES) {
    throw new Error("Unscoped or oversized tool result.");
  }
  if (input.encoding === "text") {
    return { text: redactString(input.serialized) };
  }
  const text = JSON.stringify(JSON.parse(input.serialized) as unknown, (key, value: unknown) => {
    if (badKey.test(key) || redactString(key) !== key) return undefined;
    if (sensitiveKey.test(key)) return "[REDACTED]";
    if (typeof value === "string") return redactString(value);
    return isRecord(value)
      ? Object.fromEntries(Object.keys(value).sort().map((field) => [field, value[field]]))
      : value;
  });
  if (!text || Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES) throw new Error("Evidence exceeds storage bound.");
  return { text, parsed: JSON.parse(text) as unknown };
}

const TIME_FIELDS = ["timestamp", "openTime", "time", "observedAt", "date", "fetchedAt", "asOf"];
function observedRowTime(value: unknown): number | null {
  if (!isRecord(value)) return null;
  for (const name of TIME_FIELDS) {
    const sample = value[name];
    if (typeof sample === "number" && Number.isSafeInteger(sample) &&
      sample >= 100_000_000_000 && sample < 10_000_000_000_000) return sample;
    if (typeof sample === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(sample)) {
      const date = sample.slice(0, 10);
      const midnight = new Date(date + "T00:00:00.000Z");
      if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) continue;
      const time = Date.parse(sample);
      if (Number.isSafeInteger(time)) return time;
    }
  }
  return null;
}

function indexPayload(text: string, parsed: unknown) {
  const parts: StoredPart[] = [];
  const arrays: IndexRow[] = [];
  let limited = false;
  let cells = 0;
  let scanned = 0;
  const add = (kind: "field" | "row", path: string, ordinal: number, timeMs: number | null, value: unknown) => {
    const body = encoded(value);
    if (cells >= MAX_INDEX_CELLS || Buffer.byteLength(body, "utf8") > MAX_CELL_BYTES) {
      limited = true;
      return false;
    }
    cells++;
    parts.push({ kind, path, ordinal, timeMs, charEnd: null, body });
    return true;
  };
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + CHARS_PER_CHUNK, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    parts.push({ kind: "text", path: "", ordinal: start, timeMs: null, charEnd: end, body: text.slice(start, end) });
    start = end;
  }
  function walk(value: unknown, segments: string[]): void {
    if (++scanned > MAX_INDEX_CELLS || segments.length > 8) { limited = true; return; }
    const path = pointer(segments);
    if (!validPath(path)) { limited = true; return; }
    if (Array.isArray(value)) {
      if (arrays.length >= 24) { limited = true; return; }
      const index: IndexRow = { path, rows: value.length, indexed_rows: 0, timed_rows: 0 };
      arrays.push(index);
      for (const [ordinal, row] of value.entries()) {
        if (cells >= MAX_INDEX_CELLS || ordinal >= 12_000) { limited = true; break; }
        const timeMs = observedRowTime(row);
        if (add("row", path, ordinal, timeMs, row)) {
          index.indexed_rows++;
          if (timeMs !== null) index.timed_rows++;
        }
      }
    } else if (isRecord(value)) {
      for (const [key, field] of Object.entries(value)) {
        if (scanned > MAX_INDEX_CELLS) break;
        walk(field, [...segments, key]);
      }
    } else if (value !== undefined) {
      add("field", path, 0, null, value);
    }
  }
  walk(parsed, []);
  return { parts, arrays, limited };
}

function partDigest(id: string, part: StoredPart): string {
  return hash(encoded([id, part.kind, part.path, part.ordinal, part.timeMs, part.charEnd, part.body]));
}
function identify(scopeId: string, tool: string, callId: string, encoding: string, digest: string): string {
  return "ev1_" + hash(encoded([scopeId, tool, callId, encoding, digest]));
}
function headerDigest(row: Omit<EvidenceRow, "header_digest">): string {
  return hash(encoded([row.id, row.scope_id, row.tool, row.call_id, row.digest, row.schema_digest,
    row.schema_basis, row.encoding, row.observed_at, row.expires_at, row.chars, row.bytes, row.index_limited]));
}
function validHeader(row: EvidenceRow): boolean {
  return row.id === identify(row.scope_id, row.tool, row.call_id, row.encoding, row.digest) &&
    row.header_digest === headerDigest(row);
}
function publicMetadata(row: EvidenceRow) {
  return {
    evidenceId: row.id, scopeId: row.scope_id, tool: row.tool, toolCallId: row.call_id,
    digest: row.digest, schemaDigest: row.schema_digest, schemaBasis: row.schema_basis,
    encoding: row.encoding, observationBasis: "locally_captured" as const,
    observedAt: row.observed_at, expiresAt: row.expires_at,
    fidelity: "redacted_retained_copy" as const,
    chars: row.chars, bytes: row.bytes, indexLimited: row.index_limited === 1,
  };
}

export function writeToolEvidence(input: Capture): { metadata: EvidenceMetadata; preview: string } {
  const { text, parsed } = redactedPayload(input);
  const digest = hash(text);
  const id = identify(input.scope.scopeId, input.tool, input.callId, input.encoding, digest);
  const db = database();
  const select = db.query<EvidenceRow, [string]>("SELECT * FROM tool_evidence WHERE id = ?");
  const prior = select.get(id);
  if (prior) {
    if (!validHeader(prior)) throw new Error("Stored evidence header is damaged.");
    return { metadata: publicMetadata(prior), preview: text.slice(0, 1200) };
  }
  const { parts, arrays, limited } = indexPayload(text, parsed);
  const clock = Date.now();
  const observed = typeof input.observedAt === "number" && Number.isSafeInteger(input.observedAt) &&
    input.observedAt <= clock && input.observedAt > 0 ? input.observedAt : clock;
  const schema = input.schemaDigest && /^[a-f0-9]{64}$/.test(input.schemaDigest) ? input.schemaDigest : undefined;
  const header: Omit<EvidenceRow, "header_digest"> = {
    id, scope_id: input.scope.scopeId, tool: input.tool, call_id: input.callId, digest,
    schema_digest: schema ?? hash(encoded(shape(parsed ?? text))),
    schema_basis: schema ? "provided" : "observed_redacted_shape", encoding: input.encoding,
    observed_at: observed, expires_at: observed + TTL_MS, chars: text.length,
    bytes: Buffer.byteLength(text, "utf8"), index_limited: limited ? 1 : 0,
  };
  const row: EvidenceRow = { ...header, header_digest: headerDigest(header) };
  return withTransaction(() => {
    const added = db.run(
      "INSERT OR IGNORE INTO tool_evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.scope_id, row.tool, row.call_id, row.digest, row.schema_digest, row.schema_basis,
        row.encoding, row.observed_at, row.expires_at, row.chars, row.bytes, row.index_limited, row.header_digest],
    ).changes;
    if (!added) {
      const existing = select.get(id);
      if (!existing || !validHeader(existing)) throw new Error("Evidence did not commit with its expected identity.");
      return { metadata: publicMetadata(existing), preview: text.slice(0, 1200) };
    }
    const write = db.prepare("INSERT INTO tool_evidence_parts VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    for (const part of parts) {
      write.run(id, part.kind, part.path, part.ordinal, part.timeMs, part.charEnd, part.body, partDigest(id, part));
    }
    const writeIndex = db.prepare("INSERT INTO tool_evidence_arrays VALUES (?, ?, ?, ?, ?)");
    for (const array of arrays) writeIndex.run(id, array.path, array.rows, array.indexed_rows, array.timed_rows);
    return { metadata: publicMetadata(row), preview: text.slice(0, 1200) };
  });
}

/** History projection must recover a contemporaneous capture, not relabel old bytes. */
export function findToolEvidence(input: Capture): EvidenceMetadata | undefined {
  const { text } = redactedPayload(input);
  const digest = hash(text);
  const id = identify(input.scope.scopeId, input.tool, input.callId, input.encoding, digest);
  const db = database();
  const row = db.query<EvidenceRow, [string, string]>(
    "SELECT * FROM tool_evidence WHERE id = ? AND scope_id = ?",
  ).get(id, input.scope.scopeId);
  if (!row || row.expires_at <= Date.now() || !validHeader(row)) return undefined;
  // A bounded text-chunk check avoids converting a missing recovery record
  // into a history pointer. The reader validates the requested parts again.
  if (row.chars > 0) {
    const first = db.query<PartRow, [string]>(`
      SELECT path, ordinal, time_ms, char_end, body, digest FROM tool_evidence_parts
      WHERE evidence_id = ? AND kind = 'text' AND path = '' AND ordinal = 0
    `).get(id);
    if (!first || !verified(id, "text", first)) return undefined;
  }
  return publicMetadata(row);
}

function validInteger(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function verified(id: string, kind: StoredPart["kind"], row: PartRow): boolean {
  return row.digest === partDigest(id, { kind, path: row.path, ordinal: row.ordinal,
    timeMs: row.time_ms, charEnd: row.char_end, body: row.body });
}

export function readToolEvidence(
  scope: EvidenceScope | undefined, id: string, selector: EvidenceSelection, maxAgeMs?: number,
  maxBytes = MAX_EVIDENCE_READ_BYTES,
): EvidenceRead {
  if (!scope || !validScope.test(scope.scopeId)) return { ok: false, code: "scope_required" };
  if (typeof id !== "string" || !validHandle.test(id)) return { ok: false, code: "not_found_or_out_of_scope" };
  if (!selector || !validInteger(maxBytes, 1, MAX_EVIDENCE_READ_BYTES) ||
      (maxAgeMs !== undefined && !validInteger(maxAgeMs, 1, TTL_MS))) return { ok: false, code: "invalid_selector" };
  try {
    const db = database();
    const row = db.query<EvidenceRow, [string, string]>("SELECT * FROM tool_evidence WHERE id = ? AND scope_id = ?")
      .get(id, scope.scopeId);
    if (!row) return { ok: false, code: "not_found_or_out_of_scope" };
    if (!validHeader(row)) {
      return { ok: false, code: "damaged" };
    }
    const clock = Date.now();
    if (row.expires_at <= clock) return { ok: false, code: "expired" };
    const state = maxAgeMs !== undefined && clock - row.observed_at > maxAgeMs ? "stale" : "retained";
    const result = (data: unknown, omitted: number, nextStart?: number): EvidenceRead => ({
      ok: true, status: state, artifact: publicMetadata(row), selection: selector.kind, data, omitted, nextStart,
    });
    if (selector.kind === "text") {
      const requestedStart = selector.start ?? 0;
      const chars = selector.chars ?? 2048;
      if (!validInteger(requestedStart, 0, MAX_SOURCE_BYTES) || !validInteger(chars, 1, MAX_EVIDENCE_TEXT_CHARS)) {
        return { ok: false, code: "invalid_selector" };
      }
      const start = Math.min(requestedStart, row.chars);
      if (maxBytes < 3) return { ok: false, code: "slice_too_large" };
      // UTF-16 offsets; three UTF-8 bytes per code unit is a safe upper bound.
      const finish = Math.min(row.chars, start + chars, start + Math.floor(maxBytes / 3));
      if (finish <= start) return result({ text: "", start, end: start }, Math.max(0, row.chars - start));
      const selected = db.query<PartRow, [string, number, number, number]>(`
        SELECT path, ordinal, time_ms, char_end, body, digest FROM tool_evidence_parts
        WHERE evidence_id = ? AND kind = 'text' AND path = '' AND ordinal >= ? AND ordinal < ? AND char_end > ?
        ORDER BY ordinal
      `).all(id, Math.max(0, start - CHARS_PER_CHUNK), finish, start);
      let text = "";
      let cursor = start;
      for (const part of selected) {
        if (!verified(id, "text", part) || part.char_end === null || part.ordinal > cursor ||
            part.char_end !== part.ordinal + part.body.length) return { ok: false, code: "damaged" };
        text += part.body.slice(cursor - part.ordinal, Math.min(finish, part.char_end) - part.ordinal);
        cursor = Math.min(finish, part.char_end);
      }
      if (cursor !== finish) return { ok: false, code: "damaged" };
      return result({ text, start, end: finish }, row.chars - finish + start, finish < row.chars ? finish : undefined);
    }
    if (row.encoding !== "json") return { ok: false, code: "not_indexed" };
    if (selector.kind === "fields") {
      if (!Array.isArray(selector.paths) || !validInteger(selector.paths.length, 1, MAX_EVIDENCE_FIELDS) ||
          !selector.paths.every(validPath) || new Set(selector.paths).size !== selector.paths.length) {
        return { ok: false, code: "invalid_selector" };
      }
      const lookup = db.query<PartRow, [string, string]>(`
        SELECT path, ordinal, time_ms, char_end, body, digest FROM tool_evidence_parts
        WHERE evidence_id = ? AND kind = 'field' AND path = ? AND ordinal = 0
      `);
      let remaining = maxBytes;
      let omitted = 0;
      const fields: Record<string, unknown>[] = [];
      for (const path of selector.paths) {
        const field = lookup.get(id, path);
        if (!field) { omitted++; fields.push({ path, available: false, reason: "not_indexed" }); continue; }
        if (!verified(id, "field", field)) return { ok: false, code: "damaged" };
        const size = Buffer.byteLength(field.body, "utf8") + Buffer.byteLength(path, "utf8") + 32;
        if (size > remaining) { omitted++; fields.push({ path, available: false, reason: "limit" }); continue; }
        remaining -= size;
        fields.push({ path, available: true, value: JSON.parse(field.body) as unknown });
      }
      return result(fields, omitted);
    }
    if (selector.kind !== "rows" && selector.kind !== "time") return { ok: false, code: "invalid_selector" };
    const start = selector.start ?? 0;
    const limit = selector.limit ?? 12;
    if (!validPath(selector.path) || !validInteger(start, 0, 12_000) || !validInteger(limit, 1, MAX_EVIDENCE_ROWS) ||
      (selector.kind === "time" && (!validInteger(selector.since, 0, 9_999_999_999_999) ||
        !validInteger(selector.until, selector.since, 9_999_999_999_999)))) return { ok: false, code: "invalid_selector" };
    const index = db.query<IndexRow, [string, string]>("SELECT * FROM tool_evidence_arrays WHERE evidence_id = ? AND path = ?")
      .get(id, selector.path);
    if (!index || (selector.kind === "time" && index.timed_rows === 0)) return { ok: false, code: "not_indexed" };
    const select = "SELECT path, ordinal, time_ms, char_end, body, digest FROM tool_evidence_parts";
    let total = Math.min(12_000, index.rows);
    let selected: PartRow[];
    if (selector.kind === "time") {
      const predicate = " WHERE evidence_id = ? AND kind = 'row' AND path = ? AND time_ms >= ? AND time_ms <= ?";
      const values = [id, selector.path, selector.since, selector.until] as [string, string, number, number];
      total = db.query<{ count: number }, [string, string, number, number]>(
        "SELECT count(*) AS count FROM tool_evidence_parts" + predicate,
      ).get(...values)?.count ?? 0;
      selected = db.query<PartRow, [string, string, number, number, number, number]>(
        select + predicate + " ORDER BY time_ms, ordinal LIMIT ? OFFSET ?",
      ).all(...values, limit, start);
    } else {
      selected = db.query<PartRow, [string, string, number, number]>(
        select + " WHERE evidence_id = ? AND kind = 'row' AND path = ? AND ordinal >= ? AND ordinal < ? ORDER BY ordinal",
      ).all(id, selector.path, start, start + limit);
    }
    const output: Record<string, unknown>[] = [];
    let advanced = selector.kind === "rows" ? Math.min(start + limit, total) : start;
    let remaining = maxBytes;
    for (const part of selected) {
      if (!verified(id, "row", part)) return { ok: false, code: "damaged" };
      const size = Buffer.byteLength(part.body, "utf8") + 56;
      if (size > remaining) {
        if (!output.length) return { ok: false, code: "slice_too_large" };
        if (selector.kind === "rows") advanced = part.ordinal;
        break;
      }
      remaining -= size;
      if (selector.kind === "time") advanced++;
      output.push({ row: part.ordinal, time: part.time_ms, value: JSON.parse(part.body) as unknown });
    }
    const missingIndex = index.rows - (selector.kind === "time" ? index.timed_rows : index.indexed_rows);
    const omitted = Math.max(0, (selector.kind === "time" ? total + missingIndex : index.rows) - output.length);
    return result({ path: selector.path, rows: output, indexed: index.indexed_rows, unindexed: missingIndex },
      omitted, advanced < total ? advanced : undefined);
  } catch {
    return { ok: false, code: "unavailable" };
  }
}

export function listToolEvidence(scope: EvidenceScope, limit = 12): EvidenceMetadata[] {
  if (!validScope.test(scope.scopeId) || !validInteger(limit, 1, 50)) throw new Error("Invalid evidence scope or limit.");
  return database().query<EvidenceRow, [string, number]>(
    "SELECT * FROM tool_evidence WHERE scope_id = ? ORDER BY observed_at DESC, id LIMIT ?",
  ).all(scope.scopeId, limit).filter(validHeader).map(publicMetadata);
}

export type EvidenceReadRequest = { evidenceId: string; select: EvidenceSelection; maxAgeMs?: number };

/** Bounded independent selections. Refusals are retained in input order. */
export function readToolEvidenceBatch(scope: EvidenceScope | undefined, requests: readonly EvidenceReadRequest[]) {
  if (!scope || !validScope.test(scope.scopeId)) return { ok: false as const, code: "scope_required" };
  if (!Array.isArray(requests) || !validInteger(requests.length, 1, MAX_EVIDENCE_BATCH)) {
    return { ok: false as const, code: "invalid_batch_size" };
  }
  // Reserve envelope/refusal overhead so omitted items cannot overflow the batch.
  let spent = 0;
  const budget = MAX_EVIDENCE_BATCH_BYTES - 1024;
  const items = requests.map((request: EvidenceReadRequest, index: number) => {
    if (spent >= budget || !request || typeof request !== "object") {
      return { index, result: { ok: false as const, code: "batch_budget_or_invalid_request" } };
    }
    const remaining = budget - spent;
    const result = readToolEvidence(scope, request.evidenceId, request.select, request.maxAgeMs,
      Math.min(MAX_EVIDENCE_READ_BYTES, remaining));
    const bytes = Buffer.byteLength(encoded({ index, result }), "utf8") + 1;
    if (bytes > remaining) {
      return { index, result: { ok: false as const, code: "batch_result_budget_exhausted" } };
    }
    spent += bytes;
    return { index, result };
  });
  return { ok: true as const, items, resultBytes: spent };
}
