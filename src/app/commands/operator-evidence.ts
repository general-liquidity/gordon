import { isSha256, options, readOperatorJson, refuse } from "./operator-io.ts";
import { listToolEvidence, readToolEvidence, readToolEvidenceBatch } from "../../infra/context/toolEvidence.ts";
import {
  evidenceBatchSchema, evidenceIdentifierSchema, evidenceMaxAgeSchema, evidenceSelectionSchema,
} from "../../infra/context/toolEvidenceSchemas.ts";

export const evidenceHelp: readonly string[] = [
  "gordon evidence list --scope SHA256 [--limit N]",
  "gordon evidence show --scope SHA256 --id EVIDENCE_ID [--select JSON] [--max-age-ms N]",
  "gordon evidence batch --scope SHA256 --file FILE",
];

function scopeFrom(value: string) {
  if (!isSha256(value)) refuse("invalid_scope", "Use the exact lowercase scope digest from a Gordon evidence pointer.");
  return { scopeId: value };
}

function parseInteger(text: string | undefined, min: number, max: number): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    refuse("invalid_integer", "The requested numeric option is outside its permitted range.");
  }
  return value;
}

export async function runOperatorEvidence(action: string, args: readonly string[]): Promise<unknown> {
  if (action === "list") {
    const input = options(args, ["scope"], ["limit"]);
    return listToolEvidence(scopeFrom(input.need("scope")), parseInteger(input.get("limit"), 1, 50));
  }
  if (action === "show") {
    const input = options(args, ["scope", "id"], ["select", "max-age-ms"]);
    const scope = scopeFrom(input.need("scope"));
    const id = evidenceIdentifierSchema.parse(input.need("id"));
    const selector = input.get("select");
    let decoded: unknown = { kind: "text" };
    if (selector !== undefined) {
      if (Buffer.byteLength(selector, "utf8") > 4096) refuse("selector_too_large", "Use a bounded JSON selector.");
      try { decoded = JSON.parse(selector) as unknown; }
      catch { refuse("invalid_selector", "Pass a well-formed JSON selector."); }
    }
    const maxAge = evidenceMaxAgeSchema.parse(parseInteger(input.get("max-age-ms"), 1, 7 * 24 * 60 * 60 * 1000));
    const result = readToolEvidence(scope, id, evidenceSelectionSchema.parse(decoded), maxAge);
    if (!result.ok) refuse(result.code, "The selected evidence could not be returned.",
      result.code === "damaged" || result.code === "unavailable" ? 30 :
      result.code === "expired" || result.code === "not_found_or_out_of_scope" ? 20 : 2);
    return result;
  }
  if (action === "batch") {
    const input = options(args, ["scope", "file"]);
    const scope = scopeFrom(input.need("scope"));
    const { value, sha256 } = readOperatorJson(input.need("file"), 24_000);
    const { requests } = evidenceBatchSchema.parse(value);
    return { manifestDigest: sha256, ...readToolEvidenceBatch(scope, requests) };
  }
  refuse("unknown_action", "Expected evidence list, show, or batch. See gordon evidence --help.");
}
