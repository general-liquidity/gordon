import { afterAll, beforeAll, expect, test } from "bun:test";
import { RequestContext } from "@mastra/core/request-context";
import { mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDatabase, getDatabase, setDatabasePathForTesting } from "../../../storage/database.ts";
import { saveGeneratedStrategy } from "../../../storage/entities/generated-strategies.ts";
import { EXAMPLE_RSI_BOUNCE_DSL } from "../../../../strategies/dsl/schema.ts";
import { strategyBacktest } from "../../../../app/commands/strategy.ts";
import { getBacktestRun, recordBacktestRun } from "../../../data/backtestSnapshots.ts";
import type { BacktestReplayManifest } from "../../../data/backtestReplay.ts";
import { backtestTool } from "./plan.ts";

const HOUR = 3_600_000;
const start = Date.UTC(2024, 0, 1);
const end = start + HOUR * 120;
const strategyId = "test_generated_replay";
const args = {
  strategyId,
  timeframe: "1h" as const,
  startDate: new Date(start).toISOString(),
  endDate: new Date(end).toISOString(),
  initialCapitalUsd: 31_234,
  commission: 0.00173,
};
const fixture = { ...EXAMPLE_RSI_BOUNCE_DSL, id: strategyId, name: "Frozen DSL" };
let dir: string;
let database: string;

function bars(override = 0) {
  return Array.from({ length: 121 }, (_, index) => {
    const price = 100 + 12 * Math.sin(index / 3) + index / 25 + override;
    const openTime = start + index * HOUR;
    return { openTime, closeTime: openTime + HOUR - 1, open: price, high: price + 1,
      low: price - 1, close: price, volume: 1000 };
  });
}

async function run(input: Partial<typeof args> & {
  market?: "stocks" | "crypto";
  symbol?: string;
  replayRunId?: string;
  refreshComparedToRunId?: string;
}, requestContext?: RequestContext) {
  const result = await backtestTool.execute!(input, {
    requestContext, observe: { span: async (_name, execute) => execute(), log: () => {} },
  });
  if (!result || !("runId" in result)) throw new Error("Missing backtest response.");
  return result;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gordon-canonical-replay-"));
  database = join(dir, "gordon.db");
  setDatabasePathForTesting(database);
});
afterAll(() => {
  closeDatabase();
  setDatabasePathForTesting(null);
  try {
    for (const file of [database, database + "-wal", database + "-shm"]) rmSync(file, { force: true });
    rmdirSync(dir);
  } catch (error) {
    // Bun SQLite can retain a prepared-statement handle through teardown on Windows.
    if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
  }
});

test("saved DSL selects, runs, and replays its original body and costs without a broker", async () => {
  expect((await saveGeneratedStrategy(fixture)).success).toBe(true);
  expect((await strategyBacktest(strategyId, "AAPL")).success).toBe(true);
  let requests = 0;
  let revision = 0;
  const broker = {
    brokerId: "test-replay-broker",
    displayName: "Replay test broker",
    capabilities: { supportsHistoricalBars: true },
    testConnection: async () => true,
    getHistoricalBars: async () => { requests++; return bars(revision); },
  };
  const context = new RequestContext();
  context.set("broker", broker);
  const original = await run({ ...args, symbol: "AAPL", market: "stocks" }, context);
  expect(original.errorCode).toBeUndefined();
  expect(original.evidence?.replayable).toBe(true);
  const saved = getBacktestRun(original.runId)!;
  const manifest = saved.params.replay as BacktestReplayManifest;
  expect(manifest.strategy.kind).toBe("generated_dsl");
  expect(manifest.metadata.marketFamily).toBe("stocks");
  expect(manifest.engineParams.commissionRate).toBe(args.commission);
  expect(manifest.engineParams.initialCapital).toBe(args.initialCapitalUsd);
  expect(requests).toBe(1);

  expect((await saveGeneratedStrategy({ ...fixture, name: "Changed slot" })).success).toBe(true);
  revision = 40;
  closeDatabase();
  const replay = await run({ replayRunId: original.runId });
  expect(replay.errorCode).toBeUndefined();
  expect(replay.runId).toBe(original.runId);
  expect(replay.inputsHash).toBe(original.inputsHash);
  expect(replay.evidence).toMatchObject({
    mode: "exact_replay",
    resultDigest: original.evidence?.resultDigest,
    candleDigest: original.evidence?.candleDigest,
  });
  expect(replay.drift?.hasDrift).toBe(false);
  expect(requests).toBe(1);
  expect((await run({ replayRunId: original.runId, commission: 0.5 })).errorCode)
    .toBe("replay_inputs_locked");

  const fresh = await run({ refreshComparedToRunId: original.runId, initialCapitalUsd: 3000 }, context);
  expect(fresh.errorCode).toBeUndefined();
  expect(requests).toBe(2);
  expect(fresh.runId).not.toBe(original.runId);
  expect(fresh.evidence?.changedInputs).toEqual(["candles", "strategy", "costs_or_capital"]);

  const badBuild = recordBacktestRun({
    ...saved, params: { ...saved.params, replay: { ...manifest, buildDigest: "bad-build" } },
  });
  expect((await run({ replayRunId: badBuild.runId })).errorCode).toBe("replay_build_mismatch");
  const badResult = recordBacktestRun({
    ...saved, params: { ...saved.params, replay: { ...manifest, resultDigest: "bad-result" } },
  });
  expect((await run({ replayRunId: badResult.runId })).errorCode).toBe("replay_result_mismatch");
  getDatabase().run("UPDATE systematic_dataset_snapshots SET candles_json = '[]' WHERE snapshot_id = ?",
    [manifest.snapshotId]);
  expect((await run({ replayRunId: original.runId })).errorCode).toBe("replay_dataset_mismatch");
  expect(requests).toBe(2);
}, 30_000);

test("the historical crypto route is pinned too, and older run records cannot claim exact replay", async () => {
  const context = new RequestContext();
  context.set("exchange", {
    exchangeId: "test-replay-crypto",
    displayName: "Offline crypto fixture",
    testConnection: async () => true,
    shouldThrottle: () => false,
    getCandles: async () => bars(),
  });
  const original = await run({ ...args, strategyId: "sma_crossover", symbol: "BTCUSDT", market: "crypto" }, context);
  expect(original.errorCode).toBeUndefined();
  expect(original.evidence?.replayable).toBe(true);
  const saved = getBacktestRun(original.runId)!;
  const manifest = saved.params.replay as BacktestReplayManifest;
  expect(manifest.metadata.marketFamily).toBe("crypto");
  expect((await run({ replayRunId: original.runId })).evidence?.resultDigest)
    .toBe(original.evidence?.resultDigest);
  const legacy = recordBacktestRun({ ...saved, params: { initialCapital: 10_000 } });
  expect((await run({ replayRunId: legacy.runId })).errorCode).toBe("replay_evidence_unavailable");
});
