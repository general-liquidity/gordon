import { Database } from "bun:sqlite";
import { join } from "node:path";
import { GORDON_DIR } from "../../storage/paths.ts";

type StoreObservation<T> =
  | { status: "observed"; row: T }
  | { status: "unavailable"; reason: "store_unavailable" | "not_recorded" };

// Separate from getDatabase(), which ensures the home, migrates schema and can
// create the database. Neither workflow check nor schedule inspection needs it.
function observe<T>(read: (db: Database) => T | null): StoreObservation<T> {
  try {
    using db = new Database(join(GORDON_DIR, "gordon.db"), { readonly: true });
    const row = read(db);
    return row === null ? { status: "unavailable", reason: "not_recorded" } : { status: "observed", row };
  } catch {
    return { status: "unavailable", reason: "store_unavailable" };
  }
}

interface ReceiptRow {
  snapshot_id: string;
  start_time: number;
  end_time: number;
  candle_count: number;
  metadata_json: string | null;
  created_at: string;
}

/** Never projects candles_json, including for a snapshot earmarked for a holdout. */
export function observeDatasetReceipt(snapshotId: string): StoreObservation<ReceiptRow> {
  return observe((db) => {
    using statement = db.prepare<ReceiptRow, [string]>(`
      SELECT snapshot_id, start_time, end_time, candle_count, created_at,
             CASE WHEN length(CAST(metadata_json AS BLOB)) <= 65536 THEN metadata_json END AS metadata_json
      FROM systematic_dataset_snapshots WHERE snapshot_id = ?
    `);
    return statement.get(snapshotId);
  });
}

interface SchedulerRow {
  taskId: string;
  commandType: string;
  cronExpr: string;
  enabled: number;
  nextRunAt: string | null;
  lastRunAt: string | null;
  updatedAt: string;
  correlationId: string | null;
  dispatchCommandType: string | null;
  admission: "accepted" | "rejected" | null;
  rejectionCode: string | null;
  queueId: number | null;
  queueStatus: string | null;
  finishedAt: string | null;
}

/** Reads the latest gateway scheduler record without opening command payloads. */
export function observeScheduledTask(taskId: string): StoreObservation<SchedulerRow> {
  return observe((db) => {
    using table = db.prepare(`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'gateway_scheduler_dispatch_refs'
    `);
    if (!table.get()) {
      // Old stores still expose real timestamps. Do not initialize a missing
      // table from an operator command or infer a link from command names.
      using legacy = db.prepare<SchedulerRow, [string]>(`
        SELECT taskId, commandType, cronExpr, enabled, nextRunAt, lastRunAt, updatedAt,
               NULL AS correlationId, NULL AS dispatchCommandType, NULL AS admission,
               NULL AS rejectionCode, NULL AS queueId, NULL AS queueStatus, NULL AS finishedAt
        FROM gateway_scheduler_tasks WHERE taskId = ?
      `);
      return legacy.get(taskId);
    }
    using statement = db.prepare<SchedulerRow, [string]>(`
      SELECT task.taskId, task.commandType, task.cronExpr, task.enabled, task.nextRunAt,
             task.lastRunAt, task.updatedAt, ref.correlationId, ref.commandType AS dispatchCommandType,
             ref.admission, ref.rejectionCode, ref.queueId, queue.status AS queueStatus, queue.finishedAt
      FROM gateway_scheduler_tasks AS task
      LEFT JOIN gateway_scheduler_dispatch_refs AS ref
        ON ref.taskId = task.taskId AND ref.taskCreatedAt = task.createdAt
          AND ref.dispatchedAt = task.lastRunAt
      LEFT JOIN gateway_command_queue AS queue
        ON queue.id = ref.queueId AND queue.correlationId = ref.correlationId
          AND queue.sessionId = ref.sessionId AND queue.commandType = ref.commandType
      WHERE task.taskId = ?
    `);
    return statement.get(taskId);
  });
}
