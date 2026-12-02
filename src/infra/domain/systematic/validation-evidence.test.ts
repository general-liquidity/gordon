import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, setDatabasePathForTesting } from "../../storage/database.ts";
import { backtestCandleDigest, backtestBuildDigest, backtestResultDigest } from "../../data/backtestReplay.ts";
import { saveBacktestResult } from "../../../backtest/persistence/storage.ts";
import { runBacktest } from "../../../backtest/engine.ts";
import type { BacktestResult } from "../../../backtest/types.ts";
import { recordExperiment } from "../../../backtest/persistence/experimentJournal.ts";
import { saveDatasetSnapshot, saveValidationRun } from "./store.ts";
import type { SystematicValidationSummary, SystematicValidationEvidence } from "./types.ts";
import { verifySystematicValidation, systematicPolicyDigest, validationJournalDigest } from "./validation-evidence.ts";

test("exact validation requires the matching snapshot and a written journal entry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "gordon-validation-evidence-"));
  const db = join(directory, "gordon.db");
  const journal = join(directory, "journal.jsonl");
  const blocker = join(directory, "write-block");
  setDatabasePathForTesting(db);
  try {
    const strategyId = "saved-strategy";
    const candles = Array.from({ length: 60 }, (_, n) => ({
      timestamp: Date.UTC(2026, 0, 1, n), open: 100, close: 100, low: 99, high: 101, volume: 5,
    }));
    const result: BacktestResult = {
      id: "result", strategyName: "Saved strategy",
      config: { strategyId, initialCapital: 10_000, timeframe: "1h", symbol: "FIXTURE",
        days: 3, positionSizePercent: 10, compounding: false, feePercent: 0.1, slippagePercent: 0 },
      metrics: runBacktest({ id: strategyId, name: "Saved strategy", generateSignal: () => null }, candles, {}).metrics,
      trades: [], equityCurve: [], drawdownCurve: [], executionTime: 0,
      startDate: "2026-01-01T00:00:00Z", endDate: "2026-01-03T00:00:00Z",
      createdAt: "2026-01-03T01:00:00Z", warnings: [],
    };
    const body: Omit<SystematicValidationEvidence, "journalId"> = {
      version: 1, kind: "strategy_backtest", strategyDigest: "strategy-body",
      buildDigest: await backtestBuildDigest(), policyDigest: systematicPolicyDigest(),
      datasetSnapshotId: "dataset-snapshot", candleDigest: backtestCandleDigest(candles),
      backtestResultId: result.id, resultDigest: backtestResultDigest(result),
    };
    const record: SystematicValidationSummary & { marketFamily: "crypto" } = {
      validationId: "validation", strategyId, strategyName: "Saved strategy",
      status: "passed", liveEligible: true, score: 100, marketFamily: "crypto",
      createdAt: "2026-01-01T00:00:00Z",
      gates: [{ name: "test", role: "required", outcome: "pass", passed: true, score: 100, detail: "fixture" }],
      evidence: { ...body, journalId: "receipt" },
    };
    saveValidationRun(record);
    expect(await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal))
      .toMatchObject({ ok: false, error: expect.stringContaining("dataset") });
    saveDatasetSnapshot({
      snapshotId: body.datasetSnapshotId, datasetId: "dataset", startTime: 1, endTime: 2,
      candleCount: candles.length, createdAt: record.createdAt, metadata: {},
    }, candles);
    expect(await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal))
      .toMatchObject({ ok: false, error: expect.stringContaining("result") });
    expect(saveBacktestResult(result).success).toBe(true);
    expect(await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal))
      .toMatchObject({ ok: false, error: expect.stringContaining("journal") });
    const entry = {
      id: "receipt", strategyId: record.strategyId, symbol: "FIXTURE", timeframe: "1h",
      days: 15, hypothesis: "offline fixture", verdict: "ELIGIBLE" as const, verdictLine: "fixture",
      violations: [], metricsSummary: { totalTrades: 1, sharpe: 1, calmar: 1, maxDrawdown: 0, totalReturn: 1, winRate: 1 },
      backtestResultId: body.backtestResultId, evidenceDigest: validationJournalDigest(record, body),
    };
    writeFileSync(blocker, "");
    expect(() => recordExperiment(entry, join(blocker, "file"))).toThrow();
    expect((await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal)).ok).toBe(false);
    recordExperiment(entry, journal);
    expect((await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal)).ok).toBe(true);
    expect((await verifySystematicValidation("similar-strategy", record.validationId, undefined, journal)).ok).toBe(false);
    saveValidationRun({ ...record, score: 99 });
    expect((await verifySystematicValidation(record.strategyId, record.validationId, undefined, journal)).ok).toBe(false);
  } finally {
    closeDatabase();
    setDatabasePathForTesting(null);
    try {
      for (const file of [journal, blocker, db, db + "-wal", db + "-shm"]) rmSync(file, { force: true });
      rmdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
    }
  }
}, 30_000);
