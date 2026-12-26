import { z } from "zod";
import { JobError } from "../errors";
import type { JobHandlerContext, JobKindDefinition, TransactionalPool } from "../types";

/**
 * jobs.purge (spec 6.8): deletes old TERMINAL rows only. Ages use PostgreSQL now(), never the app clock.
 * RUNNING, QUEUED and FAILED_RETRYABLE rows are never candidates (status filter, and completed_at is
 * non-null only on terminal rows). The purge job's own row is RUNNING while it runs.
 * Idempotent: a second or concurrent run (SKIP LOCKED) deletes only rows that still match.
 */
export const PURGE_SQL = `
DELETE FROM jobs WHERE id IN (
  SELECT id FROM jobs
   WHERE (status IN ('SUCCEEDED','CANCELLED') AND completed_at < now() - interval '30 days')
      OR (status = 'DEAD' AND completed_at < now() - interval '90 days')
   ORDER BY completed_at
   LIMIT $1
   FOR UPDATE SKIP LOCKED)`;

export const PURGE_BATCH_SIZE = 1000;
export const PURGE_MAX_BATCHES = 20;

export interface PurgeOptions {
  batchSize?: number;
  maxBatches?: number;
}

export interface PurgeResult {
  deleted: number;
  batches: number;
  aborted: boolean;
}

/** Runs bounded batches, each its own short transaction with a 5 s statement timeout. */
export async function purgeTerminalJobs(db: TransactionalPool, signal: AbortSignal, options: PurgeOptions = {}): Promise<PurgeResult> {
  const batchSize = options.batchSize ?? PURGE_BATCH_SIZE;
  const maxBatches = options.maxBatches ?? PURGE_MAX_BATCHES;
  let deleted = 0;
  let batches = 0;
  while (batches < maxBatches) {
    if (signal.aborted) return { deleted, batches, aborted: true };
    const client = await db.connect();
    let count = 0;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '5s'");
      count = (await client.query(PURGE_SQL, [batchSize])).rowCount ?? 0;
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      // Error text (SQL, detail) is never stored; only a code.
      void err;
      throw new JobError("PURGE_BATCH_FAILED", "A purge batch failed and was rolled back.", { retryable: true });
    }
    client.release();
    batches += 1;
    deleted += count;
    if (count < batchSize) break;
  }
  return { deleted, batches, aborted: false };
}

const purgePayloadV1 = z.object({}).strict();
type PurgePayload = z.infer<typeof purgePayloadV1>;

export const jobsPurgeDefinition: JobKindDefinition<PurgePayload> = {
  kind: "jobs.purge",
  queue: "maintenance",
  currentVersion: 1,
  versions: { 1: purgePayloadV1 },
  timeoutMs: 30_000,
  maxAttempts: 8,
  priority: 500,
  handler: async (ctx: JobHandlerContext<PurgePayload>) => {
    const result = await purgeTerminalJobs(ctx.db, ctx.signal);
    if (result.aborted) throw new JobError("PURGE_ABORTED", "Purge stopped between batches.", { retryable: true });
  },
};
