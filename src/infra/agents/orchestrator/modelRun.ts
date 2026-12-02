import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getDatabase } from "../../storage/database.ts";
import { getCostTracker, isCostHalted, knownModelPrice, MODEL_PRICE_TABLE } from "../../platform/costTracker.ts";
import { GORDON_VERSION } from "../../../version.ts";
import { usageTotals, type ModelUsageUnits } from "./modelUsage.ts";
import { describeProviderWire, digestRequestPart, profileLabel, type StepProfile } from "./requestProfile.ts";

export type RunBudget = { requests?: number; tokens?: number; seconds?: number; usd?: number };
type RunOutcome = "running" | "completed" | "failed" | "interrupted" | "budget_refused";
type AttemptOutcome = "pending" | "provider_returned" | "unobserved" | "refused" | "cache_replayed";
type BudgetReason = "budget_requests" | "budget_tokens" | "budget_time" | "budget_usd" |
  "budget_price_unknown" | "budget_usage_bound_unknown" | "budget_invalid_configuration" | "budget_session_halted";

type ModelShape = { id?: string; modelId?: string; provider?: string };
type Profile = StepProfile & {
  apiProvider: string | null;
  route: string | null;
  model: string | null;
  prefixDigest: string | null;
  promptDigest: string | null;
  promptBytes: number | null;
};

export interface ModelAttemptReceipt {
  number: number;
  agent: string;
  step: number;
  startedAt: string;
  outcome: AttemptOutcome;
  reason?: BudgetReason;
  profile: Profile;
  wire?: ReturnType<typeof describeProviderWire>;
  usage?: ModelUsageUnits;
  usageBasis?: "provider_reported" | "unmetered" | "cache_replayed";
  pricingBasis?: "estimated_list_price_subtotal" | "unpriced" | "unmetered";
  estimatedUsd?: number | null;
  reservationTokens?: number;
  reservationUsd?: number;
}

const MAX_ATTEMPTS = 512;
const budgetEnvironment = [
  ["requests", "GORDON_RUN_MAX_REQUESTS", MAX_ATTEMPTS, true],
  ["tokens", "GORDON_RUN_MAX_TOKENS", 50_000_000, true],
  ["seconds", "GORDON_RUN_MAX_SECONDS", 86_400, false],
  ["usd", "GORDON_RUN_MAX_USD", 100_000, false],
] as const;

function readBudget(env: NodeJS.ProcessEnv) {
  const budget: RunBudget = {};
  const invalid: string[] = [];
  for (const [field, name, maximum, integer] of budgetEnvironment) {
    const raw = env[name];
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!raw.trim() || !Number.isFinite(value) || value <= 0 || value > maximum || (integer && !Number.isSafeInteger(value))) {
      invalid.push(name);
    } else budget[field] = value;
  }
  return { budget, invalid };
}

function ledger() {
  const db = getDatabase();
  db.run(`CREATE TABLE IF NOT EXISTS operator_model_runs (
    id TEXT PRIMARY KEY, thread TEXT, scope TEXT NOT NULL, started INTEGER NOT NULL, body TEXT NOT NULL
  )`);
  db.run("CREATE INDEX IF NOT EXISTS operator_model_runs_thread ON operator_model_runs(thread, started DESC)");
  return db;
}

/** Price known direct calls only, treating cache/reasoning buckets as subsets. */
function subtotal(route: string | null, usage: ModelUsageUnits | undefined) {
  const price = route ? knownModelPrice(route) : undefined;
  if (!usage || usage.input === null || usage.output === null) return { basis: "unmetered", usd: null } as const;
  if (!price) return { basis: "unpriced", usd: null } as const;
  const read = usage.cacheRead ?? 0;
  const write = usage.cacheWrite ?? 0;
  if (read + write > usage.input) return { basis: "unmetered", usd: null } as const;
  const calculation = ((usage.input - read - write) * price.inputPer1M + usage.output * price.outputPer1M +
    read * price.cacheReadPer1M + write * price.cacheWritePer1M) / 1e6;
  return { basis: "estimated_list_price_subtotal", usd: calculation } as const;
}

