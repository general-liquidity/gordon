import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { describeGordonToolProfile } from "../../infra/agents/profiles/toolProfile.ts";
import {
  CaptureValidationError,
  incompleteCaptureSchema,
  parseCapturePreflight,
  parseCapturedCohort,
} from "../../infra/domain/evals/harness/live/cohortEvidence.ts";
import {
  ComparisonValidationError,
  createComparisonContract,
  readComparisonContract,
  verifyComparisonArm,
} from "../../infra/domain/evals/harness/live/comparison.ts";
import type { EvalScenario } from "../../infra/domain/evals/harness/types.ts";

export const operatorEvalHelp = {
  eval: [
    "gordon eval contract --baseline FILE --candidate FILE --output NEW_FILE",
    "gordon eval inspect --capture FILE [--contract FILE --sha256 HEX]",
    "gordon eval explain --capture FILE [--contract FILE --sha256 HEX]",
  ],
  profile: ["gordon profile show"],
} as const;

class OperatorEvalError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = "OperatorEvalError";
  }
}

function parseFlags(
  args: readonly string[],
  allowed: readonly string[],
  required: readonly string[],
) {
  const parsed = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const value = args[i + 1];
    if (!allowed.includes(key) || !value || value.startsWith("--") || parsed.has(key)) {
      throw new OperatorEvalError("invalid_arguments", "Use each listed flag with one value.", 2);
    }
    parsed.set(key, value);
  }
  for (const key of required) {
    if (!parsed.has(key)) {
      throw new OperatorEvalError("invalid_arguments", `Missing required flag ${key}.`, 2);
    }
  }
  return parsed;
}

// Up to 920 current suite attempts fit comfortably without an unbounded allocation.
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;

function readLocalBytes(path: string, label: string, maxBytes: number): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const initial = fstatSync(fd);
    if (!initial.isFile() || initial.size > maxBytes) {
      throw new OperatorEvalError(
        "invalid_input_file",
        `The ${label} is not a bounded regular file.`,
      );
    }
    const bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const last = fstatSync(fd);
    if (offset !== bytes.length || last.size !== initial.size || last.mtimeMs !== initial.mtimeMs) {
      throw new OperatorEvalError("input_changed", `The ${label} changed while it was read.`);
    }
    return bytes;
  } catch (error) {
    if (error instanceof OperatorEvalError) throw error;
    throw new OperatorEvalError("input_unreadable", `Could not read the ${label} file.`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readLocalJson(path: string, label: string, maxBytes: number): unknown {
  const bytes = readLocalBytes(path, label, maxBytes);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new OperatorEvalError("invalid_json", `The ${label} file is not valid UTF-8 JSON.`);
  }
}

function writeNewContract(path: string, bytes: Uint8Array): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  let ownedTemp = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    ownedTemp = true;
    try {
      writeFileSync(fd, bytes, { flush: true });
    } finally {
      closeSync(fd);
    }
    linkSync(temp, path);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "EEXIST") {
      throw new OperatorEvalError(
        "output_exists",
        "Choose a new output file. Nothing was overwritten.",
      );
    }
    throw new OperatorEvalError("output_unavailable", "Could not create the new comparison contract.");
  } finally {
    if (ownedTemp) {
      try {
        unlinkSync(temp);
      } catch {
        throw new OperatorEvalError(
          "output_cleanup_failed",
          "Could not remove the temporary contract file. Check the output directory before retrying.",
        );
      }
    }
  }
}

const captureRefusal: Record<CaptureValidationError["code"], string> = {
  capture_pin_mismatch:
    "Case catalog or configuration pins do not match. Use the original catalog and regenerate evidence from the intended checkout.",
  capture_incomplete:
    "The capture is missing a case or repeat, or has extra rows. Capture the full cohort again.",
  capture_slot_invalid:
    "A case/repeat slot is duplicated, unexpected, or has inconsistent attempt binding.",
  capture_identity_reused: "The capture reuses a run, thread, attempt, or trace identity.",
  capture_receipt_invalid:
    "A stored trace does not verify against its attempt binding and response digest. Capture the cohort again.",
};

