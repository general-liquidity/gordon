import { describe, expect, it } from "bun:test";

import { createEnvelopeMeta } from "../protocol/envelope.ts";
import { GatewayRuntime } from "./gateway-runtime.ts";
import { SessionRuntimeFactory } from "../../runtime/index.ts";
import { RuntimePersistence } from "../../runtime/persistence/RuntimePersistence.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("GatewayRuntime integration", () => {
  it("evaluates a priced GBP-only snapshot without asking for an instrument mark or spread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gordon-gateway-gbp-"));
    const persistence = new RuntimePersistence({ baseDir: dir });
    const calls = { prices: 0, spreads: 0 };
    let gbpTotal = 20;
    const context = {
      userId: "fixture-user",
      config: { permissionMode: "strict", riskManagement: { maxDrawdownPercent: 101 } },
      exchange: {
        exchangeId: "ccxt:kraken",
        connectionIdentity: "gbp-gateway-test",
        getFullAccountDetails: async () => ({
          totalUsdtValue: gbpTotal * 1.25,
          nonZeroBalances: [{ asset: "GBP", total: gbpTotal, free: gbpTotal, locked: 0 }],
          valuationMarks: { GBP: { symbol: "GBPUSD", quotePerUnit: 1.25 } },
        }),
        getPrice: async () => {
          calls.prices++;
          throw new Error("GBP cash must not fetch a separate instrument mark");
        },
        getSpread: async () => {
          calls.spreads++;
          throw new Error("GBP cash must not be used as an open position");
        },
      },
    };
    const resolveContext = async () => context as any;
    const factory = new SessionRuntimeFactory({ persistence, resolveContext });
    try {
      const runtime = new GatewayRuntime({ sessionRuntimeFactory: factory, resolveContext });
      const handler = (runtime as any).handlers.get("circuit_breaker.evaluate");
      const request = {
        meta: createEnvelopeMeta({ sessionId: "gbp-fixture", source: "daemon" }),
        command: { type: "circuit_breaker.evaluate", payload: {} },
      };
      const baseline = await handler(request);
      expect(baseline.drawdown.accountPercent).toBe(0);
      gbpTotal = 16;
      const report = await handler(request);
      expect(report.tripped).toBe(false);
      expect(report.triggers).toEqual([]);
      expect(calls).toEqual({ prices: 0, spreads: 0 });
      expect(report.drawdown.basis).toBe("observed_venue_equity");
      expect(report.drawdown.accountPercent).toBeCloseTo(20);
      expect(report.drawdown.strategyRuntimePercent).not.toBe(report.drawdown.accountPercent);
      expect(report.drawdown.snapshotTrackerScope).toBe("process");
      expect(report.evaluated).toBe(true);
      expect(report.unavailable).toEqual([]);
    } finally {
      factory.dispose();
      persistence.close();
    }
  });

  it("records bridge ingress into the shared runtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gordon-gateway-runtime-"));
    const persistence = new RuntimePersistence({ baseDir: dir });
    let sessionRuntimeFactory: SessionRuntimeFactory | null = null;
    try {
      sessionRuntimeFactory = new SessionRuntimeFactory({
        persistence,
        resolveContext: async ({ session }) =>
          ({
            userId: session.resourceId ?? "user-1",
            config: { permissionMode: "ask" },
          }) as any,
      });

      const runtime = new GatewayRuntime({
        sessionRuntimeFactory,
        resolveContext: async () =>
          ({
            userId: "user-1",
            config: { permissionMode: "ask" },
          }) as any,
      });

      const envelope = {
        meta: createEnvelopeMeta({
          sessionId: "app",
          source: "agent",
          idempotencyKey: `test_${Date.now()}`,
        }),
        command: {
          type: "runtime.background_status",
          payload: {},
        },
      };
      const handler = (runtime as any).handlers.get("runtime.background_status") as (
        input: typeof envelope,
      ) => Promise<unknown>;
      const response = await handler(envelope);
      expect(response).toBeDefined();

      const sessionRuntime = sessionRuntimeFactory.get("app", { sessionId: "app" });
      expect(sessionRuntime.getBridgeSessions().recent.length).toBeGreaterThan(0);
      expect(sessionRuntime.getState().remote.connectionStatus).toBe("connected");
    } finally {
      sessionRuntimeFactory?.dispose();
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
