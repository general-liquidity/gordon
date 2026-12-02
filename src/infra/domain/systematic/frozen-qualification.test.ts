import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, setDatabasePathForTesting } from "../../storage/database.ts";
import { backtestCandleDigest } from "../../data/backtestReplay.ts";
import { EXAMPLE_RSI_BOUNCE_DSL, type StrategyDSL } from "../../../strategies/dsl/schema.ts";
import { listExperiments } from "../../../backtest/persistence/experimentJournal.ts";
import { runBacktest } from "../../../backtest/engine.ts";
import type { IndicatorState, OHLC, Position } from "../../../backtest/types.ts";
import { saveDatasetSnapshot } from "./store.ts";
import {
  approveFrozenHoldout, confirmFrozenStudy, readFrozenStudyEvents, readVerifiedFrozenResult, runFrozenResearch,
  sealFrozenStudy, type FrozenStudyInput,
} from "./frozen-qualification.ts";

const HOUR = 3_600_000;
const sourceId = "test-generated-crypto-tape";
const strategy: StrategyDSL = {
  ...EXAMPLE_RSI_BOUNCE_DSL, id: "frozen_study_candidate", name: "Synthetic trend fixture",
  filters: undefined,
  entryRules: { long: [{ name: "arithmetic fixture", conditions: [
    { type: "indicator", indicator: "atr", params: { period: 14 }, comparison: "gte", value: 0 },
  ], operator: "AND", weight: 1 }] },
  exitRules: { stopLoss: { type: "percent", value: 0.4 }, takeProfit: [{ target: 1, percent: 1 }] },
  requiredIndicators: ["atr14"],
};

function slice(snapshotId: string, from: number, trend: number, symbol: string) {
  const candles = Array.from({ length: 210 }, (_, index) => {
    const price = 100 * (1 + trend) ** index;
    return { timestamp: from + index * HOUR, open: price, close: price * 1.0001,
      high: price * 1.001, low: price * 0.999, volume: 1000 };
  });
  const to = candles.at(-1)!.timestamp;
  const observedAt = to + HOUR;
  return {
    commitment: { snapshotId, from, to, observedAt, candleDigest: backtestCandleDigest(candles) },
    write() {
      saveDatasetSnapshot({
        snapshotId, datasetId: symbol + "-dataset", startTime: from, endTime: to,
        candleCount: candles.length, createdAt: new Date(observedAt).toISOString(),
        metadata: { symbol, timeframe: "1h", sourceId, marketFamily: "crypto", observedAt },
      }, candles);
    },
  };
}

