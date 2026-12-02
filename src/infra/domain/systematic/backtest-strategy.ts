import { strategyRegistry, type StrategyId } from "../../../strategies/index.ts";
import { createStrategyFromDSL } from "../../../strategies/dsl/adapter.ts";
import { validateStrategyDSL, type StrategyDSL } from "../../../strategies/dsl/schema.ts";
import type { runBacktest } from "../../../backtest/engine.ts";
import { loadGeneratedStrategy } from "../../storage/entities/generated-strategies.ts";

export type BacktestStrategy = Parameters<typeof runBacktest>[0];

export type BacktestStrategyIdentity =
  | { kind: "builtin"; id: string }
  | { kind: "generated_dsl"; id: string; dsl: StrategyDSL };

type ResolvedBacktestStrategy = {
  ok: true;
  identity: BacktestStrategyIdentity;
  strategy: BacktestStrategy;
  timeframes: string[];
};

export type BacktestStrategyResolution =
  | ResolvedBacktestStrategy
  | { ok: false; code: "strategy_not_found" | "unsupported_strategy"; error: string };

/** Rehydrate the saved body, not the current contents of the strategy slot. */
export function instantiateBacktestStrategy(
  identity: BacktestStrategyIdentity,
): BacktestStrategyResolution {
  if (identity.kind === "builtin") {
    const strategy = strategyRegistry.get(identity.id as StrategyId);
    if (strategy) return { ok: true, identity, strategy, timeframes: strategy.timeframes };
  } else if (identity.kind === "generated_dsl") {
    const parsed = validateStrategyDSL(identity.dsl);
    if (parsed.data?.id === identity.id && parsed.data) {
      return {
        ok: true,
        identity: { kind: "generated_dsl", id: identity.id, dsl: parsed.data },
        strategy: createStrategyFromDSL(parsed.data),
        timeframes: parsed.data.timeframes,
      };
    }
  }
  return {
    ok: false,
    code: "unsupported_strategy",
    error: 'Cannot execute the saved strategy "' + identity.id + '" as a backtest.',
  };
}

export async function resolveBacktestStrategy(id: string): Promise<BacktestStrategyResolution> {
  if (strategyRegistry.get(id as StrategyId)) {
    return instantiateBacktestStrategy({ kind: "builtin", id });
  }
  const dsl = await loadGeneratedStrategy(id);
  if (dsl) return instantiateBacktestStrategy({ kind: "generated_dsl", id, dsl });
  return {
    ok: false,
    code: "strategy_not_found",
    error: 'Strategy "' + id + '" was not found in the built-in or saved DSL registry.',
  };
}
