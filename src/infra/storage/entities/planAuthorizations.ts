import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Plan } from "../../../types/plan.ts";
import { loadConfigFromEnv as loadRiskPolicy } from "../../../core/risk-kernel/config.ts";
import type { GordonContext } from "../../agents/types.ts";
import { exchangePortfolioIdentity } from "../../safety/portfolioIdentity.ts";
import { getDatabase } from "../database.ts";
import { computePlanContentHash, getPlan, planExpiryError } from "./plans.ts";

/** Local evidence/consent lifetime, not a promise of quote freshness at the venue. */
export const MAX_PLAN_VERIFICATION_AGE_MS = 5 * 60 * 1000;

const scopeSchema = z.object({
  account: z.string().min(1),
  venue: z.string().min(1),
  mode: z.enum(["paper", "live"]),
  thread: z.string().min(1),
  user: z.string().min(1),
  epoch: z.string().min(1),
  policyHash: z.string().min(1),
});
export type PlanAuthorizationScope = z.infer<typeof scopeSchema>;

const quoteSchema = z.object({ price: z.number().positive(), observedAt: z.number().int().positive() });
const decisionSchema = z.object({
  id: z.string().min(1), actor: z.string().min(1), at: z.number().int().positive(), rationale: z.string().min(10),
  acknowledgedWarnings: z.boolean(),
});
export type PlanHumanDecision = z.infer<typeof decisionSchema>;

const receiptSchema = z.object({
  version: z.literal(1), id: z.string().uuid(), planId: z.string(), revision: z.number().int().nonnegative(),
  contentHash: z.string(), planExpiresAt: z.string(), scope: scopeSchema,
  startedAt: z.number().int().positive(), expiresAt: z.number().int().positive(),
  verdict: z.enum(["unavailable", "approve", "conditional", "reject"]),
  quote: quoteSchema.optional(), warnings: z.array(z.string()), approval: decisionSchema.optional(),
});
export type PlanAuthorizationReceipt = z.infer<typeof receiptSchema>;

export const planApprovalIntentSchema = z.object({
  planId: z.string(), verificationId: z.string().uuid(), rationale: z.string().trim().min(10),
  overrideVerifyVerdict: z.boolean().optional(),
});
export type PlanApprovalIntent = z.infer<typeof planApprovalIntentSchema>;

function normalizedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item);
}

export function planAuthorizationScope(context: GordonContext | null): PlanAuthorizationScope | null {
  if (!context?.exchange || !context.config) return null;
  const account = exchangePortfolioIdentity(context.exchange);
  const epoch = context.runtime?.getApprovalAuthority?.(context);
  const thread = context.threadId || context.runtime?.threadId;
  if (!account || !epoch || !thread || !context.userId) return null;
  // Capture the declared policy configuration, not credentials or dynamic gate state.
  // Live independent safety gates run again at dispatch irrespective of this digest.
  const policyHash = createHash("sha256").update(normalizedJson({
    policyVersion: "gordon-plan-authorization/1",
    permissionMode: context.config.permissionMode,
    risk: context.config.riskManagement,
    kernelPolicy: loadRiskPolicy(),
    preferences: context.config.preferences,
    credentialProfile: context.credentialProfile,
  })).digest("hex");
  return { account, venue: context.exchange.exchangeId, mode: context.exchange.isSandbox ? "paper" : "live", thread, user: context.userId, epoch, policyHash };
}

function planRevision(id: string): number | undefined {
  const row = getDatabase().query("SELECT authorizationRevision FROM plans WHERE id = ?").get(id) as { authorizationRevision: number } | null;
  return row?.authorizationRevision;
}

export function readLatestPlanAuthorization(planId: string): PlanAuthorizationReceipt | null {
  const row = getDatabase().query("SELECT receipt FROM plan_authorizations WHERE planId = ? ORDER BY sequence DESC LIMIT 1").get(planId) as { receipt: string } | null;
  if (!row) return null;
  try {
    return receiptSchema.parse(JSON.parse(row.receipt));
  } catch {
    return null;
  }
}

export function beginPlanVerification(plan: Plan, scope: PlanAuthorizationScope, now = Date.now()): PlanAuthorizationReceipt | null {
  const db = getDatabase();
  return db.transaction(() => {
    const current = getPlan(plan.id);
    const revision = planRevision(plan.id);
    if (!current || revision === undefined || !["DRAFT", "APPROVED"].includes(current.status) ||
        planExpiryError(current, now) || current.expiresAt !== plan.expiresAt ||
        computePlanContentHash(current) !== computePlanContentHash(plan)) return null;
    const receipt = receiptSchema.parse({
      version: 1, id: randomUUID(), planId: plan.id, revision,
      contentHash: computePlanContentHash(current), planExpiresAt: current.expiresAt,
      scope, startedAt: now, expiresAt: Math.min(now + MAX_PLAN_VERIFICATION_AGE_MS, Date.parse(current.expiresAt!)),
      verdict: "unavailable", warnings: [],
    });
    db.query("INSERT INTO plan_authorizations(id, planId, receipt) VALUES (?, ?, ?)").run(receipt.id, plan.id, JSON.stringify(receipt));
    return receipt;
  }).immediate();
}

