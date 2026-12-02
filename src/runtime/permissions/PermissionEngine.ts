import { createHash, randomUUID } from "node:crypto";

import type { GordonContext } from "../../infra/agents/types.ts";
import { emitHook, runHooks } from "../../infra/hooks/engine.ts";
import { exchangePortfolioIdentity } from "../../infra/safety/portfolioIdentity.ts";
import {
  planApprovalIntentSchema, planApprovalReview, planAuthorizationScope,
  type PlanApprovalIntent, type PlanHumanDecision, type PlanAuthorizationScope,
} from "../../infra/storage/entities/planAuthorizations.ts";
import type {
  RuntimeApprovalRequest,
  RuntimeApprovalRule,
  RuntimePlanApprovalReview,
  RuntimeToolSpec,
} from "../contracts/types.ts";
import type { RuntimeStore } from "../state/RuntimeStore.ts";
import type { RuntimeToolPolicyDecision } from "../tools/ToolPolicy.ts";
import {
  getDefaultTrustTrajectory,
  isSafetyCritical,
  recordPermissionEvaluation,
} from "./trustTrajectory.ts";

export interface PermissionHookInput {
  policy: RuntimeToolPolicyDecision;
  context: GordonContext;
  runtimeState: ReturnType<RuntimeStore["getState"]>;
  toolName: string;
  args?: unknown;
}

export interface PermissionHookDecision {
  decision: "allow" | "deny" | "queue" | "abstain";
  reason?: string;
  actor?: string;
  persist?: boolean;
  scope?: RuntimeApprovalRule["scope"];
}

export interface PermissionEvaluation {
  status: "allowed" | "blocked" | "pending";
  source: "policy" | "rule" | "classifier" | "hook" | "human";
  request?: RuntimeApprovalRequest;
  rule?: RuntimeApprovalRule;
  reason?: string;
}

export class ToolApprovalRequiredError extends Error {
  readonly request: RuntimeApprovalRequest;

  constructor(request: RuntimeApprovalRequest) {
    super(request.reason ?? `Approval required before ${request.toolName} can run.`);
    this.name = "ToolApprovalRequiredError";
    this.request = request;
  }
}

/**
 * Structured denial error. Carries the matching rule so downstream surfaces
 * (audit trail, /context output, user-facing messaging) can explain *why*
 * the tool was denied — e.g. "denied by rule 'kraken_*' created 2026-03-12".
 * Inspired by opencode's permission/index.ts:89-111 denial-with-context.
 */
export class ToolApprovalDeniedError extends Error {
  readonly toolName: string;
  readonly rule?: RuntimeApprovalRule;
  readonly reason?: string;

  constructor(toolName: string, rule?: RuntimeApprovalRule, reason?: string) {
    const ruleHint = rule
      ? ` (matched rule ${rule.id}${rule.toolNamePattern ? ` pattern="${rule.toolNamePattern}"` : ""})`
      : "";
    super(reason ?? `Tool "${toolName}" is denied by policy${ruleHint}.`);
    this.name = "ToolApprovalDeniedError";
    this.toolName = toolName;
    this.rule = rule;
    this.reason = reason;
  }
}

/**
 * Opt-in helper for callers that want "blocked" permission evaluations to
 * surface as a thrown error (with rule context) rather than as a status
 * field they must inspect. Existing `evaluate()` callers keep the
 * return-state semantics; callers on critical paths (e.g. order submission)
 * can wrap the result in `assertNotDenied` to fail loud.
 *
 * Non-blocked results pass through unchanged.
 */
export function assertNotDenied(
  evaluation: PermissionEvaluation,
  toolName: string,
): PermissionEvaluation {
  if (evaluation.status === "blocked" && evaluation.rule?.decision === "deny") {
    throw new ToolApprovalDeniedError(toolName, evaluation.rule, evaluation.reason);
  }
  return evaluation;
}

// ---------------------------------------------------------------------------
// Wildcard matching helper (item 2)
// ---------------------------------------------------------------------------

