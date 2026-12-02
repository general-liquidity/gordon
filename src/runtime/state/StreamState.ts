export interface RuntimeStreamState {
  status: "idle" | "running" | "completed" | "failed";
  turnId?: string;
  threadId?: string;
  resourceId?: string;
  activeAgent?: string;
  lastEventType?: string;
  startedAt?: string;
  completedAt?: string;
  lastError?: string;
}
