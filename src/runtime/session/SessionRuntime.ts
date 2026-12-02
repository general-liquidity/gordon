import type { z } from "zod";
import { randomUUID } from "node:crypto";
import type {
  GordonContext,
  GordonRuntimeAccess,
  GordonRuntimeToolAccessResult,
} from "../../infra/agents/types.ts";
import type { StreamEvent } from "../../infra/agents/orchestrator.ts";
import type { SessionInfo } from "../../infra/storage/entities/session.ts";
import type {
  RuntimeApprovalRequest,
  RuntimeHistoryResult,
  RuntimeHistorySessionSummary,
  RuntimeMcpServerSummary,
  RuntimePluginSummary,
  RuntimeQueryExecutionOptions,
  RuntimeRemoteState,
  RuntimeResolveContextOptions,
  RuntimeSessionContext,
  RuntimeSessionSnapshot,
  RuntimeToolSpec,
  RuntimeToolSummary,
} from "../contracts/types.ts";
import type { RuntimeBridge } from "../bridge/RuntimeBridge.ts";
import type { RuntimeHistoryManager } from "../history/RuntimeHistoryManager.ts";
import type { RuntimePersistence } from "../persistence/RuntimePersistence.ts";
import type { PermissionEngine } from "../permissions/PermissionEngine.ts";
import type { RuntimePluginManager } from "../plugins/RuntimePluginManager.ts";
import { QueryRuntime, type QueryRuntimeDeps } from "../query/QueryRuntime.ts";
import type { RuntimeStore } from "../state/RuntimeStore.ts";
import type { CompactionManager } from "../transcript/CompactionManager.ts";
import type { ReplayManager, ReplayFrame } from "../transcript/ReplayManager.ts";
import type { TranscriptStore } from "../transcript/TranscriptStore.ts";
import type { TranscriptProjector } from "../transcript/TranscriptProjector.ts";
import { evaluateRuntimeToolPolicy } from "../tools/ToolPolicy.ts";
import type { ToolRegistry } from "../tools/ToolRegistry.ts";
import type { ScratchpadStore } from "../workers/ScratchpadStore.ts";
import type { WorkerRegistry } from "../workers/WorkerRegistry.ts";
import { createRuntimeSessionContext } from "./SessionContext.ts";
import { SessionController } from "./SessionController.ts";
import type { RuntimeRecoveryView } from "./RuntimeRecovery.ts";
import { configuredSelection, currentSessionScope, isSessionReference, makeSessionScope, type SessionEventInput, type SessionReplay } from "./SessionEvents.ts";
import { emitHook, runHooks } from "../../infra/hooks/engine.ts";
import { resetActiveACELessonRevision } from "../../infra/agents/ace/activeRevision.ts";

export interface SessionRuntimeDeps {
  runtimeId: string;
  sessionId?: string;
  resolveContext: (options: RuntimeResolveContextOptions) => Promise<GordonContext>;
  runtimeStore: RuntimeStore;
  transcriptStore: TranscriptStore;
  compactionManager: CompactionManager;
  replayManager: ReplayManager;
  transcriptProjector: TranscriptProjector;
  toolRegistry: ToolRegistry;
  scratchpadStore: ScratchpadStore;
  workerRegistry: WorkerRegistry;
  sessionController?: SessionController;
  persistence: RuntimePersistence;
  historyManager: RuntimeHistoryManager;
  permissionEngine: PermissionEngine;
  pluginManager: RuntimePluginManager;
  bridge: RuntimeBridge;
  streamTurn?: QueryRuntimeDeps["streamTurn"];
}

export class SessionRuntime {
  private readonly runtimeId: string;
  private readonly sessionId?: string;
  private readonly runtimeStore: RuntimeStore;
  private readonly transcriptStore: TranscriptStore;
  private readonly compactionManager: CompactionManager;
  private readonly replayManager: ReplayManager;
  private readonly transcriptProjector: TranscriptProjector;
  private readonly toolRegistry: ToolRegistry;
  private readonly scratchpadStore: ScratchpadStore;
  private readonly workerRegistry: WorkerRegistry;
  private readonly sessionController: SessionController;
  private readonly persistence: RuntimePersistence;
  private readonly historyManager: RuntimeHistoryManager;
  private readonly permissionEngine: PermissionEngine;
  private readonly pluginManager: RuntimePluginManager;
  private readonly bridge: RuntimeBridge;
  private readonly queryRuntime: QueryRuntime;

