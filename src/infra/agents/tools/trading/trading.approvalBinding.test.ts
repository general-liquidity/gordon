import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestContext } from "@mastra/core/request-context";
import type { Plan } from "../../../../types/plan.ts";
import { setDatabasePathForTesting, getDatabase } from "../../../storage/database.ts";
import {
  createPlan,
  getPlan,
  updatePlan,
  computePlanContentHash,
  getApprovedContentHash,
} from "../../../storage/entities/plans.ts";
import { resetAllKillSwitches } from "../../../safety/killSwitches.ts";
import { resetSessionWipRegistryForTesting } from "../../../safety/wipSessionRegistry.ts";
import { approvePlanTool, executePlanTool } from "./trading.ts";
import { verifyPlanTool } from "../surface/plan.ts";
import { getGordonContext } from "../types.ts";
import {
  beginPlanVerification, checkPlanExecutionAuthorization, completePlanVerification,
  planApprovalReview, planAuthorizationScope, readLatestPlanAuthorization, type PlanApprovalIntent,
} from "../../../storage/entities/planAuthorizations.ts";
import { PermissionEngine } from "../../../../runtime/permissions/PermissionEngine.ts";
import { RuntimeStore } from "../../../../runtime/state/RuntimeStore.ts";
import { createDefaultRuntimeSessionState } from "../../../../runtime/state/SessionState.ts";
import { evaluateRuntimeToolPolicy } from "../../../../runtime/tools/ToolPolicy.ts";

const dbPath = join(tmpdir(), `gordon-trading-binding-${process.pid}-${Date.now()}.db`);

beforeAll(() => {
  setDatabasePathForTesting(dbPath);
});

afterAll(() => {
  setDatabasePathForTesting(null);
  for (const suffix of ["", "-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch {
      /* ignore */
    }
  }
});

beforeEach(() => {
  // Re-assert this file's DB path before every test. The database path is a
  // process-global; on CI a concurrently-scheduled test file can swap it out
  // from under us between our tests, which would point our reads at the wrong
  // (or a missing-schema) database and fail approval/execution. Re-setting it
  // per test makes this file immune to any cross-file global-path stomping.
  setDatabasePathForTesting(dbPath);
  resetAllKillSwitches();
  // The WIP-limit gate is default-ON and consults a process-wide session
  // registry singleton. A prior suite that executes a plan leaves activated
  // entries there; under a shared-process run that leak can trip execute_plan's
  // WIP gate (which fires before the allocation/price gates these tests assert
  // on) and mask the expected error. Reset it so each test starts with a clean
  // registry, this does not touch the approval-binding guard, only WIP state.
  resetSessionWipRegistryForTesting();
});

const RATIONALE = "User confirmed plan, entry trigger hit, no regime conflict";
const engine = new PermissionEngine(new RuntimeStore(createDefaultRuntimeSessionState("approval-binding-fixture")));

function planFixture(
  overrides: Partial<Omit<Plan, "id" | "createdAt">> = {},
): Omit<Plan, "id" | "createdAt"> {
  return {
    symbol: "BTCUSDT",
    direction: "long",
    strategy: "support_bounce",
    allocation: { currency: "USDT", amount: 1000, percentOfPortfolio: 0.01 },
    entry: { type: "limit", price: 50_000 },
    dca: null,
    grid: null,
    stopLoss: { price: 49_000 },
    takeProfit: [{ price: 52_000, percentToSell: 1 }],
    reasoning: "approval binding test plan",
    status: "DRAFT",
    ...overrides,
  };
}

