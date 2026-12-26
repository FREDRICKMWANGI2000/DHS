import type { Pool } from "pg";
import type { RateLimitStore } from "../../middleware/rate-limit";
import type { RateLimitStoreMode } from "../../config/env";
import {
  assertRateLimitTableExists,
  createRateLimitPool,
  DEFAULT_CLEANUP_OPTIONS,
  deleteExpiredRateLimitBuckets,
  PostgresRateLimitStore,
  RATE_LIMIT_POOL_MAX,
  RateLimitCleanupPool,
  RateLimitQueryable,
} from "./postgres-store";
import { defaultRateLimitLogger, RateLimitLogger, rateLimitFailureReason, ResilientRateLimitStore } from "./resilient-store";

/** Decision S6-D4: clean up every 10 minutes. */
export const RATE_LIMIT_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
/** Margin over the query timeout for the overall deadline of one PostgreSQL call. */
export const RATE_LIMIT_DEADLINE_MARGIN_MS = 50;

export interface RateLimitRuntimeConfig {
  mode: RateLimitStoreMode;
  queryTimeoutMs: number;
  /** Read lazily, and only in postgres mode, so memory mode never touches the secret. */
  hmacKey: () => Buffer;
  connectionString: () => string;
  /** Application pool used for the startup table check and cleanup (longer timeouts than the limiter pool). */
  adminPool: () => RateLimitQueryable & RateLimitCleanupPool;
}

export interface RateLimitRuntime {
  mode: RateLimitStoreMode;
  /** The store used by every rate-limited route unless a test injects its own. */
  store: RateLimitStore;
  /**
   * Store for the high-frequency payment status scopes, which stay in memory in both modes
   * (decision S6-D6). In memory mode it is the same object as `store`, so behaviour is unchanged.
   * LIMITATION: these limits are per process; with N instances a client can poll up to N x the limit.
   */
  localStore: RateLimitStore;
  /** Startup: in postgres mode, refuses to start if the table is missing (S6-D2), then starts cleanup. */
  ready(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createRateLimitRuntime(
  createMemoryStore: () => RateLimitStore,
  config: RateLimitRuntimeConfig,
  logger: RateLimitLogger = defaultRateLimitLogger
): RateLimitRuntime {
  if (config.mode === "memory") {
    const memory = createMemoryStore();
    return {
      mode: "memory",
      store: memory,
      localStore: memory,
      ready: async () => logger({ event: "rate_limit.store_selected", store: "memory" }),
      shutdown: async () => undefined,
    };
  }

  // Validate the secret now: an invalid or missing RATE_LIMIT_HMAC_SECRET stops startup, no fallback.
  const hmacKey = config.hmacKey();
  // The pool is created on first use (pg connects lazily anyway), so importing this module never connects.
  let pool: Pool | null = null;
  let pgStore: PostgresRateLimitStore | null = null;
  const getStore = (): PostgresRateLimitStore => {
    if (!pgStore) {
      pool = createRateLimitPool({ connectionString: config.connectionString(), timeoutMs: config.queryTimeoutMs });
      pgStore = new PostgresRateLimitStore(pool);
    }
    return pgStore;
  };

  const primary: RateLimitStore = {
    increment: (key, windowMs, nowMs) => getStore().increment(key, windowMs, nowMs),
    reset: (key) => getStore().reset(key),
    clearAll: () => getStore().clearAll(),
  };
  const store = new ResilientRateLimitStore({
    primary,
    fallback: createMemoryStore(),
    hmacKey,
    deadlineMs: config.queryTimeoutMs + RATE_LIMIT_DEADLINE_MARGIN_MS,
    logger,
  });
  const localStore = createMemoryStore();
  let cleanupTimer: NodeJS.Timeout | null = null;
  let cleanupRunning = false;

  const runCleanup = async (): Promise<void> => {
    if (cleanupRunning) return;
    cleanupRunning = true;
    try {
      const deleted = await deleteExpiredRateLimitBuckets(config.adminPool(), DEFAULT_CLEANUP_OPTIONS);
      if (deleted > 0) logger({ event: "rate_limit.cleanup", deleted });
    } catch (err) {
      logger({ event: "rate_limit.cleanup_failed", reason: rateLimitFailureReason(err) });
    } finally {
      cleanupRunning = false;
    }
  };

  return {
    mode: "postgres",
    store,
    localStore,
    ready: async () => {
      await assertRateLimitTableExists(config.adminPool());
      logger({ event: "rate_limit.store_selected", store: "postgres", queryTimeoutMs: config.queryTimeoutMs, poolMax: RATE_LIMIT_POOL_MAX });
      if (!cleanupTimer) {
        cleanupTimer = setInterval(() => void runCleanup(), RATE_LIMIT_CLEANUP_INTERVAL_MS);
        cleanupTimer.unref();
        void runCleanup();
      }
    },
    shutdown: async () => {
      if (cleanupTimer) clearInterval(cleanupTimer);
      cleanupTimer = null;
      const open = pool as Pool | null;
      pool = null;
      pgStore = null;
      if (open) await open.end().catch(() => undefined);
    },
  };
}
