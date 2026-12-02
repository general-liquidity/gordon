import { describe, expect, it } from "bun:test";
import type { BacktestMetrics } from "../../../backtest/types.ts";
import { computeValidationSummary } from "./service.ts";

type SummaryInput = Parameters<typeof computeValidationSummary>[0];

const base: SummaryInput = {
  strategyId: "fixture",
  strategyName: "Fixture",
  marketFamily: "crypto",
  quality: {
    qualityScore: 100,
    coveragePercent: 100,
    expectedCandles: 200,
    actualCandles: 200,
    gapCount: 0,
    duplicateCount: 0,
    stale: false,
    warnings: [],
  },
  metrics: { sharpeRatio: 2, maxDrawdown: 5, totalTrades: 40 } as BacktestMetrics,
  datasetSnapshotId: "snapshot-fixture",
  backtestResultId: "backtest-fixture",
};

const measured: SummaryInput = {
  ...base,
  walkForward: {
    windows: [{}],
    stability: { robustnessScore: 95, verdict: "good" },
    aggregatedMetrics: { avgSharpeRatio: 2, avgReturn: 0.1, totalTrades: 40 },
  } as unknown as SummaryInput["walkForward"],
  monteCarlo: {
    robustness: { score: 95, verdict: "good" },
    riskMetrics: { riskOfRuin: 0 },
    scenarios: { profitProbability: 0.95 },
  } as unknown as SummaryInput["monteCarlo"],
  overfitting: {
    overfitScore: 1,
    severity: "low",
    isLikelyOverfit: false,
  } as SummaryInput["overfitting"],
  biasDiagnostics: {
    score: 93,
    status: "passed",
    blockerCount: 0,
    warningCount: 0,
    notes: [],
    checks: [{ name: "fixture", status: "passed", score: 93, detail: "Pass", blocker: false }],
  },
};

describe("systematic eligibility", () => {
  it("does not promote when required robustness evidence was skipped or failed to run", () => {
    const result = computeValidationSummary(base);
    for (const name of ["walk_forward", "monte_carlo", "overfitting", "bias_diagnostics"]) {
      expect(result.gates.find((gate) => gate.name === name)).toMatchObject({
        outcome: "unavailable",
        role: "required",
        passed: false,
      });
    }
    expect(result.liveEligible).toBe(false);
  });

  it("cannot average away a failed drawdown gate", () => {
    const result = computeValidationSummary({
      ...measured,
      metrics: { ...base.metrics, maxDrawdown: 32 },
    });
    expect(result.gates.find((gate) => gate.name === "drawdown_control")?.outcome).toBe("fail");
    expect(result.status).toBe("failed");
    expect(result.liveEligible).toBe(false);
  });

  it("requires a retained input snapshot even when every measurement passes", () => {
    const complete = computeValidationSummary(measured);
    expect(complete.gates.every((gate) => gate.outcome === "pass")).toBe(true);
    expect(complete.liveEligible).toBe(true);
    expect(
      computeValidationSummary({ ...measured, datasetSnapshotId: undefined }).liveEligible,
    ).toBe(false);
  });
});
