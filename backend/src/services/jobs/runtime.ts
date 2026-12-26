import { Pool } from "pg";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { JobsTableMissingError } from "./errors";
import { jobsPurgeDefinition } from "./handlers/jobs-purge";
import { PgJobStore, TABLE_CHECK_SQL, type JobStore } from "./queue.service";
import { JobRegistry } from "./registry";
import { JobRunner, defaultJobLogger, type JobLogger } from "./runner";
import { defineJobKind, type QueryRunner, type TransactionalPool } from "./types";

/** J-D2: only jobs.purge ships in Phase 1A. */
export function createDefaultJobRegistry(): JobRegistry {
  return new JobRegistry([defineJobKind(jobsPurgeDefinition)]);
}

export const JOB_CONTROL_POOL_MAX = 2;

/** J-D7: the queue's own small pool for claims, heartbeats, results, sweeps and the scheduler. */
export function createJobControlPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    max: JOB_CONTROL_POOL_MAX,
    connectionTimeoutMillis: 2_000,
    statement_timeout: 5_000,
    idleTimeoutMillis: 30_000,
    application_name: "dsh-job-queue",
  });
  // An idle client dropping must not crash the process; the next query reports the failure.
  pool.on("error", () => undefined);
  return pool;
}

export async function assertJobsTableExists(db: QueryRunner): Promise<void> {
  const { rows } = await db.query<{ present: boolean }>(TABLE_CHECK_SQL);
  if (!rows[0]?.present) throw new JobsTableMissingError();
}

export interface JobRuntimeConfig {
  enabled: boolean;
  concurrency: number;
  leaseMs: number;
  pollMaxMs: number;
  /** Read only when enabled, so a disabled runtime never touches it. */
  connectionString: () => string;
  /** Application pool: handlers' work and the startup table check. */
  appPool: () => TransactionalPool;
  onDead?: (job: { id: string; kind: string; code: string }) => Promise<void>;
  logger?: JobLogger;
  registry?: JobRegistry;
  /** Tests: replace the control pool and store. */
  createStore?: () => { store: JobStore; close: () => Promise<void> };
}

export interface JobRuntime {
  enabled: boolean;
  /** Enabled: refuse to start when the jobs table is missing. Disabled: no-op, nothing connects. */
  ready(): Promise<void>;
  /** After listen: start the runner, sweep and scheduler. */
  start(): void;
  /** Graceful stop and control-pool close. */
  shutdown(): Promise<void>;
  /** For tests and diagnostics. */
  readonly runner: JobRunner | null;
}

export function createJobRuntime(config: JobRuntimeConfig): JobRuntime {
  const logger = config.logger ?? defaultJobLogger;
  if (!config.enabled) {
    return {
      enabled: false,
      ready: async () => undefined,
      start: () => undefined,
      shutdown: async () => undefined,
      runner: null,
    };
  }

  const registry = config.registry ?? createDefaultJobRegistry();
  let runner: JobRunner | null = null;
  let close: (() => Promise<void>) | null = null;

  return {
    enabled: true,
    get runner() {
      return runner;
    },
    ready: async () => {
      await assertJobsTableExists(config.appPool());
    },
    start: () => {
      if (runner) return;
      let store: JobStore;
      if (config.createStore) {
        const created = config.createStore();
        store = created.store;
        close = created.close;
      } else {
        const pool = createJobControlPool(config.connectionString());
        store = new PgJobStore(pool as unknown as QueryRunner);
        close = () => pool.end().catch(() => undefined);
      }
      runner = new JobRunner({
        store,
        registry,
        handlerDb: config.appPool(),
        owner: `${hostname().slice(0, 40)}:${process.pid}:${randomUUID().slice(0, 8)}`,
        concurrency: config.concurrency,
        leaseMs: config.leaseMs,
        pollMaxMs: config.pollMaxMs,
        onDead: config.onDead,
        logger,
      });
      runner.start();
    },
    shutdown: async () => {
      if (runner) await runner.stop();
      runner = null;
      const c = close;
      close = null;
      if (c) await c();
    },
  };
}
