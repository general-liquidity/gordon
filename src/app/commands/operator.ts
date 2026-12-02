/** Local operator entry point. Not registered as an agent tool or gateway action. */
import { join } from "node:path";
import { z } from "zod";
import type { OperatorGroup } from "../../cli.ts";
import { GORDON_DIR } from "../../infra/storage/paths.ts";
import { checkedId, isSha256, options, readOperatorJson, refuse } from "./operator-io.ts";

const datasetHelp = ["import --file FILE [--sha256 HEX]", "inspect --snapshot ID"];

async function helpFor(group: OperatorGroup): Promise<readonly string[]> {
  if (group === "dataset") return datasetHelp.map((line) => `gordon dataset ${line}`);
  if (group === "research") {
    const { researchHelp } = await import("./operator-research.ts");
    return researchHelp.map((line) => `gordon research ${line}`);
  }
  if (group === "profile" || group === "usage") {
    const { profileHelp, usageHelp } = await import("./operator-usage.ts");
    return group === "profile" ? profileHelp : usageHelp;
  }
  if (group === "evidence") return (await import("./operator-evidence.ts")).evidenceHelp;
  if (group === "workflow") return (await import("./operator-workflow.ts")).workflowHelp;
  if (group === "session") return (await import("./operator-session.ts")).sessionHelp;
  return (await import("./operator-eval.ts")).operatorEvalHelp.eval;
}

function calendarPin() {
  const schema = z.object({
    systematic: z.object({ stockSessionCalendar: z.object({ path: z.string(), sha256: z.string() }).optional() }).optional(),
  });
  try {
    // Nothing from a workspace override or from the data file can confer this trust.
    return schema.parse(readOperatorJson(join(GORDON_DIR, "config.json"), 1024 * 1024).value)
      .systematic?.stockSessionCalendar;
  } catch {
    return undefined;
  }
}

async function runDataset(action: string, args: readonly string[]) {
  if (action === "import") {
    const input = options(args, ["file"], ["sha256"]);
    const expected = input.get("sha256");
    if (expected !== undefined && !isSha256(expected)) refuse("invalid_sha256", "Use a lowercase SHA-256 digest.");
    const { value, sha256 } = readOperatorJson(input.need("file"), 64 * 1024 * 1024);
    if (expected !== undefined && expected !== sha256) {
      refuse("input_digest_mismatch", "The source file does not match the given SHA-256 digest.");
    }
    const { datasetImportSchema, importOperatorDataset } = await import("../../infra/domain/systematic/operator-dataset.ts");
    const dataset = datasetImportSchema.parse(value);
    return importOperatorDataset(dataset, sha256, dataset.market === "stocks" ? calendarPin() : undefined);
  }
  if (action === "inspect") {
    const id = checkedId(options(args, ["snapshot"]).need("snapshot"));
    const { inspectOperatorDataset } = await import("../../infra/domain/systematic/operator-dataset.ts");
    const result = inspectOperatorDataset(id);
    if (!result) refuse("dataset_not_found", "The snapshot was not found. Use an exact recorded snapshot id.", 20);
    return result;
  }
  refuse("unknown_action", "Expected dataset import or inspect. See gordon dataset --help.");
}

function print(stream: NodeJS.WriteStream, value: string): Promise<void> {
  return new Promise((resolve) => stream.write(value + "\n", () => resolve()));
}

function plain(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

function humanLines(value: unknown, indent = ""): string[] {
  if (!value || typeof value !== "object") return [indent + humanValue(value)];
  if (Array.isArray(value)) {
    if (!value.length) return [indent + "None recorded"];
    return value.flatMap((item) => item && typeof item === "object"
      ? [indent + "-", ...humanLines(item, indent + "  ")]
      : [indent + "- " + humanValue(item)]);
  }
  return Object.entries(value).flatMap(([key, item]) => {
    const label = plain(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " "));
    return item && typeof item === "object"
      ? [indent + label, ...humanLines(item, indent + "  ")]
      : [indent + label + "  " + humanValue(item)];
  });
}

function humanValue(value: unknown): string {
  if (value == null) return "unavailable";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return plain(String(value));
}

export async function runOperatorCommand(group: OperatorGroup, argv: readonly string[]): Promise<number> {
  const [action, ...args] = argv;
  const command = [group, action && /^[a-z][a-z-]{0,40}$/.test(action) ? action : null].filter(Boolean).join(" ");
  const human = args.includes("--human");
  try {
    if (!action || action === "help" || action === "--help" || action === "-h" ||
        (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
      await print(process.stdout, (await helpFor(group)).join("\n") + "\n\nJSON by default. Use --human for terminal output.");
      return 0;
    }
    const outputFlags = args.filter((arg) => arg === "--human" || arg === "--json");
    if (outputFlags.length > 1) refuse("invalid_output_mode", "Use either --human or --json at most once.");
    const input = args.filter((arg) => arg !== "--human" && arg !== "--json");
    const data = group === "dataset" ? await runDataset(action, input)
      : group === "research" ? await (await import("./operator-research.ts")).runOperatorResearch(action, input)
      : group === "usage" ? await (await import("./operator-usage.ts")).runOperatorUsage(action, input)
      : group === "profile" ? await (await import("./operator-usage.ts")).runOperatorProfile(action, input)
      : group === "evidence" ? await (await import("./operator-evidence.ts")).runOperatorEvidence(action, input)
      : group === "workflow" ? await (await import("./operator-workflow.ts")).runOperatorWorkflow(action, input)
      : group === "session" ? await (await import("./operator-session.ts")).runOperatorSession(action, input)
      : await (await import("./operator-eval.ts")).runOperatorEval("eval", action, input);
    await print(process.stdout, human ? ["Gordon " + command, ...humanLines(data)].join("\n")
      : JSON.stringify({ formatVersion: 1, command, status: "ok", data }));
    return 0;
  } catch (error) {
    const failure = error instanceof Error ? error as Error & { code?: string; exitCode?: number } : null;
    const inputProblem = error instanceof z.ZodError ? error.issues[0] : undefined;
    const typed = failure && typeof failure.code === "string" && typeof failure.exitCode === "number" ? failure : null;
    const code = inputProblem ? "invalid_input" : typed?.code ?? "operator_command_failed";
    const message = inputProblem
      ? `Invalid input at ${inputProblem.path.map(String).join(".") || "the document root"}. ${inputProblem.message}`
      : typed?.message ?? "The local command could not complete. Check the stored evidence and try again.";
    await print(process.stderr, human ? `${code}: ${plain(message)}`
      : JSON.stringify({ formatVersion: 1, command, status: "error", error: { code, message } }));
    return inputProblem ? 2 : typed?.exitCode ?? 1;
  }
}
