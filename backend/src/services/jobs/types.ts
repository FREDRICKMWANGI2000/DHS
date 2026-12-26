import type { z } from "zod";

export type JobStatus = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED_RETRYABLE" | "DEAD" | "CANCELLED";

export const TERMINAL_JOB_STATUSES: ReadonlyArray<JobStatus> = ["SUCCEEDED", "DEAD", "CANCELLED"];

/** Minimal SQL runner: a pg Pool or PoolClient. */
export interface QueryRunner {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/** A pool that can hand out a client for a short transaction. */
export interface TransactionalPool extends QueryRunner {
  connect(): Promise<QueryRunner & { release: (err?: Error | boolean) => void }>;
}

/** A claimed job as the runner sees it (the lease token proves ownership of this execution). */
export interface ClaimedJob {
  id: string;
  queue: string;
  kind: string;
  payloadVersion: number;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  leaseToken: string;
}

export interface JobHandlerContext<P> {
  jobId: string;
  kind: string;
  payload: P;
  /** Aborted on lease loss, renewal failure for 45 s, hard timeout or shutdown. Handlers must honour it. */
  signal: AbortSignal;
  /** Application pool, for the handler's own database work. */
  db: TransactionalPool;
}

/**
 * Handlers run at least once (spec 6.3): they must be idempotent. They report expected failures by
 * throwing JobError; anything else is stored as UNHANDLED without its message.
 */
export type JobHandler<P> = (ctx: JobHandlerContext<P>) => Promise<void>;

export interface JobKindDefinition<P = unknown> {
  kind: string;
  queue: string;
  currentVersion: number;
  /** One schema per supported payload version. */
  versions: Record<number, z.ZodType<P>>;
  handler: JobHandler<P>;
  /** Hard timeout; must be shorter than the lease. */
  timeoutMs: number;
  maxAttempts: number;
  priority?: number;
}

/**
 * Erases a kind's payload type so definitions of different kinds can share one registry. The
 * registry validates every payload with the kind's own schema before its handler sees it.
 */
export function defineJobKind<P>(definition: JobKindDefinition<P>): JobKindDefinition<unknown> {
  return definition as unknown as JobKindDefinition<unknown>;
}

/** Outcome of a fenced write: false means the lease token no longer matched (stale execution). */
export type FencedResult = boolean;

export interface FailOutcome {
  status: "FAILED_RETRYABLE" | "DEAD";
}

export interface SweptJob {
  id: string;
  kind: string;
  status: "FAILED_RETRYABLE" | "DEAD";
}
