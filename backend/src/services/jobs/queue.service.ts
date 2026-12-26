import type { ClassifiedJobError } from "./errors";
import { JobEnqueueError } from "./errors";
import type { JobRegistry } from "./registry";
import type { ClaimedJob, FailOutcome, FencedResult, QueryRunner, SweptJob } from "./types";

/**
 * Every state change below is ONE SQL statement (spec 6.5, 6.6). Every change made by a worker ends
 * with the fence `id = $id AND status = 'RUNNING' AND lease_token = $token`: a stale execution affects
 * 0 rows and can never overwrite a newer result or touch another execution's attempt.
 */
export const LEASE_FENCE = "id = $1 AND status = 'RUNNING' AND lease_token = $2";

export const CLAIM_SQL = `
WITH picked AS MATERIALIZED (
  SELECT id FROM jobs
   WHERE queue = $1 AND status IN ('QUEUED','FAILED_RETRYABLE') AND run_at <= now()
     AND attempts < max_attempts
     AND (kind || ':' || payload_version) = ANY($2::text[])
   ORDER BY priority, run_at
   FOR UPDATE SKIP LOCKED
   LIMIT $3)
UPDATE jobs j SET status = 'RUNNING', lease_token = gen_random_uuid(), lease_owner = $4,
       last_lease_owner = $4, lease_expires_at = now() + ($5::int * interval '1 millisecond'),
       started_at = now(), attempts = j.attempts + 1, updated_at = now()
  FROM picked WHERE j.id = picked.id
RETURNING j.id, j.queue, j.kind, j.payload_version, j.payload, j.attempts, j.max_attempts, j.lease_token`;

export const HEARTBEAT_SQL = `
UPDATE jobs SET lease_expires_at = now() + ($3::int * interval '1 millisecond'), updated_at = now()
 WHERE ${LEASE_FENCE}`;

export const COMPLETE_SQL = `
UPDATE jobs SET status = 'SUCCEEDED', completed_at = now(),
       lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
       last_error_code = NULL, last_error_message = NULL, updated_at = now()
 WHERE ${LEASE_FENCE}`;

/** Retryable failure below max_attempts -> FAILED_RETRYABLE with backoff; otherwise (or permanent) -> DEAD. */
export const FAIL_SQL = `
UPDATE jobs SET
  status = CASE WHEN $3::boolean AND attempts < max_attempts THEN 'FAILED_RETRYABLE'::job_status ELSE 'DEAD'::job_status END,
  completed_at = CASE WHEN $3::boolean AND attempts < max_attempts THEN NULL ELSE now() END,
  run_at = CASE WHEN $3::boolean AND attempts < max_attempts THEN now() + ($4::int * interval '1 millisecond') ELSE run_at END,
  lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
  last_error_code = $5, last_error_message = $6, updated_at = now()
 WHERE ${LEASE_FENCE}
RETURNING status`;

/** Graceful shutdown: gives back the attempt THIS execution's claim took (J-D5). Fenced by its own token. */
export const RELEASE_SQL = `
UPDATE jobs SET status = 'QUEUED', run_at = now(), attempts = attempts - 1, release_count = release_count + 1,
       lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
       last_error_code = 'RELEASED_ON_SHUTDOWN', last_error_message = NULL, updated_at = now()
 WHERE ${LEASE_FENCE} AND attempts >= 1`;

/** Crash or lost worker: the attempt stays consumed; the last attempt goes to DEAD, never back to retryable. */
export const SWEEP_SQL = `
UPDATE jobs SET
  status       = CASE WHEN attempts >= max_attempts THEN 'DEAD'::job_status ELSE 'FAILED_RETRYABLE'::job_status END,
  completed_at = CASE WHEN attempts >= max_attempts THEN now() END,
  run_at       = CASE WHEN attempts >= max_attempts THEN run_at ELSE now() + ($1::int * interval '1 millisecond') END,
  lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
  last_error_code = 'LEASE_EXPIRED', last_error_message = NULL, updated_at = now()
 WHERE status = 'RUNNING' AND lease_expires_at < now()
RETURNING id, kind, status`;

/** Daily recurring job keyed by the DATABASE date (UTC), so several instances enqueue it once a day. */
export const ENQUEUE_DAILY_SQL = `
INSERT INTO jobs (queue, kind, payload_version, payload, priority, max_attempts, dedupe_key)
VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::text || ':' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'))
ON CONFLICT DO NOTHING
RETURNING id`;

export const ENQUEUE_SQL = `
INSERT INTO jobs (queue, kind, payload_version, payload, priority, max_attempts, dedupe_key, run_at)
VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, now() + ($8::int * interval '1 millisecond'))
ON CONFLICT DO NOTHING
RETURNING id`;

export const TABLE_CHECK_SQL = "SELECT to_regclass('public.jobs') IS NOT NULL AS present";

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 60 * 60 * 1000;

/** Backoff after `attempts` attempts: min(2^attempts x 5 s, 1 h), +/- 20 % jitter (J-D4). */
export function computeBackoffMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts), BACKOFF_CAP_MS);
  const jitter = 1 + (random() * 0.4 - 0.2);
  return Math.max(1_000, Math.round(base * jitter));
}

