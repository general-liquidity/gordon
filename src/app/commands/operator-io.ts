import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync, writeFileSync, type Stats } from "node:fs";

export class OperatorError extends Error {
  constructor(readonly code: string, message: string, readonly exitCode = 2) {
    super(message);
  }
}

export function refuse(code: string, message: string, exitCode?: number): never {
  throw new OperatorError(code, message, exitCode);
}

export function options(args: readonly string[], required: readonly string[], optional: readonly string[] = []) {
  const allowed = new Set([...required, ...optional]);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    const value = args[i + 1];
    if (!option?.startsWith("--") || !allowed.has(option.slice(2))) {
      refuse("unexpected_argument", "This action received an unexpected argument. See its group help.");
    }
    if (!value || value.startsWith("--")) refuse("missing_value", `Give ${option} a value.`);
    if (values.has(option.slice(2))) refuse("duplicate_option", `Use ${option} only once.`);
    values.set(option.slice(2), value);
  }
  function requiredValue(name: string): string {
    const value = values.get(name);
    if (value === undefined) refuse("missing_option", `Supply --${name}.`);
    return value;
  }
  for (const name of required) requiredValue(name);
  return { get: (name: string) => values.get(name), need: requiredValue };
}

export const isSha256 = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);

export function checkedId(value: string): string {
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(value)) refuse("invalid_identifier", "Use the exact recorded identifier.");
  return value;
}

/** Hash the file actually read, with a bound even if its size changes while open. */
export function readOperatorJson(path: string, maxBytes: number): { value: unknown; sha256: string } {
  let descriptor: number | undefined;
  try {
    const before = statSync(path);
    if (!before.isFile() || before.size < 1 || before.size > maxBytes) {
      refuse("invalid_file", "Expected a non-empty local JSON file within the size limit.");
    }
    descriptor = openSync(path, "r");
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size !== before.size || !sameFile(before, opened)) {
      refuse("input_changed", "The input file changed while opening. Retry with a stable file.");
    }
    const bytes = Buffer.alloc(opened.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(descriptor, bytes, read, bytes.length - read, null);
      if (count === 0) break;
      read += count;
    }
    const ended = fstatSync(descriptor);
    if (read !== opened.size || ended.mtimeMs !== opened.mtimeMs || ended.ctimeMs !== opened.ctimeMs) {
      refuse("input_changed", "The input changed while reading. Retry with a stable file.");
    }
    const exact = bytes.subarray(0, read);
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(exact)),
      sha256: createHash("sha256").update(exact).digest("hex") };
  } catch (error) {
    if (error instanceof OperatorError) throw error;
    if (error instanceof SyntaxError || error instanceof TypeError) {
      refuse("invalid_json", "Use well-formed UTF-8 JSON.");
    }
    refuse("input_unavailable", "Could not read the given file.", 30);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export function writeOperatorJson(path: string, value: unknown): void {
  try {
    writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
      refuse("output_exists", "Choose a new output file. Existing files are not overwritten.");
    }
    refuse("output_unavailable", "Could not write the requested output file.", 30);
  }
}
