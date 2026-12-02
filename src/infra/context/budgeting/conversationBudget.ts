/**
 * Conversation-Wide Tool Result Budget
 *
 * Unlike per-result spill (toolResultStorage.ts) which caps individual results,
 * this module enforces a CUMULATIVE budget across ALL tool results in the
 * conversation. When the budget is exceeded, the oldest results get truncated
 * or spilled — keeping the most recent results intact.
 *
 * Claude Code pattern: total tool result budget is tracked across the entire
 * conversation, not just per-turn. Old results are progressively trimmed as
 * new ones arrive.
 */

import type { GordonContext } from "../../agents/types.ts";
import { toolEvidenceScope, type EvidenceScope } from "../toolEvidence.ts";
import { trySpillToolResult } from "../toolResultStorage.ts";
import { getToolResultBudget } from "../../agents/tools/runtime/rate/concurrency-classification.ts";

// ============================================================================
// Configuration
// ============================================================================

/** Max total chars of tool results retained in context. Default 500K chars (~140K tokens). */
export const DEFAULT_CONVERSATION_BUDGET_CHARS = 500_000;

/** When trimming, keep at least this many recent results untouched. */
export const MIN_KEEP_RECENT = 8;

/** After trimming an old result, replace with this. */
// This branch drops the content without spilling it, so there is nothing to
// read back — re-invoking the tool is the only recovery.
export const TRIMMED_MARKER =
  "[Tool result trimmed to save context — re-invoke the tool if you need it again]";

// ============================================================================
// Types
// ============================================================================

export interface TrackedResult {
  id: string;
  toolName: string;
  toolCallId: string;
  /** Current content (may have been trimmed). */
  content: string;
  /** Original size before any trimming. */
  originalSize: number;
  /** Turn number when this result was added. */
  turn: number;
  /** Whether this result has been spilled to disk. */
  spilledToDisk: boolean;
  /** Whether this result has been trimmed in-place. */
  trimmed: boolean;
  scope?: EvidenceScope;
}

export interface BudgetStats {
  totalChars: number;
  budgetChars: number;
  usageFraction: number;
  trackedResults: number;
  trimmedResults: number;
  spilledResults: number;
}

// ============================================================================
// Conversation Budget Tracker
// ============================================================================

export class ConversationBudget {
  private results: TrackedResult[] = [];
  private budgetChars: number;
  private nextId: number = 0;

  constructor(budgetChars: number = DEFAULT_CONVERSATION_BUDGET_CHARS) {
    this.budgetChars = budgetChars;
  }

  /**
   * Track a new tool result. Enforces per-family result budget (from
   * concurrency classification) BEFORE adding to conversation budget,
   * then enforces the global conversation budget on top.
   *
   * Per-family budgets (Claude Code pattern): market data gets 80K,
   * backtests get 100K, analysis 60K, trade execution 20K, etc.
   */
  add(toolName: string, toolCallId: string, content: string, turn: number, context?: GordonContext): TrackedResult {
    // Per-family result budget: trim individual result before tracking
    const scope = toolEvidenceScope(context);
    const familyBudget = getToolResultBudget(toolName);
    const trimmedContent = content.length > familyBudget
      ? trySpillToolResult({ toolName, toolCallId, content, scope }).replacementContent ?? content
      : content;

    const entry: TrackedResult = {
      id: `tr_${this.nextId++}`,
      toolName,
      toolCallId,
      content: trimmedContent,
      originalSize: content.length,
      turn,
      spilledToDisk: trimmedContent !== content,
      trimmed: trimmedContent !== content,
      scope,
    };

    this.results.push(entry);
    // This is bounded accounting, not the history or the evidence store.
    // Eviction does not change original transcripts or their read projection.
    if (this.results.length > 256) this.results.shift();
    this.enforce();
    return entry;
  }

  /**
   * Enforce the conversation budget by trimming oldest results.
   */
  private enforce(): void {
    let totalChars = this.results.reduce((sum, r) => sum + r.content.length, 0);

    if (totalChars <= this.budgetChars) return;

    // Sort by turn (oldest first), but protect recent results
    const trimmable = this.results.slice(0, -MIN_KEEP_RECENT);

    for (const entry of trimmable) {
      if (totalChars <= this.budgetChars) break;
      if (entry.trimmed) continue; // Already trimmed

      const savedChars = entry.content.length;

      if (entry.content.length <= 2048) continue;
      const replacement = trySpillToolResult(entry).replacementContent;
      if (!replacement || replacement.length >= entry.content.length) continue;
      entry.content = replacement;
      entry.spilledToDisk = true;

      entry.trimmed = true;
      totalChars -= savedChars - entry.content.length;
    }
  }

  /**
   * Get the current content for a tracked result (may be trimmed).
   */
  getContent(id: string, scope?: EvidenceScope): string | undefined {
    if (!scope) return undefined;
    return this.results.find((r) => r.id === id && r.scope?.scopeId === scope.scopeId)?.content;
  }

  /**
   * Budget statistics.
   */
  stats(): BudgetStats {
    const totalChars = this.results.reduce((sum, r) => sum + r.content.length, 0);
    return {
      totalChars,
      budgetChars: this.budgetChars,
      usageFraction: totalChars / this.budgetChars,
      trackedResults: this.results.length,
      trimmedResults: this.results.filter((r) => r.trimmed).length,
      spilledResults: this.results.filter((r) => r.spilledToDisk).length,
    };
  }

  /** Reset (new session). */
  reset(): void {
    this.results = [];
    this.nextId = 0;
  }
}

// ============================================================================
// Singleton
// ============================================================================

let instance: ConversationBudget | null = null;

export function getConversationBudget(budgetChars?: number): ConversationBudget {
  if (!instance) instance = new ConversationBudget(budgetChars);
  return instance;
}

export function resetConversationBudget(): void {
  instance = null;
}
