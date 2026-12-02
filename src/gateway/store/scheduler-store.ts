import { executeWithLogging, getDatabase } from "../../infra/storage/database.ts";
import type { GatewayCommandType } from "../protocol/commands.ts";

export interface SchedulerTaskRecord {
  taskId: string;
  cronExpr: string;
  commandType: GatewayCommandType;
  payload: Record<string, unknown>;
  enabled: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type SchedulerDispatchReference = {
  correlationId: string;
  sessionId: string;
} & (
  | { admission: "accepted"; queueId?: number }
  | { admission: "rejected"; rejectionCode?: string }
);

interface RawTaskRow {
  taskId: string;
  cronExpr: string;
  commandType: GatewayCommandType;
  payloadJson: string;
  enabled: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function rowToTask(row: RawTaskRow): SchedulerTaskRecord {
  return {
    taskId: row.taskId,
    cronExpr: row.cronExpr,
    commandType: row.commandType,
    payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
    enabled: row.enabled === 1,
    nextRunAt: row.nextRunAt ?? undefined,
    lastRunAt: row.lastRunAt ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function upsertSchedulerTask(input: {
  taskId: string;
  cronExpr: string;
  commandType: GatewayCommandType;
  payload?: Record<string, unknown>;
  enabled?: boolean;
  nextRunAt?: string;
}): SchedulerTaskRecord {
  const db = getDatabase();
  const now = new Date().toISOString();

  executeWithLogging(
    () =>
      db
        .query(
          `INSERT INTO gateway_scheduler_tasks
            (taskId, cronExpr, commandType, payloadJson, enabled, nextRunAt, lastRunAt, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT(taskId) DO UPDATE SET
             cronExpr=excluded.cronExpr,
             commandType=excluded.commandType,
             payloadJson=excluded.payloadJson,
             enabled=excluded.enabled,
             nextRunAt=excluded.nextRunAt,
             updatedAt=excluded.updatedAt`,
        )
        .run(
          input.taskId,
          input.cronExpr,
          input.commandType,
          JSON.stringify(input.payload ?? {}),
          input.enabled === false ? 0 : 1,
          input.nextRunAt ?? null,
          now,
          now,
        ),
    "UPSERT gateway_scheduler_tasks",
  );

  return getSchedulerTask(input.taskId)!;
}

export function getSchedulerTask(taskId: string): SchedulerTaskRecord | null {
  const db = getDatabase();
  const row = executeWithLogging(
    () =>
      db
        .query("SELECT * FROM gateway_scheduler_tasks WHERE taskId = ?")
        .get(taskId) as RawTaskRow | null,
    "SELECT gateway_scheduler_tasks one",
  );
  return row ? rowToTask(row) : null;
}

export function listSchedulerTasks(): SchedulerTaskRecord[] {
  const db = getDatabase();
  const rows = executeWithLogging(
    () =>
      db.query("SELECT * FROM gateway_scheduler_tasks ORDER BY taskId ASC").all() as RawTaskRow[],
    "SELECT gateway_scheduler_tasks all",
  );
  return rows.map(rowToTask);
}

export function deleteSchedulerTask(taskId: string): boolean {
  const db = getDatabase();
  const result = executeWithLogging(
    () => db.query("DELETE FROM gateway_scheduler_tasks WHERE taskId = ?").run(taskId),
    "DELETE gateway_scheduler_tasks",
  );
  return Number(result.changes ?? 0) > 0;
}

export function updateSchedulerTaskRunState(
  taskId: string,
  input: {
    nextRunAt?: string;
    lastRunAt?: string;
  },
): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  executeWithLogging(
    () =>
      db
        .query(
          `UPDATE gateway_scheduler_tasks
           SET nextRunAt = ?, lastRunAt = ?, updatedAt = ?
           WHERE taskId = ?`,
        )
        .run(input.nextRunAt ?? null, input.lastRunAt ?? null, now, taskId),
    "UPDATE gateway_scheduler_tasks run-state",
  );
}

/**
 * Retain only the latest dispatch reference for each task. This is diagnostic
 * metadata, not a second result store or a scheduler transition.
 */
export function recordSchedulerDispatchReference(
  task: Pick<SchedulerTaskRecord, "taskId" | "createdAt" | "commandType">,
  dispatchedAt: string,
  receipt: SchedulerDispatchReference,
): void {
  const db = getDatabase();
  executeWithLogging(
    () => db.run(`
      CREATE TABLE IF NOT EXISTS gateway_scheduler_dispatch_refs (
        taskId TEXT PRIMARY KEY,
        taskCreatedAt TEXT NOT NULL,
        dispatchedAt TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        commandType TEXT NOT NULL,
        correlationId TEXT NOT NULL,
        queueId INTEGER,
        admission TEXT NOT NULL CHECK(admission IN ('accepted', 'rejected')),
        rejectionCode TEXT
      )
    `),
    "CREATE TABLE gateway_scheduler_dispatch_refs",
  );
  // Only install the reference for the run state just written. A delete,
  // recreation or later tick must not inherit another task's dispatch.
  using statement = db.prepare(`
    INSERT INTO gateway_scheduler_dispatch_refs
      (taskId, taskCreatedAt, dispatchedAt, sessionId, commandType,
       correlationId, queueId, admission, rejectionCode)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM gateway_scheduler_tasks
      WHERE taskId = ? AND createdAt = ? AND lastRunAt = ?
    )
    ON CONFLICT(taskId) DO UPDATE SET
      taskCreatedAt = excluded.taskCreatedAt,
      dispatchedAt = excluded.dispatchedAt,
      sessionId = excluded.sessionId,
      commandType = excluded.commandType,
      correlationId = excluded.correlationId,
      queueId = excluded.queueId,
      admission = excluded.admission,
      rejectionCode = excluded.rejectionCode
  `);
  executeWithLogging(
    () => statement.run(
      task.taskId, task.createdAt, dispatchedAt, receipt.sessionId, task.commandType, receipt.correlationId,
      receipt.admission === "accepted" ? receipt.queueId ?? null : null, receipt.admission,
      receipt.admission === "rejected" ? receipt.rejectionCode ?? null : null,
      task.taskId, task.createdAt, dispatchedAt,
    ),
    "UPSERT gateway_scheduler_dispatch_refs latest",
  );
}
