export type CircuitBreakerName = "portfolio_drawdown" | "correlation_shock" | "liquidity_gap";

export interface CircuitBreakerTrigger {
  name: CircuitBreakerName;
  current: number;
  threshold: number;
  message: string;
}

export interface BaselineCircuitBreakerInput {
  portfolioDrawdownPercent: number | null;
  maxPortfolioDrawdownPercent: number;
  correlationShockPercent: number | null;
  maxCorrelationShockPercent: number;
  liquidityGapBps: number | null;
  maxLiquidityGapBps: number;
}

export interface BaselineCircuitBreakerResult {
  open: boolean;
  triggers: CircuitBreakerTrigger[];
  unavailable: CircuitBreakerName[];
}

export function evaluateBaselineCircuitBreakers(
  input: BaselineCircuitBreakerInput,
): BaselineCircuitBreakerResult {
  const triggers: CircuitBreakerTrigger[] = [];
  const unavailable: CircuitBreakerName[] = [];

  if (input.portfolioDrawdownPercent === null || !Number.isFinite(input.portfolioDrawdownPercent)) {
    unavailable.push("portfolio_drawdown");
  } else if (input.portfolioDrawdownPercent >= input.maxPortfolioDrawdownPercent) {
    triggers.push({
      name: "portfolio_drawdown",
      current: input.portfolioDrawdownPercent,
      threshold: input.maxPortfolioDrawdownPercent,
      message: "Portfolio drawdown threshold exceeded.",
    });
  }

  if (input.correlationShockPercent === null || !Number.isFinite(input.correlationShockPercent)) {
    unavailable.push("correlation_shock");
  } else if (input.correlationShockPercent >= input.maxCorrelationShockPercent) {
    triggers.push({
      name: "correlation_shock",
      current: input.correlationShockPercent,
      threshold: input.maxCorrelationShockPercent,
      message: "Correlation shock threshold exceeded.",
    });
  }

  if (input.liquidityGapBps === null || !Number.isFinite(input.liquidityGapBps)) {
    unavailable.push("liquidity_gap");
  } else if (input.liquidityGapBps >= input.maxLiquidityGapBps) {
    triggers.push({
      name: "liquidity_gap",
      current: input.liquidityGapBps,
      threshold: input.maxLiquidityGapBps,
      message: "Liquidity gap threshold exceeded.",
    });
  }

  return {
    open: triggers.length > 0,
    triggers,
    unavailable,
  };
}
