import type { ModelSelection, SessionEvent, SessionReplay } from "../../runtime/session/SessionEvents.ts";

const modelLabel = (selection: ModelSelection | null) => selection
  ? `${selection.provider}/${selection.model ?? "default unresolved"} (configured)` : "unavailable";

function eventText(event: SessionEvent): string {
  const { kind } = event;
  if (kind === "provider.selected") {
    return `Provider selection ${event.selectionId}: ${modelLabel(event.previous)} → ${modelLabel(event.next)}. Native resume unavailable.`;
  }
  if (kind === "research.parked") return `Research parked · ${event.parkId}`;
  if (kind === "research.continuation_recorded") return `Context-only continuation ${event.continuationId} · ${event.parkId} · nothing executed`;
  if (kind === "tool.started") return `${event.turnId} · ${event.tool} started · ${event.callId}`;
  if (kind === "tool.ended") return `${event.turnId} · ${event.tool} ${event.outcome} · ${event.callId}`;
  return `${event.turnId} · ${kind.slice("turn.".length)}`;
}

export function formatSessionTimeline(view: SessionReplay): string {
  if (view.mode === "unavailable") {
    return [`Session events unavailable (${view.reason}).`,
      "Use the cursor from this exact scope. Account-backed replay requires an established single exchange; use /session-events offline for offline research or settings receipts."].join("\n");
  }
  const lines = [`Session events · ${view.scope}`];
  if (view.mode === "snapshot") {
    lines.push(`Snapshot fallback (${view.skippedEvents} events after that cursor exceed the replay limit).`);
    for (const turn of view.turns) lines.push(`${turn.turnId} · ${turn.status}${turn.terminal ? "" : " (no terminal outcome recorded)"}`);
    if (view.lastSelectionChange) lines.push(eventText(view.lastSelectionChange));
  } else {
    if (!view.events.length) lines.push("No retained events after that cursor.");
    for (const event of view.events) lines.push(`[${event.observedAt}] ${eventText(event)}`);
  }
  lines.push(`Next cursor: ${view.nextCursor}`, "Read-only local evidence. A tool or turn outcome does not establish a fill or a remote result.");
  return lines.join("\n");
}
