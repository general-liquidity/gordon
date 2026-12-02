import { expect, it, spyOn } from "bun:test";
import { getCryptoNewsHeadlinesTool } from "../news/news.ts";
import { getStockNewsHeadlinesTool } from "../news/stockNews.ts";
import { getNewsTool } from "./data.ts";

it("combines and bounds both feeds without describing a publication cutoff as a historical archive", async () => {
  const crypto = spyOn(getCryptoNewsHeadlinesTool, "execute").mockResolvedValue({
    headlines: [
      { title: "Future", publishedAt: "2026-03-01T00:00:00Z" },
      { title: "Crypto", publishedAt: "2026-01-02T00:00:00Z" },
    ],
  } as never);
  const stock = spyOn(getStockNewsHeadlinesTool, "execute").mockResolvedValue({
    headlines: [{ title: "Stock", publishedAt: "2026-01-03T00:00:00Z" }, { title: "Unknown time" }],
  } as never);
  try {
    const execute = getNewsTool.execute!;
    const result = await execute(
      { source: "all", asOf: "2026-02-01T00:00:00Z", limit: 2 },
      {} as Parameters<typeof execute>[1],
    );
    expect(result).toMatchObject({
      items: [{ title: "Stock" }, { title: "Crypto" }],
      observationBasis: "current_feed_publication_cutoff",
      coverage: "served",
    });
    stock.mockRejectedValueOnce(new Error("Fixture feed unavailable"));
    expect(
      await execute(
        { source: "all", asOf: "2026-02-01T00:00:00Z" },
        {} as Parameters<typeof execute>[1],
      ),
    ).toMatchObject({
      items: [{ title: "Crypto" }],
      coverage: "partial",
      unavailableSources: ["stocks"],
    });
  } finally {
    crypto.mockRestore();
    stock.mockRestore();
  }
});
