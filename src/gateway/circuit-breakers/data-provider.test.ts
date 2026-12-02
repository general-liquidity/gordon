import { expect, test } from "bun:test";
import { evaluateBaselineCircuitBreakers } from "./baseline.ts";
import { computeCircuitBreakerLiveData } from "./data-provider.ts";
import type { OpenPosition } from "../../core/risk-kernel/portfolio-context.ts";
import type { Exchange } from "../../infra/exchange/types.ts";

const position = (symbol: string): OpenPosition => ({
  symbol, side: "long", size: 2, entryPrice: 1, currentPrice: 1, unrealizedPnL: 0,
  exchangeId: "test-exchange",
});

test("partial coverage is unavailable, rather than a fabricated healthy zero", async () => {
  const exchange = {
    get24hrTickers: async () => [{ symbol: "ETHUSDT", priceChangePercent: 20 }],
    getSpread: async (symbol: string) => {
      if (symbol === "BTCUSDT") throw new Error("fixture spread missing");
      return { spreadPercent: 0.1 };
    },
  } as unknown as Exchange;
  const live = await computeCircuitBreakerLiveData(exchange, [position("BTCUSDT"), position("ETHUSDT")]);
  const result = evaluateBaselineCircuitBreakers({
    ...live,
    portfolioDrawdownPercent: 25,
    maxPortfolioDrawdownPercent: 15,
    maxCorrelationShockPercent: 15,
    maxLiquidityGapBps: 250,
  });
  expect(result.unavailable).toEqual(["correlation_shock", "liquidity_gap"]);
  expect(result.triggers.map((trigger) => trigger.name)).toEqual(["portfolio_drawdown"]);
  expect(result.open).toBe(true);
  expect(Number.isFinite(Date.parse(live.observedAt))).toBe(true);
});

test("no positions is a structural zero and issues no market request", async () => {
  const result = await computeCircuitBreakerLiveData({} as Exchange, []);
  expect(result.correlationShockPercent).toBe(0);
  expect(result.liquidityGapBps).toBe(0);
});