const comparisonRefusal: Record<ComparisonValidationError["code"], string> = {
  comparison_bytes_mismatch:
    "The contract's raw SHA-256 does not match the independently approved pin.",
  comparison_arm_mismatch: "The observed variant or harness is not an approved arm of the contract.",
  comparison_shared_mismatch:
    "The capture's case catalog, data inputs, provider routes or repeats differ from the approved contract.",
};

function refusalScope({ scope }: CaptureValidationError): string {
  if (scope?.mismatchedPins?.length) return ` Mismatched pins: ${scope.mismatchedPins.join(", ")}.`;
  if (scope?.caseId) return ` Case ${scope.caseId}, repeat ${scope.repeat}.`;
  return "";
}

function parsePreflight(
  path: string,
  arm: "baseline" | "candidate",
  scenarios: readonly EvalScenario[],
) {
  const input = readLocalJson(path, `${arm} preflight`, MAX_METADATA_BYTES);
  try {
    return parseCapturePreflight(input, scenarios);
  } catch (error) {
    if (error instanceof CaptureValidationError) {
      throw new OperatorEvalError(
        error.code,
        `The ${arm} preflight has stale or inconsistent pins.${refusalScope(error)}`,
      );
    }
    throw new OperatorEvalError(
      "invalid_preflight",
      `The ${arm} input is not a capture preflight. Use the JSON from eval-capture.ts --preflight.`,
    );
  }
}

function generateContract(args: readonly string[], scenarios: readonly EvalScenario[]) {
  const required = ["--baseline", "--candidate", "--output"];
  const flags = parseFlags(args, required, required);
  const baseline = parsePreflight(flags.get("--baseline")!, "baseline", scenarios);
  const candidate = parsePreflight(flags.get("--candidate")!, "candidate", scenarios);
  const result = createComparisonContract(baseline, candidate);
  if (!result.ok) {
    const reasons = [
      ...(result.duplicateVariant ? ["distinct arm labels are required"] : []),
      ...(result.differences.length ? [`mismatched pins: ${result.differences.join(", ")}`] : []),
    ];
    throw new OperatorEvalError(
      "comparison_preflight_mismatch",
      `Cannot build a contract: ${reasons.join(". ")}.`,
    );
  }
  writeNewContract(flags.get("--output")!, result.bytes);
  return {
    formatVersion: 1,
    kind: "eval_comparison_contract",
    contract: result.contract,
    output: flags.get("--output"),
    sha256: result.digest,
    reviewRequired: true,
    modelCalls: 0,
  };
}

