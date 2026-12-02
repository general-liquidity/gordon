import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";

import { RuntimePersistence } from "../persistence/RuntimePersistence.ts";
import { SessionRuntimeFactory } from "./SessionRuntimeFactory.ts";
import type { RuntimeApprovalRequest } from "../contracts/types.ts";

describe("SessionRuntimeFactory integration", () => {
  it("recovers a committed tool checkpoint and saves completion before publishing done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gordon-turn-checkpoint-"));
    let firstFactory: SessionRuntimeFactory | undefined;
    let secondFactory: SessionRuntimeFactory | undefined;
    const session = { threadId: "probe-thread", resourceId: "probe-resource" };
    const resolveContext = async () =>
      ({
        userId: session.resourceId,
        config: { permissionMode: "paper" },
      }) as any;
    try {
      const firstPersistence = new RuntimePersistence({ baseDir: dir });
      firstFactory = new SessionRuntimeFactory({
        persistence: firstPersistence,
        resolveContext,
        streamTurn: async function* () {
          yield { type: "tool_call_start", toolName: "get_market_data", toolCallId: "probe-call" };
          yield {
            type: "tool_call_end",
            toolName: "get_market_data",
            toolCallId: "probe-call",
            toolSucceeded: true,
            toolResult: { snapshotId: "offline-snapshot" },
          };
        },
      });
      const first = firstFactory.get("app").streamMessage("Read fixture", session);
      expect((await first.next()).value).toMatchObject({ type: "tool_call_start" });
      expect((await first.next()).value).toMatchObject({ type: "tool_call_end" });
      const committed = firstPersistence.load("app");
      expect(committed?.runtimeState?.stream.status).toBe("running");
      expect(committed?.transcript?.at(-1)?.metadata).toMatchObject({
        toolCallId: "probe-call",
        toolResult: { snapshotId: "offline-snapshot" },
      });
      // Simulate process loss with the generator suspended at the durable boundary.
      firstFactory.dispose();
      firstFactory = undefined;

      const secondPersistence = new RuntimePersistence({ baseDir: dir });
      secondFactory = new SessionRuntimeFactory({
        persistence: secondPersistence,
        resolveContext,
        streamTurn: async function* (_user, _context, _thread, _resource, options) {
          expect(options?.interrupted).toBe(true);
          expect(options?.interruptedEvidence).toEqual([
            {
              callId: "probe-call",
              tool: "get_market_data",
              state: "measured",
              snapshotId: "offline-snapshot",
            },
          ]);
          yield { type: "done", content: "Research completed from retained evidence" };
        },
      });
      const restored = secondFactory.get("app");
      expect(restored.getState().stream).toMatchObject({
        status: "failed",
        lastEventType: "interrupted",
      });
      const second = restored.streamMessage("Complete the research", session);
      expect((await second.next()).value).toMatchObject({ type: "done" });
      expect(secondPersistence.load("app")?.runtimeState?.stream.status).toBe("completed");
      expect(secondPersistence.load("app")?.transcript?.at(-1)).toMatchObject({
        role: "assistant",
        content: "Research completed from retained evidence",
      });
      expect((await second.next()).done).toBe(true);
    } finally {
      firstFactory?.dispose();
      secondFactory?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists and restores runtime transcript, scratchpad, and history across factory instances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gordon-runtime-e2e-"));
    const persistence = new RuntimePersistence({ baseDir: dir });
    let factory: SessionRuntimeFactory | null = null;
    let reloadedFactory: SessionRuntimeFactory | null = null;
    try {
      factory = new SessionRuntimeFactory({
        persistence,
        resolveContext: async () =>
          ({
            userId: "user-1",
            config: { permissionMode: "ask" },
          }) as any,
      });

      const runtime = factory.get("app", { sessionId: "app" });
      runtime.getTranscriptStore().append({
        id: "u1",
        timestamp: "2026-01-01T00:00:00.000Z",
        role: "user",
        content: "search BTC setup",
      });
      runtime.getScratchpadStore().appendEntry({
        id: "n1",
        timestamp: "2026-01-01T00:00:01.000Z",
        worker: "Analyst",
        kind: "note",
        content: "BTC pullback watch",
      });
      runtime.persistNow();
      const snapshot = persistence.load("app")!;
      const pending: RuntimeApprovalRequest = {
        id: "request-1",
        toolName: "execute_plan",
        permissionScope: "livetrade.execute",
        approvalClass: "always_require_human",
        riskClass: "high",
        sideEffectLevel: "execution",
        runtimeId: "app",
        resourceId: "old-account",
        threadId: "old-thread",
        fingerprint: "order-intent",
        status: "pending",
        requestedAt: "2026-01-01T00:00:02.000Z",
      };
      persistence.save("app", {
        ...snapshot,
        runtimeState: {
          ...runtime.getState(),
          approvals: {
            pending: [pending],
            recent: [pending],
            rules: [
              {
                id: "old-rule",
                toolName: "execute_plan",
                decision: "allow",
                scope: "persistent",
                createdBy: "old-account",
                createdAt: pending.requestedAt,
              },
            ],
            lastUpdatedAt: pending.requestedAt,
          },
        },
      });

      reloadedFactory = new SessionRuntimeFactory({
        persistence,
        resolveContext: async () =>
          ({
            userId: "new-account",
            config: { permissionMode: "ask" },
          }) as any,
      });

      const restored = reloadedFactory.get("app", { sessionId: "app" });
      expect(restored.getTranscript()).toHaveLength(1);
      expect(restored.getScratchpadEntries()).toHaveLength(1);
      expect(restored.searchHistory("BTC")).toHaveLength(2);
      expect(restored.listRecentHistory(1)[0]?.runtimeId).toBe("app");
      expect(restored.getState().approvals.pending).toEqual([]);
      expect(restored.getState().approvals.rules.some((rule) => rule.id === "old-rule")).toBe(
        false,
      );
      expect(restored.getState().approvals.recent).toMatchObject([
        { id: pending.id, status: "expired" },
      ]);
    } finally {
      factory?.dispose();
      reloadedFactory?.dispose();
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