function makeExecContext(
  options: { quote?: number; portfolioValue?: number; maxAllocationPerTrade?: number; account?: string; thread?: string } = {},
) {
  const requestContext = new RequestContext();
  requestContext.set("exchange", {
    exchangeId: "binance",
    connectionIdentity: options.account ?? "approval-binding-fixture",
    displayName: "Mock Binance",
    isSandbox: true,
    getPrice: async () => options.quote ?? 50_000,
    getBalance: async (asset: string) => (asset === "USDT" ? 50_000 : 0),
    getFullAccountDetails: async () => ({
      accountInfo: {
        canTrade: true,
        canWithdraw: false,
        canDeposit: true,
        accountType: "SPOT",
        balances: [],
        updateTime: Date.now(),
      },
      totalUsdtValue: options.portfolioValue ?? 100_000,
      nonZeroBalances: [{ asset: "USDT", free: 50_000, locked: 0, total: 50_000 }],
    }),
    get24hrTickers: async () => [],
    getSpread: async () => ({
      spread: 1,
      spreadPercent: 0.001,
      bidPrice: (options.quote ?? 50_000) - 0.5,
      askPrice: (options.quote ?? 50_000) + 0.5,
    }),
  });
  requestContext.set("config", {
    permissionMode: "ask",
    preferences: {
      maxAllocationPerTrade: options.maxAllocationPerTrade ?? 0.2,
      cashReservePercent: 0.2,
    },
  });
  requestContext.set("portfolioValue", options.portfolioValue ?? 100_000);
  requestContext.set("availableCash", 50_000);
  requestContext.set("userId", "operator-fixture");
  requestContext.set("threadId", options.thread ?? "approval-fixture-thread");
  requestContext.set("runtime", {
    runtimeId: "approval-binding-fixture",
    getApprovalAuthority: (context: Parameters<PermissionEngine["captureAuthority"]>[0]) => engine.captureAuthority(context),
    consumePlanApproval: engine.consumePlanApproval.bind(engine),
  });
  return { requestContext };
}

async function submitApproval(input: PlanApprovalIntent, ctx = makeExecContext()) {
  return await (
    approvePlanTool as unknown as {
      execute: (
        input: PlanApprovalIntent,
        ctx: unknown,
      ) => Promise<{ success: boolean; error?: string }>;
    }
  ).execute(input, ctx);
}

async function authorize(planId: string, verificationId: string, ctx = makeExecContext()) {
  const input = { planId, verificationId, rationale: RATIONALE, overrideVerifyVerdict: true };
  const gordon = getGordonContext(ctx)!;
  const policy = await evaluateRuntimeToolPolicy("approve_plan", gordon);
  const evaluation = await engine.evaluate("approve_plan", gordon, policy, input);
  if (!evaluation.request || evaluation.status !== "pending") throw new Error(evaluation.reason);
  const operatorDecision = engine.approve(evaluation.request.id, { actor: "test-operator", persist: true });
  expect(operatorDecision?.decisionSource).toBe("human");
  expect(engine.listRules().some((rule) => rule.toolName === "approve_plan")).toBe(false);
  return submitApproval(input, ctx);
}

async function approve(planId: string) {
  const ctx = makeExecContext();
  const plan = getPlan(planId)!;
  const scope = planAuthorizationScope(getGordonContext(ctx))!;
  const verification = beginPlanVerification(plan, scope);
  if (!verification) return submitApproval({ planId, verificationId: crypto.randomUUID(), rationale: RATIONALE }, ctx);
  completePlanVerification(verification, {
    verdict: "approve", warnings: [], quote: { price: 50_000, observedAt: Date.now() },
  });
  return authorize(planId, verification.id, ctx);
}

async function exec(planId: string, ctxOptions: Parameters<typeof makeExecContext>[0] = {}) {
  return await (
    executePlanTool as unknown as {
      execute: (
        input: { planId: string; rationale: string },
        ctx: unknown,
      ) => Promise<{ success: boolean; error?: string }>;
    }
  ).execute({ planId, rationale: RATIONALE }, makeExecContext(ctxOptions));
}

