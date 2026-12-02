export interface RuntimeStreamState {
  status: "idle" | "running" | "completed" | "failed";
  turnId?: string;
  threadId?: string;
  resourceId?: string;
  /** One-way identity fingerprint, not a credential and not trading authority. */
  recoveryAccountRef?: string;
  activeAgent?: string;
  lastEventType?: string;
  startedAt?: string;
  completedAt?: string;
  lastError?: string;
}
