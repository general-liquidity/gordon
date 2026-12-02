import type { RuntimePlanApprovalReview } from "../../runtime/contracts/types.ts";

export const PLAN_REVERIFY_HINT = "Run verify_plan again in the intended account and thread, then request fresh approval.";

function safeText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function planReviewRefusal(review: RuntimePlanApprovalReview | null, now = Date.now()): string | null {
  if (!review) return `No exact pending plan request. ${PLAN_REVERIFY_HINT}`;
  if (review.status === "unavailable") return `${safeText(review.reason)} ${PLAN_REVERIFY_HINT}`;
  if (review.expiresAt <= now) return `The verification expired. ${PLAN_REVERIFY_HINT}`;
  return null;
}

export function formatPlanApprovalLines(review: RuntimePlanApprovalReview, now = Date.now()): string[] {
  const refusal = planReviewRefusal(review, now);
  if (review.status !== "ready") return [refusal!];
  const quoteAge = Math.max(0, Math.floor((now - review.quoteObservedAt) / 1000));
  return [
    `Plan ${safeText(review.planId)} · revision ${review.revision}`,
    `${safeText(review.direction)} ${safeText(review.symbol)} · ${review.allocation} ${safeText(review.currency)}`,
    `${safeText(review.venue)} · ${review.mode.toUpperCase()} · account ${review.accountTag} (masked reference)`,
    `Entry: ${safeText(review.entryType)}${review.entryPrice === null ? "" : ` at ${review.entryPrice}`} · routing: ${review.routingPolicy}`,
    `Stop: ${review.stopPrice} · targets: ${review.targets.map((target) => `${target.price} (${+(target.percentToSell * 100).toFixed(4)}% of position)`).join(", ") || "none"}`,
    `Quote: ${review.quotePrice} · locally observed ${quoteAge}s ago (${new Date(review.quoteObservedAt).toISOString()})`,
    `Verification ${review.verificationId} · ${review.verdict.toUpperCase()} · expires ${new Date(review.expiresAt).toISOString()}`,
    `Proposed rationale: ${safeText(review.rationale)}`,
    ...(review.warnings.length ? review.warnings.map((warning) => `Warning: ${safeText(warning)}`) : ["Warnings: none recorded"]),
    ...(refusal ? [refusal] : ["Approval is one-shot. It does not submit an order or arm the venue."]),
  ];
}
