/**
 * Per-Model Cost Tracking
 *
 * Accumulate API costs broken down by model. Tracks input, output, and
 * cache tokens separately. Persists to ~/.gordon/sessions/{id}.cost.json
 * for session resumption and budget monitoring.
 *
 * Claude Code pattern: costs tracked per canonical model name with cache
 * read/write separated. Restored on session resume.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { GORDON_DIR } from "../storage/paths.ts";
import { createModuleLogger } from "../logger/index.ts";
import { emitAlert } from "./observability/alertEmitter.ts";
import { emitEvent } from "../../events/index.ts";

async function emitCostAlert(args: {
  threshold: number;
  kind: "session" | "daily";
  total: number;
  limit: number;
  key: string;
}): Promise<void> {
  const level = args.threshold >= 0.9 ? "critical" : "warning";
  await emitAlert({
    level,
    category: "cost",
    message: `${args.kind === "session" ? "Session" : "Daily"} cost at ${(args.threshold * 100).toFixed(0)}% of $${args.limit.toFixed(2)} budget ($${args.total.toFixed(4)})`,
    context: { kind: args.kind, threshold: args.threshold, total: args.total, limit: args.limit },
    dedupeKey: `cost:${args.key}`,
  });
}

const costLogger = createModuleLogger("cost-budget");

// ============================================================================
// Cost Budget
// ============================================================================

/**
 * Cost budget enforcement. Wired into CostTracker.record() so every API call
 * triggers a check. Default thresholds emit warnings at 50 / 75 / 90% and
 * (when action="halt") block at 100% for the session and the day.
 */
export interface CostBudget {
  sessionUsd?: number;
  dailyUsd?: number;
  action: "warn" | "halt";
  warnThresholds: number[];
}

export interface CostBudgetCheck {
  withinBudget: boolean;
  sessionFraction?: number;
  dailyFraction?: number;
  warning?: string;
  halt?: boolean;
  reason?: string;
}

let activeBudget: CostBudget | null = null;
let dailyTotalUsd = 0;
let dailyDateKey = todayKey();
const warnedThresholds = new Set<string>();
let halted = false;

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function setCostBudget(budget: CostBudget | null): void {
  activeBudget = budget;
  warnedThresholds.clear();
  halted = false;
}

export function getCostBudget(): CostBudget | null {
  return activeBudget;
}

export function resetCostBudgetState(): void {
  warnedThresholds.clear();
  halted = false;
  dailyTotalUsd = 0;
  dailyDateKey = todayKey();
}

/**
 * Check whether the current cost is within budget. Called from
 * CostTracker.record() after each API call.
 *
 * Uses session totals AND a process-wide daily roll-up. The daily counter
 * resets when the date key changes.
 */
export function checkCostBudget(sessionTotalUsd: number, callCostUsd: number): CostBudgetCheck {
  if (!activeBudget) return { withinBudget: true };

  // Roll over daily counter if the date changed
  const today = todayKey();
  if (today !== dailyDateKey) {
    dailyDateKey = today;
    dailyTotalUsd = 0;
    warnedThresholds.clear();
  }
  dailyTotalUsd += callCostUsd;

  const result: CostBudgetCheck = { withinBudget: true };

  const sessionLimit = activeBudget.sessionUsd;
  const dailyLimit = activeBudget.dailyUsd;
  if (sessionLimit && sessionLimit > 0) {
    result.sessionFraction = sessionTotalUsd / sessionLimit;
  }
  if (dailyLimit && dailyLimit > 0) {
    result.dailyFraction = dailyTotalUsd / dailyLimit;
  }

  // Threshold warnings — fire each threshold once per scope
  for (const threshold of activeBudget.warnThresholds) {
    if (sessionLimit && (result.sessionFraction ?? 0) >= threshold) {
      const key = `session:${threshold}`;
      if (!warnedThresholds.has(key)) {
        warnedThresholds.add(key);
        result.warning = `Session cost at ${(threshold * 100).toFixed(0)}% of $${sessionLimit.toFixed(2)} budget ($${sessionTotalUsd.toFixed(4)})`;
        costLogger.warn(result.warning);
        void emitCostAlert({
          threshold,
          kind: "session",
          total: sessionTotalUsd,
          limit: sessionLimit,
          key,
        });
      }
    }
    if (dailyLimit && (result.dailyFraction ?? 0) >= threshold) {
      const key = `daily:${today}:${threshold}`;
      if (!warnedThresholds.has(key)) {
        warnedThresholds.add(key);
        result.warning = `Daily cost at ${(threshold * 100).toFixed(0)}% of $${dailyLimit.toFixed(2)} budget ($${dailyTotalUsd.toFixed(4)})`;
        costLogger.warn(result.warning);
        void emitCostAlert({
          threshold,
          kind: "daily",
          total: dailyTotalUsd,
          limit: dailyLimit,
          key,
        });
      }
    }
  }

  // Hard halt at 100% if action=halt
  if (activeBudget.action === "halt") {
    if (sessionLimit && (result.sessionFraction ?? 0) >= 1) {
      result.withinBudget = false;
      result.halt = true;
      result.reason = `Session cost ($${sessionTotalUsd.toFixed(4)}) exceeded budget ($${sessionLimit.toFixed(2)}). Use /cost reset to continue.`;
      halted = true;
    }
    if (dailyLimit && (result.dailyFraction ?? 0) >= 1) {
      result.withinBudget = false;
      result.halt = true;
      result.reason = `Daily cost ($${dailyTotalUsd.toFixed(4)}) exceeded budget ($${dailyLimit.toFixed(2)}). Resets at midnight UTC.`;
      halted = true;
    }
  }

  return result;
}

