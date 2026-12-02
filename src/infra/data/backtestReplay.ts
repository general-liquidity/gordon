import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BacktestConfig, BacktestParams, BacktestResult, OHLC } from "../../backtest/types.ts";
import type { HistoricalFetchMetadata } from "../../backtest/data/historical.ts";
import type { BacktestStrategyIdentity } from "../domain/systematic/backtest-strategy.ts";
import type { SimulationRealismProfile } from "../domain/systematic/types.ts";
import { GORDON_VERSION } from "../../version.ts";

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    field && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : field,
  );
}

export function digestBacktestEvidence(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function* sourceFiles(root: string, path = ""): Generator<string> {
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const relative = path ? path + "/" + entry.name : entry.name;
    if (entry.isDirectory()) yield* sourceFiles(root, relative);
    if (entry.isFile() && /\.(?:ts|tsx|js|json)$/.test(entry.name) &&
      !/\.(?:test|spec)\.[^.]+$/.test(entry.name)) {
      yield relative;
    }
  }
}

let buildDigest: Promise<string> | undefined;

/** A same-version release can still behave differently. Match actual runnable bytes. */
export function backtestBuildDigest(): Promise<string> {
  buildDigest ??= (async () => {
    const hash = createHash("sha256").update(GORDON_VERSION).update("\0").update(Bun.version);
    const path = import.meta.path;
    if (path.endsWith("backtestReplay.ts") && existsSync(path)) {
      const sourceRoot = resolve(import.meta.dir, "../..");
      const files = Array.from(sourceFiles(sourceRoot));
      for (let offset = 0; offset < files.length; offset += 64) {
        const batch = files.slice(offset, offset + 64);
        const contents = await Promise.all(batch.map((file) => Bun.file(join(sourceRoot, file)).bytes()));
        for (let index = 0; index < batch.length; index++) {
          hash.update(batch[index]!).update("\0").update(contents[index]!).update("\0");
        }
      }
      for (const name of ["package.json", "bun.lock", "bun.lockb", "package-lock.json"]) {
        const file = join(sourceRoot, "..", name);
        if (existsSync(file)) hash.update(name).update("\0").update(readFileSync(file));
      }
    } else {
      const artifact = existsSync(path) ? path : process.execPath;
      for await (const bytes of createReadStream(artifact)) hash.update(bytes);
    }
    return hash.digest("hex");
  })();
  return buildDigest;
}

export interface BacktestReplayManifest {
  version: 1;
  buildDigest: string;
  strategy: BacktestStrategyIdentity;
  config: BacktestConfig;
  realism: SimulationRealismProfile;
  engineParams: Pick<BacktestParams, "initialCapital" | "commissionRate" | "slippageRate" |
    "executionLagBars" | "spreadRate" | "marketImpactRate">;
  metadata: HistoricalFetchMetadata;
  snapshotId: string;
  candleDigest: string;
  resultDigest: string;
}

/** Remove process/run metadata, retaining every deterministic engine result. */
export function backtestResultDigest(result: BacktestResult): string {
  return digestBacktestEvidence({
    strategyName: result.strategyName,
    config: result.config,
    metrics: result.metrics,
    trades: result.trades,
    equityCurve: result.equityCurve,
    drawdownCurve: result.drawdownCurve,
    startDate: result.startDate,
    endDate: result.endDate,
  });
}

export function backtestCandleDigest(candles: OHLC[]): string {
  return digestBacktestEvidence(candles);
}
