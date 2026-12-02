import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createModuleLogger } from "../logger/index.ts";
import { getGordonDir } from "./paths.ts";

const logger = createModuleLogger("database");
let databasePathOverride: string | null = null;
export const DB_PATH = join(getGordonDir(), "gordon.db");

export function getDatabasePath(): string {
  return databasePathOverride ?? join(getGordonDir(), "gordon.db");
}

export function setDatabasePathForTesting(databasePath: string | null): void {
  closeDatabase();
  databasePathOverride = databasePath;
}

let dbInstance: Database | null = null;
let databaseGeneration = 0;

/**
 * Monotonic identity for the currently opened SQLite handle. Consumers that
 * cache per-database schema state can key it without retaining a closed native
 * Database object (which keeps the file locked on Windows).
 */
export function getDatabaseGeneration(): number {
  return databaseGeneration;
}

// Query logging configuration
const SLOW_QUERY_THRESHOLD_MS = 100;

// Query statistics tracking
interface QueryStats {
  totalQueries: number;
  totalTimeMs: number;
  slowQueries: number;
  queryCounts: Record<string, number>;
  queryTimes: Record<string, number>;
}

const queryStats: QueryStats = {
  totalQueries: 0,
  totalTimeMs: 0,
  slowQueries: 0,
  queryCounts: {},
  queryTimes: {},
};

// Transaction state tracking
let transactionDepth = 0;
let savepointCounter = 0;

/**
 * Ensures the ~/.gordon directory exists (sync version)
 */
function ensureGordonDirSync(): void {
  mkdirSync(dirname(getDatabasePath()), { recursive: true });
}

/**
 * Creates and initializes the SQLite database with all required tables
 */