function routeFor(model: ModelShape, api: string | null) {
  const id = profileLabel(model.id);
  if (id?.includes("/")) return id;
  const provider = api?.split(".")[0] ?? profileLabel(model.provider)?.split(".")[0];
  const modelId = profileLabel(model.modelId) ?? id;
  return provider && modelId && !modelId.includes("/") ? `${provider}/${modelId}` : null;
}

export interface ModelRunCaptureEvidence {
  receiptId: string;
  effectiveDigest: string | null;
  servingDigest: string | null;
  primaryServingDigest: string | null;
  observedRequests: number;
  stopReason: BudgetReason | null;
  coverage: "provider_metadata" | "request_boundary" | "incomplete";
}

type RunInput = { threadId?: string; resourceId?: string; profile: string; kind: string; signal?: AbortSignal };

export class OperatorModelRun {
  readonly id = randomUUID();
  readonly started = Date.now();
  readonly scope: string;
  readonly threadId: string | null;
  readonly signal: AbortSignal | undefined;
  readonly budget: RunBudget;
  readonly invalidBudgetFields: string[];
  readonly attempts: ModelAttemptReceipt[] = [];
  readonly profile: string;
  readonly kind: string;
  private persisted = true;
  private endedAt: number | null = null;
  private outcome: RunOutcome = "running";
  private refusal: BudgetReason | null = null;
  private omitted = 0;
  private connectorEvidence: { digest: string | null; serverCount: number; discovered: boolean; toolCount: number } | null = null;

  constructor(input: RunInput) {
    const { budget, invalid } = readBudget(process.env);
    this.budget = budget;
    this.invalidBudgetFields = invalid;
    this.threadId = profileLabel(input.threadId);
    this.scope = digestRequestPart([input.threadId ?? null, input.resourceId ?? null])!;
    this.kind = input.kind;
    this.profile = input.profile;
    const deadline = budget.seconds ? AbortSignal.timeout(Math.ceil(budget.seconds * 1000)) : undefined;
    this.signal = input.signal && deadline ? AbortSignal.any([input.signal, deadline]) : input.signal ?? deadline;
    this.save();
  }

  retrySettings() {
    return Object.keys(this.budget).length > 0 ? { maxRetries: 0 } : {};
  }

  observeConnectors(input: { initialized: boolean; serverCount: number; discovered: boolean; toolCount: number; toolNames: string[] }) {
    this.connectorEvidence = { digest: digestRequestPart({ ...input, toolNames: [...input.toolNames].sort() }),
      serverCount: input.serverCount, discovered: input.discovered, toolCount: input.toolCount };
    this.save();
  }

  /** Synchronous reservation makes concurrent subagents share the same remaining budget. */
  begin(input: { agent: string; model: ModelShape; apiProvider?: string; step: number;
    stepProfile: StepProfile; prompt: Pick<Profile, "promptBytes" | "promptDigest" | "prefixDigest"> }): ModelAttemptReceipt {
    const apiProvider = profileLabel(input.apiProvider);
    const profile: Profile = { ...input.stepProfile, ...input.prompt, apiProvider,
      route: routeFor(input.model, apiProvider), model: profileLabel(input.model.modelId ?? input.model.id) };
    const outputCap = profile.maxOutputTokens;
    const estimatedInput = profile.promptBytes === null || profile.toolBytes === null ? null
      : profile.promptBytes + profile.toolBytes + 1024;
    const reservationTokens = estimatedInput !== null && outputCap !== null ? estimatedInput + outputCap : undefined;
    const price = profile.route ? knownModelPrice(profile.route) : undefined;
    const reservationUsd = price && estimatedInput !== null && outputCap !== null
      ? (estimatedInput * Math.max(price.inputPer1M, price.cacheReadPer1M, price.cacheWritePer1M) + outputCap * price.outputPer1M) / 1e6
      : undefined;
    const prior = this.attempts.filter((attempt) => attempt.outcome !== "refused" && attempt.outcome !== "cache_replayed");
    const reservedTokens = prior.reduce((sum, attempt) => sum + (attempt.usage ? usageTotals(attempt.usage).count ?? attempt.reservationTokens ?? 0 : attempt.reservationTokens ?? 0), 0);
    const reservedUsd = prior.reduce((sum, attempt) => sum + (attempt.estimatedUsd ?? attempt.reservationUsd ?? 0), 0);
    let reason: BudgetReason | undefined = this.refusal ?? undefined;
    if (!reason && Object.keys(this.budget).length && (prior.length >= MAX_ATTEMPTS || this.endedAt !== null)) reason = "budget_requests";
    if (!reason && this.invalidBudgetFields.length) reason = "budget_invalid_configuration";
    if (!reason && isCostHalted()) reason = "budget_session_halted";
    if (!reason && this.budget.seconds && Date.now() >= this.started + this.budget.seconds * 1000) reason = "budget_time";
    if (!reason && this.budget.requests !== undefined && prior.length >= this.budget.requests) reason = "budget_requests";
    if (!reason && this.budget.usd !== undefined && !price) reason = "budget_price_unknown";
    if (!reason && (this.budget.tokens !== undefined || this.budget.usd !== undefined) && reservationTokens === undefined) reason = "budget_usage_bound_unknown";
    if (!reason && this.budget.tokens !== undefined && reservedTokens + (reservationTokens ?? 0) > this.budget.tokens) reason = "budget_tokens";
    if (!reason && this.budget.usd !== undefined && reservedUsd + (reservationUsd ?? 0) > this.budget.usd) reason = "budget_usd";
    if (reason) this.refusal = reason;
    const attempt: ModelAttemptReceipt = {
      number: this.attempts.length + this.omitted + 1, startedAt: new Date().toISOString(),
      agent: profileLabel(input.agent) ?? "unknown", step: input.step, profile,
      outcome: reason ? "refused" : "pending", ...(reason && { reason }), reservationTokens, reservationUsd,
    };
    if (this.attempts.length < MAX_ATTEMPTS) this.attempts.push(attempt);
    else this.omitted++;
    this.save();
    return attempt;
  }

