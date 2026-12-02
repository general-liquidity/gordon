import {
  attachCumulativeUsageToPromptReport,
  attachUsageToPromptReport,
} from "../context/contextBudget.ts";
import { recordSessionCostUsage } from "../sessionCostLedger.ts";
import { getCostTracker, type CostTracker } from "../../platform/costTracker.ts";
import type { GordonContext } from "../types.ts";

export interface NormalizedUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  metered: boolean;
}

export async function resolveNormalizedUsage(
  usage:
    | { inputTokens?: number; outputTokens?: number; totalTokens?: number }
    | Promise<{ inputTokens?: number; outputTokens?: number; totalTokens?: number }>
    | undefined,
): Promise<NormalizedUsage> {
  if (!usage) {
    return {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      metered: false,
    };
  }

  const usageData = await usage;
  const valid = (value: number | undefined): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const promptTokens = valid(usageData.inputTokens) ? usageData.inputTokens : 0;
  const completionTokens = valid(usageData.outputTokens) ? usageData.outputTokens : 0;
  return {
    promptTokens,
    completionTokens,
    totalTokens: valid(usageData.totalTokens)
      ? usageData.totalTokens
      : promptTokens + completionTokens,
    metered: valid(usageData.inputTokens) && valid(usageData.outputTokens),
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
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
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