  constructor(deps: SessionRuntimeDeps) {
    this.runtimeId = deps.runtimeId;
    this.sessionId = deps.sessionId;
    this.runtimeStore = deps.runtimeStore;
    this.transcriptStore = deps.transcriptStore;
    this.compactionManager = deps.compactionManager;
    this.replayManager = deps.replayManager;
    this.transcriptProjector = deps.transcriptProjector;
    this.toolRegistry = deps.toolRegistry;
    this.scratchpadStore = deps.scratchpadStore;
    this.workerRegistry = deps.workerRegistry;
    this.sessionController = deps.sessionController ?? new SessionController();
    this.persistence = deps.persistence;
    this.historyManager = deps.historyManager;
    this.permissionEngine = deps.permissionEngine;
    this.pluginManager = deps.pluginManager;
    this.bridge = deps.bridge;
    this.queryRuntime = new QueryRuntime({
      resolveContext: deps.resolveContext,
      enrichContext: (context, session) => ({
        ...context,
        runtime: this.createRuntimeAccess(session),
      }),
      runtimeStore: deps.runtimeStore,
      transcriptStore: deps.transcriptStore,
      toolRegistry: deps.toolRegistry,
      scratchpadStore: deps.scratchpadStore,
      workerRegistry: deps.workerRegistry,
      permissionEngine: deps.permissionEngine,
      checkpoint: () => this.persistNow(),
      recordSessionEvent: (scope, event) => this.recordSessionEvent(scope, event),
      streamTurn: deps.streamTurn,
    });
  }

  subscribe(listener: (state: ReturnType<RuntimeStore["getState"]>) => void): () => void {
    return this.runtimeStore.subscribe(listener);
  }

  getState(): ReturnType<RuntimeStore["getState"]> {
    return this.runtimeStore.getState();
  }

  getTranscript(): ReturnType<TranscriptStore["list"]> {
    return this.transcriptStore.list();
  }

  private recordSessionEvent(scope: string, event: SessionEventInput): string | null {
    try {
      return this.persistence.recordSessionEvent(scope, event);
    } catch {
      // Recording a local observation must not turn a possibly completed
      // external side effect into a handler exception and a resubmission.
      return null;
    }
  }

  readSessionEvents(accountRef?: string, after?: string, offline = false): SessionReplay {
    const active = this.runtimeStore.getState().session;
    const threadId = active.threadId ?? active.snapshot?.threadId ?? undefined;
    const resourceId = active.resourceId ?? active.snapshot?.resourceId;
    const scope = offline && isSessionReference(threadId) && isSessionReference(resourceId)
      ? makeSessionScope(threadId, resourceId, "offline")
      : currentSessionScope({ threadId, resourceId }, accountRef);
    if (!scope) return { mode: "unavailable", reason: "invalid_scope" };
    try {
      return this.persistence.readSessionEvents(scope, after);
    } catch {
      return { mode: "unavailable", reason: "storage_unavailable" };
    }
  }

  recordProviderSelectionChange(
    previous: { provider?: string; model?: string } | undefined,
    next: { provider?: string; model?: string },
    accountRef?: string,
  ): { selectionId: string; scope: string; cursor: string } | null {
    const active = this.runtimeStore.getState().session;
    const threadId = active.threadId ?? active.snapshot?.threadId;
    const resourceId = active.resourceId ?? active.snapshot?.resourceId;
    if (!isSessionReference(threadId) || !isSessionReference(resourceId)) return null;
    // This fallback records the config change alone, never an unknown-account
    // turn or a venue event. It can be read from the explicit offline scope.
    const scope = currentSessionScope({ threadId, resourceId }, accountRef) ?? makeSessionScope(threadId, resourceId, "offline");
    const selectionId = randomUUID();
    const cursor = this.recordSessionEvent(scope, {
      kind: "provider.selected", selectionId,
      previous: configuredSelection(previous), next: configuredSelection(next),
    });
    return cursor ? { scope, selectionId, cursor } : null;
  }