  settle(attempt: ModelAttemptReceipt, usage: ModelUsageUnits, wire: ReturnType<typeof describeProviderWire>, fromCache: boolean) {
    if (attempt.outcome !== "pending") return;
    attempt.wire = wire;
    attempt.outcome = fromCache ? "cache_replayed" : "provider_returned";
    attempt.usageBasis = fromCache ? "cache_replayed" : usageTotals(usage).metered ? "provider_reported" : "unmetered";
    if (!fromCache) attempt.usage = usage;
    const costing = subtotal(attempt.profile.route, fromCache ? undefined : usage);
    attempt.pricingBasis = costing.basis;
    attempt.estimatedUsd = costing.usd;
    if (!fromCache && usage.input !== null && usage.output !== null && attempt.profile.route &&
        (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) <= usage.input) {
      try {
        const cacheRead = usage.cacheRead ?? 0, cacheWrite = usage.cacheWrite ?? 0;
        getCostTracker().record({ modelId: attempt.profile.route, inputTokens: usage.input - cacheRead - cacheWrite,
          outputTokens: usage.output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite });
      } catch { /* the per-run receipt remains available */ }
    }
    this.save();
  }

  finish(status: Exclude<RunOutcome, "running">) {
    if (this.endedAt !== null) return;
    this.endedAt = Date.now();
    if (!this.refusal && status !== "completed" && this.deadlineReached) this.refusal = "budget_time";
    this.outcome = this.refusal ? "budget_refused" : status;
    for (const attempt of this.attempts) {
      if (attempt.outcome === "pending") {
        attempt.outcome = "unobserved";
        attempt.usageBasis = "unmetered";
        attempt.pricingBasis = "unmetered";
        attempt.estimatedUsd = null;
      }
    }
    this.save();
  }

  get stopReason() { return this.refusal; }
  get deadlineReached() { return Boolean(this.budget.seconds && Date.now() >= this.started + this.budget.seconds * 1000); }

