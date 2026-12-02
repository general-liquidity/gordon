import { expect, it } from "bun:test";
import { mkdtempSync, rmdirSync, unlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordExperiment } from "./experimentJournal.ts";

it("returns a journal receipt only after the experiment is written", () => {
  const dir = mkdtempSync(join(tmpdir(), "gordon-journal-"));
  const file = join(dir, "experiments.jsonl");
  const input = {
    strategyId: "offline-fixture",
    symbol: "FIX",
    timeframe: "1d",
    days: 100,
    hypothesis: "Check the journal boundary",
    verdict: "ELIGIBLE" as const,
    verdictLine: "ELIGIBLE",
    violations: [],
    metricsSummary: {
      totalTrades: 40,
      sharpe: 1,
      calmar: 1,
      maxDrawdown: 5,
      totalReturn: 5,
      winRate: 0.6,
    },
  };
  try {
    const receipt = recordExperiment(input, file);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(receipt);
    expect(() => recordExperiment(input, dir)).toThrow("Backtest experiment was not recorded");
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});
