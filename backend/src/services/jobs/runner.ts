import { classifyJobError, type ClassifiedJobError, jobFailureReason } from "./errors";
import { computeBackoffMs, type JobStore } from "./queue.service";
import type { JobRegistry } from "./registry";
import { runSchedulerTick } from "./scheduler";
import type { ClaimedJob, TransactionalPool } from "./types";

export type JobLogEvent =
  | { event: "jobs.runner_started"; owner: string; concurrency: number; queues: string[] }
  | { event: "jobs.runner_stopped"; released: number }
  | { event: "jobs.runner_degraded"; op: "claim" | "sweep" | "scheduler"; reason: string }
  | { event: "jobs.runner_recovered" }
  | { event: "jobs.stale_result_discarded"; jobId: string; kind: string }
  | { event: "jobs.lease_lost"; jobId: string; kind: string; reason: "LEASE_LOST" | "RENEWAL_TIMEOUT" }
  | { event: "jobs.failed"; jobId: string; kind: string; code: string; status: "FAILED_RETRYABLE" | "DEAD" }
  | { event: "jobs.dead"; jobId: string; kind: string; code: string }
  | { event: "jobs.dead_audit_failed"; jobId: string; reason: string }
  | { event: "jobs.released"; jobId: string; kind: string }
  | { event: "jobs.release_failed"; jobId: string; kind: string; reason: string }
  | { event: "jobs.result_write_failed"; jobId: string; kind: string; reason: string }
  | { event: "jobs.swept"; count: number };

export type JobLogger = (e: JobLogEvent) => void;

/** Structured log lines with ids, kinds and codes only: never payloads, tokens or exception text. */
export const defaultJobLogger: JobLogger = (e) => {
  const line = JSON.stringify({ ...e, at: new Date().toISOString() });
  if (e.event === "jobs.dead" || e.event === "jobs.dead_audit_failed") console.error(line);
  else if (e.event === "jobs.runner_degraded" || e.event === "jobs.release_failed" || e.event === "jobs.result_write_failed") console.warn(line);
  else console.log(line);
};

export type AbortReason = "LEASE_LOST" | "RENEWAL_TIMEOUT" | "HANDLER_TIMEOUT" | "SHUTDOWN";

export interface JobRunnerOptions {
  store: JobStore;
  registry: JobRegistry;
  /** Application pool handed to handlers. */
  handlerDb: TransactionalPool;
  owner: string;
  concurrency: number;
  leaseMs: number;
  pollMaxMs: number;
  logger?: JobLogger;
  /** Called for every move to DEAD (audit `jobs.dead`). Failures are logged, never thrown. */
  onDead?: (job: { id: string; kind: string; code: string }) => Promise<void>;
  random?: () => number;
  now?: () => number;
  /** Defaults: lease / 3, lease - 15 s, 30 s, 60 s, 10 s, 2 s, 1 s, 30 s. Overridable for tests. */
  heartbeatIntervalMs?: number;
  renewalDeadlineMs?: number;
  sweepIntervalMs?: number;
  schedulerIntervalMs?: number;
  shutdownGraceMs?: number;
  releaseWaitMs?: number;
  pollMinMs?: number;
  dbBackoffMaxMs?: number;
  degradedLogIntervalMs?: number;
}

interface Execution {
  job: ClaimedJob;
  controller: AbortController;
  abortReason: AbortReason | null;
  /** True once a fenced result write was sent (whether or not it matched a row). */
  resultSent: boolean;
  done: Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * At-least-once job runner (spec 6.3, 6.5, 6.6, 6.9). Claims only kind:version pairs in the registry,
 * runs at most `concurrency` handlers, keeps each lease with a fenced heartbeat, aborts a handler on
 * lease loss / no renewal for `renewalDeadlineMs` / hard timeout / shutdown, and records results with
 * the execution's lease token so a stale execution can never overwrite a newer one.
 */
export class JobRunner {
  private readonly o: Required<Omit<JobRunnerOptions, "onDead" | "logger">> & Pick<JobRunnerOptions, "onDead">;
  private readonly log: JobLogger;
  private readonly active = new Map<string, Execution>();
  private running = false;
  private stopping = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private idleDelayMs: number;
  private dbErrorDelayMs = 0;
  private degraded = false;
  private lastDegradedLogAt = Number.NEGATIVE_INFINITY;