/** Store interface used by the runner (the PostgreSQL implementation is below; tests use fakes). */
export interface JobStore {
  claim(queue: string, knownKindVersions: string[], limit: number, owner: string, leaseMs: number): Promise<ClaimedJob[]>;
  heartbeat(job: ClaimedJob, leaseMs: number): Promise<FencedResult>;
  complete(job: ClaimedJob): Promise<FencedResult>;
  fail(job: ClaimedJob, error: ClassifiedJobError, backoffMs: number): Promise<FailOutcome | null>;
  release(job: ClaimedJob): Promise<FencedResult>;
  sweep(backoffMs: number): Promise<SweptJob[]>;
  enqueueDaily(input: { queue: string; kind: string; version: number; payload: Record<string, unknown>; priority: number; maxAttempts: number }): Promise<boolean>;
}

interface ClaimRow extends Record<string, unknown> {
  id: string;
  queue: string;
  kind: string;
  payload_version: number;
  payload: unknown;
  attempts: number;
  max_attempts: number;
  lease_token: string;
}

export class PgJobStore implements JobStore {
  constructor(private readonly db: QueryRunner) {}

  public async claim(queue: string, knownKindVersions: string[], limit: number, owner: string, leaseMs: number): Promise<ClaimedJob[]> {
    if (limit < 1 || knownKindVersions.length === 0) return [];
    const { rows } = await this.db.query<ClaimRow>(CLAIM_SQL, [queue, knownKindVersions, limit, owner.slice(0, 80), leaseMs]);
    return rows.map((r) => ({
      id: r.id,
      queue: r.queue,
      kind: r.kind,
      payloadVersion: Number(r.payload_version),
      payload: r.payload,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      leaseToken: r.lease_token,
    }));
  }

  public async heartbeat(job: ClaimedJob, leaseMs: number): Promise<FencedResult> {
    return ((await this.db.query(HEARTBEAT_SQL, [job.id, job.leaseToken, leaseMs])).rowCount ?? 0) === 1;
  }

  public async complete(job: ClaimedJob): Promise<FencedResult> {
    return ((await this.db.query(COMPLETE_SQL, [job.id, job.leaseToken])).rowCount ?? 0) === 1;
  }

  public async fail(job: ClaimedJob, error: ClassifiedJobError, backoffMs: number): Promise<FailOutcome | null> {
    const { rows } = await this.db.query<{ status: "FAILED_RETRYABLE" | "DEAD" }>(FAIL_SQL, [
      job.id,
      job.leaseToken,
      error.retryable,
      backoffMs,
      error.code,
      error.message,
    ]);
    return rows[0] ? { status: rows[0].status } : null;
  }

  public async release(job: ClaimedJob): Promise<FencedResult> {
    return ((await this.db.query(RELEASE_SQL, [job.id, job.leaseToken])).rowCount ?? 0) === 1;
  }

  public async sweep(backoffMs: number): Promise<SweptJob[]> {
    const { rows } = await this.db.query<{ id: string; kind: string; status: "FAILED_RETRYABLE" | "DEAD" }>(SWEEP_SQL, [backoffMs]);
    return rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status }));
  }

  public async enqueueDaily(input: { queue: string; kind: string; version: number; payload: Record<string, unknown>; priority: number; maxAttempts: number }): Promise<boolean> {
    const { rows } = await this.db.query(ENQUEUE_DAILY_SQL, [
      input.queue,
      input.kind,
      input.version,
      JSON.stringify(input.payload),
      input.priority,
      input.maxAttempts,
      input.kind,
    ]);
    return rows.length === 1;
  }
}

export interface EnqueueInput {
  kind: string;
  payload: unknown;
  version?: number;
  dedupeKey?: string;
  delayMs?: number;
}

/**
 * Enqueues a job, inside the caller's transaction when `db` is a transaction client. Validates kind,
 * version, payload shape, size and secret-like keys first. Returns the new id, or null when the
 * dedupe key already exists (ON CONFLICT DO NOTHING).
 */
export async function enqueueJob(db: QueryRunner, registry: JobRegistry, input: EnqueueInput): Promise<string | null> {
  const def = registry.get(input.kind);
  const { version, payload } = registry.validate(input.kind, input.version, input.payload);
  if (input.dedupeKey !== undefined && (input.dedupeKey.length < 1 || input.dedupeKey.length > 200)) {
    throw new JobEnqueueError("DEDUPE_KEY_INVALID", "Dedupe key must be 1 to 200 characters.");
  }
  const delayMs = input.delayMs ?? 0;
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30 * 24 * 60 * 60 * 1000) {
    throw new JobEnqueueError("DELAY_INVALID", "Job delay is out of range.");
  }
  try {
    const { rows } = await db.query<{ id: string }>(ENQUEUE_SQL, [
      def!.queue,
      def!.kind,
      version,
      JSON.stringify(payload),
      def!.priority ?? 100,
      def!.maxAttempts,
      input.dedupeKey ?? null,
      delayMs,
    ]);
    return rows[0]?.id ?? null;
  } catch (err) {
    // A CHECK violation (e.g. size limit) is reported by code only.
    if ((err as { code?: string }).code === "23514") throw new JobEnqueueError("PAYLOAD_REJECTED_BY_DATABASE", "Job rejected by a database constraint.");
    throw err;
  }
}