export function initDatabase(): Database {
  if (dbInstance) {
    return dbInstance;
  }

  ensureGordonDirSync();

  const db = new Database(getDatabasePath());
  databaseGeneration += 1;

  // Enable WAL mode for better concurrent access
  db.run("PRAGMA journal_mode = WAL");

  // Create plans table
  db.run(`
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL,
      symbol TEXT NOT NULL,
      direction TEXT NOT NULL,
      strategy TEXT NOT NULL,
      allocation TEXT NOT NULL,
      entry TEXT NOT NULL,
      dca TEXT,
      grid TEXT,
      stopLoss TEXT NOT NULL,
      takeProfit TEXT NOT NULL,
      reasoning TEXT NOT NULL,
      status TEXT NOT NULL
    )
  `);

  // Migration: Add grid column if it doesn't exist (for existing databases)
  try {
    db.run(`ALTER TABLE plans ADD COLUMN grid TEXT`);
  } catch {
    // Column already exists, ignore error
  }

  // Migration: Add expiresAt column if it doesn't exist (for plan expiration)
  try {
    db.run(`ALTER TABLE plans ADD COLUMN expiresAt TEXT`);
  } catch {
    // Column already exists, ignore error
  }

  // Migration: approve→execute content binding hash (verdict-audit FSM gate)
  try {
    db.run(`ALTER TABLE plans ADD COLUMN approvedContentHash TEXT`);
  } catch {
    // Column already exists, ignore error
  }

  if (!db.query("PRAGMA table_info(plans)").all().some((column) =>
    (column as { name?: string }).name === "routingPolicy")) {
    db.run("ALTER TABLE plans ADD COLUMN routingPolicy TEXT");
  }

  if (!db.query("PRAGMA table_info(plans)").all().some((column) =>
    (column as { name?: string }).name === "authorizationRevision")) {
    db.run("ALTER TABLE plans ADD COLUMN authorizationRevision INTEGER NOT NULL DEFAULT 0");
  }
  db.run(`
    CREATE TRIGGER IF NOT EXISTS bump_plan_authorization_revision
    AFTER UPDATE OF symbol, direction, strategy, allocation, entry, dca, grid,
      stopLoss, takeProfit, expiresAt, routingPolicy ON plans
    WHEN OLD.symbol IS NOT NEW.symbol OR OLD.direction IS NOT NEW.direction
      OR OLD.strategy IS NOT NEW.strategy OR OLD.allocation IS NOT NEW.allocation
      OR OLD.entry IS NOT NEW.entry OR OLD.dca IS NOT NEW.dca OR OLD.grid IS NOT NEW.grid
      OR OLD.stopLoss IS NOT NEW.stopLoss OR OLD.takeProfit IS NOT NEW.takeProfit
      OR OLD.expiresAt IS NOT NEW.expiresAt OR OLD.routingPolicy IS NOT NEW.routingPolicy
    BEGIN
      UPDATE plans SET authorizationRevision = OLD.authorizationRevision + 1 WHERE id = NEW.id;
    END
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS plan_authorizations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      planId TEXT NOT NULL REFERENCES plans(id),
      receipt TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS plan_authorizations_latest ON plan_authorizations(planId, sequence DESC)");

  // Create trades table
  db.run(`
    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY,
      planId TEXT NOT NULL,
      openedAt TEXT NOT NULL,
      closedAt TEXT,
      symbol TEXT NOT NULL,
      entries TEXT NOT NULL,
      exits TEXT NOT NULL,
      averageEntry REAL NOT NULL,
      realizedPnl REAL NOT NULL,
      realizedPnlPercent REAL NOT NULL,
      status TEXT NOT NULL,
      FOREIGN KEY (planId) REFERENCES plans(id)
    )
  `);

  // Create events table
  db.run(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      timestamp TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      planId TEXT,
      tradeId TEXT,
      FOREIGN KEY (planId) REFERENCES plans(id),
      FOREIGN KEY (tradeId) REFERENCES trades(id)
    )
  `);

  // Create indexes for common queries
  db.run("CREATE INDEX IF NOT EXISTS idx_plans_status ON plans(status)");
  db.run("CREATE INDEX IF NOT EXISTS idx_trades_status ON trades(status)");
  db.run("CREATE INDEX IF NOT EXISTS idx_trades_planId ON trades(planId)");
  db.run("CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)");
  db.run("CREATE INDEX IF NOT EXISTS idx_events_planId ON events(planId)");
  db.run("CREATE INDEX IF NOT EXISTS idx_events_tradeId ON events(tradeId)");
  db.run("CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp)");

  // Create positions table (position state machine lifecycle)
  db.run(`
    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      exchangeId TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('long', 'short')),
      state TEXT NOT NULL,
      stateHistory TEXT NOT NULL DEFAULT '[]',
      setupSignal TEXT,
      analysis TEXT,
      plan TEXT,
      riskDecision TEXT,
      entryOrder TEXT,
      entryPrice REAL,
      quantity REAL,
      stopLoss REAL,
      takeProfit REAL,
      trailingStop TEXT,
      currentPrice REAL,
      unrealizedPnL REAL,
      highWaterMark REAL,
      exitOrder TEXT,
      exitPrice REAL,
      realizedPnL REAL,
      review TEXT,
      strategyId TEXT,
      playbookId TEXT,
      tags TEXT,
      cancelReason TEXT,
      rejectReason TEXT,
      closeReason TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      closedAt TEXT
    )
  `);

  db.run("CREATE INDEX IF NOT EXISTS idx_positions_state ON positions(state)");
  db.run("CREATE INDEX IF NOT EXISTS idx_positions_symbol ON positions(symbol)");
  db.run("CREATE INDEX IF NOT EXISTS idx_positions_exchangeId ON positions(exchangeId)");
  db.run("CREATE INDEX IF NOT EXISTS idx_positions_createdAt ON positions(createdAt)");
  db.run("CREATE INDEX IF NOT EXISTS idx_positions_closedAt ON positions(closedAt)");
  db.run("CREATE INDEX IF NOT EXISTS idx_positions_strategyId ON positions(strategyId)");

  // Create data source cache table for historical OHLC data
  db.run(`
    CREATE TABLE IF NOT EXISTS data_source_cache (
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      source_id TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (symbol, timeframe, timestamp)
    )
  `);

  // Create index for efficient coverage queries on data source cache
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_data_cache_coverage
    ON data_source_cache(symbol, timeframe, timestamp)
  `);

  // Gateway idempotency store
  db.run(`
    CREATE TABLE IF NOT EXISTS gateway_idempotency (
      idempotencyKey TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      commandType TEXT NOT NULL,
      requestHash TEXT NOT NULL,
      status TEXT NOT NULL,
      responseJson TEXT,
      createdAt TEXT NOT NULL,
      expiresAt TEXT
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_idempotency_session ON gateway_idempotency(sessionId)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_idempotency_created ON gateway_idempotency(createdAt)",
  );

  // Replay protection nonces
  db.run(`
    CREATE TABLE IF NOT EXISTS gateway_nonce_cache (
      nonce TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      expiresAt TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_gateway_nonce_expires ON gateway_nonce_cache(expiresAt)");

  // Gateway command queue store (durable backpressure + retries)
  db.run(`
    CREATE TABLE IF NOT EXISTS gateway_command_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL,
      correlationId TEXT NOT NULL,
      idempotencyKey TEXT,
      commandType TEXT NOT NULL,
      payloadJson TEXT NOT NULL,
      status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      attempts INTEGER NOT NULL DEFAULT 0,
      maxAttempts INTEGER NOT NULL DEFAULT 3,
      availableAt TEXT NOT NULL,
      startedAt TEXT,
      finishedAt TEXT,
      lastError TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_queue_session_status ON gateway_command_queue(sessionId, status)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_queue_available ON gateway_command_queue(availableAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_queue_correlation ON gateway_command_queue(correlationId)",
  );

  // Immutable gateway audit/event log
  db.run(`
    CREATE TABLE IF NOT EXISTS gateway_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      eventType TEXT NOT NULL,
      actor TEXT NOT NULL,
      correlationId TEXT,
      payloadJson TEXT NOT NULL,
      prevHash TEXT,
      entryHash TEXT NOT NULL,
      signature TEXT
    )
  `);
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_gateway_audit_entry_hash ON gateway_audit_log(entryHash)",
  );
  db.run("CREATE INDEX IF NOT EXISTS idx_gateway_audit_timestamp ON gateway_audit_log(timestamp)");
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_audit_correlation ON gateway_audit_log(correlationId)",
  );

  // Local cron scheduler tasks
  db.run(`
    CREATE TABLE IF NOT EXISTS gateway_scheduler_tasks (
      taskId TEXT PRIMARY KEY,
      cronExpr TEXT NOT NULL,
      commandType TEXT NOT NULL,
      payloadJson TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      nextRunAt TEXT,
      lastRunAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_scheduler_next_run ON gateway_scheduler_tasks(nextRunAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_gateway_scheduler_enabled ON gateway_scheduler_tasks(enabled)",
  );

  // Typed action log for chat, tools, daemon, scheduler, thread branching, and bookmarks
  db.run(`
    CREATE TABLE IF NOT EXISTS action_log_entries (
      id TEXT PRIMARY KEY,
      threadId TEXT,
      resourceId TEXT,
      sessionId TEXT,
      correlationId TEXT,
      runId TEXT,
      parentEntryId TEXT,
      entryType TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      payloadJson TEXT NOT NULL DEFAULT '{}',
      label TEXT,
      bookmarked INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    )
  `);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_action_log_thread_created ON action_log_entries(threadId, createdAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_action_log_session_created ON action_log_entries(sessionId, createdAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_action_log_type_created ON action_log_entries(entryType, createdAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_action_log_bookmarked_created ON action_log_entries(bookmarked, createdAt)",
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_action_log_correlation ON action_log_entries(correlationId)",
  );

  // Persistent cumulative token/cost ledger by thread/session
  db.run(`
    CREATE TABLE IF NOT EXISTS session_cost_ledger (
      threadId TEXT PRIMARY KEY,
      sessionId TEXT,
      resourceId TEXT,
      provider TEXT,
      model TEXT,
      requestCount INTEGER NOT NULL DEFAULT 0,
      promptTokens INTEGER NOT NULL DEFAULT 0,
      completionTokens INTEGER NOT NULL DEFAULT 0,
      totalTokens INTEGER NOT NULL DEFAULT 0,
      updatedAt TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_session_cost_updated ON session_cost_ledger(updatedAt)");
  db.run("CREATE INDEX IF NOT EXISTS idx_session_cost_provider ON session_cost_ledger(provider)");

  // ACE reflector/curator compact memory snapshots
  db.run(`
    CREATE TABLE IF NOT EXISTS ace_memory (
      threadId TEXT PRIMARY KEY,
      bulletJson TEXT NOT NULL DEFAULT '[]',
      renderedBlock TEXT NOT NULL DEFAULT '',
      updatedAt TEXT NOT NULL
    )
  `);
  db.run("CREATE INDEX IF NOT EXISTS idx_ace_memory_updated ON ace_memory(updatedAt)");

  dbInstance = db;
  return db;
}

/**
 * Gets the database instance, initializing if necessary
 */
export function getDatabase(): Database {
  return initDatabase();
}

/**
 * Closes the database connection
 */
export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

// ============================================================================
// Query Logging and Statistics
// ============================================================================

/**
 * Extract query type from SQL for categorization
 */
function extractQueryType(sql: string): string {
  const trimmed = sql.trim().toUpperCase();
  const firstWord = trimmed.split(/\s+/)[0];
  return firstWord || "UNKNOWN";
}

/**
 * Log a query with execution time
 */
function logQuery(sql: string, durationMs: number): void {
  const queryType = extractQueryType(sql);

  // Update statistics
  queryStats.totalQueries++;
  queryStats.totalTimeMs += durationMs;
  queryStats.queryCounts[queryType] = (queryStats.queryCounts[queryType] || 0) + 1;
  queryStats.queryTimes[queryType] = (queryStats.queryTimes[queryType] || 0) + durationMs;

  // Check for slow query
  if (durationMs > SLOW_QUERY_THRESHOLD_MS) {
    queryStats.slowQueries++;
    logger.warn("Slow query detected", {
      durationMs: durationMs.toFixed(2),
      queryType,
      sql: sql.substring(0, 200), // Truncate long queries
    });
  } else {
    logger.debug("Query executed", {
      durationMs: durationMs.toFixed(2),
      queryType,
    });
  }
}

/**
 * Get current query statistics
 */
export function getQueryStats(): Readonly<QueryStats> {
  return { ...queryStats };
}

/**
 * Reset query statistics
 */
export function resetQueryStats(): void {
  queryStats.totalQueries = 0;
  queryStats.totalTimeMs = 0;
  queryStats.slowQueries = 0;
  queryStats.queryCounts = {};
  queryStats.queryTimes = {};
}

/**
 * Get average query time in milliseconds
 */
export function getAverageQueryTime(): number {
  if (queryStats.totalQueries === 0) return 0;
  return queryStats.totalTimeMs / queryStats.totalQueries;
}

/**
 * Execute a query with timing and logging
 */
export function executeWithLogging<T>(fn: () => T, sql: string): T {
  const startTime = performance.now();
  try {
    return fn();
  } finally {
    const endTime = performance.now();
    logQuery(sql, endTime - startTime);
  }
}

// ============================================================================
// Transaction Support
// ============================================================================

/**
 * Transaction options
 */
export interface TransactionOptions {
  /** Transaction mode: DEFERRED (default), IMMEDIATE, or EXCLUSIVE */
  mode?: "DEFERRED" | "IMMEDIATE" | "EXCLUSIVE";
}

/**
 * Execute a function within a database transaction.
 * Supports nested transactions via savepoints.
 * Automatically rolls back on error and commits on success.
 *
 * @param fn - Function to execute within the transaction
 * @param options - Transaction options
 * @returns The result of the function
 *
 * @example
 * ```ts
 * const result = await withTransaction(async () => {
 *   const plan = createPlan({ ... });
 *   const trade = createTrade({ planId: plan.id, ... });
 *   return { plan, trade };
 * });
 * ```
 */
export function withTransaction<T>(fn: () => T, options: TransactionOptions = {}): T {
  const db = getDatabase();
  const { mode = "DEFERRED" } = options;
  const isNested = transactionDepth > 0;

  let savepointName: string | null = null;

  try {
    if (isNested) {
      // Nested transaction: use savepoint
      savepointName = `sp_${++savepointCounter}`;
      executeWithLogging(() => db.run(`SAVEPOINT ${savepointName}`), `SAVEPOINT ${savepointName}`);
      logger.debug("Savepoint created", { name: savepointName, depth: transactionDepth + 1 });
    } else {
      // Top-level transaction: BEGIN
      executeWithLogging(() => db.run(`BEGIN ${mode} TRANSACTION`), `BEGIN ${mode} TRANSACTION`);
      logger.debug("Transaction started", { mode });
    }

    transactionDepth++;

    // Execute the function
    const result = fn();

    // Handle async functions (Promise)
    if (result instanceof Promise) {
      return result
        .then((value) => {
          commitOrRelease(db, savepointName);
          return value;
        })
        .catch((error) => {
          rollbackOrRevert(db, savepointName);
          throw error;
        }) as T;
    }

    // Synchronous: commit/release
    commitOrRelease(db, savepointName);
    return result;
  } catch (error) {
    rollbackOrRevert(db, savepointName);
    throw error;
  }
}

/**
 * Commit transaction or release savepoint
 */
function commitOrRelease(db: Database, savepointName: string | null): void {
  transactionDepth--;

  if (savepointName) {
    executeWithLogging(
      () => db.run(`RELEASE SAVEPOINT ${savepointName}`),
      `RELEASE SAVEPOINT ${savepointName}`,
    );
    logger.debug("Savepoint released", { name: savepointName });
  } else {
    executeWithLogging(() => db.run("COMMIT"), "COMMIT");
    logger.debug("Transaction committed");
  }
}

/**
 * Rollback transaction or revert to savepoint
 */
function rollbackOrRevert(db: Database, savepointName: string | null): void {
  transactionDepth--;

  if (savepointName) {
    try {
      executeWithLogging(
        () => db.run(`ROLLBACK TO SAVEPOINT ${savepointName}`),
        `ROLLBACK TO SAVEPOINT ${savepointName}`,
      );
      // Release the savepoint after rollback
      executeWithLogging(
        () => db.run(`RELEASE SAVEPOINT ${savepointName}`),
        `RELEASE SAVEPOINT ${savepointName}`,
      );
      logger.debug("Savepoint rolled back", { name: savepointName });
    } catch (e) {
      logger.error("Failed to rollback savepoint", e instanceof Error ? e : undefined);
    }
  } else {
    try {
      executeWithLogging(() => db.run("ROLLBACK"), "ROLLBACK");
      logger.debug("Transaction rolled back");
    } catch (e) {
      logger.error("Failed to rollback transaction", e instanceof Error ? e : undefined);
    }
  }
}

/**
 * Check if currently in a transaction
 */
export function isInTransaction(): boolean {
  return transactionDepth > 0;
}

/**
 * Get current transaction depth (0 = no transaction)
 */
export function getTransactionDepth(): number {
  return transactionDepth;
}

/**
 * Create a plan and trade atomically within a transaction
 * This is a convenience function that wraps plan+trade creation in a transaction
 */
export function createPlanAndTradeInTransaction<P, T>(
  createPlanFn: () => P,
  createTradeFn: (plan: P) => T,
): { plan: P; trade: T } {
  return withTransaction(() => {
    const plan = createPlanFn();
    const trade = createTradeFn(plan);
    return { plan, trade };
  });
}