  constructor(options: JobRunnerOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 4) {
      throw new Error("Job runner concurrency must be 1 to 4.");
    }
    this.o = {
      random: Math.random,
      now: Date.now,
      heartbeatIntervalMs: Math.floor(options.leaseMs / 3),
      renewalDeadlineMs: options.leaseMs - 15_000,
      sweepIntervalMs: 30_000,
      schedulerIntervalMs: 60_000,
      shutdownGraceMs: 10_000,
      releaseWaitMs: 2_000,
      pollMinMs: 1_000,
      dbBackoffMaxMs: 30_000,
      degradedLogIntervalMs: 60_000,
      ...options,
    } as JobRunner["o"];
    if (this.o.renewalDeadlineMs <= this.o.heartbeatIntervalMs || this.o.renewalDeadlineMs >= options.leaseMs) {
      throw new Error("Job runner renewal deadline must exceed the heartbeat interval and be shorter than the lease.");
    }
    this.log = options.logger ?? defaultJobLogger;
    this.idleDelayMs = this.o.pollMinMs;
  }

  public get activeCount(): number {
    return this.active.size;
  }

  public get isRunning(): boolean {
    return this.running;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.log({ event: "jobs.runner_started", owner: this.o.owner, concurrency: this.o.concurrency, queues: this.o.registry.queues() });
    this.schedulePoll(0);
    this.sweepTimer = setInterval(() => void this.sweepOnce().catch(() => undefined), this.o.sweepIntervalMs);
    this.sweepTimer.unref?.();
    void this.schedulerOnce().catch(() => undefined);
    this.schedulerTimer = setInterval(() => void this.schedulerOnce().catch(() => undefined), this.o.schedulerIntervalMs);
    this.schedulerTimer.unref?.();
  }

  // ---------------------------------------------------------------- polling

  private schedulePoll(ms: number): void {
    if (!this.running || this.stopping) return;
    this.pollTimer = setTimeout(() => void this.pollTick(), ms);
    this.pollTimer.unref?.();
  }

  private async pollTick(): Promise<void> {
    let next: number;
    try {
      const free = this.o.concurrency - this.active.size;
      const claimed = await this.pollOnce();
      this.markHealthy();
      if (free <= 0 || claimed > 0) {
        this.idleDelayMs = this.o.pollMinMs;
        next = this.o.pollMinMs;
      } else {
        next = this.idleDelayMs;
        this.idleDelayMs = Math.min(this.o.pollMaxMs, this.idleDelayMs * 2);
      }
    } catch (err) {
      next = this.dbBackoff("claim", err);
    }
    this.schedulePoll(next);
  }

  /** Claims up to the free slots on each queue and starts them. Returns how many were claimed. */
  public async pollOnce(): Promise<number> {
    if (this.stopping) return 0;
    let total = 0;
    for (const queue of this.o.registry.queues()) {
      const free = this.o.concurrency - this.active.size;
      if (free <= 0 || this.stopping) break;
      const known = this.o.registry.knownKindVersions(queue);
      const jobs = await this.o.store.claim(queue, known, free, this.o.owner, this.o.leaseMs);
      for (const job of jobs) this.startExecution(job);
      total += jobs.length;
    }
    return total;
  }

  /** Next delay after a database failure: 1 s doubling to 30 s; logged at most once a minute. */
  private dbBackoff(op: "claim" | "sweep" | "scheduler", err: unknown): number {
    this.dbErrorDelayMs = this.dbErrorDelayMs === 0 ? 1_000 : Math.min(this.o.dbBackoffMaxMs, this.dbErrorDelayMs * 2);
    this.degraded = true;
    const now = this.o.now();
    if (now - this.lastDegradedLogAt >= this.o.degradedLogIntervalMs) {
      this.lastDegradedLogAt = now;
      this.log({ event: "jobs.runner_degraded", op, reason: jobFailureReason(err) });
    }
    return this.dbErrorDelayMs;
  }

