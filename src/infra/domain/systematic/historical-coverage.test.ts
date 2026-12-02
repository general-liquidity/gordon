import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoricalFetchMetadata } from "../../../backtest/data/historical.ts";
import { assessHistoricalCoverage, type TradingSessionSchedule } from "./historical-coverage.ts";
import { loadOperatorCalendar } from "./operator-calendar.ts";

const HOUR = 3_600_000;
const shortOpen = Date.UTC(2024, 10, 29, 14, 30);
const fullOpen = Date.UTC(2024, 11, 2, 14, 30);
const start = shortOpen - HOUR;
const end = fullOpen + 8 * HOUR;
const observedAt = end + HOUR;
const schedule: TradingSessionSchedule = {
  calendarId: "test-market-regular",
  version: "fixture-1",
  coveredFrom: start,
  coveredThrough: end,
  regularSessions: [
    { open: shortOpen, close: shortOpen + 3.5 * HOUR },
    { open: fullOpen, close: fullOpen + 6.5 * HOUR },
  ],
};
const metadata: HistoricalFetchMetadata = {
  symbol: "FIXTURE",
  timeframe: "1h",
  sourceId: "offline-fixture",
  sourceKind: "broker",
  startTime: start,
  endTime: end,
  marketFamily: "stocks",
  candleCount: 11,
  fetchTimeMs: 0,
  fromCache: false,
};
const bar = (timestamp: number) => ({
  timestamp,
  open: 100,
  close: 101,
  low: 99,
  high: 102,
  volume: 5,
});
const bars = [
  ...Array.from({ length: 4 }, (_, n) => bar(shortOpen + n * HOUR)),
  ...Array.from({ length: 7 }, (_, n) => bar(fullOpen + n * HOUR)),
];

test("versioned session evidence respects a half-day, weekend and full session", () => {
  const evidence = assessHistoricalCoverage(bars, metadata, observedAt, schedule);
  expect(evidence).toMatchObject({
    state: "complete",
    expected: 11,
    missing: 0,
    calendar: "test-market-regular/fixture-1",
    providerAvailability: "unknown",
  });
  expect(evidence.expectedDigest).toMatch(/^[a-f0-9]{64}$/);
  for (const index of [0, 3, 10]) {
    const partial = assessHistoricalCoverage(
      bars.filter((_, n) => n !== index),
      metadata,
      observedAt,
      schedule,
    );
    expect(partial).toMatchObject({ state: "partial", missing: 1 });
    expect(partial.expectedDigest).toBe(evidence.expectedDigest);
  }
  const weekend = assessHistoricalCoverage(
    [...bars, bar(shortOpen + 24 * HOUR)],
    metadata,
    observedAt,
    schedule,
  );
  expect(weekend).toMatchObject({ state: "partial", unexpected: 1 });
});

test("missing schedule, a generic cache source and an open crypto bar cannot qualify", () => {
  expect(assessHistoricalCoverage(bars, metadata, observedAt)).toMatchObject({
    state: "unavailable",
    reasons: ["SESSION_SCHEDULE_UNAVAILABLE"],
  });
  expect(
    assessHistoricalCoverage(bars, { ...metadata, sourceId: "cache" }, observedAt, schedule).state,
  ).toBe("unavailable");
  const startTime = Date.UTC(2024, 0, 1);
  const endTime = startTime + 2.5 * HOUR;
  expect(
    assessHistoricalCoverage(
      [bar(startTime), bar(startTime + HOUR), bar(startTime + 2 * HOUR)],
      { ...metadata, marketFamily: "crypto", startTime, endTime },
      endTime,
    ),
  ).toMatchObject({ state: "partial", expected: 2, unexpected: 1 });
});

test("only operator-pinned bytes for this stock feed and symbol enter coverage evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "gordon-stock-calendar-"));
  const path = join(dir, "calendar.json");
  const bytes = JSON.stringify({
    format: "gordon.stock-session-calendar/1",
    feedId: metadata.sourceId,
    symbols: [metadata.symbol],
    schedule,
  });
  writeFileSync(path, bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  try {
    const pinned = loadOperatorCalendar({ path, sha256 }, metadata);
    expect(assessHistoricalCoverage(bars, metadata, observedAt, pinned)).toMatchObject({
      state: "complete",
      calendarSourceDigest: sha256,
    });
    expect(
      loadOperatorCalendar({ path, sha256 }, { ...metadata, sourceId: "another-feed" }),
    ).toBeUndefined();
    expect(
      loadOperatorCalendar({ path, sha256 }, { ...metadata, symbol: "ANOTHER" }),
    ).toBeUndefined();
    writeFileSync(path, bytes + "\n");
    expect(loadOperatorCalendar({ path, sha256 }, metadata)).toBeUndefined();
  } finally {
    unlinkSync(path);
    rmdirSync(dir);
  }
});