export function isCostHalted(): boolean {
  return halted;
}

export function clearCostHalt(): void {
  halted = false;
  warnedThresholds.clear();
}

export function getDailyCostUsd(): number {
  return dailyTotalUsd;
}

// ============================================================================
// Types
// ============================================================================

export interface ModelCostEntry {
  modelId: string;
  displayName: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  apiCalls: number;
  totalCostUsd: number;
  /** Dollar subtotal excludes calls from unpriced routes. */
  unpricedCalls?: number;
}

export interface CostSnapshot {
  sessionId: string;
  startedAt: string;
  lastUpdatedAt: string;
  durationMs: number;
  models: Record<string, ModelCostEntry>;
  totalInputTokens: number;
  totalOutputTokens: number;
  /**
   * Tokens re-read from prompt-cache across all models. When this dominates
   * totalInput + totalOutput, the agent is paying to replay large historical
   * context every call rather than process new input — the failure mode the
   * "OpenClaw money-saving" analysis identified (cacheRead = 79% of total
   * tokens in their worst case). Surface this explicitly so operators can
   * notice the pattern before the bill arrives.
   */
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  /** cacheRead / (input + output + cacheRead + cacheWrite). 0 when total = 0. */
  cacheReadPercentage: number;
  totalCostUsd: number;
  totalApiCalls: number;
  unpricedApiCalls?: number;
}

// ============================================================================
// Pricing (per 1M tokens)
// ============================================================================

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M: number;
  cacheWritePer1M: number;
}