  getRecoveryView(accountRef?: string, turnId?: string): RuntimeRecoveryView {
    const active = this.runtimeStore.getState().session;
    const threadId = active.threadId ?? active.snapshot?.threadId;
    const resourceId = active.resourceId ?? active.snapshot?.resourceId;
    if (!threadId || !resourceId) {
      return { status: "unknown", reason: "Select the original conversation before reviewing recovery evidence.", evidence: [] };
    }
    if (!accountRef || !/^[0-9a-f]{64}$/.test(accountRef)) {
      return { status: "unknown", reason: "The active venue account could not be established without a new connection. No historical tool details are shown.", evidence: [] };
    }
    try {
      return this.persistence.readRecovery({ threadId, resourceId, accountRef }, turnId);
    } catch {
      return { status: "unknown", reason: "The local recovery checkpoint could not be read.", evidence: [] };
    }
  }

  getTranscriptStore(): TranscriptStore {
    return this.transcriptStore;
  }

  getRegisteredTools(): RuntimeToolSpec[] {
    return this.toolRegistry.list();
  }

  getToolDefinitions() {
    return this.toolRegistry.listDefinitions();
  }

  getWorkerRegistry(): WorkerRegistry {
    return this.workerRegistry;
  }

  getScratchpadStore(): ScratchpadStore {
    return this.scratchpadStore;
  }

  getScratchpadEntries(worker?: string) {
    return this.scratchpadStore.listEntries(worker);
  }

  getHandoffArtifacts() {
    return this.scratchpadStore.listHandoffs();
  }

  getReplayFrames(): ReplayFrame[] {
    return this.replayManager.buildFrames(this.transcriptStore.list());
  }

  getProjectedTranscript(): string {
    return this.transcriptProjector.toPlainText(this.transcriptStore.list());
  }

  async evaluateToolAccess(
    toolName: string,
    context: GordonContext,
    args?: unknown,
  ): Promise<GordonRuntimeToolAccessResult> {
    const definition = this.toolRegistry.getDefinition(toolName);
    const policy = await evaluateRuntimeToolPolicy(toolName, context, undefined, definition?.spec);
    if (!policy.allowed) {
      return {
        status: "blocked",
        reason: policy.reason,
      };
    }

    const permission = await this.permissionEngine.evaluate(toolName, context, policy, args);
    if (permission.status === "allowed") {
      return {
        status: "allowed",
        reason: permission.reason,
      };
    }

    return {
      status: permission.status,
      reason: permission.reason,
      requestId: permission.request?.id,
    };
  }

  getPendingApprovals(): RuntimeApprovalRequest[] {
    return this.permissionEngine.listPending();
  }

  getPendingPlanReview(requestId: string) {
    return this.permissionEngine.getPendingPlanReview(this.resolvePendingApprovalId(requestId));
  }

  expireTransientApprovals(reason: string): void {
    this.permissionEngine.resetTransientAuthority(reason);
  }

  listApprovalRules() {
    return this.permissionEngine.listRules();
  }

  denyAllPending(
    options: { scope?: RuntimeApprovalRequest["permissionScope"]; reason?: string } = {},
  ): number {
    return this.permissionEngine.denyAll({
      scope: options.scope,
      actor: "user",
      reason: options.reason,
    });
  }

  getRecentApprovals(limit?: number): RuntimeApprovalRequest[] {
    return this.permissionEngine.listRecent(limit);
  }

  approvePendingRequest(
    requestId: string,
    options?: { actor?: string; persist?: boolean; scope?: "session" | "persistent" },
  ): RuntimeApprovalRequest | null {
    return this.permissionEngine.approve(this.resolvePendingApprovalId(requestId), options);
  }

  denyPendingRequest(
    requestId: string,
    options?: {
      actor?: string;
      persist?: boolean;
      scope?: "session" | "persistent";
      reason?: string;
    },
  ): RuntimeApprovalRequest | null {
    return this.permissionEngine.deny(this.resolvePendingApprovalId(requestId), options);
  }

  getBridgeSessions(): ReturnType<RuntimeStore["getState"]>["bridge"] {
    return this.runtimeStore.getState().bridge;
  }

