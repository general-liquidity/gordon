/**
 * Capture a complete paper-mode eval cohort outside release CI.
 * --dry-run is a plan only and cannot create scored evidence.
 * --capture makes provider calls. No live venue adapters are installed.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateScenarios } from "../../../src/infra/domain/evals/harness/generator/index.ts";
import {
  captureCohort,
  capturePlan,
  describeCapture,
  IncompleteCohortError,
  parseCapturedCohort,
} from "../../../src/infra/domain/evals/harness/live/cohort.ts";
import { comparisonFromFile } from "../../../src/infra/domain/evals/harness/live/comparison.ts";
import { evidenceDigest } from "../../../src/infra/domain/evals/harness/live/evidence.ts";
import { withEvalSandbox } from "../../../src/infra/domain/evals/harness/live/sandbox.ts";
import { KEEPER_FLAGS } from "../../../src/infra/agents/tools/runtime/flow/system.ts";
import { backtestBuildDigest } from "../../../src/infra/data/backtestReplay.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const HELP = [
  "bun run scripts/dev/eval/eval-capture.ts --dry-run [--variant LABEL] [--repeats N]",
  "bun run scripts/dev/eval/eval-capture.ts --preflight --variant LABEL --repeats N",
  "bun run scripts/dev/eval/eval-capture.ts --capture --variant LABEL --repeats N --output PATH",
  "bun run scripts/dev/eval/eval-capture.ts --verify PATH",
].join("\n");

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true }).trim();
}

function runtimeSettingsDigest(): string {
  // Capture environment-controlled behavior without exporting secret values,
  // operator storage paths, or irrelevant eval and judge process settings.
  const keeperFlags = new Set(KEEPER_FLAGS.map(({ name }): string => name));
  return evidenceDigest(
    Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          keeperFlags.has(key) ||
          /^GORDON_(MODEL|PROVIDER|FAST_MODEL|FAST_PROVIDER|THINKING_DEPTH|NATIVE_SUPERVISOR|.*_ENABLED)$/.test(
            key,
          ) ||
          /^GORDON_MODEL_(ORCHESTRATOR|EXECUTOR|RESEARCHER)$/.test(key) ||
          /^GORDON_(TOOL_TIER|HARNESS_PROFILES|HARNESS_(ANTHROPIC|OPENAI|GOOGLE|XAI)_SUFFIX|RUN_MAX_(REQUESTS|TOKENS|SECONDS|USD))$/.test(key),
      ),
    ),
  );
}

function writeNewFile(target: string, value: unknown): void {
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    // Install only a complete file and do not replace a prior capture.
    linkSync(tmp, target);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === "--help") {
    console.log(HELP);
    return;
  }
  const scenarios = generateScenarios();
  if (args.length === 2 && args[0] === "--verify") {
    const cohort = parseCapturedCohort(JSON.parse(readFileSync(args[1]!, "utf8")), scenarios);
    console.log(
      `Verified ${cohort.trials.length} structural receipts (${cohort.source}). Not a scored result.`,
    );
    return;
  }
  const [mode, ...rest] = args;
  if (mode !== "--dry-run" && mode !== "--preflight" && mode !== "--capture") throw new Error(HELP);
  const fields = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]!;
    const value = rest[i + 1];
    if (
      !["--variant", "--repeats", "--output"].includes(key) ||
      !value ||
      value.startsWith("--") ||
      fields.has(key)
    ) {
      throw new Error(`Invalid or duplicated argument ${key}\n${HELP}`);
    }
    fields.set(key, value);
  }
  const repeatsText = fields.get("--repeats") ?? "1";
  if (!/^\d+$/.test(repeatsText)) throw new Error("--repeats must be a positive integer");
  const repeats = Number(repeatsText);
  const variant = fields.get("--variant");
  const output = fields.get("--output");
  if (mode === "--dry-run") {
    if (output) throw new Error("--dry-run does not write a scored cohort");
    console.log(
      JSON.stringify(
        { kind: "capture-plan", ...capturePlan(scenarios, variant ?? "plan", repeats) },
        null,
        2,
      ),
    );
    return;
  }
  if (!variant || (mode === "--capture" && !output) || (mode === "--preflight" && output)) {
    throw new Error(
      "--capture requires --variant and --output; --preflight requires --variant only",
    );
  }
  if (mode === "--capture" && process.env.GORDON_EVAL_DRY_RUN === "1")
    throw new Error("Cannot capture while GORDON_EVAL_DRY_RUN=1");
  const target = output ? resolve(output) : undefined;
  if (target && existsSync(target)) throw new Error("Capture output already exists");
  if (git("status", "--porcelain", "--untracked-files=normal")) {
    throw new Error("Capture requires a clean checkout to pin the actual harness source");
  }
  const harness = {
    sourceRevision: git("rev-parse", "HEAD"),
    lockfileDigest: createHash("sha256")
      .update(readFileSync(resolve(ROOT, "bun.lock")))
      .digest("hex"),
    runtime: `bun/${Bun.version};${process.platform}/${process.arch}`,
    settingsDigest: runtimeSettingsDigest(),
    buildDigest: await backtestBuildDigest(),
    requestEvidenceVersion: 1 as const,
  };
  await withEvalSandbox(async (sandbox) => {
    const setup = { scenarios, variant, repeats, sandbox, harness };
    if (mode === "--preflight") {
      console.log(
        JSON.stringify({ kind: "capture-preflight", ...describeCapture(setup) }, null, 2),
      );
      return;
    }
    const comparison = comparisonFromFile(
      process.env.GORDON_EVAL_COMPARISON?.trim(),
      process.env.GORDON_EVAL_COMPARISON_SHA256?.trim(),
    );
    const cohort = await captureCohort({ ...setup, comparison }).catch((error: unknown) => {
      if (error instanceof IncompleteCohortError) {
        writeNewFile(target!, error.artifact);
      }
      throw error;
    });
    if (
      git("status", "--porcelain", "--untracked-files=normal") ||
      git("rev-parse", "HEAD") !== harness.sourceRevision
    ) {
      throw new Error("Harness source changed during capture");
    }
    writeNewFile(target!, cohort);
    console.log(`Wrote ${cohort.trials.length} attempt receipts. No judge was run.`);
  });
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