  private markHealthy(): void {
    this.dbErrorDelayMs = 0;
    if (this.degraded) {
      this.degraded = false;
      this.log({ event: "jobs.runner_recovered" });
    }
  }

  /** Expired-lease sweep (one statement). Every swept DEAD row is audited. */
  public async sweepOnce(): Promise<number> {
    try {
      const swept = await this.o.store.sweep(computeBackoffMs(1, this.o.random));
      this.markHealthy();
      if (swept.length > 0) this.log({ event: "jobs.swept", count: swept.length });
      for (const s of swept) if (s.status === "DEAD") await this.reportDead(s.id, s.kind, "LEASE_EXPIRED");
      return swept.length;
    } catch (err) {
      this.dbBackoff("sweep", err);
      throw err;
    }
  }

  public async schedulerOnce(): Promise<number> {
    try {
      const n = await runSchedulerTick(this.o.store, this.o.registry);
      this.markHealthy();
      return n;
    } catch (err) {
      this.dbBackoff("scheduler", err);
      throw err;
    }
  }

  // -------------------------------------------------------------- execution

  private startExecution(job: ClaimedJob): void {
    const exec: Execution = {
      job,
      controller: new AbortController(),
      abortReason: null,
      resultSent: false,
      done: Promise.resolve(),
    };
    this.active.set(job.id, exec);
    exec.done = this.execute(exec).finally(() => {
      this.active.delete(job.id);
    });
  }

  /** Runs one claimed job to a recorded outcome (or to discard / release). Exposed for tests. */
  public runClaimedJob(job: ClaimedJob): Promise<void> {
    this.startExecution(job);
    return this.active.get(job.id)!.done;
  }

  private abort(exec: Execution, reason: AbortReason): void {
    if (exec.abortReason) return;
    exec.abortReason = reason;
    exec.controller.abort(reason);
  }

  private async execute(exec: Execution): Promise<void> {
    const { job } = exec;
    const def = this.o.registry.get(job.kind);

    // Validate again at claim: an invalid payload is a permanent failure (DEAD, PAYLOAD_INVALID).
    let payload: unknown;
    try {
      if (!def) throw new Error("unknown kind");
      payload = this.o.registry.validate(job.kind, job.payloadVersion, job.payload).payload;
    } catch {
      await this.recordFailure(exec, { code: "PAYLOAD_INVALID", message: null, retryable: false });
      return;
    }

    let lastRenewalAt = this.o.now();
    let heartbeatInFlight = false;
    const heartbeat = setInterval(() => {
      if (exec.abortReason) return;
      if (this.o.now() - lastRenewalAt >= this.o.renewalDeadlineMs) {
        this.abort(exec, "RENEWAL_TIMEOUT");
        return;
      }
      if (heartbeatInFlight) return;
      heartbeatInFlight = true;
      this.o.store
        .heartbeat(job, this.o.leaseMs)
        .then((ok) => {
          if (ok) lastRenewalAt = this.o.now();
          else this.abort(exec, "LEASE_LOST");
        })
        .catch(() => {
          if (this.o.now() - lastRenewalAt >= this.o.renewalDeadlineMs) this.abort(exec, "RENEWAL_TIMEOUT");
        })
        .finally(() => {
          heartbeatInFlight = false;
        });
    }, Math.min(this.o.heartbeatIntervalMs, Math.max(1, Math.floor(this.o.renewalDeadlineMs / 3))));
    heartbeat.unref?.();
    const timeout = setTimeout(() => this.abort(exec, "HANDLER_TIMEOUT"), def!.timeoutMs);
    timeout.unref?.();

    const aborted = new Promise<"aborted">((resolve) => {
      exec.controller.signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });

    let outcome: { ok: true } | { ok: false; error: ClassifiedJobError } | "aborted";
    try {
      const handlerPromise = def!
        .handler({ jobId: job.id, kind: job.kind, payload, signal: exec.controller.signal, db: this.o.handlerDb })
        .then(() => ({ ok: true as const }))
        .catch((err: unknown) => ({ ok: false as const, error: classifyJobError(err) }));
      outcome = await Promise.race([handlerPromise, aborted]);
      // A handler that settled first wins even if an abort fired in the same tick.
      if (outcome === "aborted" && exec.abortReason === null) outcome = await handlerPromise;
    } finally {
      clearInterval(heartbeat);
      clearTimeout(timeout);
    }

    if (outcome === "aborted") {
      const reason = exec.abortReason as AbortReason;
      if (reason === "LEASE_LOST" || reason === "RENEWAL_TIMEOUT") {
        // The lease is (or may be) gone: discard the result, never write.
        this.log({ event: "jobs.lease_lost", jobId: job.id, kind: job.kind, reason });
        return;
      }
      if (reason === "SHUTDOWN") return; // stop() sends the fenced release.
      await this.recordFailure(exec, { code: "HANDLER_TIMEOUT", message: null, retryable: true });
      return;
    }

    if (outcome.ok) {
      exec.resultSent = true;
      try {
        const matched = await this.o.store.complete(job);
        if (!matched) this.log({ event: "jobs.stale_result_discarded", jobId: job.id, kind: job.kind });
      } catch (err) {
        // The lease will expire and the sweep retries the job (at-least-once).
        this.log({ event: "jobs.result_write_failed", jobId: job.id, kind: job.kind, reason: jobFailureReason(err) });
      }
      return;
    }
    await this.recordFailure(exec, outcome.error);
  }