  beginBridgeIngress(input: {
    source: string;
    commandType: string;
    correlationId?: string;
    requestId?: string;
    detail?: string;
  }) {
    return this.bridge.begin({
      runtimeId: this.runtimeId,
      sessionId: this.sessionId,
      ...input,
    });
  }

  completeBridgeIngress(id: string, detail?: string) {
    return this.bridge.complete(id, detail);
  }

  failBridgeIngress(id: string, detail?: string) {
    return this.bridge.fail(id, detail);
  }

  compactTranscript(maxEntries: number = 120) {
    return this.compactionManager.compactStore(this.transcriptStore, maxEntries);
  }

  async initializeTooling(options: { intervalMs?: number; enableHotReload?: boolean } = {}) {
    return this.pluginManager.initialize(this, options);
  }

  async refreshPlugins() {
    return this.pluginManager.sync(this);
  }

  async reloadPlugins() {
    return this.pluginManager.reload(this);
  }

  searchHistory(query: string, options: { limit?: number } = {}): RuntimeHistoryResult[] {
    return this.historyManager.search(query, {
      ...options,
      runtimeId: this.runtimeId,
    });
  }

  listRecentHistory(limit: number = 12): RuntimeHistorySessionSummary[] {
    return this.historyManager.listRecentSessions(limit);
  }

  syncToolingState(input: {
    lastSyncedAt?: string | null;
    lastReloadAt?: string | null;
    hotReloadEnabled?: boolean;
    routingCount?: number;
    plugins?: RuntimePluginSummary[];
    mcpServers?: RuntimeMcpServerSummary[];
    tools?: RuntimeToolSummary[];
    commands?: string[];
  }): void {
    if (input.tools?.length) {
      this.toolRegistry.registerExternalTools(
        input.tools.map((tool) => ({
          origin: tool.origin,
          spec: {
            ...this.toolRegistry.ensure(tool.id),
            origin: tool.origin,
            pluginId: tool.pluginId,
            serverId: tool.serverId,
            displayName: tool.displayName,
          },
        })),
      );
    }

    const incomingToolSummaries = input.tools ?? this.runtimeStore.getState().tooling.tools;
    const incomingToolMap = new Map(incomingToolSummaries.map((tool) => [tool.id, tool]));
    const definitions = this.toolRegistry.listDefinitions();
    const toolSummaries = definitions.map((definition) => ({
      ...incomingToolMap.get(definition.spec.id),
      id: definition.spec.id,
      origin: definition.origin,
      pluginId: incomingToolMap.get(definition.spec.id)?.pluginId ?? definition.spec.pluginId,
      serverId: incomingToolMap.get(definition.spec.id)?.serverId ?? definition.spec.serverId,
      displayName:
        incomingToolMap.get(definition.spec.id)?.displayName ?? definition.spec.displayName,
    }));
    this.runtimeStore.setToolingState({
      ...input,
      tools: toolSummaries,
      lastSyncedAt: input.lastSyncedAt ?? new Date().toISOString(),
      lastReloadAt: input.lastReloadAt ?? this.runtimeStore.getState().tooling.lastReloadAt,
      hotReloadEnabled:
        input.hotReloadEnabled ?? this.runtimeStore.getState().tooling.hotReloadEnabled,
      routingCount: input.routingCount ?? this.runtimeStore.getState().tooling.routingCount,
      commands: input.commands ?? this.runtimeStore.getState().tooling.commands,
      plugins: input.plugins ?? this.runtimeStore.getState().tooling.plugins,
      mcpServers: input.mcpServers ?? this.runtimeStore.getState().tooling.mcpServers,
    });
  }

  setRemoteState(remote: Partial<RuntimeRemoteState>): void {
    this.runtimeStore.setRemoteState(remote);
  }

  setBackgroundTasks(
    tasks: Array<{
      id: string;
      label: string;
      status: "idle" | "running" | "completed" | "failed";
      updatedAt: string;
    }>,
  ): void {
    this.runtimeStore.setBackgroundTasks(tasks);
  }