describe("approve_plan content binding", () => {
  test("real verification records quote, policy, and a one-shot human approval; narration is not approval", async () => {
    const plan = createPlan(planFixture());
    const ctx = makeExecContext();
    const verify = verifyPlanTool.execute as (args: { planId: string }, context: unknown) => Promise<{ verificationId: string; verdict: string }>;
    const verification = await verify({ planId: plan.id }, ctx);
    const { verificationId } = verification;
    expect(verificationId).toBeDefined();
    expect(verification.verdict).not.toBe("reject");
    const premature = await submitApproval({ planId: plan.id, verificationId, rationale: RATIONALE, overrideVerifyVerdict: true }, ctx);
    expect(premature.error).toContain("explicit operator decision");
    const result = await authorize(plan.id, verificationId, ctx);
    expect(result.success).toBe(true);
    const stored = readLatestPlanAuthorization(plan.id)!;
    expect(stored.id).toBe(verificationId);
    expect(stored.quote?.price).toBe(50_000);
    expect(stored.approval?.actor).toBe("test-operator");
    expect(stored.scope.policyHash).toHaveLength(64);
    expect(checkPlanExecutionAuthorization(getPlan(plan.id)!, planAuthorizationScope(getGordonContext(ctx)))).toHaveProperty("receipt");
    const repeated = await submitApproval({ planId: plan.id, verificationId, rationale: RATIONALE, overrideVerifyVerdict: true }, ctx);
    expect(repeated.success).toBe(false);
  });
  test("rejects an expired plan without waiting for periodic expiry cleanup", async () => {
    const plan = createPlan(planFixture({ expiresAt: new Date(Date.now() - 10_000).toISOString() }));
    const result = await approve(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Plan has expired");
    expect(getPlan(plan.id)?.status).toBe("DRAFT");
  });
  test("approval stores the canonical content hash", async () => {
    const plan = createPlan(planFixture());
    const result = await approve(plan.id);
    expect(result.success).toBe(true);
    const stored = getApprovedContentHash(plan.id);
    expect(stored).toBe(computePlanContentHash(getPlan(plan.id)!));
  });

  test("reject and unavailable verification never become an approval; hypothetical checks issue no new verification", async () => {
    const plan = createPlan(planFixture());
    const ctx = makeExecContext({ quote: Number.NaN });
    const scope = planAuthorizationScope(getGordonContext(ctx))!;
    const run = verifyPlanTool.execute as (args: { planId: string; portfolioOverrideUsd?: number }, context: unknown) => Promise<{ verificationId?: string; verdict: string }>;
    const unavailable = await run({ planId: plan.id }, ctx);
    expect(unavailable).toMatchObject({ verdict: "reject" });
    expect(unavailable.verificationId).toBeUndefined();
    const stored = readLatestPlanAuthorization(plan.id)!;
    expect(stored.verdict).toBe("unavailable");
    expect(planApprovalReview({ planId: plan.id, verificationId: stored.id, rationale: RATIONALE }, scope))
      .toMatchObject({ error: "Required plan verification evidence is unavailable." });
    const hypothetical = await run({ planId: plan.id, portfolioOverrideUsd: 200_000 }, makeExecContext());
    expect(hypothetical.verificationId).toBeUndefined();
    expect(readLatestPlanAuthorization(plan.id)?.id).toBe(stored.id);
    const next = beginPlanVerification(plan, scope)!;
    completePlanVerification(next, { verdict: "reject", warnings: ["fixture risk rejection"], quote: { price: 50_000, observedAt: Date.now() } });
    expect(planApprovalReview({ planId: plan.id, verificationId: next.id, rationale: RATIONALE, overrideVerifyVerdict: true }, scope))
      .toMatchObject({ error: "Verification rejected this plan. Rejected verification cannot authorize a trade." });
  });
});

describe("execute_plan content binding", () => {
  test("a receipt is scoped to account, thread, mode, strategy policy and deadline", async () => {
    const plan = createPlan(planFixture());
    expect((await approve(plan.id)).success).toBe(true);
    const stored = readLatestPlanAuthorization(plan.id)!;
    const approved = getPlan(plan.id)!;
    for (const altered of [
      { ...stored.scope, account: "different account" },
      { ...stored.scope, venue: "different venue" },
      { ...stored.scope, thread: "different thread" },
      { ...stored.scope, mode: "live" as const },
      { ...stored.scope, policyHash: "different policy" },
    ]) {
      expect(checkPlanExecutionAuthorization(approved, altered)).toMatchObject({ error: expect.stringContaining("does not cover") });
    }
    expect(checkPlanExecutionAuthorization(approved, stored.scope, stored.expiresAt)).toMatchObject({ error: expect.stringContaining("verification expired") });
    // Same thread and account after a runtime resume still have new authority.
    engine.resetTransientAuthority("test interruption and resume");
    const reloadedScope = planAuthorizationScope(getGordonContext(makeExecContext()))!;
    expect(checkPlanExecutionAuthorization(approved, reloadedScope)).toMatchObject({ error: expect.stringContaining("does not cover") });
    expect(readLatestPlanAuthorization(plan.id)?.approval?.actor).toBe("test-operator");
  });

  test("reverting a content revision does not resurrect an earlier approval", async () => {
    const plan = createPlan(planFixture());
    expect((await approve(plan.id)).success).toBe(true);
    const stored = readLatestPlanAuthorization(plan.id)!;
    updatePlan(plan.id, { stopLoss: { price: 48_000 } });
    updatePlan(plan.id, { stopLoss: plan.stopLoss, status: "APPROVED" });
    const sameContent = getPlan(plan.id)!;
    expect(computePlanContentHash(sameContent)).toBe(stored.contentHash);
    expect(checkPlanExecutionAuthorization(sameContent, stored.scope)).toMatchObject({ error: expect.stringContaining("revision changed") });
  });
  test("expired approval cannot execute even if APPROVED has not been cleaned up", async () => {
    const plan = createPlan(planFixture());
    expect((await approve(plan.id)).success).toBe(true);
    getDatabase().prepare("UPDATE plans SET expiresAt = ? WHERE id = ?")
      .run(new Date(Date.now() - 10_000).toISOString(), plan.id);
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Plan has expired");
  });
  test("approve → mutate via updatePlan → execute is rejected (demoted to DRAFT)", async () => {
    const plan = createPlan(planFixture());
    await approve(plan.id);
    updatePlan(plan.id, { stopLoss: { price: 47_000 } });
    expect(getPlan(plan.id)!.status).toBe("DRAFT");
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not APPROVED/i);
  });

  test("approve → direct-DB mutation keeping APPROVED → execute rejected on hash mismatch", async () => {
    const plan = createPlan(planFixture());
    await approve(plan.id);
    // Red-team path: mutate trade content without going through updatePlan,
    // so the status stays APPROVED and the stale approval hash remains.
    getDatabase()
      .prepare("UPDATE plans SET stopLoss = ? WHERE id = ?")
      .run(JSON.stringify({ price: 1 }), plan.id);
    expect(getPlan(plan.id)!.status).toBe("APPROVED");
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/modified after approval/i);
  });

  test("mutate then re-approve passes the binding gate", async () => {
    const plan = createPlan(planFixture());
    await approve(plan.id);
    updatePlan(plan.id, { stopLoss: { price: 48_500 } });
    const reapproval = await approve(plan.id);
    expect(reapproval.success).toBe(true);
    const result = await exec(plan.id);
    // Execution proceeds past the binding + price gates; downstream gates
    // (risk kernel fail-closed on the stub exchange) may still block, but
    // never for approval-binding reasons.
    expect(result.error ?? "").not.toMatch(/modified after approval|content hash|not APPROVED/i);
  });

  test("APPROVED plan with no recorded hash (legacy) is rejected fail-closed", async () => {
    const plan = createPlan(planFixture());
    getDatabase().prepare("UPDATE plans SET status = 'APPROVED' WHERE id = ?").run(plan.id);
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no recorded approval content hash/i);
  });

  test("a legacy matching hash without an operator receipt cannot pass the execution authority check", () => {
    const plan = createPlan(planFixture({ status: "APPROVED" }));
    getDatabase().prepare("UPDATE plans SET approvedContentHash = ? WHERE id = ?")
      .run(computePlanContentHash(plan), plan.id);
    const scope = planAuthorizationScope(getGordonContext(makeExecContext()))!;
    expect(checkPlanExecutionAuthorization(plan, scope)).toMatchObject({ error: expect.stringContaining("No recorded verification") });
  });
});

