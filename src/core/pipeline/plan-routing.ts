import type { Plan } from "../../types/plan.ts";

/** A legacy unset policy has the same limit-entry semantics as maker_first. */
export function planRoutingError(plan: Pick<Plan, "routingPolicy" | "entry" | "grid" | "strategy">): string | null {
  const isGrid = plan.strategy === "grid_entry" && plan.grid !== null && plan.grid !== undefined;
  if ((plan.routingPolicy ?? "maker_first") === "maker_first" && !isGrid && plan.entry.type === "market") {
    return "The maker_first routing policy requires a limit entry. A market entry needs routingPolicy=any on the plan and a new verification and approval.";
  }
  return null;
}
