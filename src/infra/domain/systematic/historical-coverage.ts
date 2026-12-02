import type { OHLC } from "../../../backtest/types.ts";
import type { HistoricalFetchMetadata } from "../../../backtest/data/historical.ts";
import { digestBacktestEvidence } from "../../data/backtestReplay.ts";

export interface TradingSessionSchedule {
  /** Publication and revision identifier of the supplied venue schedule. */
  calendarId: string;
  version: string;
  sourceDigest?: string;
  coveredFrom: number;
  coveredThrough: number;
  regularSessions: Array<{ open: number; close: number }>;
}

export interface HistoricalCoverageEvidence {
  version: 1;
  state: "complete" | "partial" | "unavailable";
  feed: string;
  observedAt: number;
  /** True vendor publication vintage is not inferred from a local timestamp. */
  providerAvailability: "unknown";
  calendar?: string;
  calendarSourceDigest?: string;
  expectedDigest?: string;
  expected: number;
  missing: number;
  unexpected: number;
  duplicates: number;
  malformed: number;
  reasons: string[];
}

const MINUTE = 60_000;
const BAR_LIMIT = 500_000;
const intervals: Readonly<Record<string, number>> = {
  "1m": MINUTE,
  "3m": 3 * MINUTE,
  "5m": 5 * MINUTE,
  "15m": 15 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": 60 * MINUTE,
  "2h": 120 * MINUTE,
  "4h": 240 * MINUTE,
  "6h": 360 * MINUTE,
  "8h": 480 * MINUTE,
  "12h": 720 * MINUTE,
  "1d": 1440 * MINUTE,
};

/** Reconcile every timestamp. Unknown calendars and feed identity are unavailable, not complete. */
export function assessHistoricalCoverage(
  candles: OHLC[],
  metadata: HistoricalFetchMetadata,
  observedAt: number,
  schedule?: TradingSessionSchedule,
): HistoricalCoverageEvidence {
  const { startTime, endTime, marketFamily, sourceId, timeframe } = metadata;
  const anchor = intervals[timeframe];
  const evidence: HistoricalCoverageEvidence = {
    version: 1,
    state: "unavailable",
    feed: sourceId,
    observedAt,
    providerAvailability: "unknown",
    expected: 0,
    missing: 0,
    unexpected: 0,
    duplicates: 0,
    malformed: 0,
    reasons: [],
  };
  if (
    !anchor ||
    ![startTime, endTime, observedAt].every(Number.isSafeInteger) ||
    startTime >= endTime ||
    endTime > observedAt ||
    candles.length > BAR_LIMIT ||
    !sourceId.trim() ||
    sourceId === "cache"
  ) {
    evidence.reasons.push("UNVERIFIED_WINDOW_TIMEFRAME_OR_FEED");
    return evidence;
  }
  const expected = new Set<number>();
  const addRange = (firstOpen: number, close: number): void => {
    for (
      let open = firstOpen;
      open <= endTime && open < close && expected.size <= BAR_LIMIT;
      open += anchor
    ) {
      if (open >= startTime && Math.min(open + anchor, close) <= observedAt) expected.add(open);
    }
  };
  if (marketFamily === "crypto") {
    evidence.calendar = "gordon-crypto-24h-utc/1";
    addRange(Math.ceil(startTime / anchor) * anchor, observedAt);
    // The final continuous-session bucket must be complete, not merely started.
    for (const open of expected) if (open + anchor > observedAt) expected.delete(open);
  } else {
    if (
      !schedule?.calendarId ||
      !schedule.version ||
      schedule.coveredFrom > startTime ||
      schedule.coveredThrough < endTime ||
      !Number.isSafeInteger(schedule.coveredFrom) ||
      !Number.isSafeInteger(schedule.coveredThrough) ||
      timeframe === "1d" ||
      schedule.regularSessions.length > BAR_LIMIT
    ) {
      evidence.reasons.push("SESSION_SCHEDULE_UNAVAILABLE");
      return evidence;
    }
    let lastClose = -Infinity;
    for (const session of schedule.regularSessions) {
      if (
        !Number.isSafeInteger(session.open) ||
        !Number.isSafeInteger(session.close) ||
        session.close <= session.open ||
        session.open < lastClose ||
        session.close - session.open > 24 * 60 * MINUTE
      ) {
        evidence.reasons.push("INVALID_SESSION_SCHEDULE");
        return evidence;
      }
      if (session.close > startTime && session.open <= endTime)
        addRange(session.open, session.close);
      lastClose = session.close;
    }
    evidence.calendar = schedule.calendarId + "/" + schedule.version;
    evidence.calendarSourceDigest = schedule.sourceDigest;
  }
  if (expected.size > BAR_LIMIT) {
    evidence.reasons.push("WINDOW_TOO_LARGE");
    return evidence;
  }
  const actual = new Set<number>();
  let lastOpen = -Infinity;
  for (const candle of candles) {
    const invalid =
      ![candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume].every(
        Number.isFinite,
      ) ||
      candle.timestamp < lastOpen ||
      candle.low <= 0 ||
      candle.low > Math.min(candle.open, candle.close) ||
      candle.high < Math.max(candle.open, candle.close) ||
      candle.volume < 0;
    if (invalid) evidence.malformed++;
    if (actual.has(candle.timestamp)) evidence.duplicates++;
    if (!expected.has(candle.timestamp)) evidence.unexpected++;
    if (!invalid) actual.add(candle.timestamp);
    lastOpen = candle.timestamp;
  }
  evidence.expected = expected.size;
  evidence.missing = Array.from(expected).filter((timestamp) => !actual.has(timestamp)).length;
  evidence.expectedDigest = digestBacktestEvidence({
    calendar: evidence.calendar,
    sourceDigest: evidence.calendarSourceDigest,
    expected: [...expected],
  });
  if (evidence.expected === 0) evidence.reasons.push("NO_COMPLETE_SCHEDULED_BARS");
  if (evidence.missing > 0) evidence.reasons.push("MISSING_SCHEDULED_BARS");
  if (evidence.unexpected > 0) evidence.reasons.push("UNEXPECTED_OR_OPEN_BARS");
  if (evidence.duplicates > 0) evidence.reasons.push("DUPLICATE_BAR");
  if (evidence.malformed > 0) evidence.reasons.push("INVALID_OR_UNSORTED_BAR");
  evidence.state =
    evidence.expected === 0 ? "unavailable" : evidence.reasons.length > 0 ? "partial" : "complete";
  return evidence;
}
