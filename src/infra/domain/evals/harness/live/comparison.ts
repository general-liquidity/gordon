import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { capturePinsSchema, repeatSchema, type CapturePins } from "./evidence.ts";

const armSchema = z
  .object({ variant: z.string().trim().min(1), harness: capturePinsSchema.shape.harness })
  .strict();
const contractSchema = z
  .object({
    formatVersion: z.literal(1),
    shared: capturePinsSchema.omit({ harness: true }).extend({ repeats: repeatSchema }),
    baseline: armSchema,
    candidate: armSchema,
  })
  .strict()
  .refine((value) => value.baseline.variant !== value.candidate.variant, {
    message: "Comparison requires distinct, ordered arm labels",
  });

/** Expected digest comes from trusted operator configuration, never the cohorts. */
export interface TrustedComparisonInput {
  bytes: Uint8Array;
  expectedDigest: string;
}

type ComparisonArmPins = { variant: string; repeats: number; pins: CapturePins };

export class ComparisonValidationError extends Error {
  constructor(
    readonly code:
      | "comparison_bytes_mismatch"
      | "comparison_arm_mismatch"
      | "comparison_shared_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "ComparisonValidationError";
  }
}

/** Callers must verify each preflight against its environment and current catalog first. */
export function createComparisonContract(base: ComparisonArmPins, candidate: ComparisonArmPins) {
  const sharedKeys = ["catalog", "data", "provider"] as const;
  const differences: string[] = sharedKeys.filter((key) => base.pins[key] !== candidate.pins[key]);
  if (base.repeats !== candidate.repeats) differences.push("repeats");
  if (differences.length || base.variant === candidate.variant) {
    return { ok: false, differences, duplicateVariant: base.variant === candidate.variant } as const;
  }
  const { catalog, data, provider, harness } = base.pins;
  const contract = contractSchema.parse({
    formatVersion: 1,
    shared: { catalog, data, provider, repeats: base.repeats },
    baseline: { variant: base.variant, harness },
    candidate: { variant: candidate.variant, harness: candidate.pins.harness },
  });
  const bytes = Buffer.from(`${JSON.stringify(contract, null, 2)}\n`, "utf8");
  return { ok: true, contract, bytes, digest: createHash("sha256").update(bytes).digest("hex") } as const;
}

export function comparisonFromFile(
  path?: string,
  expectedDigest?: string,
): TrustedComparisonInput | undefined {
  if (!path && !expectedDigest) return undefined;
  if (
    !path ||
    !expectedDigest ||
    !capturePinsSchema.shape.harness.safeParse(expectedDigest).success
  ) {
    throw new Error("Provide both GORDON_EVAL_COMPARISON and GORDON_EVAL_COMPARISON_SHA256");
  }
  return { bytes: readFileSync(path), expectedDigest };
}

export function readComparisonContract(input: TrustedComparisonInput) {
  const digest = createHash("sha256").update(input.bytes).digest("hex");
  if (digest !== input.expectedDigest) {
    throw new ComparisonValidationError(
      "comparison_bytes_mismatch",
      "Comparison contract bytes do not match the operator-pinned SHA-256",
    );
  }
  const contract = contractSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.bytes)),
  );
  return { digest, contract };
}

export function verifyComparisonArm(
  contract: ReturnType<typeof readComparisonContract>["contract"],
  observed: { variant: string; repeats: number; pins: CapturePins },
  role?: "baseline" | "candidate",
): void {
  const arm = role
    ? contract[role]
    : [contract.baseline, contract.candidate].find(({ variant }) => variant === observed.variant);
  if (!arm || observed.variant !== arm.variant || observed.pins.harness !== arm.harness) {
    throw new ComparisonValidationError(
      "comparison_arm_mismatch",
      `Observed harness or variant does not match the comparison contract for ${role ?? observed.variant}`,
    );
  }
  const { catalog, data, provider, repeats } = contract.shared;
  if (
    catalog !== observed.pins.catalog ||
    data !== observed.pins.data ||
    provider !== observed.pins.provider ||
    repeats !== observed.repeats
  ) {
    throw new ComparisonValidationError(
      "comparison_shared_mismatch",
      "Observed catalog, data, provider or repeats differ from the comparison contract",
    );
  }
}
