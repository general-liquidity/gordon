import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { HistoricalFetchMetadata } from "../../../backtest/data/historical.ts";
import type { TradingSessionSchedule } from "./historical-coverage.ts";

const digestPattern = /^[a-f0-9]{64}$/;
const maxBytes = 8 * 1024 * 1024;
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const calendarSchema = z.strictObject({
  format: z.literal("gordon.stock-session-calendar/1"),
  feedId: z.string().min(1).max(128),
  symbols: z.array(z.string().min(1).max(64)).min(1).max(5000),
  schedule: z.strictObject({
    calendarId: z.string().min(1).max(128),
    version: z.string().min(1).max(128),
    coveredFrom: timestamp,
    coveredThrough: timestamp,
    regularSessions: z.array(z.strictObject({ open: timestamp, close: timestamp })).max(100_000),
  }),
});

export interface OperatorCalendarPin {
  path: string;
  sha256: string;
}

/**
 * Accept calendar bytes only from operator configuration. The agent's
 * backtest tool has no calendar file/path argument.
 */
export function loadOperatorCalendar(
  pin: OperatorCalendarPin | undefined,
  metadata: HistoricalFetchMetadata,
): TradingSessionSchedule | undefined {
  if (
    !pin ||
    metadata.marketFamily !== "stocks" ||
    !isAbsolute(pin.path) ||
    !digestPattern.test(pin.sha256)
  )
    return undefined;
  let descriptor: number | undefined;
  try {
    // Stat before opening so device streams and pipes are never read.
    const file = Bun.file(pin.path);
    if (file.size < 1 || file.size > maxBytes) return undefined;
    descriptor = openSync(pin.path, "r");
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) return undefined;
    const bytes = readFileSync(descriptor);
    if (
      bytes.byteLength !== stat.size ||
      createHash("sha256").update(bytes).digest("hex") !== pin.sha256
    ) {
      return undefined;
    }
    const parsed = calendarSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (parsed.feedId !== metadata.sourceId || !parsed.symbols.includes(metadata.symbol))
      return undefined;
    return { ...parsed.schedule, sourceDigest: pin.sha256 };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