describe("execute_plan order-construction price gate", () => {
  test("zero limit entry price is rejected", async () => {
    const plan = createPlan(planFixture({ entry: { type: "limit", price: 0 } }));
    await approve(plan.id);
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/invalid price data/i);
    expect(result.error).toMatch(/entry price/i);
  });

  test("NaN stop-loss price is rejected", async () => {
    // JSON round-trip stores NaN as null — either way it is unusable.
    const plan = createPlan(planFixture({ stopLoss: { price: Number.NaN } }));
    await approve(plan.id);
    const result = await exec(plan.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/invalid price data/i);
    expect(result.error).toMatch(/stop-loss/i);
  });

  test("degraded venue quote (NaN) blocks execution", async () => {
    const plan = createPlan(planFixture({ entry: { type: "market", price: null } }));
    await approve(plan.id);
    const result = await exec(plan.id, { quote: Number.NaN });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/degraded/i);
  });

  test("guardrails validateTrade blocks allocation above the configured cap", async () => {
    const plan = createPlan(
      planFixture({
        allocation: { currency: "USDT", amount: 50_000, percentOfPortfolio: 0.5 },
      }),
    );
    await approve(plan.id);
    const result = await exec(plan.id, { portfolioValue: 100_000, maxAllocationPerTrade: 0.2 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Trade validation failed/i);
    expect(result.error).toMatch(/exceeds max allowed/i);
  });
});