  private async recordFailure(exec: Execution, error: ClassifiedJobError): Promise<void> {
    const { job } = exec;
    exec.resultSent = true;
    let result;
    try {
      result = await this.o.store.fail(job, error, computeBackoffMs(job.attempts, this.o.random));
    } catch (err) {
      this.log({ event: "jobs.result_write_failed", jobId: job.id, kind: job.kind, reason: jobFailureReason(err) });
      return;
    }
    if (!result) {
      this.log({ event: "jobs.stale_result_discarded", jobId: job.id, kind: job.kind });
      return;
    }
    this.log({ event: "jobs.failed", jobId: job.id, kind: job.kind, code: error.code, status: result.status });
    if (result.status === "DEAD") await this.reportDead(job.id, job.kind, error.code);
  }

  private async reportDead(id: string, kind: string, code: string): Promise<void> {
    this.log({ event: "jobs.dead", jobId: id, kind, code });
    if (!this.o.onDead) return;
    try {
      await this.o.onDead({ id, kind, code });
    } catch (err) {
      this.log({ event: "jobs.dead_audit_failed", jobId: id, reason: jobFailureReason(err) });
    }
  }

  // --------------------------------------------------------------- shutdown

  /**
   * Graceful stop (spec 6.9): stop claiming, the sweep and the scheduler; wait up to the grace period;
   * abort what is left, wait up to releaseWaitMs, then send the fenced release (attempt -1) for every
   * execution that never sent a result. Returns how many jobs were released.
   */
  public async stop(): Promise<number> {
    if (!this.running) return 0;
    this.stopping = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.pollTimer = this.sweepTimer = this.schedulerTimer = null;

    const all = [...this.active.values()];
    await Promise.race([Promise.allSettled(all.map((e) => e.done)), delay(this.o.shutdownGraceMs)]);

    const remaining = [...this.active.values()];
    for (const e of remaining) this.abort(e, "SHUTDOWN");
    await Promise.race([Promise.allSettled(remaining.map((e) => e.done)), delay(this.o.releaseWaitMs)]);

    let released = 0;
    for (const e of remaining) {
      if (e.resultSent || e.abortReason !== "SHUTDOWN") continue;
      try {
        if (await this.o.store.release(e.job)) {
          released += 1;
          this.log({ event: "jobs.released", jobId: e.job.id, kind: e.job.kind });
        } else {
          this.log({ event: "jobs.stale_result_discarded", jobId: e.job.id, kind: e.job.kind });
        }
      } catch (err) {
        // The lease expires and the sweep takes over; the attempt stays consumed.
        this.log({ event: "jobs.release_failed", jobId: e.job.id, kind: e.job.kind, reason: jobFailureReason(err) });
      }
    }
    this.running = false;
    this.log({ event: "jobs.runner_stopped", released });
    return released;
  }
}
