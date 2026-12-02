/**
 * Portfolio Context
 *
 * Provides a snapshot of the current portfolio state required by the
 * Risk Kernel to evaluate orders. Can be built from an exchange adapter
 * (live data) or from cached local state (faster, for backtesting).
 */

import { z } from "zod";
import { createModuleLogger } from "../../infra/logger/index.ts";
import type { Exchange } from "../../infra/exchange/types.ts";
import type { BrokerAdapter } from "../../infra/broker/types.ts";
import { isFiatCurrency } from "../../infra/safety/assetClassInference.ts";
import { dailyLimitTracker } from "../risk-management/daily-limits.ts";
import { drawdownTracker } from "../risk-management/drawdown-tracker.ts";

const logger = createModuleLogger("portfolio-context");

// ============================================================================
// Types
// ============================================================================

export const OpenPositionSchema = z.object({
  symbol: z.string(),
  side: z.enum(["long", "short"]),
  size: z.number(),
  entryPrice: z.number(),
  currentPrice: z.number(),
  unrealizedPnL: z.number(),
  exchangeId: z.string(),
});

export type OpenPosition = z.infer<typeof OpenPositionSchema>;

export const PortfolioContextSchema = z.object({
  totalEquity: z.number(),
  availableBalance: z.number(),
  openPositions: z.array(OpenPositionSchema),
  todayPnL: z.number(),
  todayTradeCount: z.number(),
  currentDrawdown: z.number(),
  peakEquity: z.number(),
});

export type PortfolioContext = z.infer<typeof PortfolioContextSchema>;

/**
 * Cached portfolio state for fast context building (backtesting, offline)
 */
export interface CachedPortfolioState {
  totalEquity: number;
  availableBalance: number;
  openPositions: OpenPosition[];
  todayPnL: number;
  todayTradeCount: number;
  peakEquity: number;
}

// ============================================================================
// Portfolio Context Builder
// ============================================================================

export class PortfolioContextBuilder {
  /**
   * Build portfolio context from live exchange data.
   * Queries the exchange adapter for account info, balances, and open orders,
   * then combines with local tracking state (daily PnL, drawdown).
   */
  async buildFromExchange(adapter: Exchange): Promise<PortfolioContext> {
    try {
      // Fetch account details (includes total value calculation)
      const accountDetails = await adapter.getFullAccountDetails();
      const totalEquity = accountDetails.totalUsdtValue;

      const stableAssets = ["USD", "USDT", "USDC", "BUSD", "FDUSD", "DAI"];
      // The account snapshot already carries free/locked totals. Re-querying
      // each stable asset can mix timestamps and used to swallow an adapter
      // failure as a fabricated zero cash balance.
      let availableBalance = accountDetails.nonZeroBalances
        .filter((balance) => stableAssets.includes(balance.asset))
        .reduce((sum, balance) => sum + balance.free, 0);

      // Build open positions from non-stable balances
      const openPositions: OpenPosition[] = [];
      const nonStable = accountDetails.nonZeroBalances.filter(
        (b) => !stableAssets.includes(b.asset) && b.total > 0,
      );

      const unpriced: Error[] = [];
      for (const balance of nonStable) {
        try {
          const mark = accountDetails.valuationMarks
            ? Object.hasOwn(accountDetails.valuationMarks, balance.asset)
              ? accountDetails.valuationMarks[balance.asset]
              : undefined
            : {
                symbol: `${balance.asset}USDT`,
                quotePerUnit: await adapter.getPrice(`${balance.asset}USDT`),
              };
          if (!mark || !Number.isFinite(mark.quotePerUnit) || mark.quotePerUnit <= 0) {
            throw new Error("Missing or non-positive valuation mark");
          }
          const { symbol, quotePerUnit: currentPrice } = mark;
          if (isFiatCurrency(balance.asset)) {
            availableBalance += balance.free * currentPrice;
            continue;
          }
          const positionValue = balance.total * currentPrice;

          // Only include positions with meaningful value (> $1)
          if (positionValue > 1) {
            openPositions.push({
              symbol,
              side: "long", // Spot exchange = always long
              size: balance.total,
              entryPrice: 0, // Not available from exchange balance alone
              currentPrice,
              unrealizedPnL: 0, // Cannot calculate without entry price
              exchangeId: adapter.exchangeId,
            });
          }
        } catch (error) {
          // Omitting a positive balance from the risk snapshot makes
          // concentration and leverage look safer than they are. A missing
          // mark therefore invalidates the whole live snapshot.
          unpriced.push(
            new Error(
              `Could not price positive ${balance.asset} balance`,
              error instanceof Error ? { cause: error } : undefined,
            ),
          );
        }
      }
      if (unpriced.length > 0) {
        throw new AggregateError(unpriced, "Live portfolio contains unpriced positive balances");
      }

      // Get daily PnL and drawdown from local trackers
      const dailyStatus = dailyLimitTracker.getStatus(totalEquity);
      const todayPnL = dailyStatus.totalPnL;
      const todayTradeCount = dailyLimitTracker.getTodaysTrades().length;

      // Update drawdown tracker with current equity
      drawdownTracker.updateBalance(totalEquity);
      const ddStatus = drawdownTracker.getStatus();
      const currentDrawdown = ddStatus.drawdownPercent;
      const peakEquity = ddStatus.peakBalance;

      const context: PortfolioContext = {
        totalEquity,
        availableBalance,
        openPositions,
        todayPnL,
        todayTradeCount,
        currentDrawdown,
        peakEquity: peakEquity > 0 ? peakEquity : totalEquity,
      };

      logger.debug("Portfolio context built from exchange", {
        totalEquity: totalEquity.toFixed(2),
        availableBalance: availableBalance.toFixed(2),
        openPositions: openPositions.length,
        todayPnL: todayPnL.toFixed(2),
        currentDrawdown: currentDrawdown.toFixed(2),
      });

      return PortfolioContextSchema.parse(context);
    } catch (error) {
      logger.error("Failed to build portfolio context from exchange", error as Error);
      throw error;
    }
  }