/**
 * Convert a glob-style pattern (`*` multi-char, `?` single-char) into a
 * regex anchored at both ends. Other regex metacharacters are escaped so
 * they match literally.
 */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${body}$`);
}

function matchesRule(
  tool: RuntimeToolSpec,
  toolName: string,
  rule: RuntimeApprovalRule,
  now: number,
): boolean {
  if (rule.expiresAt && new Date(rule.expiresAt).getTime() <= now) return false;
  if (rule.permissionScope && rule.permissionScope !== tool.permissionScope) return false;
  if (rule.toolName && rule.toolName !== toolName) return false;
  if (rule.toolNamePattern && !globToRegex(rule.toolNamePattern).test(toolName)) return false;
  // Rule with no toolName and no pattern = wildcard-all under its permissionScope (or all if no scope).
  return true;
}

/** A rule is "specific" if it names the tool exactly; patterns rank below. */
function ruleSpecificity(rule: RuntimeApprovalRule): number {
  if (rule.toolName) return 2;
  if (rule.toolNamePattern) return 1;
  return 0; // scope-only or catch-all
}

function sameRuleIdentity(a: RuntimeApprovalRule, b: RuntimeApprovalRule): boolean {
  return (
    a.toolName === b.toolName &&
    a.toolNamePattern === b.toolNamePattern &&
    a.permissionScope === b.permissionScope &&
    a.decision === b.decision &&
    a.scope === b.scope
  );
}

function hashApprovalArgs(args: unknown): string {
  if (args === undefined) return "no-args";
  const seen = new WeakSet<object>();
  const serialized = JSON.stringify(args, (_key, value: unknown) => {
    if (typeof value === "bigint") return { $gordonType: "bigint", value: value.toString() };
    if (typeof value === "undefined") return { $gordonType: "undefined" };
    if (typeof value === "number" && !Number.isFinite(value)) {
      return { $gordonType: "number", value: String(value) };
    }
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return { $gordonType: "circular" };
    seen.add(value);
    if (Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    );
  });
  return createHash("sha256")
    .update(serialized ?? String(args))
    .digest("hex");
}

function buildFingerprint(
  tool: RuntimeToolSpec,
  context: GordonContext,
  runtimeState: ReturnType<RuntimeStore["getState"]>,
  args?: unknown,
): string {
  return [
    tool.id,
    tool.permissionScope,
    runtimeState.runtimeId,
    runtimeState.session.threadId ?? runtimeState.session.snapshot?.threadId ?? "no-thread",
    context.config.permissionMode,
    hashApprovalArgs(args),
  ].join(":");
}

function defaultClassifier(input: PermissionHookInput): PermissionHookDecision {
  if (input.policy.approvalClass === "none") {
    return {
      decision: "allow",
      actor: "classifier:auto-safe",
    };
  }

  if (
    input.policy.tool.sideEffectLevel === "read" &&
    input.policy.tool.riskClass === "low" &&
    input.policy.approvalClass !== "always_require_human"
  ) {
    return {
      decision: "allow",
      actor: "classifier:read-only",
    };
  }

  if (
    input.policy.approvalClass === "always_require_human" ||
    input.policy.tool.riskClass === "critical"
  ) {
    return {
      decision: "queue",
      actor: "classifier:human-required",
      reason: input.policy.reason ?? `Human approval required for ${input.toolName}.`,
    };
  }

  return {
    decision: "abstain",
  };
}

export class PermissionEngine {
  private readonly runtimeStore: RuntimeStore;
  private readonly hooks: Array<
    (input: PermissionHookInput) => PermissionHookDecision | Promise<PermissionHookDecision>
  > = [defaultClassifier];
  private readonly approvalArgs = new Map<string, unknown>();
  private readonly pendingPlanScopes = new Map<string, PlanAuthorizationScope>();
  private readonly approvedPlanDecisions = new Map<string, RuntimeApprovalRequest>();
  private readonly brokerConnectionIds = new WeakMap<object, string>();
  private operatorRules: RuntimeApprovalRule[] = [];
  private authorityEpoch = randomUUID();
  private authorityScope?: string;

  constructor(runtimeStore: RuntimeStore) {
    this.runtimeStore = runtimeStore;
  }

  /** Loader-owned policy is distinct from grants obtained during a previous session. */
  installOperatorRules(rules: RuntimeApprovalRule[]): void {
    this.operatorRules = rules.map((rule) => ({ ...rule }));
    this.runtimeStore.setApprovalState({ rules: [...this.operatorRules] });
  }

  resetTransientAuthority(reason: string): void {
    this.authorityEpoch = randomUUID();
    this.authorityScope = undefined;
    this.approvalArgs.clear();
    this.pendingPlanScopes.clear();
    this.approvedPlanDecisions.clear();
    const { pending, recent, rules } = this.runtimeStore.getState().approvals;
    const pendingIds = new Set(pending.map((item) => item.id));
    const decidedAt = new Date().toISOString();
    const policyIds = new Set(this.operatorRules.map((item) => item.id));
    if (pending.length || rules.length !== policyIds.size || rules.some((rule) => !policyIds.has(rule.id))) {
      this.runtimeStore.setApprovalState({
        pending: [],
        recent: [
          ...pending.map((item) => ({ ...item, status: "expired" as const, reason, decidedAt })),
          ...recent.filter((item) => !pendingIds.has(item.id)),
        ].slice(0, 50),
        rules: this.operatorRules.map((rule) => ({ ...rule })),
      });
    }
  }

  captureAuthority(context: GordonContext): string {
    const state = this.runtimeStore.getState().session;
    const broker = context.broker;
    let brokerConnection: string | undefined;
    if (broker) {
      brokerConnection = this.brokerConnectionIds.get(broker) ?? randomUUID();
      this.brokerConnectionIds.set(broker, brokerConnection);
    }
    const exchange = context.exchange;
    const scope = JSON.stringify([
      context.runtime?.sessionId ?? state.sessionId,
      context.threadId ?? context.runtime?.threadId ?? state.threadId ?? state.snapshot?.threadId,
      context.userId ?? state.resourceId,
      context.config?.permissionMode,
      context.credentialProfile,
      exchange && [exchange.exchangeId, exchangePortfolioIdentity(exchange), exchange.isSandbox],
      broker && [broker.brokerId, brokerConnection, broker.isPaper],
    ]);
    if (this.authorityScope !== undefined && this.authorityScope !== scope) {
      this.resetTransientAuthority("The thread, mode, or venue-account connection changed. Request fresh approval.");
    }
    this.authorityScope = scope;
    return this.authorityEpoch;
  }

  isCurrentAuthority(epoch: string): boolean {
    return this.authorityEpoch === epoch;
  }

  getPendingPlanReview(requestId: string): RuntimePlanApprovalReview | null {
    const request = this.runtimeStore.getState().approvals.pending.find((entry) => entry.id === requestId);
    if (request?.toolName !== "approve_plan") return null;
    const scope = this.pendingPlanScopes.get(request.id);
    const intent = planApprovalIntentSchema.safeParse(this.approvalArgs.get(request.id));
    if (!scope || !intent.success || !this.isCurrentAuthority(scope.epoch)) {
      return { status: "unavailable", reason: "The request no longer has current account and session authority." };
    }
    let reviewed: ReturnType<typeof planApprovalReview>;
    try {
      reviewed = planApprovalReview(intent.data, scope);
    } catch {
      return { status: "unavailable", reason: "The stored verification could not be read." };
    }
    if ("error" in reviewed) return { status: "unavailable", reason: reviewed.error };
    const { plan, receipt } = reviewed;
    if (!receipt.quote || (receipt.verdict !== "approve" && receipt.verdict !== "conditional")) {
      return { status: "unavailable", reason: "The verification has no approvable quote and verdict." };
    }
    return {
      status: "ready", planId: plan.id, verificationId: receipt.id, revision: receipt.revision,
      venue: scope.venue, mode: scope.mode,
      accountTag: createHash("sha256").update(scope.account).digest("hex").slice(0, 12),
      symbol: plan.symbol, direction: plan.direction, allocation: plan.allocation.amount,
      currency: plan.allocation.currency, entryType: plan.entry.type, entryPrice: plan.entry.price,
      stopPrice: plan.stopLoss.price, targets: plan.takeProfit.map((target) => ({...target})),
      routingPolicy: plan.routingPolicy ?? "maker_first",
      quotePrice: receipt.quote.price, quoteObservedAt: receipt.quote.observedAt, expiresAt: receipt.expiresAt,
      verdict: receipt.verdict, warnings: [...receipt.warnings], rationale: intent.data.rationale,
    };
  }

  consumePlanApproval(context: GordonContext, intent: PlanApprovalIntent): PlanHumanDecision | null {
    const scope = planAuthorizationScope(context);
    if (!scope || !this.isCurrentAuthority(scope.epoch)) return null;
    const fingerprint = hashApprovalArgs(intent);
    const decision = this.approvedPlanDecisions.get(fingerprint);
    if (!decision?.decidedAt || !decision.actor || decision.decisionSource !== "human") return null;
    this.approvedPlanDecisions.delete(fingerprint);
    return {
      id: decision.id, actor: decision.actor, at: Date.parse(decision.decidedAt), rationale: intent.rationale,
      acknowledgedWarnings: intent.overrideVerifyVerdict === true,
    };
  }

  registerHook(
    hook: (input: PermissionHookInput) => PermissionHookDecision | Promise<PermissionHookDecision>,
  ): () => void {
    this.hooks.push(hook);
    return () => {
      const index = this.hooks.indexOf(hook);
      if (index >= 0) {
        this.hooks.splice(index, 1);
      }
    };
  }

  /**
   * Register a hook that runs before any previously-registered hooks
   * (including the default classifier). Used by the trust-trajectory
   * layer so consistently-approved tools can short-circuit the
   * human-required queue.
   */
  prependHook(
    hook: (input: PermissionHookInput) => PermissionHookDecision | Promise<PermissionHookDecision>,
  ): () => void {
    this.hooks.unshift(hook);
    return () => {
      const index = this.hooks.indexOf(hook);
      if (index >= 0) {
        this.hooks.splice(index, 1);
      }
    };
  }

  listPending(): RuntimeApprovalRequest[] {
    return [...this.runtimeStore.getState().approvals.pending];
  }

  listRecent(limit: number = 20): RuntimeApprovalRequest[] {
    return this.runtimeStore.getState().approvals.recent.slice(0, Math.max(1, limit));
  }

  listRules(): RuntimeApprovalRule[] {
    return [...this.runtimeStore.getState().approvals.rules];
  }

  async evaluate(
    toolName: string,
    context: GordonContext,
    policy: RuntimeToolPolicyDecision,
    args?: unknown,
  ): Promise<PermissionEvaluation> {
    const authority = this.captureAuthority(context);
    const runtimeState = this.runtimeStore.getState();
    const tool = policy.tool;
    const staleAuthority = (): PermissionEvaluation => ({
      status: "blocked", source: "policy", reason: "The approval context changed during this action.",
    });

    if (!policy.allowed) {
      return {
        status: "blocked",
        source: "policy",
        reason: policy.reason,
      };
    }

    const matchingRule = this.findMatchingRule(tool, toolName, runtimeState.approvals.rules);

    // A trade-plan review is an actual one-shot operator action, not an ordinary
    // remembered tool grant. Only an interactive runtime with this capability
    // can confirm it. Hook allows, saved rules, and model-supplied actor fields
    // cannot satisfy it.
    if (toolName === "approve_plan") {
      const denyingRule = this.findMatchingRule(tool, toolName, runtimeState.approvals.rules.filter((rule) => rule.decision === "deny"));
      if (denyingRule) {
        return { status: "blocked", source: "rule", rule: denyingRule, reason: "Plan approval is denied by operator policy." };
      }
      if (!context.runtime?.consumePlanApproval) {
        return { status: "blocked", source: "policy", reason: "Plan approval requires the interactive Gordon runtime." };
      }
      const parsed = planApprovalIntentSchema.safeParse(args);
      if (!parsed.success) return { status: "blocked", source: "policy", reason: "An explicit current verification ID and rationale are required." };
      const intent = parsed.data;
      const scope = planAuthorizationScope(context);
      const review = planApprovalReview(intent, scope);
      if ("error" in review) return { status: "blocked", source: "policy", reason: review.error };
      const { receipt, plan } = review;
      const warning = receipt.warnings.length ? ` Warnings: ${receipt.warnings.join(" | ")}` : "";
      const accountTag = createHash("sha256").update(receipt.scope.account).digest("hex").slice(0, 12);
      const terms = `Plan ${plan.id} rev ${receipt.revision} on ${receipt.scope.venue}/${receipt.scope.mode} account ${accountTag}: ` +
        `${plan.direction} ${plan.symbol}, ${plan.allocation.amount} ${plan.allocation.currency}, ` +
        `${plan.entry.type}${plan.entry.price ? ` ${plan.entry.price}` : ""}, stop ${plan.stopLoss.price}, ` +
        `targets ${plan.takeProfit.map((target) => target.price).join(", ") || "none"}. ` +
        `Verification ${receipt.id}, verdict ${receipt.verdict}; valid until ${new Date(receipt.expiresAt).toISOString()}. ` +
        `Operator rationale: ${intent.rationale}.${warning}`;
      const approvalHook = await this.runPreApprovalHook(toolName, tool.riskClass, terms, intent);
      if (!this.isCurrentAuthority(authority)) return staleAuthority();
      if (approvalHook.blocked) return { status: "blocked", source: "hook", reason: approvalHook.reason };
      const issued = this.approvedPlanDecisions.get(hashApprovalArgs(intent));
      if (issued) return { status: "allowed", source: "human", request: issued };
      const request = this.queueRequest(toolName, tool, "always_require_human", context, runtimeState, terms, intent, scope ?? undefined);
      return { status: "pending", source: "policy", request, reason: terms };
    }
    // Safety-critical deny-list precedes persisted *allow* rules: a broad or
    // wildcard `allow` rule must NOT auto-allow a deny-listed tool (place_order,
    // execute_trade, cancel_*, wallet_transfer, …). Such tools always require
    // the human/confirmation path. A `deny` rule still wins (more restrictive),
    // so only the allow-shortcut is skipped here — never weakened.
    // Suppress only a BROAD allow (matched via a wildcard `toolNamePattern` or a
    // scope-only catch-all — i.e. not an exact `toolName` match for this tool)
    // for a deny-listed tool. An explicit, exact-tool "approve and remember"
    // rule is still honored.
    const safetyCriticalAllowSuppressed =
      matchingRule?.decision === "allow" &&
      matchingRule.toolName !== toolName &&
      isSafetyCritical(toolName);
    if (matchingRule && !safetyCriticalAllowSuppressed) {
      const now = new Date().toISOString();
      if (matchingRule.decision === "deny") {
        return {
          status: "blocked",
          source: "rule",
          rule: matchingRule,
          reason: `Blocked by ${matchingRule.scope} rule for ${toolName}.`,
        };
      }

      const approvedRequest: RuntimeApprovalRequest = {
        id: randomUUID(),
        toolName,
        permissionScope: tool.permissionScope,
        approvalClass: policy.approvalClass,
        riskClass: tool.riskClass,
        sideEffectLevel: tool.sideEffectLevel,
        runtimeId: runtimeState.runtimeId,
        sessionId: runtimeState.session.sessionId,
        resourceId: runtimeState.session.resourceId,
        threadId:
          runtimeState.session.threadId ?? runtimeState.session.snapshot?.threadId ?? undefined,
        fingerprint: buildFingerprint(tool, context, runtimeState, args),
        status: "approved",
        reason: `Approved by ${matchingRule.scope} rule.`,
        actor: matchingRule.createdBy,
        decisionSource: "rule",
        requestedAt: now,
        decidedAt: now,
      };
      this.recordResolvedRequest(approvedRequest);
      return {
        status: "allowed",
        source: "rule",
        request: approvedRequest,
        rule: matchingRule,
      };
    }

    const hookInput: PermissionHookInput = {
      policy,
      context,
      runtimeState,
      toolName,
      args,
    };
    for (const hook of this.hooks) {
      const decision = await hook(hookInput);
      if (!this.isCurrentAuthority(authority)) return staleAuthority();
      if (decision.decision === "abstain") {
        continue;
      }

      if (decision.decision === "allow") {
        const approvedRequest: RuntimeApprovalRequest = {
          id: randomUUID(),
          toolName,
          permissionScope: tool.permissionScope,
          approvalClass: policy.approvalClass,
          riskClass: tool.riskClass,
          sideEffectLevel: tool.sideEffectLevel,
          runtimeId: runtimeState.runtimeId,
          sessionId: runtimeState.session.sessionId,
          resourceId: runtimeState.session.resourceId,
          threadId:
            runtimeState.session.threadId ?? runtimeState.session.snapshot?.threadId ?? undefined,
          fingerprint: buildFingerprint(tool, context, runtimeState, args),
          status: "approved",
          reason: decision.reason,
          actor: decision.actor,
          decisionSource: decision.actor?.startsWith("classifier") ? "classifier" : "hook",
          requestedAt: new Date().toISOString(),
          decidedAt: new Date().toISOString(),
        };
        this.recordResolvedRequest(approvedRequest);
        if (decision.persist) {
          this.upsertRule({
            id: randomUUID(),
            decision: "allow",
            scope: decision.scope ?? "session",
            toolName,
            permissionScope: tool.permissionScope,
            createdAt: new Date().toISOString(),
            createdBy: decision.actor ?? "runtime",
          });
        }
        return {
          status: "allowed",
          source: approvedRequest.decisionSource ?? "hook",
          request: approvedRequest,
        };
      }

      if (decision.decision === "deny") {
        const deniedRequest: RuntimeApprovalRequest = {
          id: randomUUID(),
          toolName,
          permissionScope: tool.permissionScope,
          approvalClass: policy.approvalClass,
          riskClass: tool.riskClass,
          sideEffectLevel: tool.sideEffectLevel,
          runtimeId: runtimeState.runtimeId,
          sessionId: runtimeState.session.sessionId,
          resourceId: runtimeState.session.resourceId,
          threadId:
            runtimeState.session.threadId ?? runtimeState.session.snapshot?.threadId ?? undefined,
          fingerprint: buildFingerprint(tool, context, runtimeState, args),
          status: "denied",
          reason: decision.reason,
          actor: decision.actor,
          decisionSource: decision.actor?.startsWith("classifier") ? "classifier" : "hook",
          requestedAt: new Date().toISOString(),
          decidedAt: new Date().toISOString(),
        };
        this.recordResolvedRequest(deniedRequest);
        if (decision.persist) {
          this.upsertRule({
            id: randomUUID(),
            decision: "deny",
            scope: decision.scope ?? "session",
            toolName,
            permissionScope: tool.permissionScope,
            createdAt: new Date().toISOString(),
            createdBy: decision.actor ?? "runtime",
          });
        }
        return {
          status: "blocked",
          source: deniedRequest.decisionSource ?? "hook",
          request: deniedRequest,
          reason: decision.reason,
        };
      }

      const approvalHook = await this.runPreApprovalHook(
        toolName,
        tool.riskClass,
        decision.reason,
        args,
      );
      if (!this.isCurrentAuthority(authority)) return staleAuthority();
      if (approvalHook.blocked) {
        return { status: "blocked", source: "hook", reason: approvalHook.reason };
      }
      const queued = this.queueRequest(
        toolName,
        tool,
        policy.approvalClass,
        context,
        runtimeState,
        approvalHook.reason,
        args,
      );
      return {
        status: "pending",
        source: decision.actor?.startsWith("classifier") ? "classifier" : "hook",
        request: queued,
        reason: queued.reason,
      };
    }

    const approvalHook = await this.runPreApprovalHook(
      toolName,
      tool.riskClass,
      policy.reason,
      args,
    );
    if (!this.isCurrentAuthority(authority)) return staleAuthority();
    if (approvalHook.blocked) {
      return { status: "blocked", source: "hook", reason: approvalHook.reason };
    }
    const queued = this.queueRequest(
      toolName,
      tool,
      policy.approvalClass,
      context,
      runtimeState,
      approvalHook.reason,
      args,
    );
    return {
      status: "pending",
      source: "policy",
      request: queued,
      reason: queued.reason,
    };
  }

  approve(
    requestId: string,
    options: { actor?: string; persist?: boolean; scope?: RuntimeApprovalRule["scope"] } = {},
  ): RuntimeApprovalRequest | null {
    const state = this.runtimeStore.getState();
    const pending = state.approvals.pending.find((entry) => entry.id === requestId);
    if (!pending) {
      return null;
    }
    const exactPlanApproval = pending.toolName === "approve_plan";
    if (exactPlanApproval && options.actor === "permission-rule") return null;
    if (exactPlanApproval && this.getPendingPlanReview(pending.id)?.status !== "ready") return null;

    const approved: RuntimeApprovalRequest = {
      ...pending,
      status: "approved",
      actor: options.actor ?? "human",
      decisionSource: "human",
      decidedAt: new Date().toISOString(),
    };

    if (options.persist && !exactPlanApproval) {
      this.upsertRule({
        id: randomUUID(),
        toolName: approved.toolName,
        permissionScope: approved.permissionScope,
        decision: "allow",
        scope: options.scope ?? "persistent",
        createdAt: new Date().toISOString(),
        createdBy: approved.actor ?? "human",
      });
    }

    recordPermissionEvaluation(
      getDefaultTrustTrajectory(),
      approved.toolName,
      "allowed",
      Date.now(),
      approved.permissionScope,
    );
    const args = this.approvalArgs.get(approved.id);
    if (exactPlanApproval) {
      const intent = planApprovalIntentSchema.safeParse(args);
      if (!intent.success) return null;
      this.approvedPlanDecisions.set(hashApprovalArgs(intent.data), approved);
      if (this.approvedPlanDecisions.size > 50) {
        const oldest = this.approvedPlanDecisions.keys().next().value;
        if (oldest !== undefined) this.approvedPlanDecisions.delete(oldest);
      }
    }
    this.resolvePendingRequest(approved);
    emitHook("PostApproval", {
      action: approved.toolName,
      decision: options.persist && !exactPlanApproval ? "always" : "once",
      args,
    });
    return approved;
  }

  deny(
    requestId: string,
    options: {
      actor?: string;
      persist?: boolean;
      scope?: RuntimeApprovalRule["scope"];
      reason?: string;
      /**
       * Cascade the denial to every other pending request that shares the
       * same `permissionScope`. Avoids re-prompting the user for each
       * dependent tool call after a parent decision is rejected.
       * Inspired by opencode's session-scoped cascade (permission/index.ts:229-245).
       */
      cascade?: boolean;
    } = {},
  ): RuntimeApprovalRequest | null {
    const state = this.runtimeStore.getState();
    const pending = state.approvals.pending.find((entry) => entry.id === requestId);
    if (!pending) {
      return null;
    }

    const denied: RuntimeApprovalRequest = {
      ...pending,
      status: "denied",
      actor: options.actor ?? "human",
      decisionSource: "human",
      reason: options.reason ?? pending.reason,
      decidedAt: new Date().toISOString(),
    };

    if (options.persist && denied.toolName !== "approve_plan") {
      this.upsertRule({
        id: randomUUID(),
        toolName: denied.toolName,
        permissionScope: denied.permissionScope,
        decision: "deny",
        scope: options.scope ?? "persistent",
        createdAt: new Date().toISOString(),
        createdBy: denied.actor ?? "human",
      });
    }

    recordPermissionEvaluation(
      getDefaultTrustTrajectory(),
      denied.toolName,
      "blocked",
      Date.now(),
      denied.permissionScope,
    );
    const args = this.approvalArgs.get(denied.id);
    this.resolvePendingRequest(denied);
    emitHook("PostApproval", {
      action: denied.toolName,
      decision: "deny",
      args,
    });

    if (options.cascade) {
      // Re-read state (resolvePendingRequest mutated it) and cascade-deny
      // every remaining pending request that shares the same scope.
      const after = this.runtimeStore.getState();
      const targets = after.approvals.pending.filter(
        (entry) => entry.id !== requestId && entry.permissionScope === pending.permissionScope,
      );
      for (const target of targets) {
        const targetArgs = this.approvalArgs.get(target.id);
        const cascaded: RuntimeApprovalRequest = {
          ...target,
          status: "denied",
          actor: options.actor ?? "human",
          decisionSource: "human",
          reason: `Cascaded from ${requestId}: ${options.reason ?? pending.reason ?? "denied"}`,
          decidedAt: new Date().toISOString(),
        };
        recordPermissionEvaluation(
          getDefaultTrustTrajectory(),
          cascaded.toolName,
          "blocked",
          Date.now(),
          cascaded.permissionScope,
        );
        this.resolvePendingRequest(cascaded);
        emitHook("PostApproval", {
          action: cascaded.toolName,
          decision: "deny",
          args: targetArgs,
        });
      }
    }

    return denied;
  }

  /**
   * Bulk-deny every pending request. Optionally filter by permissionScope —
   * e.g. `denyAll({ scope: "trading" })` clears only trading-risk approvals.
   * Returns the count of requests denied.
   */
  denyAll(
    options: {
      scope?: RuntimeApprovalRequest["permissionScope"];
      actor?: string;
      reason?: string;
    } = {},
  ): number {
    const state = this.runtimeStore.getState();
    const targets = state.approvals.pending.filter(
      (entry) => !options.scope || entry.permissionScope === options.scope,
    );
    for (const target of targets) {
      this.deny(target.id, {
        actor: options.actor ?? "user",
        reason: options.reason ?? "Bulk denied via /deny-all",
      });
    }
    return targets.length;
  }

  private queueRequest(
    toolName: string,
    tool: RuntimeToolSpec,
    approvalClass: RuntimeApprovalRequest["approvalClass"],
    context: GordonContext,
    runtimeState: ReturnType<RuntimeStore["getState"]>,
    reason?: string,
    args?: unknown,
    planScope?: PlanAuthorizationScope,
  ): RuntimeApprovalRequest {
    const fingerprint = buildFingerprint(tool, context, runtimeState, args);
    const existing = runtimeState.approvals.pending.find(
      (entry) => entry.fingerprint === fingerprint,
    );
    if (existing) {
      return existing;
    }

    const request: RuntimeApprovalRequest = {
      id: randomUUID(),
      toolName,
      permissionScope: tool.permissionScope,
      approvalClass,
      riskClass: tool.riskClass,
      sideEffectLevel: tool.sideEffectLevel,
      runtimeId: runtimeState.runtimeId,
      sessionId: runtimeState.session.sessionId,
      resourceId: runtimeState.session.resourceId,
      threadId:
        runtimeState.session.threadId ?? runtimeState.session.snapshot?.threadId ?? undefined,
      fingerprint,
      status: "pending",
      reason: reason ?? `Approval required for ${toolName}.`,
      requestedAt: new Date().toISOString(),
    };
    this.approvalArgs.set(request.id, args);
    if (planScope) this.pendingPlanScopes.set(request.id, planScope);

    const allPending = [request, ...runtimeState.approvals.pending];
    const pending = allPending.slice(0, 50);
    for (const evicted of allPending.slice(50)) {
      this.approvalArgs.delete(evicted.id);
      this.pendingPlanScopes.delete(evicted.id);
    }
    this.runtimeStore.setApprovalState({
      pending,
      recent: [request, ...runtimeState.approvals.recent].slice(0, 50),
    });
    return request;
  }

  private async runPreApprovalHook(
    toolName: string,
    riskClass: RuntimeToolSpec["riskClass"],
    rationale?: string,
    args?: unknown,
  ): Promise<{ blocked: boolean; reason?: string }> {
    const payload = {
      action: toolName,
      riskTier:
        riskClass === "critical"
          ? ("critical" as const)
          : riskClass === "high"
            ? ("high" as const)
            : ("standard" as const),
      rationale: rationale ?? `Approval required for ${toolName}.`,
      args,
    };
    const result = await runHooks("PreApproval", payload);
    if (result.action === "block") {
      return {
        blocked: true,
        reason: result.reason ?? "Approval request blocked by lifecycle hook.",
      };
    }
    const finalPayload = (result.metadata?.finalPayload as typeof payload | undefined) ?? payload;
    if (typeof finalPayload.rationale !== "string" || finalPayload.rationale.trim().length === 0) {
      return {
        blocked: true,
        reason: "PreApproval hook produced an invalid rationale.",
      };
    }
    return { blocked: false, reason: finalPayload.rationale };
  }

  private resolvePendingRequest(request: RuntimeApprovalRequest): void {
    const state = this.runtimeStore.getState();
    this.runtimeStore.setApprovalState({
      pending: state.approvals.pending.filter((entry) => entry.id !== request.id),
      recent: [request, ...state.approvals.recent.filter((entry) => entry.id !== request.id)].slice(
        0,
        50,
      ),
    });
    this.approvalArgs.delete(request.id);
    this.pendingPlanScopes.delete(request.id);
  }

  private recordResolvedRequest(request: RuntimeApprovalRequest): void {
    const state = this.runtimeStore.getState();
    this.runtimeStore.setApprovalState({
      recent: [request, ...state.approvals.recent.filter((entry) => entry.id !== request.id)].slice(
        0,
        50,
      ),
    });
  }

  private upsertRule(rule: RuntimeApprovalRule): void {
    const state = this.runtimeStore.getState();
    const rules = [
      rule,
      ...state.approvals.rules.filter((existing) => !sameRuleIdentity(existing, rule)),
    ].slice(0, 100);
    this.runtimeStore.setApprovalState({ rules });
  }

  private findMatchingRule(
    tool: RuntimeToolSpec,
    toolName: string,
    rules: RuntimeApprovalRule[],
  ): RuntimeApprovalRule | null {
    const now = Date.now();
    const candidates = rules.filter((rule) => matchesRule(tool, toolName, rule, now));
    if (candidates.length === 0) return null;
    // Specificity wins; newest rule breaks ties (createdAt descending).
    candidates.sort((a, b) => {
      const specDiff = ruleSpecificity(b) - ruleSpecificity(a);
      if (specDiff !== 0) return specDiff;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    return candidates[0] ?? null;
  }
}