  hydrate(options: {
    runtimeState?: ReturnType<RuntimeStore["getState"]>;
    transcript?: ReturnType<TranscriptStore["list"]>;
    scratchpad?: {
      entries?: ReturnType<ScratchpadStore["listEntries"]>;
      handoffs?: ReturnType<ScratchpadStore["listHandoffs"]>;
    };
  }): void {
    if (options.runtimeState) {
      const restored = options.runtimeState.stream;
      if (restored.status === "running" && restored.turnId) {
        const scope = currentSessionScope(restored, restored.recoveryAccountRef);
        if (scope) this.recordSessionEvent(scope, { kind: "turn.interrupted", turnId: restored.turnId });
      }
      if (options.runtimeState.tooling.tools.length > 0) {
        this.toolRegistry.registerExternalTools(
          options.runtimeState.tooling.tools.map((tool) => ({
            origin: tool.origin,
            spec: {
              ...this.toolRegistry.ensure(tool.id),
              origin: tool.origin,
              pluginId: tool.pluginId,
              serverId: tool.serverId,
              displayName: tool.displayName,
            },
          })),
        );
      }
      const { approvals } = options.runtimeState;
      const decidedAt = new Date().toISOString();
      const pendingIds = new Set(approvals.pending.map((entry) => entry.id));
      this.runtimeStore.replace({
        ...options.runtimeState,
        ...(options.runtimeState.stream.status === "running" && {
          stream: {
            ...options.runtimeState.stream,
            status: "failed" as const,
            lastEventType: "interrupted",
            lastError: "Runtime exited before a terminal result",
            completedAt: decidedAt,
          },
        }),
        approvals: {
          pending: [],
          rules: [],
          recent: [
            ...approvals.pending.map((entry) => ({
              ...entry,
              status: "expired" as const,
              decidedAt,
              reason: "Runtime restarted. Request a fresh approval before continuing.",
            })),
            ...approvals.recent.filter((entry) => !pendingIds.has(entry.id)),
          ].slice(0, 50),
          lastUpdatedAt: pendingIds.size ? decidedAt : approvals.lastUpdatedAt,
        },
      });
    }
    if (options.transcript) {
      this.transcriptStore.replace(options.transcript);
    }
    if (options.scratchpad) {
      this.scratchpadStore.replaceState(options.scratchpad);
    }
  }

  persistNow(): void {
    this.persistence.save(this.runtimeId, {
      runtimeState: this.getState(),
      transcript: this.getTranscript(),
      scratchpad: {
        entries: this.getScratchpadEntries(),
        handoffs: this.getHandoffArtifacts(),
      },
    });
  }

  async initializeSession(
    options: { autoResume?: boolean; forceNewThread?: boolean } = {},
  ): Promise<SessionInfo> {
    const checkpoint = await this.sessionController.captureState();
    let session: SessionInfo;
    let snapshot: RuntimeSessionSnapshot;
    try {
      session = await this.sessionController.initializeSession(options);
      await this.runSessionStartHook(session);
      snapshot = await this.sessionController.getCurrentSession();
    } catch (error) {
      await this.sessionController.restoreState(checkpoint);
      throw error;
    }
    this.permissionEngine.resetTransientAuthority("A session was initialized. Request fresh approval.");
    this.runtimeStore.setSession(
      {
        runtimeId: this.runtimeId,
        sessionId: this.sessionId,
        resourceId: session.resourceId,
        threadId: session.threadId,
      },
      snapshot,
    );
    return session;
  }

  async resumeSession(): Promise<SessionInfo | null> {
    const checkpoint = await this.sessionController.captureState();
    let session: SessionInfo | null;
    let snapshot: RuntimeSessionSnapshot;
    try {
      session = await this.sessionController.resumeSession();
      if (session) await this.runSessionStartHook(session);
      snapshot = await this.sessionController.getCurrentSession();
    } catch (error) {
      await this.sessionController.restoreState(checkpoint);
      throw error;
    }
    this.permissionEngine.resetTransientAuthority("A session was resumed. Request fresh approval.");
    this.runtimeStore.setSession(
      {
        runtimeId: this.runtimeId,
        sessionId: this.sessionId,
        resourceId: session?.resourceId ?? snapshot.resourceId,
        threadId: session?.threadId ?? snapshot.threadId ?? undefined,
      },
      snapshot,
    );
    return session;
  }