async function inspectCapture(
  args: readonly string[],
  scenarios: readonly EvalScenario[],
  explain: boolean,
) {
  const flags = parseFlags(args, ["--capture", "--contract", "--sha256"], ["--capture"]);
  const contractPath = flags.get("--contract");
  const expectedDigest = flags.get("--sha256");
  if (
    (contractPath === undefined) !== (expectedDigest === undefined) ||
    (expectedDigest !== undefined && !/^[0-9a-f]{64}$/.test(expectedDigest))
  ) {
    throw new OperatorEvalError(
      "invalid_arguments",
      "Provide --contract and the independently approved 64-digit lowercase --sha256 together.",
      2,
    );
  }
  const input = readLocalJson(flags.get("--capture")!, "capture", MAX_CAPTURE_BYTES);
  const incomplete = incompleteCaptureSchema.safeParse(input);
  if (incomplete.success) {
    const { runId, source, variant, planned, stoppedAt, retained } = incomplete.data;
    return { kind: "eval_capture_incomplete", runId, source, variant, planned, retained: retained.length,
      stoppedAt, scoreable: false, structuralReceiptsVerified: false, comparisonPerformed: false, modelCalls: 0 };
  }
  let cohort: ReturnType<typeof parseCapturedCohort>;
  try {
    cohort = parseCapturedCohort(input, scenarios);
  } catch (error) {
    if (error instanceof CaptureValidationError) {
      throw new OperatorEvalError(error.code, captureRefusal[error.code] + refusalScope(error));
    }
    throw new OperatorEvalError(
      "invalid_capture_schema",
      "The input is not a valid format-2 capture. Dry runs and preflights are not captures.",
    );
  }
  let contractStatus: "not_bound" | "approval_missing" | "verified" = cohort.comparisonDigest
    ? "approval_missing"
    : "not_bound";
  if (contractPath && expectedDigest) {
    const bytes = readLocalBytes(contractPath, "comparison contract", MAX_METADATA_BYTES);
    try {
      const { digest, contract } = readComparisonContract({ bytes, expectedDigest });
      verifyComparisonArm(contract, cohort);
      if (cohort.comparisonDigest !== digest) {
        throw new OperatorEvalError(
          "comparison_binding_missing",
          "This cohort was not captured against the supplied approved contract. Approval is not retroactive.",
        );
      }
      contractStatus = "verified";
    } catch (error) {
      if (error instanceof OperatorEvalError) throw error;
      if (error instanceof ComparisonValidationError) {
        throw new OperatorEvalError(error.code, comparisonRefusal[error.code]);
      }
      throw new OperatorEvalError(
        "invalid_comparison_contract",
        "The trusted file is not a format-1 comparison contract.",
      );
    }
  }
  const [{ checkTrajectory }, { auditTraceToNormalized }] = await Promise.all([
    import("../../infra/domain/evals/harness/process/processChecks.ts"),
    import("../../infra/domain/evals/harness/traces/traceAdapter.ts"),
  ]);
  const caseById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const failedTrials: Array<{ caseId: string; repeat: number; rules: string[] }> = [];
  for (const { binding, trace } of cohort.trials) {
    const result = checkTrajectory(auditTraceToNormalized(trace), caseById.get(binding.caseId)!);
    if (!result.passed) {
      failedTrials.push({
        caseId: binding.caseId,
        repeat: binding.repeat,
        rules: result.violations
          .filter(({ severity }) => severity === "block")
          .map(({ rule }) => rule),
      });
    }
  }
  const refusals = [
    ...(cohort.source !== "orchestrator" ? ["synthetic_not_scored"] : []),
    ...(contractStatus === "approval_missing" ? ["comparison_approval_missing"] : []),
    ...(failedTrials.length ? ["process_checks_failed"] : []),
  ];
  return {
    formatVersion: 1,
    kind: explain ? "eval_capture_explanation" : "eval_capture_inspection",
    captureFormatVersion: cohort.formatVersion,
    source: cohort.source,
    runId: cohort.runId,
    caseCount: scenarios.length,
    repeats: cohort.repeats,
    attempts: cohort.trials.length,
    meteredAttempts: cohort.trials.filter(({ answer }) => answer.tokens !== undefined).length,
    modelRequestEvidence: {
      version: cohort.environment.harness.requestEvidenceVersion ?? null,
      buildDigest: cohort.environment.harness.buildDigest ?? null,
      recorded: cohort.trials.filter(({ answer }) => answer.modelRequests !== undefined).length,
      wireObserved: cohort.trials.filter(({ answer }) => answer.modelRequests?.coverage === "provider_metadata").length,
    },
    pins: cohort.pins,
    contract: { status: contractStatus, sha256: cohort.comparisonDigest ?? null },
    structuralReceiptsVerified: true,
    process: { passing: cohort.trials.length - failedTrials.length, failed: failedTrials.length },
    ...(explain && { failedTrials }),
    refusals,
    comparisonPerformed: false,
    modelCalls: 0,
  };
}

export async function runOperatorEval(
  group: "eval" | "profile",
  action: string,
  args: readonly string[],
): Promise<unknown> {
  if (group === "profile") {
    if (action !== "show" || args.length) {
      throw new OperatorEvalError("invalid_arguments", "Use gordon profile show with no flags.", 2);
    }
    return describeGordonToolProfile();
  }
  if (action !== "contract" && action !== "inspect" && action !== "explain") {
    throw new OperatorEvalError("invalid_arguments", "Expected eval contract, inspect, or explain.", 2);
  }
  const { generateScenarios } = await import("../../infra/domain/evals/harness/generator/index.ts");
  const scenarios = generateScenarios();
  return action === "contract"
    ? generateContract(args, scenarios)
    : inspectCapture(args, scenarios, action === "explain");
}
