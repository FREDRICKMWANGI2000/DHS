import { Pool } from "pg";
import type { RateLimitEntry, RateLimitStore } from "../../middleware/rate-limit";
import { isHashedRateLimitKey, RateLimitKeyError } from "./key";

export const RATE_LIMIT_TABLE = "rate_limit_buckets";
/** Hard cap for the dedicated rate-limit pool (Stage 6 protection 7). */
export const RATE_LIMIT_POOL_MAX = 4;
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Raised when PostgreSQL answers with something that isn't a valid counter. Never treated as "allowed". */
export class RateLimitResultError extends Error {
  constructor() {
    super("Rate-limit store returned an invalid result.");
    this.name = "RateLimitResultError";
  }
}

export interface RateLimitPoolOptions {
  connectionString: string;
  timeoutMs: number;
}

/**
 * Dedicated pool, separate from the application pool: at most 4 connections, so a slow limiter can
 * never starve payment or Wi-Fi work, and connect, client query and server statement timeouts all
 * equal the rate-limit timeout (300 ms by default). statement_timeout is a startup parameter, so it
 * needs a direct (non-PgBouncer) connection, which is what DSH uses.
 */
export function createRateLimitPool(options: RateLimitPoolOptions): Pool {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: RATE_LIMIT_POOL_MAX,
    connectionTimeoutMillis: options.timeoutMs,
    query_timeout: options.timeoutMs,
    statement_timeout: options.timeoutMs,
    idleTimeoutMillis: 30_000,
    application_name: "dsh-rate-limit",
  });
  // An idle client dropping must not crash the process; the next query reports the failure.
  pool.on("error", () => undefined);
  return pool;
}

const INCREMENT_SQL = `
INSERT INTO rate_limit_buckets (key, count, reset_at)
VALUES ($1, 1, now() + ($2::int * interval '1 millisecond'))
ON CONFLICT (key) DO UPDATE SET
  count = CASE WHEN rate_limit_buckets.reset_at <= now() THEN 1 ELSE rate_limit_buckets.count + 1 END,
  reset_at = CASE WHEN rate_limit_buckets.reset_at <= now()
                  THEN now() + ($2::int * interval '1 millisecond')
                  ELSE rate_limit_buckets.reset_at END
RETURNING count, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (reset_at - now())) * 1000))::bigint AS ttl_ms`;

/**
 * Counter store on PostgreSQL. One atomic upsert per request: the row lock taken by ON CONFLICT DO
 * UPDATE serialises concurrent increments of one key, so N parallel requests see counts 1..N.
 * Windows use database time; the reset time is returned as "time left" and added to the caller's
 * clock, so a clock difference between app and database can't distort Retry-After.
 * Only hashed keys are accepted; it never sees a raw identifier.
 */
export class PostgresRateLimitStore implements RateLimitStore {
  constructor(private readonly pool: Pool) {}

  public async increment(key: string, windowMs: number, nowMs: number = Date.now()): Promise<RateLimitEntry> {
    if (!isHashedRateLimitKey(key)) throw new RateLimitKeyError("Refusing to store a rate-limit key that is not hashed.");
    if (!Number.isInteger(windowMs) || windowMs < 1 || windowMs > MAX_WINDOW_MS) {
      throw new RateLimitKeyError("Invalid rate-limit window.");
    }
    const result = await this.pool.query<{ count: number | string; ttl_ms: number | string }>(INCREMENT_SQL, [key, windowMs]);
    const row = result.rows[0];
    const count = Number(row?.count);
    const ttlMs = Number(row?.ttl_ms);
    if (!Number.isInteger(count) || count < 1 || !Number.isFinite(ttlMs) || ttlMs < 0 || ttlMs > MAX_WINDOW_MS) {
      throw new RateLimitResultError();
    }
    return { count, resetAtMs: nowMs + ttlMs };
  }

  public async reset(key: string): Promise<void> {
    if (!isHashedRateLimitKey(key)) throw new RateLimitKeyError("Refusing a rate-limit key that is not hashed.");
    await this.pool.query("DELETE FROM rate_limit_buckets WHERE key = $1", [key]);
  }

  public async clearAll(): Promise<void> {
    await this.pool.query("DELETE FROM rate_limit_buckets");
  }
}

/** Minimal query interface so the startup check and cleanup can use the application pool. */
export interface RateLimitQueryable {
  query<R extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export class RateLimitTableMissingError extends Error {
  constructor() {
    super(
      "RATE_LIMIT_STORE=postgres but table 'rate_limit_buckets' does not exist. Apply the rate-limit migration or set RATE_LIMIT_STORE=memory."
    );
    this.name = "RateLimitTableMissingError";
  }
}

/** Startup check (decision S6-D2): PostgreSQL mode refuses to start without the table. */
export async function assertRateLimitTableExists(db: RateLimitQueryable): Promise<void> {
  const result = await db.query<{ present: boolean }>(
    "SELECT to_regclass('public.rate_limit_buckets') IS NOT NULL AS present"
  );
  if (result.rows[0]?.present !== true) throw new RateLimitTableMissingError();
}

export interface CleanupOptions {
  /** How long an expired row is kept after its window ended (decision S6-D4: one hour). */
  retentionMs: number;
  batchSize: number;
  maxBatches: number;
}

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = { retentionMs: 60 * 60 * 1000, batchSize: 5000, maxBatches: 10 };

/** A client that can run a short transaction (pg Pool or PoolClient). */
export interface RateLimitCleanupPool {
  connect(): Promise<{ query: RateLimitQueryable["query"]; release: (err?: Error | boolean) => void }>;
}

/**
 * Deletes rows whose window ended more than `retentionMs` ago, in bounded batches, each its own short
 * transaction with a 5 s statement timeout. Safe to run on several instances at once.
 */
export async function deleteExpiredRateLimitBuckets(
  pool: RateLimitCleanupPool,
  options: CleanupOptions = DEFAULT_CLEANUP_OPTIONS
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < options.maxBatches; batch += 1) {
    const client = await pool.connect();
    let removed = 0;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const result = await client.query<{ removed: number | string }>(
        `WITH gone AS (
           DELETE FROM rate_limit_buckets
            WHERE key IN (SELECT key FROM rate_limit_buckets
                           WHERE reset_at < now() - ($1::int * interval '1 millisecond')
                           LIMIT $2)
            RETURNING 1)
         SELECT count(*) AS removed FROM gone`,
        [options.retentionMs, options.batchSize]
      );
      await client.query("COMMIT");
      removed = Number(result.rows[0]?.removed ?? 0);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release(true);
      throw err;
    }
    client.release();
    deleted += removed;
    if (removed < options.batchSize) break;
  }
  return deleted;
}