  captureEvidence(): ModelRunCaptureEvidence {
    const observed = this.attempts.filter(({ outcome }) => outcome === "provider_returned");
    const serving = ({ profile, wire }: ModelAttemptReceipt) => ({
      route: profile.route, api: profile.apiProvider, selectedModel: profile.model,
      requestedModel: wire?.wireModel ?? null, reportedModel: wire?.responseModel ?? null,
    });
    const main = observed.find(({ agent }) => agent === "gordon");
    const usable = observed.length > 0 && this.omitted === 0 && this.persisted &&
      observed.every(({ profile, wire }) => Boolean((wire?.wireCatalogDigest ?? profile.catalogDigest) &&
        profile.prefixDigest && (wire?.wireSettingsDigest ?? profile.settingsDigest) && profile.model &&
        (profile.apiProvider ?? profile.route)));
    return {
      receiptId: this.id,
      effectiveDigest: usable ? digestRequestPart(observed.map(({ agent, step, profile, wire }) => ({
        agent, step, catalog: wire?.wireCatalogDigest ?? profile.catalogDigest, prefix: profile.prefixDigest,
        settings: wire?.wireSettingsDigest ?? profile.settingsDigest,
      }))) : null,
      servingDigest: usable ? digestRequestPart(observed.map((attempt) => ({ agent: attempt.agent, step: attempt.step, ...serving(attempt) }))) : null,
      primaryServingDigest: usable && main ? digestRequestPart(serving(main)) : null,
      observedRequests: observed.length,
      stopReason: this.refusal ?? (this.deadlineReached ? "budget_time" : null),
      coverage: !usable || this.attempts.some(({ outcome }) => outcome === "unobserved" || outcome === "pending" || outcome === "refused")
        ? "incomplete" : observed.every(({ wire }) => wire?.providerBodyObserved) ? "provider_metadata" : "request_boundary",
    };
  }

  snapshot() {
    const billable = this.attempts.filter(({ outcome }) => outcome !== "refused" && outcome !== "cache_replayed");
    const priced = billable.filter(({ estimatedUsd }) => estimatedUsd != null);
    return {
      format: "gordon.model-run/1", id: this.id, threadId: this.threadId, scope: this.scope,
      kind: this.kind, profile: this.profile, startedAt: new Date(this.started).toISOString(),
      endedAt: this.endedAt === null ? null : new Date(this.endedAt).toISOString(),
      outcome: this.outcome, stopReason: this.refusal, persistence: this.persisted ? "recorded" : "unavailable",
      budget: this.budget, invalidBudgetFields: this.invalidBudgetFields,
      budgetBasis: "pre_call_estimate_not_provider_billing_cap", priceTable: MODEL_PRICE_TABLE,
      runtime: { gordon: GORDON_VERSION, bun: typeof Bun === "undefined" ? null : Bun.version },
      connectorEvidence: this.connectorEvidence,
      estimatedUsdSubtotal: priced.length ? priced.reduce((sum, item) => sum + item.estimatedUsd!, 0) : null,
      pricedCalls: priced.length, unpricedCalls: billable.filter(({ pricingBasis }) => pricingBasis === "unpriced").length,
      unmeteredCalls: billable.filter(({ usageBasis }) => usageBasis !== "provider_reported").length,
      omittedAttempts: this.omitted, attempts: this.attempts,
    };
  }

  private save() {
    if (!this.persisted) return;
    try {
      ledger().query(`INSERT INTO operator_model_runs(id,thread,scope,started,body) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body`)
        .run(this.id, this.threadId, this.scope, this.started, JSON.stringify(this.snapshot()));
    } catch { this.persisted = false; }
  }
}

const runs = new AsyncLocalStorage<OperatorModelRun>();
export const currentOperatorModelRun = () => runs.getStore();
export const inOperatorModelRun = <T>(run: OperatorModelRun, work: () => T): T => runs.run(run, work);
export type ModelRunReceipt = ReturnType<OperatorModelRun["snapshot"]>;

export function readModelRun(id: string): ModelRunReceipt | null {
  const row = ledger().query<{ body: string }, [string]>("SELECT body FROM operator_model_runs WHERE id = ?").get(id);
  return row ? JSON.parse(row.body) as ModelRunReceipt : null;
}

export function listModelRuns(threadId?: string, limit = 10) {
  const rows = threadId !== undefined
    ? ledger().query<{ body: string }, [string, number]>("SELECT body FROM operator_model_runs WHERE thread = ? ORDER BY started DESC, id LIMIT ?").all(threadId, limit)
    : ledger().query<{ body: string }, [number]>("SELECT body FROM operator_model_runs ORDER BY started DESC, id LIMIT ?").all(limit);
  return rows.map(({ body }) => JSON.parse(body) as ModelRunReceipt);
}