  async buildFromBroker(adapter: BrokerAdapter): Promise<PortfolioContext> {
    try {
      const [account, positions] = await Promise.all([
        adapter.getAccount(),
        adapter.getPositions(),
      ]);

      const totalEquity = account.portfolioValue;
      const availableBalance = account.buyingPower || account.cash;
      const openPositions: OpenPosition[] = positions.map((position) => ({
        symbol: position.symbol,
        side: position.side,
        size: position.qty,
        entryPrice: position.avgEntryPrice,
        currentPrice:
          position.qty !== 0 ? position.marketValue / position.qty : position.avgEntryPrice,
        unrealizedPnL: position.unrealizedPl,
        exchangeId: adapter.brokerId,
      }));

      const dailyStatus = dailyLimitTracker.getStatus(totalEquity);
      const todayPnL = dailyStatus.totalPnL;
      const todayTradeCount = dailyLimitTracker.getTodaysTrades().length;

      drawdownTracker.updateBalance(totalEquity);
      const ddStatus = drawdownTracker.getStatus();
      const currentDrawdown = ddStatus.drawdownPercent;
      const peakEquity = ddStatus.peakBalance;

      return PortfolioContextSchema.parse({
        totalEquity,
        availableBalance,
        openPositions,
        todayPnL,
        todayTradeCount,
        currentDrawdown,
        peakEquity: peakEquity > 0 ? peakEquity : totalEquity,
      });
    } catch (error) {
      logger.error("Failed to build portfolio context from broker", error as Error);
      throw error;
    }
  }

  async buildFromVenue(adapter: Exchange | BrokerAdapter): Promise<PortfolioContext> {
    if ("exchangeId" in adapter) {
      return this.buildFromExchange(adapter);
    }
    return this.buildFromBroker(adapter);
  }

  /**
   * Build portfolio context from cached/local state.
   * Faster than querying the exchange -- used in backtesting or when
   * exchange data is already available in memory.
   */
  buildFromCache(state: CachedPortfolioState): PortfolioContext {
    const drawdownAmount = state.peakEquity - state.totalEquity;
    const currentDrawdown = state.peakEquity > 0 ? (drawdownAmount / state.peakEquity) * 100 : 0;

    const context: PortfolioContext = {
      totalEquity: state.totalEquity,
      availableBalance: state.availableBalance,
      openPositions: state.openPositions,
      todayPnL: state.todayPnL,
      todayTradeCount: state.todayTradeCount,
      currentDrawdown: Math.max(0, currentDrawdown),
      peakEquity: state.peakEquity,
    };

    logger.debug("Portfolio context built from cache", {
      totalEquity: state.totalEquity.toFixed(2),
      openPositions: state.openPositions.length,
    });

    return PortfolioContextSchema.parse(context);
  }
}

/** Default singleton instance */
export const portfolioContextBuilder = new PortfolioContextBuilder();
