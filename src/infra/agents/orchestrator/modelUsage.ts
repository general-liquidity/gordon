export interface ModelUsageUnits {
  input: number | null;
  output: number | null;
  total: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
}

export const usageRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

function amount(...candidates: unknown[]): number | null {
  for (const value of candidates) if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  return null;
}

/** Preserve missing fields and provider token buckets. Reasoning is not billed a second time. */
export function readModelUsage(value: unknown): ModelUsageUnits {
  const raw = usageRecord(value);
  const input = usageRecord(raw?.inputTokens);
  const output = usageRecord(raw?.outputTokens);
  const iDetails = usageRecord(raw?.inputTokenDetails);
  const oDetails = usageRecord(raw?.outputTokenDetails);
  return {
    input: amount(raw?.inputTokens, input?.total, raw?.promptTokens),
    output: amount(raw?.outputTokens, output?.total, raw?.completionTokens),
    total: amount(raw?.totalTokens),
    cacheRead: amount(iDetails?.cacheReadTokens, iDetails?.cacheRead, input?.cacheRead, raw?.cachedInputTokens),
    cacheWrite: amount(iDetails?.cacheWriteTokens, iDetails?.cacheWrite, input?.cacheWrite, raw?.cacheWriteTokens),
    reasoning: amount(oDetails?.reasoningTokens, oDetails?.reasoning, output?.reasoning, raw?.reasoningTokens),
  };
}

export function usageTotals(usage: ModelUsageUnits) {
  const metered = usage.input !== null && usage.output !== null;
  const count = usage.total ?? (metered ? usage.input! + usage.output! : null);
  return { metered, count };
}