export function completePlanVerification(
  receipt: PlanAuthorizationReceipt,
  result: Pick<PlanAuthorizationReceipt, "verdict" | "warnings" | "quote">,
  now = Date.now(),
): PlanAuthorizationReceipt | null {
  const db = getDatabase();
  return db.transaction(() => {
    const latest = readLatestPlanAuthorization(receipt.planId);
    if (!latest || latest.id !== receipt.id || latest.verdict !== "unavailable" ||
        latest.revision !== planRevision(latest.planId) || latest.expiresAt <= now) return null;
    if (result.quote && (result.quote.observedAt < latest.startedAt || result.quote.observedAt > now)) return null;
    const completed = receiptSchema.parse({ ...latest, ...result });
    db.query("UPDATE plan_authorizations SET receipt = ? WHERE id = ?").run(JSON.stringify(completed), latest.id);
    return completed;
  }).immediate();
}

function validateReceipt(
  plan: Plan, scope: PlanAuthorizationScope | null, receipt: PlanAuthorizationReceipt | null, now: number,
): string | null {
  if (!scope) return "This runtime has no attributable session and venue-account approval authority.";
  if (!receipt || receipt.planId !== plan.id) return "No recorded verification for this plan. Verify the plan first.";
  if (receipt.revision !== planRevision(plan.id) || receipt.contentHash !== computePlanContentHash(plan) ||
      receipt.planExpiresAt !== plan.expiresAt) return "The plan revision changed after verification. Re-verify before approving.";
  if (normalizedJson(receipt.scope) !== normalizedJson(scope)) return "The verification does not cover this account, thread, mode, or policy. Re-verify first.";
  if (receipt.expiresAt <= now || (receipt.quote && receipt.quote.observedAt > now)) return "Plan verification expired. Re-verify before approving or executing.";
  if (receipt.verdict === "unavailable" || !receipt.quote) return "Required plan verification evidence is unavailable.";
  if (receipt.verdict === "reject") return "Verification rejected this plan. Rejected verification cannot authorize a trade.";
  return planExpiryError(plan, now);
}

export function planApprovalReview(intent: PlanApprovalIntent, scope: PlanAuthorizationScope | null, now = Date.now()):
  { receipt: PlanAuthorizationReceipt; plan: Plan } | { error: string } {
  const latest = readLatestPlanAuthorization(intent.planId);
  const plan = getPlan(intent.planId);
  if (!plan || !["DRAFT", "APPROVED"].includes(plan.status)) return { error: "The plan is missing or is no longer available for approval." };
  if (!latest || latest.id !== intent.verificationId) return { error: "No current verification matches this approval request." };
  const error = validateReceipt(plan, scope, latest, now);
  if (error) return { error };
  if (latest.approval) return { error: "This verification is already approved. Re-verify for new consent." };
  if (latest.verdict === "conditional" && !intent.overrideVerifyVerdict) {
    return { error: "Conditional verification needs an explicit operator acknowledgement of the recorded warnings." };
  }
  return { receipt: latest, plan };
}

export function savePlanApproval(intent: PlanApprovalIntent, scope: PlanAuthorizationScope | null, decision: PlanHumanDecision, now = Date.now()):
  { receipt: PlanAuthorizationReceipt } | { error: string } {
  const db = getDatabase();
  return db.transaction(() => {
    const review = planApprovalReview(intent, scope, now);
    if ("error" in review) return review;
    const { receipt } = review;
    if (decision.at < receipt.startedAt || decision.at > now || decision.rationale !== intent.rationale ||
        decision.acknowledgedWarnings !== (intent.overrideVerifyVerdict === true)) {
      return { error: "The operator decision does not bind this verification request." };
    }
    const approved = receiptSchema.parse({ ...receipt, approval: decision });
    db.query("UPDATE plans SET status = 'APPROVED', approvedContentHash = ? WHERE id = ?").run(receipt.contentHash, receipt.planId);
    db.query("UPDATE plan_authorizations SET receipt = ? WHERE id = ?").run(JSON.stringify(approved), receipt.id);
    return { receipt: approved };
  }).immediate();
}

export function checkPlanExecutionAuthorization(plan: Plan, scope: PlanAuthorizationScope | null, now = Date.now()):
  { receipt: PlanAuthorizationReceipt } | { error: string } {
  if (plan.status !== "APPROVED") return { error: "The plan is no longer approved." };
  const receipt = readLatestPlanAuthorization(plan.id);
  const error = validateReceipt(plan, scope, receipt, now);
  if (error) return { error };
  if (!receipt?.approval) return { error: "No current operator-approved verification receipt for this plan." };
  if (receipt.approval.at > now) return { error: "The plan approval timestamp is not valid at the current clock time." };
  return { receipt };
}
