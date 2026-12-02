import { describe, expect, it, mock } from "bun:test";
import { recordMeteredModelCost, resolveNormalizedUsage } from "./UsageTracker.ts";

describe("metered model spend", () => {
  it("uses the provider's actual prompt and completion counts", async () => {
    const record = mock(() => ({}) as never);
    const usage = await resolveNormalizedUsage(
      Promise.resolve({ inputTokens: 24, outputTokens: 11 }),
    );
    expect(usage.totalTokens).toBe(35);
    expect(recordMeteredModelCost("fixture-model", usage, { record })).toBe(true);
    expect(record).toHaveBeenCalledWith({
      modelId: "fixture-model",
      inputTokens: 24,
      outputTokens: 11,
    });
  });

  it("does not turn absent or partial token counts into a zero-cost call", async () => {
    const record = mock(() => ({}) as never);
    for (const raw of [undefined, { inputTokens: 21 }, { inputTokens: 5, outputTokens: NaN }]) {
      expect(
        recordMeteredModelCost("fixture-model", await resolveNormalizedUsage(raw), { record }),
      ).toBe(false);
    }
    expect(record).not.toHaveBeenCalled();
  });
});