  async startNewSession(): Promise<SessionInfo> {
    const checkpoint = await this.sessionController.captureState();
    let session: SessionInfo;
    let snapshot: RuntimeSessionSnapshot;
    try {
      session = await this.sessionController.startNewSession();
      await this.runSessionStartHook(session);
      snapshot = await this.sessionController.getCurrentSession();
    } catch (error) {
      await this.sessionController.restoreState(checkpoint);
      throw error;
    }
    this.permissionEngine.resetTransientAuthority("A new session was started. Request fresh approval.");
    this.runtimeStore.setSession(
      {
        runtimeId: this.runtimeId,
        sessionId: this.sessionId,
        resourceId: session.resourceId,
        threadId: session.threadId,
      },
      snapshot,
    );
    return session;
  }

  emitLifecycleEnd(
    reason: "user_quit" | "timeout" | "error" | "graceful" | "external_signal" = "graceful",
  ): void {
    const state = this.runtimeStore.getState();
    const sessionId = state.session.sessionId ?? this.sessionId ?? this.runtimeId;
    const transcript = this.transcriptStore.list();
    emitHook("Stop", {
      reason: reason === "timeout" ? "timeout" : reason === "error" ? "error" : "graceful",
      sessionId,
    });
    emitHook("SessionEnd", {
      sessionId,
      threadId: state.session.threadId ?? state.session.snapshot?.threadId ?? undefined,
      reason,
      endedAt: new Date().toISOString(),
      turnCount: transcript.filter((entry) => entry.role === "user").length,
      toolCallCount: transcript.filter((entry) => entry.role === "tool").length,
    });
    this.resetAceRevisionAliases(state, sessionId);
  }

