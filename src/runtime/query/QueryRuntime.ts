import type { z } from "zod";
import {
  processMessage,
  processMessageStream,
  processStructuredMessage,
  quickCheckPositions,
  quickScan,
  type StreamEvent,
} from "../../infra/agents/orchestrator.ts";
import type { GordonContext } from "../../infra/agents/types.ts";
import type { ProcessMessageStreamOptions } from "../../infra/agents/orchestrator/types.ts";
import type {
  RuntimeQueryExecutionOptions,
  RuntimeResolveContextOptions,
  RuntimeSessionContext,
} from "../contracts/types.ts";
import type { RuntimeStore } from "../state/RuntimeStore.ts";
import { ToolInvoker } from "../tools/ToolInvoker.ts";
import type { TranscriptStore } from "../transcript/TranscriptStore.ts";
import type { ToolRegistry } from "../tools/ToolRegistry.ts";
import type { ScratchpadStore } from "../workers/ScratchpadStore.ts";
import type { WorkerRegistry } from "../workers/WorkerRegistry.ts";
import type { PermissionEngine } from "../permissions/PermissionEngine.ts";
import { recoveryAccountRef } from "../session/RuntimeRecovery.ts";
import { configuredSelection, isSessionReference, querySessionScope, sessionCommandLink, type SessionEventInput } from "../session/SessionEvents.ts";

export interface QueryRuntimeDeps {
  resolveContext: (options: RuntimeResolveContextOptions) => Promise<GordonContext>;
  enrichContext?: (context: GordonContext, session: RuntimeSessionContext) => GordonContext;
  runtimeStore: RuntimeStore;
  transcriptStore: TranscriptStore;
  toolRegistry: ToolRegistry;
  scratchpadStore: ScratchpadStore;
  workerRegistry: WorkerRegistry;
  permissionEngine: PermissionEngine;
  /** Synchronously record a progress boundary before reporting it to the caller. */
  checkpoint?: () => void;
  recordSessionEvent?: (scope: string, event: SessionEventInput) => string | null;
  streamTurn?: typeof processMessageStream;
}

function bindSessionContext(context: GordonContext, session: RuntimeSessionContext): GordonContext {
  return {
    ...context,
    userId: session.resourceId ?? context.userId,
    threadId: session.threadId ?? context.threadId,
  };
}

function priorToolEvidence(
  entries: ReturnType<TranscriptStore["list"]>,
  turnId: string,
): NonNullable<ProcessMessageStreamOptions["interruptedEvidence"]> {
  type Entry = NonNullable<ProcessMessageStreamOptions["interruptedEvidence"]>[number];
  const receipts = new Map<string, Entry>();
  const isReference = (value: unknown): value is string =>
    typeof value === "string" && /^[A-Za-z0-9._:-]{1,140}$/.test(value);
  for (const entry of entries) {
    if (entry.role !== "tool" || entry.metadata?.turnId !== turnId) continue;
    const callId = entry.metadata.toolCallId;
    const [eventType, tool] = entry.content.split(":");
    if (!isReference(callId) || !isReference(tool)) continue;
    if (eventType !== "tool_call_start" && eventType !== "tool_call_end") continue;
    const result = entry.metadata.toolResult;
    const snapshotId =
      typeof result === "object" && result !== null && "snapshotId" in result
        ? result.snapshotId
        : undefined;
    const succeeded = entry.metadata.toolSucceeded;
    receipts.set(callId, {
      callId,
      tool,
      state:
        eventType === "tool_call_start"
          ? "started"
          : succeeded === true
            ? "measured"
            : succeeded === false
              ? "failed"
              : "unmeasured",
      ...(isReference(snapshotId) && { snapshotId }),
    });
  }
  return [...receipts.values()].slice(-8);
}

export class QueryRuntime {
  private readonly deps: QueryRuntimeDeps;
  private readonly toolInvoker: ToolInvoker;