const MODEL_PRICING: Record<string, ModelPricing> = {
  // Anthropic
  "claude-opus-4-6": {
    inputPer1M: 15.0,
    outputPer1M: 75.0,
    cacheReadPer1M: 1.5,
    cacheWritePer1M: 18.75,
  },
  "claude-sonnet-4-6": {
    inputPer1M: 3.0,
    outputPer1M: 15.0,
    cacheReadPer1M: 0.3,
    cacheWritePer1M: 3.75,
  },
  "claude-haiku-4-5": {
    inputPer1M: 1.0,
    outputPer1M: 5.0,
    cacheReadPer1M: 0.1,
    cacheWritePer1M: 1.25,
  },
  // OpenAI
  "gpt-5.4": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  "gpt-5.4-pro": { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  "gpt-5.4-mini": {
    inputPer1M: 0.75,
    outputPer1M: 5.0,
    cacheReadPer1M: 0.08,
    cacheWritePer1M: 0.94,
  },
  "gpt-5.4-nano": {
    inputPer1M: 0.2,
    outputPer1M: 1.0,
    cacheReadPer1M: 0.02,
    cacheWritePer1M: 0.25,
  },
};

export const MODEL_PRICE_TABLE = "gordon-bundled-list-prices/1";

/** Exact known direct routes only. A gateway carrying the same ID can bill differently. */
export function knownModelPrice(modelId: string): ModelPricing | undefined {
  const parts = modelId.split("/");
  if (parts.length > 2) return undefined;
  const id = parts.at(-1)!;
  const direct = id.startsWith("claude-") ? "anthropic" : id.startsWith("gpt-") ? "openai" : undefined;
  if (!direct || (parts.length === 2 && parts[0] !== direct)) return undefined;
  return Object.hasOwn(MODEL_PRICING, id) ? MODEL_PRICING[id] : undefined;
}

function computeCost(
  pricing: ModelPricing,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
): number {
  return (
    (input * pricing.inputPer1M) / 1_000_000 +
    (output * pricing.outputPer1M) / 1_000_000 +
    (cacheRead * pricing.cacheReadPer1M) / 1_000_000 +
    (cacheWrite * pricing.cacheWritePer1M) / 1_000_000
  );
}

// ============================================================================
// Tracker
// ============================================================================

export class CostTracker {
  private models = new Map<string, ModelCostEntry>();
  private sessionId: string;
  private startedAt: string;
  private startTime: number;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
    this.startedAt = new Date().toISOString();
    this.startTime = Date.now();
  }

  /**
   * Record token usage from an API response.
   */
  record(params: {
    modelId: string;
    displayName?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }): ModelCostEntry {
    const { modelId, inputTokens, outputTokens } = params;
    const cacheRead = params.cacheReadTokens ?? 0;
    const cacheWrite = params.cacheWriteTokens ?? 0;

    let entry = this.models.get(modelId);
    if (!entry) {
      entry = {
        modelId,
        displayName: params.displayName ?? modelId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        apiCalls: 0,
        totalCostUsd: 0,
      };
      this.models.set(modelId, entry);
    }

    const pricing = knownModelPrice(modelId);
    const beforeCost = entry.totalCostUsd;

    entry.inputTokens += inputTokens;
    entry.outputTokens += outputTokens;
    entry.cacheReadTokens += cacheRead;
    entry.cacheWriteTokens += cacheWrite;
    entry.apiCalls++;

    if (pricing) entry.totalCostUsd += computeCost(pricing, inputTokens, outputTokens, cacheRead, cacheWrite);
    else entry.unpricedCalls = (entry.unpricedCalls ?? 0) + 1;

    // Budget check — runs after the call, doesn't block this call but flags
    // halts for the next one and emits warnings as thresholds cross.
    const sessionTotal = this.snapshot().totalCostUsd;
    const callCost = entry.totalCostUsd - beforeCost;
    if (pricing) checkCostBudget(sessionTotal, callCost);

    // Live per-call cost emission — TUIs can render running spend
    // without polling the snapshot. Fire-and-forget; failures here
    // never affect the recording path.
    if (pricing) void emitEvent("cost:turn_delta", {
      modelId,
      displayName: entry.displayName,
      callCostUsd: callCost,
      sessionTotalUsd: sessionTotal,
      inputTokens,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      sessionId: this.sessionId,
    }).catch(() => {});

    return entry;
  }

  /**
   * Get cost snapshot for display or persistence.
   */
  snapshot(): CostSnapshot {
    const models: Record<string, ModelCostEntry> = {};
    let totalInput = 0,
      totalOutput = 0,
      totalCacheRead = 0,
      totalCacheWrite = 0;
    let totalCost = 0,
      totalCalls = 0,
      unpricedCalls = 0;

    for (const [id, entry] of this.models) {
      models[id] = { ...entry };
      totalInput += entry.inputTokens;
      totalOutput += entry.outputTokens;
      totalCacheRead += entry.cacheReadTokens;
      totalCacheWrite += entry.cacheWriteTokens;
      totalCost += entry.totalCostUsd;
      totalCalls += entry.apiCalls;
      unpricedCalls += entry.unpricedCalls ?? 0;
    }

    const grandTotal = totalInput + totalOutput + totalCacheRead + totalCacheWrite;
    const cacheReadPct = grandTotal > 0 ? totalCacheRead / grandTotal : 0;

    return {
      sessionId: this.sessionId,
      startedAt: this.startedAt,
      lastUpdatedAt: new Date().toISOString(),
      durationMs: Date.now() - this.startTime,
      models,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalCacheReadTokens: totalCacheRead,
      totalCacheWriteTokens: totalCacheWrite,
      cacheReadPercentage: Number(cacheReadPct.toFixed(4)),
      totalCostUsd: totalCost,
      totalApiCalls: totalCalls,
      ...(unpricedCalls > 0 && { unpricedApiCalls: unpricedCalls }),
    };
  }

  /**
   * Format cost for terminal display.
   */
  formatDisplay(): string {
    const snap = this.snapshot();
    const lines: string[] = [];
    lines.push(
      `Estimated priced subtotal: $${snap.totalCostUsd.toFixed(4)} | ${snap.totalApiCalls} calls${snap.unpricedApiCalls ? ` (${snap.unpricedApiCalls} unpriced)` : ""} | ${Math.round(snap.durationMs / 1000)}s`,
    );

    // Surface cacheRead pressure. When this percentage trends above ~50%, the
    // agent is paying primarily to replay historical context. Above ~70% (the
    // OpenClaw failure case) is a context-bloat signal worth investigating.
    const cachePct = Math.round(snap.cacheReadPercentage * 100);
    if (snap.totalCacheReadTokens > 0) {
      const flag =
        cachePct >= 70 ? " ⚠ context-bloat suspected" : cachePct >= 50 ? " (cache-heavy)" : "";
      lines.push(
        `  cacheRead: ${snap.totalCacheReadTokens.toLocaleString()} tokens (${cachePct}% of total)${flag}`,
      );
    }

    for (const entry of Object.values(snap.models)) {
      const pct =
        snap.totalCostUsd > 0 ? Math.round((entry.totalCostUsd / snap.totalCostUsd) * 100) : 0;
      lines.push(
        `  ${entry.displayName}: ${entry.unpricedCalls ? "unpriced" : `$${entry.totalCostUsd.toFixed(4)} (${pct}%)`} — ${entry.inputTokens.toLocaleString()}in/${entry.outputTokens.toLocaleString()}out`,
      );
    }

    return lines.join("\n");
  }

  /**
   * Persist to disk.
   */
  save(): void {
    const dir = join(GORDON_DIR, "sessions");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const file = join(dir, `${this.sessionId}.cost.json`);
    writeFileSync(file, JSON.stringify(this.snapshot(), null, 2), {
      encoding: "utf-8",
      mode: 0o600,
    });
  }

  /**
   * Restore from a previous session.
   */
  static restore(sessionId: string): CostTracker | null {
    const file = join(GORDON_DIR, "sessions", `${sessionId}.cost.json`);
    if (!existsSync(file)) return null;
    try {
      const snap = JSON.parse(readFileSync(file, "utf-8")) as CostSnapshot;
      if (snap.sessionId !== sessionId) return null;

      const tracker = new CostTracker(sessionId);
      tracker.startedAt = snap.startedAt;
      for (const entry of Object.values(snap.models)) {
        tracker.models.set(entry.modelId, { ...entry });
      }
      return tracker;
    } catch {
      return null;
    }
  }
}