  /** Awaitable teardown path for process owners that must flush external hooks. */
  async emitLifecycleEndAsync(
    reason: "user_quit" | "timeout" | "error" | "graceful" | "external_signal" = "graceful",
  ): Promise<void> {
    const state = this.runtimeStore.getState();
    const sessionId = state.session.sessionId ?? this.sessionId ?? this.runtimeId;
    const transcript = this.transcriptStore.list();
    const failures: Error[] = [];
    const stop = await runHooks("Stop", {
      reason: reason === "timeout" ? "timeout" : reason === "error" ? "error" : "graceful",
      sessionId,
    });
    if (stop.action === "block") {
      failures.push(new Error(stop.reason ?? `Stop hook blocked teardown for ${sessionId}`));
    }
    const sessionEnd = await runHooks("SessionEnd", {
      sessionId,
      threadId: state.session.threadId ?? state.session.snapshot?.threadId ?? undefined,
      reason,
      endedAt: new Date().toISOString(),
      turnCount: transcript.filter((entry) => entry.role === "user").length,
      toolCallCount: transcript.filter((entry) => entry.role === "tool").length,
    });
    this.resetAceRevisionAliases(state, sessionId);
    if (sessionEnd.action === "block") {
      failures.push(new Error(sessionEnd.reason ?? `SessionEnd hook failed for ${sessionId}`));
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Runtime lifecycle teardown hooks failed for ${sessionId}`,
      );
    }
  }

  private resetAceRevisionAliases(
    state: ReturnType<RuntimeStore["getState"]>,
    sessionId: string,
  ): void {
    resetActiveACELessonRevision([
      sessionId,
      state.session.threadId,
      state.session.snapshot?.threadId,
      state.session.resourceId,
      state.session.snapshot?.resourceId,
    ]);
  }

  async getCurrentSession(): Promise<RuntimeSessionSnapshot> {
    const snapshot = await this.sessionController.getCurrentSession();
    this.runtimeStore.setSession(
      {
        runtimeId: this.runtimeId,
        sessionId: this.sessionId,
        resourceId: snapshot.resourceId,
        threadId: snapshot.threadId ?? undefined,
      },
      snapshot,
    );
    return snapshot;
  }

  async *streamMessage(
    userMessage: string,
    options: RuntimeQueryExecutionOptions = {},
  ): AsyncGenerator<StreamEvent, void> {
    const session = await this.resolveActiveSession(options);
    yield* this.queryRuntime.streamMessage(userMessage, session, options);
  }

  async processMessage(
    userMessage: string,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<QueryRuntime["processMessage"]>>> {
    const session = await this.resolveActiveSession(options);
    return this.queryRuntime.processMessage(userMessage, session, options);
  }

  async processStructuredMessage<T extends Record<string, unknown>>(
    userMessage: string,
    schema: z.ZodSchema<T>,
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<{
    data: T;
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    };
  }> {
    const session = await this.resolveActiveSession(options);
    return this.queryRuntime.processStructuredMessage(userMessage, schema, session, options);
  }

  async quickScan(
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<QueryRuntime["quickScan"]>>> {
    const session = await this.resolveActiveSession(options);
    return this.queryRuntime.quickScan(session, options);
  }

  async quickCheckPositions(
    options: RuntimeQueryExecutionOptions = {},
  ): Promise<Awaited<ReturnType<QueryRuntime["quickCheckPositions"]>>> {
    const session = await this.resolveActiveSession(options);
    return this.queryRuntime.quickCheckPositions(session, options);
  }

  private async resolveActiveSession(
    options: RuntimeQueryExecutionOptions,
  ): Promise<RuntimeSessionContext> {
    const snapshot = await this.sessionController.getCurrentSession();
    if (!snapshot.threadId && !options.threadId) {
      const initialized = await this.initializeSession({ autoResume: true });
      return createRuntimeSessionContext({
        runtimeId: this.runtimeId,
        sessionId: options.sessionId ?? this.sessionId,
        snapshot: await this.sessionController.getCurrentSession(),
        threadId: options.threadId ?? initialized.threadId,
        resourceId: options.resourceId ?? initialized.resourceId,
      });
    }

    const context = createRuntimeSessionContext({
      runtimeId: this.runtimeId,
      sessionId: options.sessionId ?? this.sessionId,
      snapshot,
      threadId: options.threadId,
      resourceId: options.resourceId,
    });
    this.runtimeStore.setSession(context, snapshot);
    return context;
  }

  private async runSessionStartHook(session: SessionInfo): Promise<void> {
    const result = await runHooks("SessionStart", {
      sessionId: this.sessionId ?? session.threadId,
      userId: session.resourceId,
      threadId: session.threadId,
      configSnapshot: {
        runtimeId: this.runtimeId,
        resumed: !session.isNewSession,
      },
    });
    if (result.action === "block") {
      throw new Error(result.reason ?? "Session start blocked by lifecycle hook.");
    }
  }

  private createRuntimeAccess(session: RuntimeSessionContext): GordonRuntimeAccess {
    return {
      runtimeId: session.runtimeId,
      sessionId: session.sessionId,
      resourceId: session.resourceId,
      threadId: session.threadId,
      getApprovalAuthority: (context) => {
        const active = this.runtimeStore.getState().session;
        if (active.threadId !== session.threadId || active.resourceId !== session.resourceId ||
            active.sessionId !== session.sessionId) return null;
        return this.permissionEngine.captureAuthority(context);
      },
      consumePlanApproval: (context, intent) => this.permissionEngine.consumePlanApproval(context, intent),
      evaluateToolAccess: (toolName, context, args) =>
        this.evaluateToolAccess(toolName, context, args),
      refreshPlugins: async () => {
        await this.refreshPlugins();
      },
      reloadPlugins: async () => {
        await this.reloadPlugins();
      },
      listRuntimeCommands: () => [...this.runtimeStore.getState().tooling.commands],
      listRegisteredTools: () => this.toolRegistry.list().map((tool) => tool.id),
      searchHistory: (query, options) =>
        this.searchHistory(query, options).map((entry) => ({
          timestamp: entry.timestamp,
          source: entry.source,
          content: entry.content,
        })),
    };
  }

  private resolvePendingApprovalId(requestId: string): string {
    const normalized = requestId.trim();
    if (!normalized) {
      return requestId;
    }

    const exact = this.permissionEngine.listPending().find((entry) => entry.id === normalized);
    if (exact) {
      return exact.id;
    }

    const partial = this.permissionEngine.listPending().filter((entry) => {
      if (entry.id.startsWith(normalized)) {
        return true;
      }

      const stripped = entry.id.replace(/^approval[-_:]*/i, "");
      return stripped === normalized || stripped.startsWith(normalized);
    });
    return partial.length === 1 ? partial[0]!.id : requestId;
  }
}
