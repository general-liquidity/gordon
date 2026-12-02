import {
  attachCumulativeUsageToPromptReport,
  attachUsageToPromptReport,
} from "../context/contextBudget.ts";
import { recordSessionCostUsage } from "../sessionCostLedger.ts";
import { getCostTracker, type CostTracker } from "../../platform/costTracker.ts";
import type { GordonContext } from "../types.ts";
import { readModelUsage, usageTotals } from "./modelUsage.ts";

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  metered: boolean;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export async function resolveNormalizedUsage(usage: unknown): Promise<NormalizedUsage> {
  const units = readModelUsage(await usage);
  const { count, metered } = usageTotals(units);
  const promptTokens = units.input ?? 0;
  const completionTokens = units.output ?? 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: count ?? promptTokens + completionTokens,
    metered,
    ...(units.cacheRead !== null && { cacheReadTokens: units.cacheRead }),
    ...(units.cacheWrite !== null && { cacheWriteTokens: units.cacheWrite }),
    ...(units.reasoning !== null && { reasoningTokens: units.reasoning }),
  };
}

export function recordMeteredModelCost(
  modelId: string | undefined,
  usage: NormalizedUsage,
  tracker?: Pick<CostTracker, "record">,
): boolean {
  if (!modelId || !usage.metered) return false;
  (tracker ?? getCostTracker()).record({
    modelId,
    inputTokens: Math.max(0, usage.promptTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0)),
    outputTokens: usage.completionTokens,
    ...(usage.cacheReadTokens !== undefined && { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens !== undefined && { cacheWriteTokens: usage.cacheWriteTokens }),
  });
  return true;
}

export function recordPromptUsage(
  context: GordonContext,
  threadId: string | undefined,
  usage: NormalizedUsage,
): void {
  const effectiveThreadId = threadId ?? context.threadId;
  if (!usage.metered) return;
  attachUsageToPromptReport(effectiveThreadId, usage);

  const ledger = recordSessionCostUsage({
    threadId: effectiveThreadId ?? "default",
    sessionId: context.threadId,
    resourceId: context.userId,
    provider: context.config.modelConfig?.provider ?? process.env.GORDON_PROVIDER,
    model: context.config.modelConfig?.model ?? process.env.GORDON_MODEL ?? null,
    ...usage,
  });

  attachCumulativeUsageToPromptReport(effectiveThreadId, {
    requestCount: ledger.requestCount,
    promptTokens: ledger.promptTokens,
    completionTokens: ledger.completionTokens,
    totalTokens: ledger.totalTokens,
    updatedAt: ledger.updatedAt,
  });
}