// ── Singleton ──

let instance: CostTracker | null = null;

export function getCostTracker(sessionId?: string): CostTracker {
  if (!instance && sessionId) instance = new CostTracker(sessionId);
  if (!instance) instance = new CostTracker(`session_${Date.now()}`);
  return instance;
}

export function resetCostTracker(): void {
  instance = null;
}

/**
 * Record cost from a workflow-phase LLM call (compaction summarizer,
 * critique phase, tool-free thinking phase) that doesn't go through the
 * main orchestrator path.
 *
 * Closes the gap named in the Speakeasy framework comparison (May 2026)
 * where Mastra's "background compression calls" land outside agent
 * tracking — Gordon's `summarizer.ts`, `critiquePhase.ts`, and
 * `thinkingPhase.ts` all fire `llm.chatWithConfig` directly. Without
 * this helper their tokens stay invisible to `/cost`, the daily budget,
 * and the cost:turn_delta event stream.
 *
 * Uses a structural `usage` type to avoid pulling `LLMResponse` from
 * the `ai/llm/types.ts` module (would invert the platform/ → ai/llm
 * layering). All errors swallowed — cost recording must never break a
 * workflow phase.
 */
export function recordPhaseLLMCost(
  usage: { promptTokens?: number; completionTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number;
    meteredByOperatorRun?: boolean } | undefined,
  modelId: string,
): void {
  if (!usage || usage.meteredByOperatorRun) return;
  try {
    getCostTracker().record({
      modelId: modelId || "unknown",
      inputTokens: Math.max(0, (usage.promptTokens ?? 0) - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0)),
      outputTokens: usage.completionTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    });
  } catch {
    /* non-critical — cost recording must not break workflow phases */
  }
}