  constructor(deps: QueryRuntimeDeps) {
    this.deps = deps;
    this.toolInvoker = new ToolInvoker(deps.toolRegistry, deps.permissionEngine);
    this.registerBuiltInRuntimeTools();
  }

  async *streamMessage(
    userMessage: string,
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions = {},
  ): AsyncGenerator<StreamEvent, void> {
    const context = await this.resolveContext(session, options);
    const restored = this.deps.runtimeStore.getState();
    const interrupted =
      restored.stream.lastEventType === "interrupted" &&
      Boolean(restored.stream.turnId && session.threadId && session.resourceId) &&
      restored.stream.threadId === session.threadId &&
      restored.stream.resourceId === session.resourceId;
    const interruptedEvidence =
      interrupted && restored.stream.turnId
        ? priorToolEvidence(this.deps.transcriptStore.list(), restored.stream.turnId)
        : undefined;
    const runtimeQueryTool = this.deps.toolRegistry.ensure("runtime_query_stream");
    await this.toolInvoker.prepare("runtime_query_stream", context, {
      ...this.buildInvocationInput(session, options),
      args: { userMessage },
    });
    this.deps.runtimeStore.setPermissionScopes([
      ...this.deps.runtimeStore.getState().permissionScopes,
      runtimeQueryTool.permissionScope,
    ]);
    const accountRef = recoveryAccountRef(context);
    const turnId = this.deps.runtimeStore.startStream({ session, userMessage, recoveryAccountRef: accountRef }).stream.turnId;
    const journal = this.turnJournal(session, context, turnId, options.commandRequestId);
    this.deps.transcriptStore.append({
      role: "user",
      content: userMessage,
      metadata: {
        threadId: session.threadId,
        resourceId: session.resourceId,
        turnId,
        recoveryAccountRef: accountRef,
        uiVariant: "user",
      },
    });

    let fullResponse = "";
    let terminal = false;
    let endedWithoutTerminal = false;
    try {
      this.deps.checkpoint?.();
      journal.phase("turn.started");
      const stream = (this.deps.streamTurn ?? processMessageStream)(
        userMessage,
        context,
        session.threadId,
        session.resourceId,
        { signal: options.signal, interrupted, interruptedEvidence },
      );
      for await (const event of stream) {
        if (this.deps.runtimeStore.getState().stream.turnId !== turnId) {
          endedWithoutTerminal = true;
          throw new Error("Agent stream was superseded by another turn");
        }
        this.applyStreamEvent(session, event);
        if (isSessionReference(event.toolCallId) && isSessionReference(event.toolName)) {
          if (event.type === "tool_call_start") journal.tool("tool.started", event.toolCallId, event.toolName);
          if (event.type === "tool_call_end") journal.tool("tool.ended", event.toolCallId, event.toolName, event.toolSucceeded);
        }
        if (event.type === "text_delta" && event.content) {
          fullResponse += event.content;
        }
        if (event.type === "done") {
          terminal = true;
          const response = event.content || fullResponse;
          if (response.trim()) {
            this.deps.transcriptStore.append({
              role: "assistant",
              content: response,
              metadata: {
                threadId: session.threadId,
                resourceId: session.resourceId,
                turnId,
                recoveryAccountRef: accountRef,
                activeAgent: this.deps.runtimeStore.getState().stream.activeAgent,
                uiVariant: "gordon",
              },
            });
          }
          this.deps.runtimeStore.completeStream(response);
          journal.phase("turn.completed");
          this.deps.checkpoint?.();
        } else if (event.type === "error" || event.type === "cancelled") {
          terminal = true;
          journal.phase(event.type === "cancelled" ? "turn.interrupted" : "turn.failed");
          this.deps.checkpoint?.();
        } else if (event.type === "tool_call_start" || event.type === "tool_call_end") {
          this.deps.checkpoint?.();
        }
        yield event;
      }
      if (!terminal) {
        endedWithoutTerminal = true;
        throw new Error("Agent stream ended before a terminal event");
      }
    } catch (error) {
      const interruption = endedWithoutTerminal || options.signal?.aborted === true;
      journal.phase(interruption ? "turn.interrupted" : "turn.failed");
      if (this.deps.runtimeStore.getState().stream.turnId !== turnId) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.deps.transcriptStore.append({
        role: "system",
        content: message,
        metadata: {
          failed: true,
          uiVariant: "system",
        },
      });
      this.deps.runtimeStore.failStream(message, interruption ? "interrupted" : "error");
      this.deps.checkpoint?.();
      throw error;
    } finally {
      const current = this.deps.runtimeStore.getState().stream;
      if (current.turnId === turnId && current.status === "running") {
        journal.phase("turn.interrupted");
        this.deps.runtimeStore.failStream(
          "Turn interrupted before a terminal result",
          "interrupted",
        );
        this.deps.checkpoint?.();
      }
    }
  }