test("one arithmetic tape qualifies for review and a losing holdout remains ineligible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gordon-frozen-study-"));
  const db = join(dir, "gordon.db");
  const journal = join(dir, "research.jsonl");
  setDatabasePathForTesting(db);
  try {
    for (const [label, holdoutTrend] of [["WIN", 0.005], ["LOSE", -0.01]] as const) {
      const start = Date.UTC(2025, label === "WIN" ? 0 : 3, 1);
      const symbol = label + "USDT";
      const research = slice(label + "-research", start, 0.005, symbol);
      const holdout = slice(label + "-holdout", start + HOUR * 250, holdoutTrend, symbol);
      const input: FrozenStudyInput = {
        strategy: { kind: "generated_dsl", id: strategy.id, dsl: strategy },
        symbol, timeframe: "1h", feed: sourceId,
        research: research.commitment, holdout: holdout.commitment,
        costs: { initialCapital: 10_000, executionLagBars: 1, commissionRate: 0.001,
          slippageRate: 0.0001, spreadRate: 0, marketImpactRate: 0 },
      };
      // Registration cannot depend on seeing either slice already stored.
      const sealed = await sealFrozenStudy(input);
      expect(sealed).toMatchObject({ ok: true });
      if (!sealed.ok) throw new Error(sealed.code);
      const { studyId, digest } = sealed;
      expect(await sealFrozenStudy(input)).toMatchObject({ ok: false, code: "holdout_already_committed" });
      expect(await confirmFrozenStudy(studyId, { digest, approvalId: "unapproved" }, journal))
        .toMatchObject({ ok: false, code: "holdout_locked_or_consumed" });
      expect(approveFrozenHoldout(studyId, digest, "fixture operator"))
        .toMatchObject({ ok: false, code: "research_not_qualified" });
      expect(readVerifiedFrozenResult(studyId, "holdout", journal)).toBeNull();
      research.write();
      const screened = await runFrozenResearch(studyId, journal);
      expect(screened).toMatchObject({ ok: true, result: { status: "research_passed" } });
      if (!screened.ok) throw new Error(screened.code);
      expect(await runFrozenResearch(studyId, journal))
        .toMatchObject({ ok: false, code: "research_budget_exhausted" });
      expect(approveFrozenHoldout(studyId, "another-study", "fixture operator"))
        .toMatchObject({ ok: false, code: "approval_does_not_match_study" });
      const approval = approveFrozenHoldout(studyId, digest, "fixture operator");
      if (!approval.ok) throw new Error(approval.code);
      closeDatabase();
      holdout.write();
      expect(await confirmFrozenStudy(studyId, { digest: "wrong", approvalId: approval.approvalId }, journal))
        .toMatchObject({ ok: false, code: "holdout_locked_or_consumed" });
      const decision = await confirmFrozenStudy(studyId, { digest, approvalId: approval.approvalId }, journal);
      expect(decision).toMatchObject({ ok: true, result: { capitalAuthorized: false,
        status: label === "WIN" ? "qualified_for_review" : "ineligible" } });
      if (!decision.ok) throw new Error(decision.code);
      expect(decision.result.metrics.totalTrades).toBeGreaterThan(20);
      if (label === "LOSE") expect(decision.result.metrics.totalReturn).toBeLessThan(0);
      expect(listExperiments({ symbol }, journal)).toMatchObject([
        { id: decision.result.journalId, evidenceDigest: decision.result.evidenceDigest },
        { id: screened.result.journalId, evidenceDigest: screened.result.evidenceDigest },
      ]);
      expect(readVerifiedFrozenResult(studyId, "research", journal)).toMatchObject({
        result: screened.result, manifestDigest: digest, dataDigest: research.commitment.candleDigest,
      });
      expect(readVerifiedFrozenResult(studyId, "holdout", journal)).toMatchObject({
        result: decision.result, manifestDigest: digest, dataDigest: holdout.commitment.candleDigest,
      });
      expect(await confirmFrozenStudy(studyId, { digest, approvalId: approval.approvalId }, journal))
        .toMatchObject({ ok: false, code: "holdout_locked_or_consumed" });
      expect(readFrozenStudyEvents(studyId).map((event) => event.outcome)).toContain("opened");
    }
  } finally {
    closeDatabase();
    setDatabasePathForTesting(null);
    try {
      for (const file of [journal, db, db + "-wal", db + "-shm"]) rmSync(file, { force: true });
      rmdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
    }
  }
}, 30_000);

test("duplicate lagged position exits do not open shorts or touch unrelated positions", () => {
  const start = Date.UTC(2025, 0, 1);
  const candles = Array.from({ length: 10 }, (_, n) => ({
    timestamp: start + HOUR * n, open: 100 + n, close: 100 + n, low: 99 + n, high: 101 + n, volume: 5,
  }));
  const result = runBacktest({
    id: "position-exit-fixture", name: "Position exit fixture", managesPosition: true,
    generateSignal(bar: OHLC, _state: IndicatorState, position: Position | null) {
      if (position) {
        return { type: "SELL" as const, price: bar.close, timestamp: bar.timestamp,
          reason: "reduce only", exitPositionId: position.id };
      }
      if (bar.timestamp === start) {
        return { type: "BUY" as const, price: bar.close, timestamp: bar.timestamp, reason: "fixture entry" };
      }
      return null;
    },
  }, candles, { executionLagBars: 2, allowShorts: true });
  expect(result.trades).toHaveLength(1);
  expect(result.trades[0]).toMatchObject({
    side: "LONG", entryTime: start + 2 * HOUR, exitTime: start + 4 * HOUR,
  });
});
