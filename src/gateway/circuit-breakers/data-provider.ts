/**
 * Circuit Breaker Live Data Provider
 *
 * Computes correlation shock and liquidity gap metrics from live
 * exchange data. Exchange-agnostic — uses the abstract Exchange interface.
 * Degrades gracefully when exchange methods are unsupported.
 */

import type { Exchange } from "../../infra/exchange/types.ts";
import type { OpenPosition } from "../../core/risk-kernel/portfolio-context.ts";
import { createModuleLogger } from "../../infra/logger/index.ts";

const logger = createModuleLogger("circuit-breaker-data");

export interface CircuitBreakerLiveData {
  /** null means the information needed for this metric is unavailable. */
  correlationShockPercent: number | null;
  liquidityGapBps: number | null;
  observedAt: string;
}

/**
 * Detect correlation shock across open positions.
 *
 * Uses 24h ticker data (single bulk call) to check if all positions
 * are moving in the same direction by large amounts — a sign of
 * market-wide stress where diversification breaks down.
 *
 * Returns the average absolute price change when positions are
 * highly correlated (stddev of changes < half the average), or 0
 * when positions are reasonably decorrelated.
 */
export async function computeCorrelationShock(
  exchange: Exchange,
  positions: OpenPosition[],
): Promise<number | null> {
  const symbols = [...new Set(positions.map((position) => position.symbol))];
  if (symbols.length <= 1) return 0;

  try {
    const tickers = await exchange.get24hrTickers();
    const tickerMap = new Map(tickers.map((t) => [t.symbol, t]));

    const changes: number[] = [];
    for (const symbol of symbols) {
      const ticker = tickerMap.get(symbol);
      if (!ticker || !Number.isFinite(ticker.priceChangePercent)) return null;
      changes.push(ticker.priceChangePercent);
    }

    const absChanges = changes.map(Math.abs);
    const avgAbsChange = absChanges.reduce((a, b) => a + b, 0) / absChanges.length;

    // Check if all positions moved the same direction
    const allPositive = changes.every((c) => c >= 0);
    const allNegative = changes.every((c) => c <= 0);
    const sameDirection = allPositive || allNegative;

    // Compute standard deviation of changes
    const mean = changes.reduce((a, b) => a + b, 0) / changes.length;
    const variance = changes.reduce((sum, c) => sum + (c - mean) ** 2, 0) / changes.length;
    const stddev = Math.sqrt(variance);

    // Correlation shock: positions moving together (low stddev) with large magnitude
    // Threshold: stddev < half of average absolute change means high correlation
    if (sameDirection && avgAbsChange > 2 && stddev < avgAbsChange / 2) {
      return avgAbsChange;
    }

    return 0;
  } catch (error) {
    logger.warn("Could not compute correlation shock", {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Compute average liquidity gap (bid-ask spread) across open positions.
 *
 * Calls exchange.getSpread() for each symbol and returns the average
 * spread in basis points. Report unavailable rather than averaging an
 * incomplete set and implicitly declaring the missing positions healthy.
 */
export async function computeLiquidityGap(exchange: Exchange, symbols: string[]): Promise<number | null> {
  const unique = [...new Set(symbols)];
  if (unique.length === 0) return 0;
  const values = await Promise.all(unique.map(async (symbol) => {
    try {
      const spread = await exchange.getSpread(symbol);
      const percent = spread.spreadPercent;
      return Number.isFinite(percent) && percent >= 0 ? percent * 100 : null;
    } catch {
      return null;
    }
  }));
  if (values.some((value) => value === null)) return null;
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0) / unique.length;
}

/**
 * Compute all circuit breaker live data in parallel.
 * Structural zeros are limited to no positions for liquidity and fewer than
 * two distinct positions for correlation, where those measures do not apply.
 */
export async function computeCircuitBreakerLiveData(
  exchange: Exchange,
  positions: OpenPosition[],
): Promise<CircuitBreakerLiveData> {
  const symbols = positions.map((p) => p.symbol);

  const [correlationShockPercent, liquidityGapBps] = await Promise.all([
    computeCorrelationShock(exchange, positions),
    computeLiquidityGap(exchange, symbols),
  ]);

  return { correlationShockPercent, liquidityGapBps, observedAt: new Date().toISOString() };
}