  async processMessage(
    userMessage: string,
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<typeof processMessage>>> {
    const context = await this.resolveContext(session, options);
    const runtimeQueryTool = this.deps.toolRegistry.ensure("runtime_query_message");
    this.deps.runtimeStore.setPermissionScopes([
      ...this.deps.runtimeStore.getState().permissionScopes,
      runtimeQueryTool.permissionScope,
    ]);
    const turnId = this.deps.runtimeStore.startStream({ session, userMessage, recoveryAccountRef: recoveryAccountRef(context) }).stream.turnId;
    const journal = this.turnJournal(session, context, turnId, options.commandRequestId);
    this.deps.transcriptStore.append({
      role: "user",
      content: userMessage,
      metadata: {
        uiVariant: "user",
      },
    });
    try {
      const invocation = await this.toolInvoker.invoke<Awaited<ReturnType<typeof processMessage>>>(
        "runtime_query_message",
        context,
        {
          ...this.buildInvocationInput(session, options),
          args: { userMessage },
          executor: async () => {
            journal.phase("turn.started");
            return processMessage(userMessage, context, session.threadId, session.resourceId);
          },
        },
      );
      const result = invocation.result;
      this.deps.transcriptStore.append({
        role: "assistant",
        content: result.response,
        metadata: {
          usage: result.usage,
          uiVariant: "gordon",
        },
      });
      this.deps.runtimeStore.completeStream(result.response);
      journal.phase("turn.completed");
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.runtimeStore.failStream(message);
      journal.phase("turn.failed");
      throw error;
    }
  }

  async processStructuredMessage<T extends Record<string, unknown>>(
    userMessage: string,
    schema: z.ZodSchema<T>,
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<{
    data: T;
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    };
  }> {
    const context = await this.resolveContext(session, options);
    const runtimeQueryTool = this.deps.toolRegistry.ensure("runtime_query_structured");
    this.deps.runtimeStore.setPermissionScopes([
      ...this.deps.runtimeStore.getState().permissionScopes,
      runtimeQueryTool.permissionScope,
    ]);
    const turnId = this.deps.runtimeStore.startStream({ session, userMessage, recoveryAccountRef: recoveryAccountRef(context) }).stream.turnId;
    const journal = this.turnJournal(session, context, turnId, options.commandRequestId);
    this.deps.transcriptStore.append({
      role: "user",
      content: userMessage,
      metadata: {
        structured: true,
        uiVariant: "user",
      },
    });
    try {
      const invocation = await this.toolInvoker.invoke<{
        data: T;
        usage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
        };
      }>("runtime_query_structured", context, {
        ...this.buildInvocationInput(session, options),
        args: { userMessage, structured: true },
        executor: async () => {
          journal.phase("turn.started");
          return processStructuredMessage(
            userMessage,
            schema,
            context,
            session.threadId,
            session.resourceId,
          );
        },
      });
      const result = invocation.result;
      this.deps.transcriptStore.append({
        role: "assistant",
        content: JSON.stringify(result.data),
        metadata: {
          structured: true,
          usage: result.usage,
          uiVariant: "tool",
        },
      });
      this.deps.runtimeStore.completeStream(JSON.stringify(result.data));
      journal.phase("turn.completed");
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.runtimeStore.failStream(message);
      journal.phase("turn.failed");
      throw error;
    }
  }

