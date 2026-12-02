import { z } from "zod";
import { backtestCandleDigest, digestBacktestEvidence } from "../../data/backtestReplay.ts";
import { withTransaction } from "../../storage/database.ts";
import { assessHistoricalCoverage } from "./historical-coverage.ts";
import { loadOperatorCalendar, type OperatorCalendarPin } from "./operator-calendar.ts";
import {
  getDatasetRecord, getDatasetSnapshot, initSystematicTables,
  getDatasetSnapshotReceipt, listDatasetSnapshots, saveDatasetRecord, saveDatasetSnapshot,
} from "./store.ts";
import type { DatasetRecord } from "./types.ts";

const ms = z.number().int().positive().max(8_640_000_000_000_000);
const identifier = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const price = z.number().finite().positive();
const candleSchema = z.strictObject({
  timestamp: ms, open: price, high: price, low: price, close: price,
  volume: z.number().finite().nonnegative(),
});

export const datasetImportSchema = z.strictObject({
  format: z.literal("gordon.ohlcv/1"),
  market: z.enum(["crypto", "stocks"]),
  symbol: identifier,
  timeframe: z.enum(["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "8h", "12h", "1d"]),
  feed: identifier,
  revision: identifier,
  from: ms,
  to: ms,
  observedAt: ms,
  candles: z.array(candleSchema).min(1).max(500_000),
}).superRefine((x, ctx) => {
  if (x.from >= x.to || x.to > x.observedAt) {
    ctx.addIssue({ code: "custom", path: ["from"], message: "Expected from < to <= observedAt" });
  }
  if (x.observedAt > Date.now()) {
    ctx.addIssue({ code: "custom", path: ["observedAt"], message: "Observation cannot be in the future" });
  }
  if (x.feed === "cache") {
    ctx.addIssue({ code: "custom", path: ["feed"], message: "Declare the original feed, not 'cache'" });
  }
  let prev = -1;
  for (const [i, candle] of x.candles.entries()) {
    if (candle.timestamp <= prev || candle.timestamp < x.from || candle.timestamp > x.to ||
      candle.low > Math.min(candle.open, candle.close) ||
      candle.high < Math.max(candle.open, candle.close)) {
      ctx.addIssue({
        code: "custom", path: ["candles", i],
        message: "Bars must be strictly ordered, within bounds, and have valid OHLC ranges",
      });
      break;
    }
    prev = candle.timestamp;
  }
});

export function importOperatorDataset(
  input: z.infer<typeof datasetImportSchema>,
  sourceSha256: string,
  calendar?: OperatorCalendarPin,
) {
  const pinnedSource = digest.parse(sourceSha256);
  const symbol = input.symbol.toUpperCase();
  const meta = {
    symbol, timeframe: input.timeframe, sourceId: input.feed, sourceKind: "cache" as const,
    marketFamily: input.market, startTime: input.from, endTime: input.to,
    candleCount: input.candles.length, fetchTimeMs: 0, fromCache: true,
  };
  const coverage = assessHistoricalCoverage(
    input.candles, meta, input.observedAt, loadOperatorCalendar(calendar, meta),
  );
  const candleDigest = backtestCandleDigest(input.candles);
  const datasetId = "local_" + digestBacktestEvidence({
    feed: input.feed, symbol, market: input.market, timeframe: input.timeframe, from: input.from, to: input.to,
  });
  const snapshotId = "ohlcv_" + digestBacktestEvidence({
    datasetId, revision: input.revision, observedAt: input.observedAt, candleDigest,
    sourceSha256: pinnedSource, calendar: coverage.calendarSourceDigest,
  });
  const now = new Date().toISOString();
  initSystematicTables();
  const reused = withTransaction(() => {
    if (getDatasetSnapshotReceipt(snapshotId)) return true;
    const coveragePercent = coverage.expected !== 0
      ? 100 * (1 - coverage.missing / coverage.expected)
      : 0;
    const existing = getDatasetRecord(datasetId);
    const data: DatasetRecord = {
      datasetId, kind: "raw_ohlc", ...meta, sourceKind: "cache",
      createdAt: existing?.createdAt ?? now, updatedAt: now,
      quality: {
        qualityScore: coverage.state === "complete" ? 100 : 0,
        coveragePercent, expectedCandles: coverage.expected, actualCandles: input.candles.length,
        gapCount: coverage.missing, duplicateCount: coverage.duplicates, stale: false,
        warnings: coverage.reasons, coverageEvidence: coverage,
      },
    };
    saveDatasetRecord(data);
    saveDatasetSnapshot({
      snapshotId, datasetId, startTime: input.from, endTime: input.to, candleCount: input.candles.length,
      createdAt: now,
      metadata: {
        ...meta, origin: "local_import", revision: input.revision, candleDigest,
        sourceSha256: pinnedSource, observedAt: input.observedAt,
        importedAt: now, availabilityBasis: "operator_declared_observation",
        coverage,
      },
    }, input.candles);
    return false;
  }, { mode: "IMMEDIATE" });
  return {
    datasetId, snapshotId, candleDigest, sourceSha256: pinnedSource, coverage, reused,
    availabilityBasis: "operator_declared_observation" as const,
  };
}

export function inspectOperatorDataset(id: string) {
  const snapshot = getDatasetSnapshot(id);
  if (!snapshot) return null;
  const { candles, ...receipt } = snapshot;
  const measuredDigest = backtestCandleDigest(candles);
  const recordedDigest = typeof receipt.metadata.candleDigest === "string" ? receipt.metadata.candleDigest : null;
  const digestStatus = !recordedDigest ? "unrecorded" : recordedDigest === measuredDigest &&
      receipt.candleCount === candles.length ? "matched" : "mismatch";
  return {
    ...receipt, measuredDigest, digestStatus,
    revisions: listDatasetSnapshots(receipt.datasetId).map((other) => ({
      snapshotId: other.snapshotId, recordedAt: other.createdAt,
      revision: other.metadata.revision ?? null, observedAt: other.metadata.observedAt ?? null,
    })),
  };
}