  private turnJournal(session: RuntimeSessionContext, context: GordonContext, turnId: string | undefined, commandRequestId?: string) {
    const scope = querySessionScope(session, context);
    const write = (event: SessionEventInput) => scope ? this.deps.recordSessionEvent?.(scope, event) : null;
    const accepted = turnId && write({ kind: "turn.accepted", turnId,
      ...(isSessionReference(commandRequestId) && isSessionReference(session.sessionId) &&
        { commandId: sessionCommandLink(session.sessionId, commandRequestId) }),
      selection: configuredSelection(context.config?.modelConfig),
    });
    return {
      phase: (kind: "turn.started" | "turn.completed" | "turn.failed" | "turn.interrupted") => {
        if (turnId && accepted) write({ kind, turnId });
      },
      tool: (kind: "tool.started" | "tool.ended", callId: string, tool: string, success?: boolean) => {
        if (!turnId || !accepted) return;
        if (kind === "tool.started") write({ kind, turnId, callId, tool });
        else write({ kind, turnId, callId, tool, outcome: success === true ? "completed" : success === false ? "failed" : "unknown" });
      },
    };
  }

  async quickScan(
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<typeof quickScan>>> {
    const context = await this.resolveContext(session, options);
    const tool = this.deps.toolRegistry.ensure("quick_scan");
    this.deps.runtimeStore.setPermissionScopes([
      ...this.deps.runtimeStore.getState().permissionScopes,
      tool.permissionScope,
    ]);
    const invocation = await this.toolInvoker.invoke<Awaited<ReturnType<typeof quickScan>>>(
      "quick_scan",
      context,
      {
        ...this.buildInvocationInput(session, options),
      },
    );
    return invocation.result;
  }

  async quickCheckPositions(
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<typeof quickCheckPositions>>> {
    const context = await this.resolveContext(session, options);
    const tool = this.deps.toolRegistry.ensure("quick_check_positions");
    this.deps.runtimeStore.setPermissionScopes([
      ...this.deps.runtimeStore.getState().permissionScopes,
      tool.permissionScope,
    ]);
    const invocation = await this.toolInvoker.invoke<
      Awaited<ReturnType<typeof quickCheckPositions>>
    >("quick_check_positions", context, {
      ...this.buildInvocationInput(session, options),
    });
    return invocation.result;
  }

  private buildInvocationInput(
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions,
  ): {
    session: RuntimeSessionContext;
    runtimeState: ReturnType<RuntimeStore["getState"]>;
    transcriptStore: TranscriptStore;
    scratchpadStore: ScratchpadStore;
    workerRegistry: WorkerRegistry;
    signal?: AbortSignal;
    listRuntimeCommands: () => string[];
  } {
    return {
      session,
      runtimeState: this.deps.runtimeStore.getState(),
      transcriptStore: this.deps.transcriptStore,
      scratchpadStore: this.deps.scratchpadStore,
      workerRegistry: this.deps.workerRegistry,
      signal: options.signal,
      listRuntimeCommands: () => this.deps.runtimeStore.getState().tooling.commands,
    };
  }

  private async resolveContext(
    session: RuntimeSessionContext,
    options: RuntimeQueryExecutionOptions,
  ): Promise<GordonContext> {
    const resolved = options.contextOverride
      ? options.contextOverride
      : await this.deps.resolveContext({
          session,
          contextOverride: options.contextOverride,
        });
    const bound = bindSessionContext(resolved, session);
    return this.deps.enrichContext ? this.deps.enrichContext(bound, session) : bound;
  }

  private applyStreamEvent(session: RuntimeSessionContext, event: StreamEvent): void {
    switch (event.type) {
      case "agent_switch":
        if (event.agentName) {
          const previousAgent = this.deps.runtimeStore.getState().stream.activeAgent || "Gordon";
          this.deps.runtimeStore.markAgentSwitch(event.agentName);
          this.deps.scratchpadStore.recordHandoff({
            fromWorker: previousAgent as Parameters<
              ScratchpadStore["recordHandoff"]
            >[0]["fromWorker"],
            toWorker: event.agentName as Parameters<
              ScratchpadStore["recordHandoff"]
            >[0]["toWorker"],
            reason: "Agent switch during query execution",
          });
          this.deps.transcriptStore.append({
            role: "agent",
            content: `Agent switched to ${event.agentName}`,
            metadata: {
              sessionId: session.sessionId,
              handoffValid: this.deps.workerRegistry.has(event.agentName),
              uiVariant: "handoff",
            },
          });
        }
        break;
      case "tool_call_start":
      case "tool_call_end":
        if (event.toolName) {
          const tool = this.deps.toolRegistry.ensure(event.toolName);
          const activeAgent =
            this.deps.runtimeStore.getState().stream.activeAgent || tool.workerRole;
          this.deps.runtimeStore.setPermissionScopes([
            ...this.deps.runtimeStore.getState().permissionScopes,
            tool.permissionScope,
          ]);
          this.deps.runtimeStore.markToolEvent(event.type);
          this.deps.scratchpadStore.appendEntry({
            worker: activeAgent as Parameters<ScratchpadStore["appendEntry"]>[0]["worker"],
            kind: "tool_call",
            content: `${event.type} ${event.toolName}`,
            metadata: {
              toolArgs: event.toolArgs,
              toolResult: event.toolResult,
              toolCallId: event.toolCallId,
              toolSucceeded: event.toolSucceeded,
              threadId: session.threadId,
              resourceId: session.resourceId,
              turnId: this.deps.runtimeStore.getState().stream.turnId,
              toolSpec: tool,
            },
          });
          this.deps.transcriptStore.append({
            role: "tool",
            content: `${event.type}:${event.toolName}`,
            metadata: {
              toolArgs: event.toolArgs,
              toolResult: event.toolResult,
              toolCallId: event.toolCallId,
              toolSucceeded: event.toolSucceeded,
              threadId: session.threadId,
              resourceId: session.resourceId,
              turnId: this.deps.runtimeStore.getState().stream.turnId,
              recoveryAccountRef: this.deps.runtimeStore.getState().stream.recoveryAccountRef,
              toolEvidenceId: event.toolEvidenceId,
              toolSpec: tool,
              uiVariant: "tool",
            },
          });
        }
        break;
      case "done":
        this.deps.runtimeStore.markToolEvent("done");
        break;
      case "error":
      case "cancelled":
        this.deps.runtimeStore.failStream(event.error ?? "Stream failed", event.type);
        break;
      default:
        this.deps.runtimeStore.markToolEvent(event.type);
        break;
    }
  }

  private registerBuiltInRuntimeTools(): void {
    for (const toolId of [
      "runtime_query_stream",
      "runtime_query_message",
      "runtime_query_structured",
    ] as const) {
      const spec = this.deps.toolRegistry.ensure(toolId);
      this.deps.toolRegistry.registerDefinition({
        spec: {
          ...spec,
          origin: "builtin",
        },
        origin: "builtin",
      });
    }

    const quickScanSpec = this.deps.toolRegistry.ensure("quick_scan");
    this.deps.toolRegistry.registerDefinition({
      spec: {
        ...quickScanSpec,
        origin: "builtin",
      },
      origin: "builtin",
      execute: async ({ context }) => quickScan(context),
    });

    const quickCheckSpec = this.deps.toolRegistry.ensure("quick_check_positions");
    this.deps.toolRegistry.registerDefinition({
      spec: {
        ...quickCheckSpec,
        origin: "builtin",
      },
      origin: "builtin",
      execute: async ({ context }) => quickCheckPositions(context),
    });
  }
}
