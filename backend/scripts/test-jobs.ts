/**
 * Stage 5 job queue tests.
 *
 * Groups:
 *   C, R, E, B, F, A, L, S, P, D, G, I, H: no database access (fakes, mocks, SQL text inspection).
 *   M*: REAL PostgreSQL on dsh_gateway_test, once migration 0008 is applied (spec 6.12). While the
 *       jobs table is missing they are reported as SKIPPED, never as passed. Every M test checks the
 *       database identity first. Rows are committed only under a random queue name per run (plus the
 *       daily jobs.purge rows two tests create and delete) and are deleted afterwards; the admin
 *       retry/cancel test runs inside a transaction that is rolled back, so its audit rows never persist.
 *
 * Run through scripts/test-env.sh like every other suite (never dsh_db).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express, { NextFunction, Request, Response } from "express";
import { Pool } from "pg";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  parseJobLeaseMs,
  parseJobPollMaxMs,
  parseJobRunnerConcurrency,
  parseJobRunnerEnabled,
} from "../src/config/env";
import { env } from "../src/config/env";
import { db as appDb, pool as appPool } from "../src/db/client";
import { users } from "../src/db/schema";
import { getPaymentWorkerStatus, runPaymentWorkerOnce } from "../src/services/payments/mpesa/worker";
import { createAdminJobsRouter, createDrizzleAdminJobsStore, toAdminJobView, type AdminJobsStore, type AdminActionContext } from "../src/routes/admin-jobs";
import type { DbExecutor } from "../src/services/auth/audit.service";
import { hasPermission } from "../src/services/auth/permissions";
import {
  classifyJobError,
  JobEnqueueError,
  JobError,
  jobFailureReason,
  JobsTableMissingError,
  MAX_SAFE_MESSAGE_LENGTH,
} from "../src/services/jobs/errors";
import { jobsPurgeDefinition, PURGE_SQL, purgeTerminalJobs } from "../src/services/jobs/handlers/jobs-purge";
import {
  CLAIM_SQL,
  COMPLETE_SQL,
  computeBackoffMs,
  ENQUEUE_DAILY_SQL,
  enqueueJob,
  FAIL_SQL,
  HEARTBEAT_SQL,
  PgJobStore,
  RELEASE_SQL,
  SWEEP_SQL,
  type JobStore,
} from "../src/services/jobs/queue.service";
import { estimateJsonbTextBytes, isSecretLikeKey, JobRegistry, MAX_PAYLOAD_BYTES } from "../src/services/jobs/registry";
import { JobRunner, type JobLogEvent } from "../src/services/jobs/runner";
import { createDefaultJobRegistry, createJobControlPool, createJobRuntime, JOB_CONTROL_POOL_MAX } from "../src/services/jobs/runtime";
import { runSchedulerTick } from "../src/services/jobs/scheduler";
import {
  defineJobKind,
  type ClaimedJob,
  type FailOutcome,
  type JobHandler,
  type JobStatus,
  type QueryRunner,
  type SweptJob,
  type TransactionalPool,
} from "../src/services/jobs/types";

const SRC = path.resolve(__dirname, "../src");
const DB_DETAIL = "relation \"secret_table\" violates constraint; phone 254712345678";

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

interface FakeRow {
  id: string;
  queue: string;
  kind: string;
  payloadVersion: number;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  releaseCount: number;
  leaseToken: string | null;
  runAt: number;
  completedAt: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  dedupeKey: string | null;
}

/**
 * In-memory JobStore that applies the same fences as the SQL (status RUNNING + matching token).
 * It tests the RUNNER's use of the store, not PostgreSQL; the SQL itself is inspected separately.
 */
class FakeJobStore implements JobStore {
  public rows = new Map<string, FakeRow>();
  public calls: string[] = [];
  public failNext: Partial<Record<keyof JobStore, Error>> = {};
  public heartbeatResult: "ok" | "lost" | "throw" = "ok";

  public add(partial: Partial<FakeRow> & { kind: string; queue?: string }): FakeRow {
    const row: FakeRow = {
      id: randomUUID(),
      queue: "test",
      payloadVersion: 1,
      payload: {},
      status: "QUEUED",
      attempts: 0,
      maxAttempts: 3,
      releaseCount: 0,
      leaseToken: null,
      runAt: 0,
      completedAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      dedupeKey: null,
      ...partial,
    };
    this.rows.set(row.id, row);
    return row;
  }

  private throwIfSet(op: keyof JobStore): void {
    const e = this.failNext[op];
    if (e) {
      delete this.failNext[op];
      throw e;
    }
  }

  private fenced(job: ClaimedJob): FakeRow | null {
    const r = this.rows.get(job.id);
    return r && r.status === "RUNNING" && r.leaseToken === job.leaseToken ? r : null;
  }

  public async claim(queue: string, known: string[], limit: number): Promise<ClaimedJob[]> {
    this.calls.push("claim");
    this.throwIfSet("claim");
    const out: ClaimedJob[] = [];
    for (const r of this.rows.values()) {
      if (out.length >= limit) break;
      if (r.queue !== queue || !["QUEUED", "FAILED_RETRYABLE"].includes(r.status)) continue;
      if (r.attempts >= r.maxAttempts || !known.includes(`${r.kind}:${r.payloadVersion}`)) continue;
      r.status = "RUNNING";
      r.leaseToken = randomUUID();
      r.attempts += 1;
      out.push({ id: r.id, queue: r.queue, kind: r.kind, payloadVersion: r.payloadVersion, payload: r.payload, attempts: r.attempts, maxAttempts: r.maxAttempts, leaseToken: r.leaseToken });
    }
    return out;
  }

  public async heartbeat(job: ClaimedJob): Promise<boolean> {
    this.calls.push("heartbeat");
    if (this.heartbeatResult === "throw") throw Object.assign(new Error(DB_DETAIL), { code: "ECONNREFUSED" });
    if (this.heartbeatResult === "lost") return false;
    return this.fenced(job) !== null;
  }

  public async complete(job: ClaimedJob): Promise<boolean> {
    this.calls.push("complete");
    this.throwIfSet("complete");
    const r = this.fenced(job);
    if (!r) return false;
    Object.assign(r, { status: "SUCCEEDED", leaseToken: null, completedAt: Date.now(), lastErrorCode: null, lastErrorMessage: null });
    return true;
  }

  public async fail(job: ClaimedJob, error: { code: string; message: string | null; retryable: boolean }, backoffMs: number): Promise<FailOutcome | null> {
    this.calls.push(`fail:${error.code}`);
    this.throwIfSet("fail");
    const r = this.fenced(job);
    if (!r) return null;
    const retry = error.retryable && r.attempts < r.maxAttempts;
    Object.assign(r, {
      status: retry ? "FAILED_RETRYABLE" : "DEAD",
      completedAt: retry ? null : Date.now(),
      runAt: retry ? Date.now() + backoffMs : r.runAt,
      leaseToken: null,
      lastErrorCode: error.code,
      lastErrorMessage: error.message,
    });
    return { status: r.status as "FAILED_RETRYABLE" | "DEAD" };
  }

  public async release(job: ClaimedJob): Promise<boolean> {
    this.calls.push("release");
    this.throwIfSet("release");
    const r = this.fenced(job);
    if (!r || r.attempts < 1) return false;
    Object.assign(r, { status: "QUEUED", attempts: r.attempts - 1, releaseCount: r.releaseCount + 1, leaseToken: null, lastErrorCode: "RELEASED_ON_SHUTDOWN", lastErrorMessage: null });
    return true;
  }

  /** Test helper: what the expired-lease sweep does to a RUNNING row. */
  public expireLease(id: string): void {
    const r = this.rows.get(id)!;
    const dead = r.attempts >= r.maxAttempts;
    Object.assign(r, { status: dead ? "DEAD" : "FAILED_RETRYABLE", completedAt: dead ? Date.now() : null, leaseToken: null, lastErrorCode: "LEASE_EXPIRED" });
  }

  public async sweep(): Promise<SweptJob[]> {
    this.calls.push("sweep");
    this.throwIfSet("sweep");
    return [];
  }

  public async enqueueDaily(input: { queue: string; kind: string; version: number; payload: Record<string, unknown> }): Promise<boolean> {
    this.calls.push("enqueueDaily");
    this.throwIfSet("enqueueDaily");
    const key = `${input.kind}:2026-12-26`;
    if ([...this.rows.values()].some((r) => r.dedupeKey === key)) return false;
    this.add({ kind: input.kind, queue: input.queue, payload: input.payload, dedupeKey: key });
    return true;
  }
}

/** A QueryRunner that records SQL and returns scripted results. */
class RecordingRunner implements QueryRunner {
  public queries: Array<{ text: string; values: unknown[] }> = [];
  constructor(private readonly respond: (text: string, values: unknown[]) => { rows: Record<string, unknown>[]; rowCount: number | null } = () => ({ rows: [], rowCount: 0 })) {}
  public async query<R extends Record<string, unknown>>(text: string, values: unknown[] = []): Promise<{ rows: R[]; rowCount: number | null }> {
    this.queries.push({ text, values });
    return this.respond(text, values) as { rows: R[]; rowCount: number | null };
  }
}

const noDb: TransactionalPool = {
  query: async () => {
    throw new Error("handler db must not be used in this test");
  },
  connect: async () => {
    throw new Error("handler db must not be used in this test");
  },
};

function testRegistry(handlers: Record<string, JobHandler<unknown>>, timeoutMs = 2_000): JobRegistry {
  return new JobRegistry(
    Object.entries(handlers).map(([kind, handler]) =>
      defineJobKind({ kind, queue: "test", currentVersion: 1, versions: { 1: z.object({ n: z.number().optional() }).strict() }, handler, timeoutMs, maxAttempts: 3 })
    )
  );
}

function makeRunner(store: FakeJobStore, registry: JobRegistry, extra: Partial<ConstructorParameters<typeof JobRunner>[0]> = {}) {
  const logs: JobLogEvent[] = [];
  const dead: Array<{ id: string; kind: string; code: string }> = [];
  const runner = new JobRunner({
    store,
    registry,
    handlerDb: noDb,
    owner: "test-owner",
    concurrency: 2,
    leaseMs: 600,
    pollMaxMs: 1_000,
    heartbeatIntervalMs: 40,
    renewalDeadlineMs: 200,
    shutdownGraceMs: 80,
    releaseWaitMs: 80,
    sweepIntervalMs: 60_000,
    schedulerIntervalMs: 60_000,
    random: () => 0.5,
    logger: (e) => logs.push(e),
    onDead: async (j) => {
      dead.push(j);
    },
    ...extra,
  });
  return { runner, logs, dead };
}

async function claimOne(store: FakeJobStore, registry: JobRegistry): Promise<ClaimedJob> {
  const [job] = await store.claim("test", registry.knownKindVersions("test"), 1);
  assert.ok(job, "expected a claimable job");
  return job;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

test("C1 env: JOB_RUNNER_ENABLED defaults to false; strict true/false only", () => {
  assert.equal(parseJobRunnerEnabled(undefined), false);
  assert.equal(parseJobRunnerEnabled(""), false);
  assert.equal(parseJobRunnerEnabled("false"), false);
  assert.equal(parseJobRunnerEnabled("true"), true);
  for (const bad of ["1", "yes", "on", "enabled"]) assert.throws(() => parseJobRunnerEnabled(bad), /JOB_RUNNER_ENABLED/);
});

test("C2 env: concurrency, lease and poll bounds and defaults", () => {
  assert.equal(parseJobRunnerConcurrency(undefined), 2);
  assert.equal(parseJobRunnerConcurrency("4"), 4);
  for (const bad of ["0", "5", "2.5", "x"]) assert.throws(() => parseJobRunnerConcurrency(bad));
  assert.equal(parseJobLeaseMs(undefined), 60_000);
  assert.throws(() => parseJobLeaseMs("29999"));
  assert.throws(() => parseJobLeaseMs("300001"));
  assert.equal(parseJobPollMaxMs(undefined), 15_000);
  assert.throws(() => parseJobPollMaxMs("999"));
  assert.throws(() => parseJobPollMaxMs("60001"));
});

test("C3 runtime disabled by default: nothing created, nothing connects, connection string never read", async () => {
  let connRead = false;
  let poolRead = false;
  const rt = createJobRuntime({
    enabled: parseJobRunnerEnabled(undefined),
    concurrency: 2,
    leaseMs: 60_000,
    pollMaxMs: 15_000,
    connectionString: () => {
      connRead = true;
      return "postgres://unused";
    },
    appPool: () => {
      poolRead = true;
      return noDb;
    },
  });
  await rt.ready();
  rt.start();
  await rt.shutdown();
  assert.equal(rt.enabled, false);
  assert.equal(rt.runner, null);
  assert.equal(connRead, false);
  assert.equal(poolRead, false);
});

test("C4 runtime enabled: startup refused when the jobs table is missing (mock app pool)", async () => {
  const pool = new RecordingRunner(() => ({ rows: [{ present: false }], rowCount: 1 }));
  const rt = createJobRuntime({
    enabled: true,
    concurrency: 2,
    leaseMs: 60_000,
    pollMaxMs: 15_000,
    connectionString: () => "postgres://unused",
    appPool: () => ({ ...noDb, query: pool.query.bind(pool) }),
  });
  await assert.rejects(rt.ready(), JobsTableMissingError);
  assert.match(pool.queries[0].text, /to_regclass\('public\.jobs'\)/);
  assert.equal(rt.runner, null);
});

test("C5 runtime enabled: start/shutdown with an injected store creates one runner and closes its store", async () => {
  const store = new FakeJobStore();
  let closed = 0;
  const rt = createJobRuntime({
    enabled: true,
    concurrency: 1,
    leaseMs: 60_000,
    pollMaxMs: 15_000,
    connectionString: () => "postgres://unused",
    appPool: () => noDb,
    logger: () => undefined,
    createStore: () => ({ store, close: async () => void (closed += 1) }),
  });
  rt.start();
  assert.ok(rt.runner?.isRunning);
  await rt.shutdown();
  assert.equal(rt.runner, null);
  assert.equal(closed, 1);
});

// ---------------------------------------------------------------------------------------------
// Registry and payload validation
// ---------------------------------------------------------------------------------------------

test("R1 registry: unknown kind and unsupported version are rejected", () => {
  const reg = createDefaultJobRegistry();
  assert.deepEqual(reg.kinds(), ["jobs.purge"]);
  assert.deepEqual(reg.knownKindVersions(), ["jobs.purge:1"]);
  assert.throws(() => reg.validate("payments.reconcile", 1, {}), (e: unknown) => e instanceof JobEnqueueError && e.code === "KIND_UNKNOWN");
  assert.throws(() => reg.validate("jobs.purge", 2, {}), (e: unknown) => e instanceof JobEnqueueError && e.code === "VERSION_UNSUPPORTED");
  assert.throws(() => reg.validate("jobs.purge", 1.5, {}), (e: unknown) => e instanceof JobEnqueueError && e.code === "VERSION_UNSUPPORTED");
});

test("R2 registry: payload must be an object and match the strict schema", () => {
  const reg = createDefaultJobRegistry();
  for (const bad of [null, [], "x", 3]) {
    assert.throws(() => reg.validate("jobs.purge", 1, bad), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_NOT_OBJECT");
  }
  assert.throws(() => reg.validate("jobs.purge", 1, { extra: 1 }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_INVALID");
  assert.deepEqual(reg.validate("jobs.purge", undefined, {}), { version: 1, payload: {} });
});

test("R3 registry: secret-like keys are rejected at any depth (depth 3 included)", () => {
  const reg = testRegistry({ "t.secret": async () => undefined });
  for (const k of ["password", "Passwd", "client_secret", "access_token", "api_key", "apikey", "private_key", "Authorization", "cookie", "passkey", "key"]) {
    assert.ok(isSecretLikeKey(k), k);
  }
  for (const k of ["id", "userId", "monkey_count", "keyboard"]) assert.equal(isSecretLikeKey(k), false, k);
  assert.throws(
    () => reg.validate("t.secret", 1, { a: { b: { token: "x" } } }),
    (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_SECRET_FIELD" && !e.message.includes("x")
  );
  assert.throws(() => reg.validate("t.secret", 1, { a: [{ b: [{ password: 1 }] }] }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_SECRET_FIELD");
});

test("R4 registry: payload size limit (jsonb text estimate) and nesting depth", () => {
  const reg = new JobRegistry([
    defineJobKind({ kind: "t.big", queue: "test", currentVersion: 1, versions: { 1: z.record(z.string(), z.unknown()) }, handler: async () => undefined, timeoutMs: 1000, maxAttempts: 3 }),
  ]);
  assert.equal(estimateJsonbTextBytes({ a: 1, b: 2 }), JSON.stringify({ a: 1, b: 2 }).length + 3);
  const ok = { s: "x".repeat(MAX_PAYLOAD_BYTES - 20) };
  assert.ok(estimateJsonbTextBytes(ok) <= MAX_PAYLOAD_BYTES);
  reg.validate("t.big", 1, ok);
  assert.throws(() => reg.validate("t.big", 1, { s: "x".repeat(MAX_PAYLOAD_BYTES) }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_TOO_LARGE");
  let deep: Record<string, unknown> = { v: 1 };
  for (let i = 0; i < 12; i++) deep = { n: deep };
  assert.throws(() => reg.validate("t.big", 1, deep), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_TOO_DEEP");
});

test("R5 registry: invalid definitions are refused", () => {
  const base = { queue: "test", currentVersion: 1, versions: { 1: z.object({}) }, handler: async () => undefined, timeoutMs: 1000, maxAttempts: 3 };
  assert.throws(() => new JobRegistry([defineJobKind({ ...base, kind: "Bad Kind" })]));
  assert.throws(() => new JobRegistry([defineJobKind({ ...base, kind: "a" }), defineJobKind({ ...base, kind: "a" })]));
  assert.throws(() => new JobRegistry([defineJobKind({ ...base, kind: "a", currentVersion: 2 })]));
  assert.throws(() => new JobRegistry([defineJobKind({ ...base, kind: "a", maxAttempts: 26 })]));
});

test("R6 enqueueJob: validates before SQL, inserts with ON CONFLICT DO NOTHING, maps CHECK violations to a code", async () => {
  const reg = createDefaultJobRegistry();
  const db = new RecordingRunner(() => ({ rows: [{ id: "11111111-1111-4111-8111-111111111111" }], rowCount: 1 }));
  assert.equal(await enqueueJob(db, reg, { kind: "jobs.purge", payload: {}, dedupeKey: "k1" }), "11111111-1111-4111-8111-111111111111");
  assert.match(db.queries[0].text, /ON CONFLICT DO NOTHING/);
  assert.deepEqual(db.queries[0].values.slice(0, 4), ["maintenance", "jobs.purge", 1, "{}"]);

  const before = db.queries.length;
  await assert.rejects(enqueueJob(db, reg, { kind: "jobs.purge", payload: { token: "t" } }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_SECRET_FIELD");
  await assert.rejects(enqueueJob(db, reg, { kind: "nope", payload: {} }), (e: unknown) => e instanceof JobEnqueueError && e.code === "KIND_UNKNOWN");
  await assert.rejects(enqueueJob(db, reg, { kind: "jobs.purge", payload: {}, dedupeKey: "" }), (e: unknown) => e instanceof JobEnqueueError && e.code === "DEDUPE_KEY_INVALID");
  await assert.rejects(enqueueJob(db, reg, { kind: "jobs.purge", payload: {}, delayMs: -1 }), (e: unknown) => e instanceof JobEnqueueError && e.code === "DELAY_INVALID");
  assert.equal(db.queries.length, before, "rejected jobs never reach SQL");

  const dup = new RecordingRunner(() => ({ rows: [], rowCount: 0 }));
  assert.equal(await enqueueJob(dup, reg, { kind: "jobs.purge", payload: {}, dedupeKey: "k1" }), null);

  const check = new RecordingRunner(() => {
    throw Object.assign(new Error(DB_DETAIL), { code: "23514" });
  });
  await assert.rejects(enqueueJob(check, reg, { kind: "jobs.purge", payload: {} }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_REJECTED_BY_DATABASE" && !e.message.includes("secret_table"));
});

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

test("E1 errors: JobError keeps code and safe message; anything else becomes UNHANDLED with no message", () => {
  assert.deepEqual(classifyJobError(new JobError("UPSTREAM_DOWN", "Upstream unavailable.", { retryable: true })), { code: "UPSTREAM_DOWN", message: "Upstream unavailable.", retryable: true });
  assert.deepEqual(classifyJobError(new JobError("BAD_INPUT", null, { retryable: false })), { code: "BAD_INPUT", message: null, retryable: false });
  for (const thrown of [new Error(DB_DETAIL), Object.assign(new Error(DB_DETAIL), { code: "23505" }), "string", 42, null, undefined, { message: DB_DETAIL }]) {
    assert.deepEqual(classifyJobError(thrown), { code: "UNHANDLED", message: null, retryable: true });
  }
  assert.throws(() => new JobError("lower_case", null, { retryable: true }));
  assert.equal(new JobError("LONG", "x".repeat(1000), { retryable: true }).safeMessage!.length, MAX_SAFE_MESSAGE_LENGTH);
});

test("E2 errors: failure reasons are codes only, never messages", () => {
  assert.equal(jobFailureReason(Object.assign(new Error(DB_DETAIL), { code: "57014" })), "timeout");
  assert.equal(jobFailureReason(Object.assign(new Error(DB_DETAIL), { code: "23505" })), "query_error_23505");
  assert.equal(jobFailureReason(Object.assign(new Error(DB_DETAIL), { code: "ECONNREFUSED" })), "connect");
  assert.equal(jobFailureReason(new Error("timeout exceeded when trying to connect")), "connect_timeout");
  assert.equal(jobFailureReason(new Error(DB_DETAIL)), "error");
  assert.equal(jobFailureReason(undefined), "error");
});

// ---------------------------------------------------------------------------------------------
// Backoff and SQL fencing (SQL text inspection, no database)
// ---------------------------------------------------------------------------------------------

test("B1 backoff: min(2^attempts x 5 s, 1 h) with +/-20 % jitter", () => {
  assert.equal(computeBackoffMs(1, () => 0.5), 10_000);
  assert.equal(computeBackoffMs(3, () => 0.5), 40_000);
  assert.equal(computeBackoffMs(1, () => 0), 8_000);
  assert.equal(computeBackoffMs(1, () => 0.999999), 12_000);
  assert.equal(computeBackoffMs(20, () => 0.5), 3_600_000);
  assert.ok(computeBackoffMs(20, () => 0.999999) <= 3_600_000 * 1.2);
  for (let a = 0; a < 15; a++) {
    const v = computeBackoffMs(a);
    const base = Math.min(5_000 * 2 ** a, 3_600_000);
    assert.ok(v >= base * 0.8 - 1 && v <= base * 1.2 + 1, `attempt ${a}: ${v}`);
  }
});

test("F1 SQL: claim takes +1 attempt, SKIP LOCKED in a MATERIALIZED CTE, known pairs only, fresh token", () => {
  assert.match(CLAIM_SQL, /WITH picked AS MATERIALIZED/);
  assert.match(CLAIM_SQL, /FOR UPDATE SKIP LOCKED/);
  assert.match(CLAIM_SQL, /attempts < max_attempts/);
  assert.match(CLAIM_SQL, /\(kind \|\| ':' \|\| payload_version\) = ANY\(\$2::text\[\]\)/);
  assert.match(CLAIM_SQL, /status IN \('QUEUED','FAILED_RETRYABLE'\) AND run_at <= now\(\)/);
  assert.match(CLAIM_SQL, /lease_token = gen_random_uuid\(\)/);
  assert.match(CLAIM_SQL, /attempts = j\.attempts \+ 1/);
  assert.doesNotMatch(CLAIM_SQL, /RETURNING j\.\*/, "claim must not return every column");
});

test("F2 SQL: heartbeat, completion, failure and release are all fenced by status RUNNING + lease token", () => {
  const fence = /WHERE id = \$1 AND status = 'RUNNING' AND lease_token = \$2/;
  for (const [name, q] of Object.entries({ HEARTBEAT_SQL, COMPLETE_SQL, FAIL_SQL, RELEASE_SQL })) assert.match(q, fence, name);
  assert.doesNotMatch(HEARTBEAT_SQL + COMPLETE_SQL + FAIL_SQL, /attempts\s*=/, "success, failure and heartbeat never change attempts");
  assert.match(RELEASE_SQL, /attempts = attempts - 1/);
  assert.match(RELEASE_SQL, /AND attempts >= 1/);
  assert.match(RELEASE_SQL, /release_count = release_count \+ 1/);
  assert.match(RELEASE_SQL, /'RELEASED_ON_SHUTDOWN'/);
  assert.match(FAIL_SQL, /\$3::boolean AND attempts < max_attempts THEN 'FAILED_RETRYABLE'/);
  for (const q of [COMPLETE_SQL, FAIL_SQL, RELEASE_SQL]) assert.match(q, /lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL/);
});

test("F3 SQL: sweep consumes the attempt and sends the last attempt to DEAD, never FAILED_RETRYABLE", () => {
  assert.match(SWEEP_SQL, /WHERE status = 'RUNNING' AND lease_expires_at < now\(\)/);
  assert.match(SWEEP_SQL, /CASE WHEN attempts >= max_attempts THEN 'DEAD'::job_status ELSE 'FAILED_RETRYABLE'::job_status END/);
  assert.match(SWEEP_SQL, /completed_at = CASE WHEN attempts >= max_attempts THEN now\(\) END/);
  assert.doesNotMatch(SWEEP_SQL, /attempts\s*=\s*attempts/);
  assert.match(SWEEP_SQL, /'LEASE_EXPIRED'/);
});

test("F4 PgJobStore: passes the execution's own id and token; 0 rows means stale", async () => {
  const job: ClaimedJob = { id: "a", queue: "q", kind: "k", payloadVersion: 1, payload: {}, attempts: 1, maxAttempts: 3, leaseToken: "tok-1" };
  const zero = new RecordingRunner(() => ({ rows: [], rowCount: 0 }));
  const store = new PgJobStore(zero);
  assert.equal(await store.heartbeat(job, 60_000), false);
  assert.equal(await store.complete(job), false);
  assert.equal(await store.release(job), false);
  assert.equal(await store.fail(job, { code: "X_FAIL", message: null, retryable: true }, 1000), null);
  for (const q of zero.queries) assert.deepEqual(q.values.slice(0, 2), ["a", "tok-1"]);
  const fail = zero.queries[3];
  assert.deepEqual(fail.values, ["a", "tok-1", true, 1000, "X_FAIL", null]);

  const one = new PgJobStore(new RecordingRunner(() => ({ rows: [{ status: "DEAD" }], rowCount: 1 })));
  assert.equal(await one.complete(job), true);
  assert.deepEqual(await one.fail(job, { code: "X_FAIL", message: null, retryable: false }, 0), { status: "DEAD" });

  const claimDb = new RecordingRunner(() => ({ rows: [], rowCount: 0 }));
  assert.deepEqual(await new PgJobStore(claimDb).claim("q", [], 2, "o", 60_000), [], "no known kinds: no query");
  assert.equal(claimDb.queries.length, 0);
  await new PgJobStore(claimDb).claim("q", ["jobs.purge:1"], 2, "owner", 60_000);
  assert.deepEqual(claimDb.queries[0].values, ["q", ["jobs.purge:1"], 2, "owner", 60_000]);
});

test("F5 scheduler SQL: daily key from database UTC date, ON CONFLICT DO NOTHING", () => {
  assert.match(ENQUEUE_DAILY_SQL, /to_char\(now\(\) AT TIME ZONE 'UTC', 'YYYY-MM-DD'\)/);
  assert.match(ENQUEUE_DAILY_SQL, /ON CONFLICT DO NOTHING/);
  assert.doesNotMatch(ENQUEUE_DAILY_SQL, /new Date|Date\.now/);
});

// ---------------------------------------------------------------------------------------------
// Runner: attempt accounting, fencing, heartbeat, timeout, shutdown (fake store)
// ---------------------------------------------------------------------------------------------

test("A1 success: complete recorded, attempts unchanged from the claim (+1)", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.ok": async () => undefined });
  const row = store.add({ kind: "t.ok" });
  const { runner } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.equal(row.status, "SUCCEEDED");
  assert.equal(row.attempts, 1);
  assert.equal(row.leaseToken, null);
});

test("A2 retryable failure: FAILED_RETRYABLE with backoff, attempts unchanged; last attempt goes DEAD and is audited", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.flaky": async () => { throw new JobError("UPSTREAM_DOWN", "Upstream unavailable.", { retryable: true }); } });
  const row = store.add({ kind: "t.flaky" });
  const { runner, dead } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.equal(row.status, "FAILED_RETRYABLE");
  assert.equal(row.attempts, 1);
  assert.equal(row.lastErrorCode, "UPSTREAM_DOWN");
  assert.ok(row.runAt > Date.now() + 5_000);
  row.runAt = 0;
  await runner.runClaimedJob(await claimOne(store, reg));
  row.runAt = 0;
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.equal(row.status, "DEAD");
  assert.equal(row.attempts, 3);
  assert.deepEqual(dead, [{ id: row.id, kind: "t.flaky", code: "UPSTREAM_DOWN" }]);
  assert.equal((await store.claim("test", reg.knownKindVersions("test"), 1)).length, 0, "DEAD at max_attempts is never claimed");
});

test("A3 permanent failure and plain Error: DEAD vs UNHANDLED without the exception text", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({
    "t.perm": async () => { throw new JobError("BAD_INPUT", null, { retryable: false }); },
    "t.crash": async () => { throw new Error(DB_DETAIL); },
  });
  const perm = store.add({ kind: "t.perm" });
  const crash = store.add({ kind: "t.crash" });
  const { runner, logs, dead } = makeRunner(store, reg);
  const [a, b] = await store.claim("test", reg.knownKindVersions("test"), 2);
  await Promise.all([runner.runClaimedJob(a), runner.runClaimedJob(b)]);
  assert.equal(perm.status, "DEAD");
  assert.equal(perm.attempts, 1);
  assert.equal(crash.status, "FAILED_RETRYABLE");
  assert.equal(crash.lastErrorCode, "UNHANDLED");
  assert.equal(crash.lastErrorMessage, null);
  assert.equal(dead.length, 1);
  assert.doesNotMatch(JSON.stringify(logs), /secret_table|254712345678/);
});

test("A4 invalid payload at claim: permanent DEAD with PAYLOAD_INVALID; handler never runs", async () => {
  const store = new FakeJobStore();
  let ran = false;
  const reg = testRegistry({ "t.v": async () => void (ran = true) });
  const row = store.add({ kind: "t.v", payload: { n: "not a number", password: "x" } });
  const { runner, dead } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.equal(ran, false);
  assert.equal(row.status, "DEAD");
  assert.equal(row.lastErrorCode, "PAYLOAD_INVALID");
  assert.equal(dead[0].code, "PAYLOAD_INVALID");
});

test("A5 unknown kind:version pairs are never claimed", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.ok": async () => undefined });
  store.add({ kind: "t.future" });
  store.add({ kind: "t.ok", payloadVersion: 2 });
  assert.equal((await store.claim("test", reg.knownKindVersions("test"), 5)).length, 0);
});

test("L1 stale result: a completion after the lease moved on affects nothing and is logged as discarded", async () => {
  const store = new FakeJobStore();
  let release!: () => void;
  const reg = testRegistry({ "t.slow": () => new Promise<void>((r) => (release = r)) });
  const row = store.add({ kind: "t.slow" });
  // Heartbeat interval longer than the test so only the fence decides.
  const { runner, logs } = makeRunner(store, reg, { heartbeatIntervalMs: 5_000, renewalDeadlineMs: 5_500, leaseMs: 6_000 });
  const done = runner.runClaimedJob(await claimOne(store, reg));
  await sleep(10);
  store.expireLease(row.id); // sweep took it
  const [reclaimed] = await store.claim("test", reg.knownKindVersions("test"), 1); // another worker
  release();
  await done;
  assert.equal(row.status, "RUNNING");
  assert.equal(row.leaseToken, reclaimed.leaseToken, "newer execution untouched");
  assert.equal(row.attempts, 2);
  assert.ok(logs.some((l) => l.event === "jobs.stale_result_discarded"));
});

test("L2 heartbeat renews while the handler runs past several heartbeat intervals", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.long": () => sleep(250) });
  const row = store.add({ kind: "t.long" });
  const { runner } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.ok(store.calls.filter((c) => c === "heartbeat").length >= 3);
  assert.equal(row.status, "SUCCEEDED");
});

test("L3 lease lost (heartbeat 0 rows): handler aborted, result discarded, nothing written", async () => {
  const store = new FakeJobStore();
  let sawAbort = false;
  const reg = testRegistry({
    "t.lost": ({ signal }) =>
      new Promise<void>((resolve) => signal.addEventListener("abort", () => { sawAbort = true; resolve(); })),
  });
  const row = store.add({ kind: "t.lost" });
  store.heartbeatResult = "lost";
  const { runner, logs } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.ok(sawAbort);
  assert.ok(logs.some((l) => l.event === "jobs.lease_lost" && l.reason === "LEASE_LOST"));
  assert.equal(store.calls.some((c) => c === "complete" || c.startsWith("fail:")), false);
  assert.equal(row.status, "RUNNING", "left for the sweep");
});

test("L4 renewals failing for the deadline: handler aborted with RENEWAL_TIMEOUT, no write, no exception text logged", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.dbdown": ({ signal }) => new Promise<void>((r) => signal.addEventListener("abort", () => r())) });
  store.add({ kind: "t.dbdown" });
  store.heartbeatResult = "throw";
  const { runner, logs } = makeRunner(store, reg);
  const started = Date.now();
  await runner.runClaimedJob(await claimOne(store, reg));
  const took = Date.now() - started;
  assert.ok(took >= 180 && took < 1_000, `aborted after ${took} ms (deadline 200)`);
  assert.ok(logs.some((l) => l.event === "jobs.lease_lost" && l.reason === "RENEWAL_TIMEOUT"));
  assert.equal(store.calls.some((c) => c === "complete" || c.startsWith("fail:")), false);
  assert.doesNotMatch(JSON.stringify(logs), /secret_table|254712345678/);
});

test("L5 hard timeout: handler aborted and recorded as retryable HANDLER_TIMEOUT", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.hang": () => new Promise<void>(() => undefined) }, 60);
  const row = store.add({ kind: "t.hang" });
  const { runner } = makeRunner(store, reg);
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.equal(row.status, "FAILED_RETRYABLE");
  assert.equal(row.lastErrorCode, "HANDLER_TIMEOUT");
});

test("S1 graceful shutdown: unfinished job released (attempt given back, release_count+1); finished jobs untouched", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({
    "t.quick": async () => undefined,
    "t.stuck": () => new Promise<void>(() => undefined), // ignores its signal
  });
  const quick = store.add({ kind: "t.quick" });
  const stuck = store.add({ kind: "t.stuck" });
  const { runner, logs } = makeRunner(store, reg, { pollMinMs: 10 });
  runner.start();
  for (let i = 0; i < 50 && (quick.status !== "SUCCEEDED" || stuck.status !== "RUNNING"); i++) await sleep(10);
  assert.equal(quick.status, "SUCCEEDED");
  assert.equal(stuck.status, "RUNNING");
  assert.equal(stuck.attempts, 1);
  const released = await runner.stop();
  assert.equal(released, 1);
  assert.equal(stuck.status, "QUEUED");
  assert.equal(stuck.attempts, 0);
  assert.equal(stuck.releaseCount, 1);
  assert.equal(stuck.lastErrorCode, "RELEASED_ON_SHUTDOWN");
  assert.equal(quick.status, "SUCCEEDED");
  assert.equal(store.calls.filter((c) => c === "release").length, 1);
  assert.ok(logs.some((l) => l.event === "jobs.runner_stopped"));
  const claimsAfter = store.calls.filter((c) => c === "claim").length;
  await sleep(50);
  assert.equal(store.calls.filter((c) => c === "claim").length, claimsAfter, "no claims after stop");
});

test("S2 shutdown: a handler that honours its signal within the grace period is not released", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.polite": () => sleep(30) });
  const row = store.add({ kind: "t.polite" });
  const { runner } = makeRunner(store, reg, { pollMinMs: 10, shutdownGraceMs: 500 });
  runner.start();
  for (let i = 0; i < 50 && row.status !== "RUNNING"; i++) await sleep(5);
  assert.equal(await runner.stop(), 0);
  assert.equal(row.status, "SUCCEEDED");
  assert.equal(store.calls.includes("release"), false);
});

test("S3 shutdown release is fenced: a job the sweep already took is not released and its attempt stays consumed", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.stuck": () => new Promise<void>(() => undefined) });
  const row = store.add({ kind: "t.stuck" });
  const { runner, logs } = makeRunner(store, reg, { pollMinMs: 10, heartbeatIntervalMs: 5_000, renewalDeadlineMs: 5_500, leaseMs: 6_000 });
  runner.start();
  for (let i = 0; i < 50 && row.status !== "RUNNING"; i++) await sleep(5);
  store.expireLease(row.id);
  assert.equal(await runner.stop(), 0);
  assert.equal(row.status, "FAILED_RETRYABLE");
  assert.equal(row.attempts, 1, "attempt consumed, never given back");
  assert.ok(logs.some((l) => l.event === "jobs.stale_result_discarded"));
});

test("P1 polling: concurrency is never exceeded and claims ask only for free slots", async () => {
  const store = new FakeJobStore();
  let running = 0;
  let peak = 0;
  const reg = testRegistry({
    "t.c": async () => {
      running += 1;
      peak = Math.max(peak, running);
      await sleep(30);
      running -= 1;
    },
  });
  for (let i = 0; i < 7; i++) store.add({ kind: "t.c" });
  const { runner } = makeRunner(store, reg, { concurrency: 2, pollMinMs: 5 });
  const claimSpy = store.claim.bind(store);
  const limits: number[] = [];
  store.claim = async (q, k, limit) => {
    limits.push(limit);
    return claimSpy(q, k, limit);
  };
  runner.start();
  for (let i = 0; i < 100 && [...store.rows.values()].some((r) => r.status !== "SUCCEEDED"); i++) await sleep(10);
  await runner.stop();
  assert.ok([...store.rows.values()].every((r) => r.status === "SUCCEEDED"));
  assert.ok(peak <= 2, `peak ${peak}`);
  assert.ok(limits.every((l) => l >= 1 && l <= 2));
  assert.throws(() => makeRunner(store, reg, { concurrency: 5 }));
  assert.throws(() => makeRunner(store, reg, { concurrency: 0 }));
});

test("P2 database errors: claim backs off 1 s doubling to 30 s and logs runner_degraded once a minute with a code only", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.x": async () => undefined });
  let now = 0;
  const { runner, logs } = makeRunner(store, reg, { now: () => now });
  const r = runner as unknown as { dbBackoff(op: string, err: unknown): number; markHealthy(): void };
  const err = Object.assign(new Error(DB_DETAIL), { code: "ECONNREFUSED" });
  const delays = [1, 2, 3, 4, 5, 6, 7].map(() => r.dbBackoff("claim", err));
  assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  assert.equal(logs.filter((l) => l.event === "jobs.runner_degraded").length, 1);
  now = 60_000;
  r.dbBackoff("claim", err);
  assert.equal(logs.filter((l) => l.event === "jobs.runner_degraded").length, 2);
  r.markHealthy();
  assert.ok(logs.some((l) => l.event === "jobs.runner_recovered"));
  assert.equal(r.dbBackoff("claim", err), 1_000, "backoff resets after recovery");
  assert.deepEqual(logs.find((l) => l.event === "jobs.runner_degraded"), { event: "jobs.runner_degraded", op: "claim", reason: "connect" });
  assert.doesNotMatch(JSON.stringify(logs), /secret_table|254712345678/);
});

test("P3 DEAD audit failures are logged by code and never thrown", async () => {
  const store = new FakeJobStore();
  const reg = testRegistry({ "t.perm": async () => { throw new JobError("BAD_INPUT", null, { retryable: false }); } });
  store.add({ kind: "t.perm" });
  const { runner, logs } = makeRunner(store, reg, {
    onDead: async () => { throw Object.assign(new Error(DB_DETAIL), { code: "08006" }); },
  });
  await runner.runClaimedJob(await claimOne(store, reg));
  assert.ok(logs.some((l) => l.event === "jobs.dead_audit_failed" && l.reason === "query_error_08006"));
});

// ---------------------------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------------------------

test("D1 scheduler: repeated ticks and two schedulers enqueue one daily purge (fake store dedupe)", async () => {
  const store = new FakeJobStore();
  const reg = createDefaultJobRegistry();
  assert.equal(await runSchedulerTick(store, reg), 1);
  assert.equal(await runSchedulerTick(store, reg), 0);
  const [a, b] = await Promise.all([runSchedulerTick(store, reg), runSchedulerTick(store, reg)]);
  assert.equal(a + b, 0);
  const purges = [...store.rows.values()].filter((r) => r.kind === "jobs.purge");
  assert.equal(purges.length, 1);
  assert.equal(purges[0].queue, "maintenance");
});

test("D2 scheduler: PgJobStore.enqueueDaily sends kind, queue and validated payload; key built in SQL", async () => {
  const db = new RecordingRunner(() => ({ rows: [{ id: "x" }], rowCount: 1 }));
  assert.equal(await runSchedulerTick(new PgJobStore(db), createDefaultJobRegistry()), 1);
  assert.deepEqual(db.queries[0].values, ["maintenance", "jobs.purge", 1, "{}", 500, 8, "jobs.purge"]);
  const dup = new RecordingRunner(() => ({ rows: [], rowCount: 0 }));
  assert.equal(await runSchedulerTick(new PgJobStore(dup), createDefaultJobRegistry()), 0);
});

// ---------------------------------------------------------------------------------------------
// jobs.purge (mock pool)
// ---------------------------------------------------------------------------------------------

function mockPurgePool(counts: Array<number | Error>) {
  const log: string[] = [];
  let i = 0;
  let released = 0;
  const pool: TransactionalPool = {
    query: async () => {
      throw new Error("purge must use per-batch transactions");
    },
    connect: async () => ({
      release: () => void (released += 1),
      query: async (text: string) => {
        log.push(text.trim().split("\n")[0]);
        if (text === PURGE_SQL) {
          const c = counts[i++] ?? 0;
          if (c instanceof Error) throw c;
          return { rows: [], rowCount: c };
        }
        return { rows: [], rowCount: null };
      },
    }) as never,
  };
  return { pool, log, released: () => released };
}

test("G1 purge SQL: terminal statuses only, 30/90 days on PostgreSQL time, bounded, SKIP LOCKED", () => {
  assert.match(PURGE_SQL, /status IN \('SUCCEEDED','CANCELLED'\) AND completed_at < now\(\) - interval '30 days'/);
  assert.match(PURGE_SQL, /status = 'DEAD' AND completed_at < now\(\) - interval '90 days'/);
  assert.match(PURGE_SQL, /LIMIT \$1/);
  assert.match(PURGE_SQL, /FOR UPDATE SKIP LOCKED/);
  assert.doesNotMatch(PURGE_SQL, /RUNNING|QUEUED|FAILED_RETRYABLE/);
  assert.equal(jobsPurgeDefinition.timeoutMs, 30_000);
  assert.equal(jobsPurgeDefinition.queue, "maintenance");
});

test("G2 purge: one transaction per batch with SET LOCAL statement_timeout 5s; stops on a short batch", async () => {
  const m = mockPurgePool([1000, 1000, 10]);
  const r = await purgeTerminalJobs(m.pool, new AbortController().signal);
  assert.deepEqual(r, { deleted: 2010, batches: 3, aborted: false });
  assert.deepEqual(m.log.slice(0, 4), ["BEGIN", "SET LOCAL statement_timeout = '5s'", "DELETE FROM jobs WHERE id IN (", "COMMIT"]);
  assert.equal(m.released(), 3);
});

test("G3 purge: at most 20 batches per run; repeat run with nothing left deletes nothing", async () => {
  const m = mockPurgePool(Array(30).fill(1000));
  assert.deepEqual(await purgeTerminalJobs(m.pool, new AbortController().signal), { deleted: 20_000, batches: 20, aborted: false });
  const again = mockPurgePool([0]);
  assert.deepEqual(await purgeTerminalJobs(again.pool, new AbortController().signal), { deleted: 0, batches: 1, aborted: false });
  const small = mockPurgePool([2, 2, 1]);
  assert.deepEqual(await purgeTerminalJobs(small.pool, new AbortController().signal, { batchSize: 2 }), { deleted: 5, batches: 3, aborted: false });
});

test("G4 purge: abort signal checked between batches; handler reports PURGE_ABORTED (retryable)", async () => {
  const ac = new AbortController();
  const m = mockPurgePool([1000, 1000, 1000]);
  const origConnect = m.pool.connect.bind(m.pool);
  let n = 0;
  m.pool.connect = async () => {
    if (++n === 2) ac.abort();
    return origConnect();
  };
  const r = await purgeTerminalJobs(m.pool, ac.signal);
  assert.deepEqual(r, { deleted: 2000, batches: 2, aborted: true });

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    jobsPurgeDefinition.handler({ jobId: "j", kind: "jobs.purge", payload: {}, signal: pre.signal, db: mockPurgePool([]).pool }),
    (e: unknown) => e instanceof JobError && e.code === "PURGE_ABORTED" && e.retryable
  );
});

test("G5 purge: a failed batch rolls back and surfaces only a code (no SQL detail)", async () => {
  const m = mockPurgePool([1000, Object.assign(new Error(DB_DETAIL), { code: "57014" })]);
  await assert.rejects(purgeTerminalJobs(m.pool, new AbortController().signal), (e: unknown) => {
    assert.ok(e instanceof JobError);
    assert.equal(e.code, "PURGE_BATCH_FAILED");
    assert.doesNotMatch(String(e.safeMessage) + e.message, /secret_table|254712345678/);
    return true;
  });
  assert.ok(m.log.includes("ROLLBACK"));
  assert.equal(m.released(), 2);
});

// ---------------------------------------------------------------------------------------------
// Import boundary (spec 6.2 / J2 worker isolation)
// ---------------------------------------------------------------------------------------------

function resolveImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [`${base}.ts`, path.join(base, "index.ts"), base]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

function transitiveImports(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const text = readFileSync(f, "utf8");
    const re = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const m of text.matchAll(re)) {
      const r = resolveImport(f, m[1] ?? m[2] ?? m[3]);
      if (r) stack.push(r);
    }
  }
  return seen;
}

function listTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? listTs(p) : p.endsWith(".ts") ? [p] : [];
  });
}

const FORBIDDEN = [
  /[\\/]services[\\/]payments[\\/]/,
  /[\\/]services[\\/]gateway[\\/]/,
  /[\\/]services[\\/]ledger[\\/]/,
  /routeros/i,
  /[\\/]worker\.ts$/,
  /lifecycle\.worker/,
  /provision/i,
];

test("I1 import boundary: the queue never reaches M-Pesa, payments, ledger, Wi-Fi lifecycle, gateway or RouterOS code", () => {
  const entries = listTs(path.join(SRC, "services/jobs"));
  assert.ok(entries.length >= 8);
  const reached = [...transitiveImports(entries)];
  const bad = reached.filter((f) => FORBIDDEN.some((re) => re.test(f)));
  assert.deepEqual(bad.map((f) => path.relative(SRC, f)), []);
});

test("I2 import boundary: the admin jobs route doesn't reach them either", () => {
  const reached = [...transitiveImports([path.join(SRC, "routes/admin-jobs.ts")])];
  const bad = reached.filter((f) => FORBIDDEN.some((re) => re.test(f)));
  assert.deepEqual(bad.map((f) => path.relative(SRC, f)), []);
});

test("I3 existing workers are untouched by the queue: neither worker imports services/jobs", () => {
  for (const f of ["services/payments/mpesa/worker.ts", "services/gateway/lifecycle.worker.ts"]) {
    assert.doesNotMatch(readFileSync(path.join(SRC, f), "utf8"), /services\/jobs|\.\.\/jobs|\.\/jobs/);
  }
});

test("I4 the import scanner itself detects a forbidden edge (self-check)", () => {
  const reached = [...transitiveImports([path.join(SRC, "index.ts")])];
  assert.ok(reached.some((f) => /lifecycle\.worker/.test(f)), "index.ts reaches the lifecycle worker, so the scanner works");
});

// ---------------------------------------------------------------------------------------------
// Admin API: RBAC and sanitisation (fake auth + fake executor + fake store, no database)
// ---------------------------------------------------------------------------------------------

type Role = "CUSTOMER" | "STAFF" | "ADMIN" | "SUPER_ADMIN";

function user(role: Role) {
  const now = new Date();
  return {
    id: "00000000-0000-4000-8000-00000000000" + ["CUSTOMER", "STAFF", "ADMIN", "SUPER_ADMIN"].indexOf(role),
    firstName: "T",
    lastName: "U",
    email: null,
    phoneNumber: null,
    role,
    status: "ACTIVE" as const,
    emailVerifiedAt: null,
    phoneVerifiedAt: null,
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

const LEAKY_ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  queue: "maintenance",
  kind: "jobs.purge",
  payloadVersion: 1,
  status: "DEAD",
  priority: 500,
  runAt: new Date("2026-12-01T00:00:00Z"),
  attempts: 8,
  maxAttempts: 8,
  releaseCount: 0,
  lastErrorCode: "UNHANDLED",
  lastErrorMessage: null,
  lastLeaseOwner: "host:1:abcd",
  leaseHeld: false,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  startedAt: null,
  completedAt: new Date("2026-12-02T00:00:00Z"),
  // Fields that must never reach a response even if a store returns them:
  payload: { orderId: "PAYLOAD_MARKER" },
  dedupeKey: "DEDUPE_MARKER",
  leaseToken: "TOKEN_MARKER",
  leaseOwner: "OWNER_MARKER",
  error: DB_DETAIL,
};

class FakeAdminStore implements AdminJobsStore {
  public actions: Array<{ op: string; id: string; ctx: AdminActionContext }> = [];
  public result: "ok" | "not_found" | "invalid_state" = "ok";
  async list() { return { items: [LEAKY_ROW as Record<string, unknown>], total: 1 }; }
  async summary(known: string[]) {
    return { counts: [{ queue: "maintenance", status: "DEAD" as JobStatus, count: 1 }], oldestDueAgeMs: null, deadLast24h: 1, unknownKindVersions: [], highReleaseCount: 0, _known: known } as never;
  }
  async retry(id: string, ctx: AdminActionContext) { this.actions.push({ op: "retry", id, ctx }); return this.result; }
  async cancel(id: string, ctx: AdminActionContext) { this.actions.push({ op: "cancel", id, ctx }); return this.result; }
}

function fakeAuditExecutor() {
  const inserted: Array<Record<string, unknown>> = [];
  const executor = {
    insert: () => ({ values: (v: Record<string, unknown>) => ({ returning: async () => { inserted.push(v); return [v]; } }) }),
  } as unknown as DbExecutor;
  return { executor, inserted };
}

async function withAdminApp<T>(role: Role | null, fn: (base: string, store: FakeAdminStore, audits: Array<Record<string, unknown>>) => Promise<T>): Promise<T> {
  const store = new FakeAdminStore();
  const { executor, inserted } = fakeAuditExecutor();
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (role) (req as unknown as { auth: unknown }).auth = { user: user(role), session: { id: "s" } };
    next();
  });
  app.use("/api/v1/admin/jobs", createAdminJobsRouter({ executor, store, knownKindVersions: () => ["jobs.purge:1"] }));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/admin/jobs`, store, inserted);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ID = "11111111-1111-4111-8111-111111111111";
const REASON = "Upstream fixed; retry the purge job.";

test("H1 permissions: jobs:read and jobs:manage for ADMIN and SUPER_ADMIN only", () => {
  for (const p of ["jobs:read", "jobs:manage"] as const) {
    assert.equal(hasPermission(user("CUSTOMER"), p), false);
    assert.equal(hasPermission(user("STAFF"), p), false);
    assert.equal(hasPermission(user("ADMIN"), p), true);
    assert.equal(hasPermission(user("SUPER_ADMIN"), p), true);
  }
});

test("H2 admin API: unauthenticated 401; CUSTOMER and STAFF 403 on every route, denial audited", async () => {
  await withAdminApp(null, async (base) => {
    assert.equal((await fetch(base)).status, 401);
  });
  for (const role of ["CUSTOMER", "STAFF"] as Role[]) {
    await withAdminApp(role, async (base, store, audits) => {
      assert.equal((await fetch(base)).status, 403);
      assert.equal((await fetch(`${base}/summary`)).status, 403);
      assert.equal((await post(`${base}/${ID}/retry`, { reason: REASON })).status, 403);
      assert.equal((await post(`${base}/${ID}/cancel`, { reason: REASON })).status, 403);
      assert.equal(store.actions.length, 0);
      assert.ok(audits.length >= 4 && audits.every((a) => a.action === "auth.rbac.denied"));
    });
  }
});

test("H3 admin list/summary: allow-listed fields only; never payload, dedupe key, lease token, owner or exception text", async () => {
  await withAdminApp("ADMIN", async (base) => {
    const res = await fetch(`${base}?status=DEAD&queue=maintenance&kind=jobs.purge&page=1&pageSize=10`);
    assert.equal(res.status, 200);
    const text = await res.text();
    for (const marker of ["PAYLOAD_MARKER", "DEDUPE_MARKER", "TOKEN_MARKER", "OWNER_MARKER", "secret_table", "254712345678", "payload\"", "dedupeKey", "leaseToken", "\"leaseOwner\""]) {
      assert.ok(!text.includes(marker), `leaked ${marker}`);
    }
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body.data.items[0]).sort(), Object.keys(toAdminJobView(LEAKY_ROW)).sort());
    assert.equal(body.data.items[0].leaseHeld, false);
    assert.equal(body.data.total, 1);
    assert.equal((await fetch(`${base}?status=NOPE`)).status, 400);
    assert.equal((await fetch(`${base}?pageSize=1000`)).status, 400);
    assert.equal((await fetch(`${base}/summary`)).status, 200);
  });
});

test("H4 admin retry/cancel: jobs:manage + reason 10–500 chars; actor, reason and ip passed to the audited store action", async () => {
  await withAdminApp("ADMIN", async (base, store) => {
    assert.equal((await post(`${base}/${ID}/retry`, {})).status, 400);
    assert.equal((await post(`${base}/${ID}/retry`, { reason: "short" })).status, 400);
    assert.equal((await post(`${base}/${ID}/retry`, { reason: "x".repeat(501) })).status, 400);
    assert.equal((await post(`${base}/${ID}/retry`, { reason: REASON, extra: 1 })).status, 400);
    assert.equal((await post(`${base}/not-a-uuid/retry`, { reason: REASON })).status, 404);
    assert.equal(store.actions.length, 0);
    assert.equal((await post(`${base}/${ID}/retry`, { reason: REASON })).status, 200);
    assert.equal((await post(`${base}/${ID}/cancel`, { reason: REASON })).status, 200);
    assert.deepEqual(store.actions.map((a) => [a.op, a.id, a.ctx.actorUserId, a.ctx.reason]), [
      ["retry", ID, user("ADMIN").id, REASON],
      ["cancel", ID, user("ADMIN").id, REASON],
    ]);
    store.result = "invalid_state";
    const conflict = await post(`${base}/${ID}/retry`, { reason: REASON });
    assert.equal(conflict.status, 409);
    store.result = "not_found";
    assert.equal((await post(`${base}/${ID}/cancel`, { reason: REASON })).status, 404);
  });
});

test("H5 admin store errors: 500 with a generic message, no detail", async () => {
  await withAdminApp("SUPER_ADMIN", async (base, store) => {
    store.list = async () => { throw new Error(DB_DETAIL); };
    const res = await fetch(base);
    assert.equal(res.status, 500);
    assert.doesNotMatch(await res.text(), /secret_table|254712345678/);
  });
});

test("H6 admin router is mounted at /api/v1/admin/jobs behind the CSRF middleware", () => {
  const app = readFileSync(path.join(SRC, "app.ts"), "utf8");
  assert.match(app, /app\.use\("\/api\/v1\/admin\/jobs", createAdminJobsRouter\(\{ executor \}\)\)/);
  assert.ok(app.indexOf('app.use("/api/v1", createCsrfProtectionMiddleware') < app.indexOf("/api/v1/admin/jobs"));
});

test("H7 index.ts: queue checked before listen, started after listen, stopped after the workers and before server.close", () => {
  const src = readFileSync(path.join(SRC, "index.ts"), "utf8");
  const i = (s: string) => {
    const at = src.indexOf(s);
    assert.ok(at >= 0, s);
    return at;
  };
  assert.ok(i("await jobRuntime.ready()") < i("app.listen("));
  assert.ok(i("startWifiLifecycleWorker();") < i("jobRuntime.start()"));
  assert.ok(i("stopWifiLifecycleWorker();\n") < i("await jobRuntime.shutdown()"));
  assert.ok(i("await jobRuntime.shutdown()") < i("server.close("));
  assert.match(src, /enabled: env\.jobRunnerEnabled/);
});

// =============================================================================================
// M: REAL PostgreSQL (dsh_gateway_test, migration 0008). Skipped while the jobs table is missing.
// =============================================================================================

const Q = `jt_${randomUUID().replace(/-/g, "").slice(0, 12)}`; // random queue for this run
const extraPools: Pool[] = [];
const purgeRowIds: string[] = []; // daily jobs.purge rows created by M tests (deleted in after())
let jobsTable: boolean | null = null;

function testPool(max = 25): Pool {
  const p = new Pool({ connectionString: env.databaseUrl, max, application_name: "dsh-jobs-test" });
  p.on("error", () => undefined);
  extraPools.push(p);
  return p;
}
const asRunner = (p: Pool) => p as unknown as QueryRunner;
const asTxPool = (p: Pool) => p as unknown as TransactionalPool;

/** Identity check before every M test (not cached): never dsh_db, always a dsh_*test* database. */
async function assertTestDatabase(): Promise<void> {
  const { rows } = await appPool.query<{ db: string }>("SELECT current_database() AS db");
  const name = rows[0]?.db ?? "";
  assert.notEqual(name, "dsh_db", "refusing to run against dsh_db");
  assert.equal(name, "dsh_gateway_test", "M tests run only against dsh_gateway_test (scripts/test-env.sh)");
}

async function needJobs(t: { skip: (m: string) => void }): Promise<boolean> {
  await assertTestDatabase();
  if (jobsTable === null) {
    const { rows } = await appPool.query<{ present: boolean }>("SELECT to_regclass('public.jobs') IS NOT NULL AS present");
    jobsTable = rows[0]?.present === true;
  }
  if (!jobsTable) t.skip("PENDING: table jobs missing (migration 0008 not applied)");
  return jobsTable;
}

interface InsertOpts {
  kind?: string;
  queue?: string;
  status?: JobStatus;
  attempts?: number;
  maxAttempts?: number;
  payloadVersion?: number;
  payload?: unknown;
  runInMs?: number;
  completedAgo?: string | null;
  createdAgo?: string | null;
  lease?: boolean;
  dedupeKey?: string | null;
}

async function insertJob(db: QueryRunner, o: InsertOpts = {}): Promise<string> {
  const status = o.status ?? "QUEUED";
  const terminal = ["SUCCEEDED", "DEAD", "CANCELLED"].includes(status);
  const completedAgo = o.completedAgo !== undefined ? o.completedAgo : terminal ? "0 seconds" : null;
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO jobs (queue, kind, payload_version, payload, status, attempts, max_attempts, run_at, completed_at, created_at,
                       lease_token, lease_owner, lease_expires_at, dedupe_key)
     VALUES ($1, $2, $3, $4::jsonb, $5::job_status, $6, $7, now() + ($8::int * interval '1 millisecond'),
             CASE WHEN $9::text IS NULL THEN NULL ELSE now() - $9::interval END,
             CASE WHEN $10::text IS NULL THEN now() ELSE now() - $10::interval END,
             CASE WHEN $11::boolean THEN gen_random_uuid() END, CASE WHEN $11::boolean THEN 'test-owner' END,
             CASE WHEN $11::boolean THEN now() + interval '1 minute' END, $12)
     RETURNING id`,
    [
      o.queue ?? Q,
      o.kind ?? "t.ok",
      o.payloadVersion ?? 1,
      JSON.stringify(o.payload ?? {}),
      status,
      o.attempts ?? 0,
      o.maxAttempts ?? 3,
      o.runInMs ?? 0,
      completedAgo,
      o.createdAgo ?? null,
      o.lease ?? status === "RUNNING",
      o.dedupeKey ?? null,
    ]
  );
  return rows[0].id;
}

async function row(db: QueryRunner, id: string) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT status, attempts, release_count, lease_token, lease_owner, lease_expires_at, completed_at, last_error_code,
            last_error_message, run_at > now() AS run_in_future, (lease_expires_at > now()) AS lease_valid
       FROM jobs WHERE id = $1`,
    [id]
  );
  return rows[0];
}

const realRegistry = () =>
  new JobRegistry(
    ["t.ok", "t.flaky"].map((kind) =>
      defineJobKind({ kind, queue: Q, currentVersion: 1, versions: { 1: z.object({ n: z.number().optional() }).strict() }, handler: async () => undefined, timeoutMs: 5_000, maxAttempts: 3 })
    )
  );

function realRunnerRegistry(handler: JobHandler<unknown>, timeoutMs = 10_000): JobRegistry {
  return new JobRegistry([defineJobKind({ kind: "t.run", queue: Q, currentVersion: 1, versions: { 1: z.object({}).strict() }, handler, timeoutMs, maxAttempts: 3 })]);
}

async function waitUntil(cond: () => Promise<boolean>, ms = 5_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return true;
    await sleep(20);
  }
  return false;
}

test.after(async () => {
  try {
    if (jobsTable) {
      await assertTestDatabase();
      await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
      if (purgeRowIds.length) await appPool.query("DELETE FROM jobs WHERE id = ANY($1::uuid[])", [purgeRowIds]);
    }
  } finally {
    await Promise.all(extraPools.map((p) => p.end().catch(() => undefined)));
    await appPool.end().catch(() => undefined);
  }
});

test("M1 schema: enum values, 12 named checks, 4 partial indexes, nullability, no foreign keys", async (t) => {
  if (!(await needJobs(t))) return;
  const e = await appPool.query<{ v: string[] }>("SELECT enum_range(NULL::job_status)::text[] AS v");
  assert.deepEqual(e.rows[0].v, ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED_RETRYABLE", "DEAD", "CANCELLED"]);
  const c = await appPool.query<{ conname: string }>("SELECT conname FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND contype = 'c' ORDER BY conname");
  assert.deepEqual(c.rows.map((r) => r.conname), [
    "jobs_attempts_bounds", "jobs_error_code_format", "jobs_idle_has_no_lease", "jobs_kind_format", "jobs_max_attempts_range",
    "jobs_payload_object_size", "jobs_payload_version_positive", "jobs_priority_range", "jobs_queue_format",
    "jobs_release_count_nonnegative", "jobs_running_has_lease", "jobs_terminal_has_completed_at",
  ]);
  const fk = await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_constraint WHERE contype = 'f' AND (conrelid = 'public.jobs'::regclass OR confrelid = 'public.jobs'::regclass)");
  assert.equal(fk.rows[0].n, 0);
  const i = await appPool.query<{ indexname: string; indexdef: string }>("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'jobs' ORDER BY indexname");
  const defs = Object.fromEntries(i.rows.map((r) => [r.indexname, r.indexdef]));
  assert.match(defs.jobs_dedupe_unique, /UNIQUE INDEX .*\(dedupe_key\) WHERE \(dedupe_key IS NOT NULL\)/);
  assert.match(defs.jobs_due_idx, /\(queue, priority, run_at\) WHERE \(status = ANY \(ARRAY\['QUEUED'::job_status, 'FAILED_RETRYABLE'::job_status\]\)\)/);
  assert.match(defs.jobs_lease_idx, /\(lease_expires_at\) WHERE \(status = 'RUNNING'::job_status\)/);
  assert.match(defs.jobs_purge_idx, /\(completed_at\) WHERE \(status = ANY \(ARRAY\['SUCCEEDED'::job_status, 'DEAD'::job_status, 'CANCELLED'::job_status\]\)\)/);
  const n = await appPool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = 'jobs' AND is_nullable = 'YES' ORDER BY column_name");
  assert.deepEqual(n.rows.map((r) => r.column_name), [
    "completed_at", "dedupe_key", "last_error_code", "last_error_message", "last_lease_owner", "lease_expires_at", "lease_owner", "lease_token", "started_at",
  ]);
});

test("M2 constraints reject invalid rows (lease integrity, terminal completed_at, bounds, formats, payload)", async (t) => {
  if (!(await needJobs(t))) return;
  const client = await appPool.connect();
  const cases: Array<[string, string, string]> = [
    ["RUNNING without lease", `INSERT INTO jobs (queue, kind, status) VALUES ('${Q}', 't.ok', 'RUNNING')`, "jobs_running_has_lease"],
    ["RUNNING without owner", `INSERT INTO jobs (queue, kind, status, lease_token, lease_expires_at) VALUES ('${Q}', 't.ok', 'RUNNING', gen_random_uuid(), now())`, "jobs_running_has_lease"],
    ["QUEUED with lease token", `INSERT INTO jobs (queue, kind, lease_token) VALUES ('${Q}', 't.ok', gen_random_uuid())`, "jobs_idle_has_no_lease"],
    ["DEAD with lease owner", `INSERT INTO jobs (queue, kind, status, completed_at, lease_owner) VALUES ('${Q}', 't.ok', 'DEAD', now(), 'x')`, "jobs_idle_has_no_lease"],
    ["SUCCEEDED without completed_at", `INSERT INTO jobs (queue, kind, status) VALUES ('${Q}', 't.ok', 'SUCCEEDED')`, "jobs_terminal_has_completed_at"],
    ["QUEUED with completed_at", `INSERT INTO jobs (queue, kind, completed_at) VALUES ('${Q}', 't.ok', now())`, "jobs_terminal_has_completed_at"],
    ["attempts > max", `INSERT INTO jobs (queue, kind, attempts, max_attempts) VALUES ('${Q}', 't.ok', 4, 3)`, "jobs_attempts_bounds"],
    ["negative attempts", `INSERT INTO jobs (queue, kind, attempts) VALUES ('${Q}', 't.ok', -1)`, "jobs_attempts_bounds"],
    ["max_attempts 26", `INSERT INTO jobs (queue, kind, max_attempts) VALUES ('${Q}', 't.ok', 26)`, "jobs_max_attempts_range"],
    ["bad kind", `INSERT INTO jobs (queue, kind) VALUES ('${Q}', 'Bad Kind')`, "jobs_kind_format"],
    ["bad queue", `INSERT INTO jobs (queue, kind) VALUES ('Q!', 't.ok')`, "jobs_queue_format"],
    ["payload array", `INSERT INTO jobs (queue, kind, payload) VALUES ('${Q}', 't.ok', '[]'::jsonb)`, "jobs_payload_object_size"],
    ["payload > 8192", `INSERT INTO jobs (queue, kind, payload) VALUES ('${Q}', 't.ok', jsonb_build_object('s', repeat('x', 9000)))`, "jobs_payload_object_size"],
    ["version 0", `INSERT INTO jobs (queue, kind, payload_version) VALUES ('${Q}', 't.ok', 0)`, "jobs_payload_version_positive"],
    ["priority 1001", `INSERT INTO jobs (queue, kind, priority) VALUES ('${Q}', 't.ok', 1001)`, "jobs_priority_range"],
    ["release_count -1", `INSERT INTO jobs (queue, kind, release_count) VALUES ('${Q}', 't.ok', -1)`, "jobs_release_count_nonnegative"],
    ["lower-case error code", `INSERT INTO jobs (queue, kind, last_error_code) VALUES ('${Q}', 't.ok', 'oops')`, "jobs_error_code_format"],
  ];
  try {
    await client.query("BEGIN");
    for (const [name, stmt, constraint] of cases) {
      await client.query("SAVEPOINT s");
      await assert.rejects(client.query(stmt), (e: { code?: string; constraint?: string }) => e.code === "23514" && e.constraint === constraint, name);
      await client.query("ROLLBACK TO SAVEPOINT s");
    }
    // Valid boundary rows are accepted.
    await client.query(`INSERT INTO jobs (queue, kind, attempts, max_attempts, payload) VALUES ('${Q}', 't.ok', 3, 3, jsonb_build_object('s', repeat('x', 8000)))`);
    await client.query(`INSERT INTO jobs (queue, kind, status, lease_token, lease_owner, lease_expires_at) VALUES ('${Q}', 't.ok', 'RUNNING', gen_random_uuid(), 'o', now())`);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  const left = await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE queue = $1", [Q]);
  assert.equal(left.rows[0].n, 0);
});

test("M3 enqueue: a rolled-back enqueue leaves no job; a duplicate dedupe key leaves one", async (t) => {
  if (!(await needJobs(t))) return;
  const reg = realRegistry();
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    const id = await enqueueJob(client as unknown as QueryRunner, reg, { kind: "t.ok", payload: {} });
    assert.ok(id);
    await client.query("ROLLBACK");
    assert.equal((await appPool.query("SELECT 1 FROM jobs WHERE id = $1", [id])).rowCount, 0);
  } finally {
    client.release();
  }
  const key = `${Q}:dedupe`;
  const first = await enqueueJob(asRunner(appPool as unknown as Pool), reg, { kind: "t.ok", payload: { n: 1 }, dedupeKey: key });
  const second = await enqueueJob(asRunner(appPool as unknown as Pool), reg, { kind: "t.ok", payload: { n: 2 }, dedupeKey: key });
  assert.ok(first);
  assert.equal(second, null);
  const rows = await appPool.query<{ payload: unknown; payload_version: number }>("SELECT payload, payload_version FROM jobs WHERE dedupe_key = $1", [key]);
  assert.equal(rows.rowCount, 1);
  assert.deepEqual(rows.rows[0].payload, { n: 1 });
  await assert.rejects(enqueueJob(asRunner(appPool as unknown as Pool), reg, { kind: "t.ok", payload: { a: { b: { secret: 1 } } } }), (e: unknown) => e instanceof JobEnqueueError && e.code === "PAYLOAD_SECRET_FIELD");
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M4 concurrency: 20 claimers over 100 jobs, each job claimed and completed exactly once (SKIP LOCKED)", async (t) => {
  if (!(await needJobs(t))) return;
  const pool = testPool(25);
  const ids = new Set<string>();
  for (let i = 0; i < 100; i++) ids.add(await insertJob(appPool as unknown as QueryRunner));
  const store = new PgJobStore(asRunner(pool));
  const known = realRegistry().knownKindVersions(Q);
  const claimed: string[] = [];
  await Promise.all(
    Array.from({ length: 20 }, async (_, w) => {
      for (;;) {
        const jobs = await store.claim(Q, known, 1, `w${w}`, 60_000);
        if (jobs.length === 0) return;
        for (const j of jobs) {
          claimed.push(j.id);
          assert.equal(await store.complete(j), true);
        }
      }
    })
  );
  assert.equal(claimed.length, 100);
  assert.equal(new Set(claimed).size, 100, "no job claimed twice");
  assert.ok(claimed.every((id) => ids.has(id)));
  const s = await appPool.query<{ status: string; attempts: number; n: number }>("SELECT status, attempts, count(*)::int AS n FROM jobs WHERE queue = $1 GROUP BY 1, 2", [Q]);
  assert.deepEqual(s.rows, [{ status: "SUCCEEDED", attempts: 1, n: 100 }]);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M5 concurrency: 10 simultaneous claims with LIMIT 5 over 50 jobs get exactly 5 each, no overlap", async (t) => {
  if (!(await needJobs(t))) return;
  const pool = testPool(12);
  for (let i = 0; i < 50; i++) await insertJob(appPool as unknown as QueryRunner);
  const store = new PgJobStore(asRunner(pool));
  const known = realRegistry().knownKindVersions(Q);
  const results = await Promise.all(Array.from({ length: 10 }, (_, w) => store.claim(Q, known, 5, `w${w}`, 60_000)));
  assert.deepEqual(results.map((r) => r.length), Array(10).fill(5));
  const all = results.flat().map((j) => j.id);
  assert.equal(new Set(all).size, 50);
  assert.equal(new Set(results.flat().map((j) => j.leaseToken)).size, 50, "a fresh token per claim");
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M6 claim filter: unknown kinds and versions, future run_at, attempts at max, and RUNNING/terminal rows are never claimed", async (t) => {
  if (!(await needJobs(t))) return;
  const db = appPool as unknown as QueryRunner;
  await insertJob(db, { kind: "t.future" });
  await insertJob(db, { kind: "t.ok", payloadVersion: 2 });
  await insertJob(db, { status: "FAILED_RETRYABLE", attempts: 3, maxAttempts: 3 });
  await insertJob(db, { runInMs: 60_000 });
  await insertJob(db, { status: "RUNNING", attempts: 1 });
  await insertJob(db, { status: "DEAD", attempts: 3 });
  await insertJob(db, { status: "CANCELLED" });
  const store = new PgJobStore(db);
  assert.deepEqual(await store.claim(Q, realRegistry().knownKindVersions(Q), 10, "w", 60_000), []);
  const ok = await insertJob(db, { status: "FAILED_RETRYABLE", attempts: 2, maxAttempts: 3 });
  const got = await store.claim(Q, realRegistry().knownKindVersions(Q), 10, "w", 60_000);
  assert.deepEqual(got.map((j) => [j.id, j.attempts]), [[ok, 3]]);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M7 attempt accounting and lease fencing on real rows (complete, fail, release, stale tokens)", async (t) => {
  if (!(await needJobs(t))) return;
  const db = appPool as unknown as QueryRunner;
  const store = new PgJobStore(db);
  const known = realRegistry().knownKindVersions(Q);
  const claimOnly = async () => (await store.claim(Q, known, 1, "w", 60_000))[0];

  // Claim +1; heartbeat with own token renews, a foreign token affects nothing.
  const id = await insertJob(db);
  const a = await claimOnly();
  assert.equal(a.id, id);
  assert.equal(a.attempts, 1);
  assert.equal((await row(db, id)).attempts, 1);
  const foreign = { ...a, leaseToken: randomUUID() };
  assert.equal(await store.heartbeat(a, 60_000), true);
  assert.equal(await store.heartbeat(foreign, 60_000), false);
  assert.equal(await store.complete(foreign), false);
  assert.equal(await store.fail(foreign, { code: "X_FAIL", message: null, retryable: true }, 1_000), null);
  assert.equal(await store.release(foreign), false);
  assert.equal((await row(db, id)).status, "RUNNING");

  // Retryable failure: FAILED_RETRYABLE, attempts unchanged, run_at in the future, lease cleared.
  assert.deepEqual(await store.fail(a, { code: "UPSTREAM_DOWN", message: "Upstream unavailable.", retryable: true }, 60_000), { status: "FAILED_RETRYABLE" });
  let r = await row(db, id);
  assert.equal(r.attempts, 1);
  assert.equal(r.run_in_future, true);
  assert.equal(r.lease_token, null);
  assert.equal(r.last_error_message, "Upstream unavailable.");
  // The same (now stale) token can't record anything further.
  assert.equal(await store.complete(a), false);
  assert.equal(await store.release(a), false);
  assert.equal((await row(db, id)).attempts, 1, "a stale release never gives back an attempt");

  // Graceful release with the current token: attempts -1, release_count +1, QUEUED.
  await appPool.query("UPDATE jobs SET run_at = now() WHERE id = $1", [id]);
  const b = await claimOnly();
  assert.equal(b.attempts, 2);
  assert.equal(await store.release(b), true);
  r = await row(db, id);
  assert.deepEqual([r.status, r.attempts, r.release_count, r.last_error_code, r.lease_token], ["QUEUED", 1, 1, "RELEASED_ON_SHUTDOWN", null]);
  assert.equal(await store.release(b), false, "second release with the same token: 0 rows");
  assert.equal((await row(db, id)).attempts, 1);

  // Release after the handler completed: 0 rows, attempts unchanged.
  const c = await claimOnly();
  assert.equal(await store.complete(c), true);
  assert.equal(await store.release(c), false);
  r = await row(db, id);
  assert.deepEqual([r.status, r.attempts, r.lease_token, r.completed_at !== null], ["SUCCEEDED", 2, null, true]);

  // Release after a reclaim by another execution: 0 rows; the stale result never overwrites the newer one.
  const id2 = await insertJob(db);
  const old = await claimOnly();
  assert.equal(old.id, id2);
  await appPool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [id2]);
  await store.sweep(0);
  const newer = await claimOnly();
  assert.equal(newer.id, id2);
  assert.equal(await store.release(old), false);
  assert.equal(await store.complete(old), false);
  r = await row(db, id2);
  assert.deepEqual([r.status, r.attempts, r.lease_token], ["RUNNING", 2, newer.leaseToken]);
  assert.equal(await store.complete(newer), true);

  // Permanent failure: DEAD with completed_at, attempts unchanged.
  const id3 = await insertJob(db);
  const p = await claimOnly();
  assert.deepEqual(await store.fail(p, { code: "BAD_INPUT", message: null, retryable: false }, 0), { status: "DEAD" });
  r = await row(db, id3);
  assert.deepEqual([r.status, r.attempts, r.completed_at !== null, r.lease_token], ["DEAD", 1, true, null]);

  // Retryable failure on the last attempt goes DEAD, not FAILED_RETRYABLE.
  const id4 = await insertJob(db, { status: "FAILED_RETRYABLE", attempts: 2, maxAttempts: 3 });
  const last = await claimOnly();
  assert.equal(last.id, id4);
  assert.deepEqual(await store.fail(last, { code: "UNHANDLED", message: null, retryable: true }, 1_000), { status: "DEAD" });
  assert.equal((await row(db, id4)).attempts, 3);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M8 sweep: an expired lease consumes the attempt; the last attempt goes DEAD with completed_at", async (t) => {
  if (!(await needJobs(t))) return;
  const db = appPool as unknown as QueryRunner;
  const store = new PgJobStore(db);
  const known = realRegistry().knownKindVersions(Q);
  const mid = await insertJob(db, { maxAttempts: 3 });
  const fin = await insertJob(db, { maxAttempts: 1 });
  const fresh = await insertJob(db, { maxAttempts: 3 });
  const claimed = await store.claim(Q, known, 3, "w", 60_000);
  assert.equal(claimed.length, 3);
  await appPool.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ANY($1::uuid[])", [[mid, fin]]);
  const swept = (await store.sweep(30_000)).filter((s) => [mid, fin, fresh].includes(s.id));
  assert.deepEqual(swept.map((s) => [s.id, s.status]).sort(), [[mid, "FAILED_RETRYABLE"], [fin, "DEAD"]].sort());
  let r = await row(db, mid);
  assert.deepEqual([r.status, r.attempts, r.last_error_code, r.run_in_future, r.completed_at, r.lease_token], ["FAILED_RETRYABLE", 1, "LEASE_EXPIRED", true, null, null]);
  r = await row(db, fin);
  assert.deepEqual([r.status, r.attempts, r.last_error_code, r.completed_at !== null, r.lease_token], ["DEAD", 1, "LEASE_EXPIRED", true, null]);
  assert.equal((await row(db, fresh)).status, "RUNNING", "a valid lease is never swept");
  // The crashed execution's late release can't give the attempt back.
  const crashed = claimed.find((j) => j.id === mid)!;
  assert.equal(await store.release(crashed), false);
  assert.equal((await row(db, mid)).attempts, 1);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

function realRunner(store: JobStore, registry: JobRegistry, extra: Partial<ConstructorParameters<typeof JobRunner>[0]> = {}) {
  const logs: JobLogEvent[] = [];
  const runner = new JobRunner({
    store,
    registry,
    handlerDb: appPool as unknown as TransactionalPool,
    owner: "m-test",
    concurrency: 2,
    leaseMs: 900,
    pollMaxMs: 1_000,
    heartbeatIntervalMs: 300,
    renewalDeadlineMs: 600,
    shutdownGraceMs: 200,
    releaseWaitMs: 200,
    pollMinMs: 20,
    sweepIntervalMs: 60_000,
    schedulerIntervalMs: 60_000,
    logger: (e) => logs.push(e),
    ...extra,
  });
  return { runner, logs };
}

test("M9 heartbeat keeps a real lease alive for 3 x the lease while sweeps run; completes once", async (t) => {
  if (!(await needJobs(t))) return;
  const control = createJobControlPool(env.databaseUrl);
  extraPools.push(control);
  const store = new PgJobStore(asRunner(control));
  const reg = realRunnerRegistry(() => sleep(2_700));
  const id = await insertJob(appPool as unknown as QueryRunner, { kind: "t.run" });
  const { runner, logs } = realRunner(store, reg);
  const [job] = await store.claim(Q, reg.knownKindVersions(Q), 1, "m-test", 900);
  let sweptMine = 0;
  let sweeping = true;
  const sweeper = (async () => {
    while (sweeping) {
      sweptMine += (await new PgJobStore(appPool as unknown as QueryRunner).sweep(1_000)).filter((s) => s.id === id).length;
      await sleep(150);
    }
  })();
  await runner.runClaimedJob(job);
  sweeping = false;
  await sweeper;
  assert.equal(sweptMine, 0, "never swept while heartbeats succeed");
  const r = await row(appPool as unknown as QueryRunner, id);
  assert.deepEqual([r.status, r.attempts], ["SUCCEEDED", 1]);
  assert.equal(logs.some((l) => l.event === "jobs.lease_lost"), false);
  await control.end();
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M10 lease lost on a real row: the heartbeat affects 0 rows, the handler is aborted and nothing is written", async (t) => {
  if (!(await needJobs(t))) return;
  const store = new PgJobStore(appPool as unknown as QueryRunner);
  let aborted = false;
  const reg = realRunnerRegistry(({ signal }) => new Promise<void>((res) => signal.addEventListener("abort", () => { aborted = true; res(); })));
  const id = await insertJob(appPool as unknown as QueryRunner, { kind: "t.run" });
  const { runner, logs } = realRunner(store, reg);
  const [job] = await store.claim(Q, reg.knownKindVersions(Q), 1, "m-test", 900);
  const done = runner.runClaimedJob(job);
  await sleep(50);
  const stolen = await appPool.query<{ lease_token: string }>("UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1 RETURNING lease_token", [id]);
  await done;
  assert.ok(aborted);
  assert.ok(logs.some((l) => l.event === "jobs.lease_lost" && l.reason === "LEASE_LOST"));
  const r = await row(appPool as unknown as QueryRunner, id);
  assert.deepEqual([r.status, r.lease_token, r.attempts], ["RUNNING", stolen.rows[0].lease_token, 1], "the other owner's row is untouched");
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M11 renewals failing: the handler is aborted before its real lease expires (no takeover window)", async (t) => {
  if (!(await needJobs(t))) return;
  const real = new PgJobStore(appPool as unknown as QueryRunner);
  const blocked: JobStore = {
    claim: real.claim.bind(real),
    heartbeat: async () => { throw Object.assign(new Error(DB_DETAIL), { code: "ECONNREFUSED" }); },
    complete: real.complete.bind(real),
    fail: real.fail.bind(real),
    release: real.release.bind(real),
    sweep: real.sweep.bind(real),
    enqueueDaily: real.enqueueDaily.bind(real),
  };
  let leaseStillValidAtAbort: unknown = null;
  const reg = realRunnerRegistry(({ signal, jobId }) =>
    new Promise<void>((res) =>
      signal.addEventListener("abort", () => {
        void appPool.query<{ v: boolean }>("SELECT lease_expires_at > now() AS v FROM jobs WHERE id = $1", [jobId]).then((q) => {
          leaseStillValidAtAbort = q.rows[0]?.v;
          res();
        });
      })
    )
  );
  const id = await insertJob(appPool as unknown as QueryRunner, { kind: "t.run" });
  const { runner, logs } = realRunner(blocked, reg);
  const [job] = await real.claim(Q, reg.knownKindVersions(Q), 1, "m-test", 900);
  await runner.runClaimedJob(job);
  // runClaimedJob returns as soon as the abort fires; the handler's own check finishes just after.
  assert.ok(await waitUntil(async () => leaseStillValidAtAbort !== null, 2_000));
  assert.ok(logs.some((l) => l.event === "jobs.lease_lost" && l.reason === "RENEWAL_TIMEOUT"));
  assert.equal(leaseStillValidAtAbort, true, "aborted while the lease was still held");
  assert.equal((await row(appPool as unknown as QueryRunner, id)).status, "RUNNING", "no write; the sweep takes over later");
  assert.doesNotMatch(JSON.stringify(logs), /secret_table|254712345678/);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M12 graceful stop on real rows: unfinished job released (attempt back, release_count+1); finished job untouched", async (t) => {
  if (!(await needJobs(t))) return;
  const control = createJobControlPool(env.databaseUrl);
  extraPools.push(control);
  const store = new PgJobStore(asRunner(control));
  const reg = new JobRegistry([
    defineJobKind({ kind: "t.quick", queue: Q, currentVersion: 1, versions: { 1: z.object({}).strict() }, handler: async () => undefined, timeoutMs: 10_000, maxAttempts: 3 }),
    defineJobKind({ kind: "t.stuck", queue: Q, currentVersion: 1, versions: { 1: z.object({}).strict() }, handler: () => new Promise<void>(() => undefined), timeoutMs: 10_000, maxAttempts: 3 }),
  ]);
  const db = appPool as unknown as QueryRunner;
  const quick = await insertJob(db, { kind: "t.quick" });
  const stuck = await insertJob(db, { kind: "t.stuck" });
  const { runner } = realRunner(store, reg, { leaseMs: 30_000, heartbeatIntervalMs: 10_000, renewalDeadlineMs: 15_000 });
  runner.start();
  assert.ok(await waitUntil(async () => (await row(db, quick)).status === "SUCCEEDED" && (await row(db, stuck)).status === "RUNNING"));
  assert.equal(await runner.stop(), 1);
  const s = await row(db, stuck);
  assert.deepEqual([s.status, s.attempts, s.release_count, s.last_error_code, s.lease_token, s.lease_owner], ["QUEUED", 0, 1, "RELEASED_ON_SHUTDOWN", null, null]);
  const q = await row(db, quick);
  assert.deepEqual([q.status, q.attempts, q.release_count], ["SUCCEEDED", 1, 0]);
  await control.end();
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M13 two schedulers racing (two pools, 10 ticks each) enqueue exactly one daily jobs.purge keyed by the database date", async (t) => {
  if (!(await needJobs(t))) return;
  const { rows: d } = await appPool.query<{ key: string }>("SELECT 'jobs.purge:' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS key");
  const key = d[0].key;
  const pre = await appPool.query("SELECT id FROM jobs WHERE dedupe_key = $1", [key]);
  if (pre.rowCount) {
    t.skip("a daily jobs.purge row for today already exists in dsh_gateway_test; not touching it");
    return;
  }
  const s1 = new PgJobStore(asRunner(testPool(2)));
  const s2 = new PgJobStore(asRunner(testPool(2)));
  const reg = createDefaultJobRegistry();
  const counts = await Promise.all([...Array(10)].flatMap(() => [runSchedulerTick(s1, reg), runSchedulerTick(s2, reg)]));
  assert.equal(counts.reduce((x, y) => x + y, 0), 1);
  const rows = await appPool.query<{ id: string; queue: string; kind: string; status: string; payload: unknown }>("SELECT id, queue, kind, status, payload FROM jobs WHERE dedupe_key = $1", [key]);
  assert.equal(rows.rowCount, 1);
  purgeRowIds.push(rows.rows[0].id);
  assert.deepEqual([rows.rows[0].queue, rows.rows[0].kind, rows.rows[0].status, rows.rows[0].payload], ["maintenance", "jobs.purge", "QUEUED", {}]);
  await appPool.query("DELETE FROM jobs WHERE id = $1", [rows.rows[0].id]);
});

test("M14 purge on real rows: only expired terminal rows go (30/90 days, database time); batching; repeat and concurrent runs safe", async (t) => {
  if (!(await needJobs(t))) return;
  const db = appPool as unknown as QueryRunner;
  const other = await appPool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM jobs WHERE queue <> $1 AND ((status IN ('SUCCEEDED','CANCELLED') AND completed_at < now() - interval '30 days') OR (status = 'DEAD' AND completed_at < now() - interval '90 days'))`,
    [Q]
  );
  if (other.rows[0].n > 0) {
    t.skip("other expired terminal rows exist in dsh_gateway_test; the global purge would delete them");
    return;
  }
  const keep: Record<string, string> = {
    succeededInside: await insertJob(db, { status: "SUCCEEDED", completedAgo: "29 days 23 hours" }),
    cancelledInside: await insertJob(db, { status: "CANCELLED", completedAgo: "29 days 23 hours" }),
    deadInside: await insertJob(db, { status: "DEAD", completedAgo: "89 days 23 hours" }),
    deadAt60: await insertJob(db, { status: "DEAD", completedAgo: "60 days" }),
    queuedOld: await insertJob(db, { status: "QUEUED", createdAgo: "400 days" }),
    retryOld: await insertJob(db, { status: "FAILED_RETRYABLE", attempts: 1, createdAgo: "400 days" }),
    runningOld: await insertJob(db, { status: "RUNNING", attempts: 1, createdAgo: "400 days" }),
  };
  const gone: Record<string, string> = {
    succeededOutside: await insertJob(db, { status: "SUCCEEDED", completedAgo: "30 days 1 hour" }),
    cancelledOutside: await insertJob(db, { status: "CANCELLED", completedAgo: "30 days 1 hour" }),
    deadOutside: await insertJob(db, { status: "DEAD", completedAgo: "90 days 1 hour" }),
  };
  const ac = new AbortController();
  const r1 = await purgeTerminalJobs(asTxPool(testPool(2)), ac.signal, { batchSize: 2 });
  assert.deepEqual(r1, { deleted: 3, batches: 2, aborted: false });
  const left = await appPool.query<{ id: string }>("SELECT id FROM jobs WHERE queue = $1", [Q]);
  const leftIds = new Set(left.rows.map((x) => x.id));
  for (const [name, id] of Object.entries(keep)) assert.ok(leftIds.has(id), `kept ${name}`);
  for (const [name, id] of Object.entries(gone)) assert.ok(!leftIds.has(id), `deleted ${name}`);
  // Repeat: nothing more.
  assert.deepEqual(await purgeTerminalJobs(asTxPool(testPool(2)), ac.signal, { batchSize: 2 }), { deleted: 0, batches: 1, aborted: false });
  // Concurrent runs on two "runners": together they delete each expired row once.
  for (let i = 0; i < 7; i++) await insertJob(db, { status: i % 2 ? "DEAD" : "SUCCEEDED", completedAgo: "400 days" });
  const [x, y] = await Promise.all([
    purgeTerminalJobs(asTxPool(testPool(2)), ac.signal, { batchSize: 2 }),
    purgeTerminalJobs(asTxPool(testPool(2)), ac.signal, { batchSize: 2 }),
  ]);
  assert.equal(x.deleted + y.deleted, 7);
  const after = await appPool.query<{ id: string }>("SELECT id FROM jobs WHERE queue = $1", [Q]);
  assert.deepEqual(new Set(after.rows.map((z) => z.id)), new Set(Object.values(keep)), "final state equals a single run");
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

class Rollback extends Error {}

test("M15 admin retry/cancel on real rows write audit rows in the same transaction (rolled back afterwards)", async (t) => {
  if (!(await needJobs(t))) return;
  const auditBefore = (await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs")).rows[0].n;
  let deadId = "";
  await assert.rejects(
    appDb.transaction(async (tx) => {
      const [admin] = await tx
        .insert(users)
        .values({ firstName: "Jobs", lastName: "Admin", email: `jobs.admin.${Q}@example.com`, passwordHash: "x", role: "ADMIN", status: "ACTIVE" })
        .returning({ id: users.id });
      const run = async (text: string, values: unknown[] = []) => {
        // $n placeholders become bound drizzle parameters (never interpolated into the SQL text).
        const parts = text.split(/\$(\d+)/);
        const chunks = parts.map((p, i) => (i % 2 ? sql`${values[Number(p) - 1]}` : sql.raw(p)));
        const res = await tx.execute(sql.join(chunks, sql.raw("")));
        return res as unknown as { rows: Record<string, unknown>[]; rowCount: number | null };
      };
      const txRunner: QueryRunner = { query: async (text, values) => (await run(text, values ?? [])) as never };
      deadId = await insertJob(txRunner, { status: "DEAD", attempts: 3, maxAttempts: 3 });
      await txRunner.query("UPDATE jobs SET last_error_code = 'UPSTREAM_DOWN', payload = '{\"orderId\":\"PAYLOAD_MARKER\"}', dedupe_key = $1 WHERE id = $2", [`${Q}:admin`, deadId]);
      const queued = await insertJob(txRunner, { status: "QUEUED" });
      const running = await insertJob(txRunner, { status: "RUNNING", attempts: 1 });
      await insertJob(txRunner, { kind: "t.unknown", status: "QUEUED" });
      const store = createDrizzleAdminJobsStore(tx as unknown as DbExecutor);
      const ctx = { actorUserId: admin.id, reason: "Upstream fixed; retry this job.", ipAddress: "127.0.0.1" };

      assert.equal(await store.retry(deadId, ctx), "ok");
      let r = await row(txRunner, deadId);
      assert.deepEqual([r.status, r.attempts, r.completed_at, r.lease_token], ["QUEUED", 0, null, null]);
      assert.equal(await store.retry(deadId, ctx), "invalid_state", "only DEAD can be retried");
      assert.equal(await store.cancel(queued, ctx), "ok");
      r = await row(txRunner, queued);
      assert.equal(r.status, "CANCELLED");
      assert.ok(r.completed_at);
      assert.equal(await store.cancel(running, ctx), "invalid_state", "RUNNING can't be cancelled");
      assert.equal(await store.cancel(queued, ctx), "invalid_state");
      assert.equal(await store.retry(randomUUID(), ctx), "not_found");

      const audits = await run(`SELECT action, entity_type, entity_id, actor_user_id, metadata FROM audit_logs WHERE entity_type = 'job' ORDER BY action DESC`); // same transaction timestamp: order by action
      assert.deepEqual(audits.rows.map((a) => [a.action, a.entity_id, a.actor_user_id]), [
        ["jobs.retry", deadId, admin.id],
        ["jobs.cancel", queued, admin.id],
      ]);
      assert.deepEqual(audits.rows[0].metadata, { kind: "t.ok", previousStatus: "DEAD", previousAttempts: 3, reason: ctx.reason });
      assert.deepEqual(audits.rows[1].metadata, { kind: "t.ok", previousStatus: "QUEUED", previousAttempts: 0, reason: ctx.reason });

      const list = await store.list({ page: 1, pageSize: 50, queue: Q });
      const views = list.items.map(toAdminJobView);
      assert.equal(list.total, 4);
      const text = JSON.stringify(views);
      for (const m of ["PAYLOAD_MARKER", `${Q}:admin`, "test-owner"]) assert.ok(!text.includes(m), `leaked ${m}`);
      assert.equal(views.find((v) => v.id === running)?.leaseHeld, true);
      assert.equal(views.find((v) => v.id === deadId)?.lastErrorCode, "UPSTREAM_DOWN");
      const summary = await store.summary(realRegistry().knownKindVersions());
      assert.ok(summary.counts.some((c) => c.queue === Q && c.status === "CANCELLED" && c.count === 1));
      assert.ok(summary.unknownKindVersions.some((u) => u.kind === "t.unknown" && u.payloadVersion === 1 && u.count === 1));
      throw new Rollback();
    }),
    Rollback
  );
  const auditAfter = (await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs")).rows[0].n;
  assert.equal(auditAfter, auditBefore, "audit rows rolled back with the test transaction");
  assert.equal((await appPool.query("SELECT 1 FROM jobs WHERE id = $1", [deadId])).rowCount, 0);
  assert.equal((await appPool.query("SELECT 1 FROM users WHERE email = $1", [`jobs.admin.${Q}@example.com`])).rowCount, 0);
});

async function queueConnections(): Promise<number> {
  const { rows } = await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'dsh-job-queue'");
  return rows[0].n;
}

test("M16 control pool: never more than 2 connections under 12 concurrent queue statements", async (t) => {
  if (!(await needJobs(t))) return;
  assert.equal(JOB_CONTROL_POOL_MAX, 2);
  assert.ok(await waitUntil(async () => (await queueConnections()) === 0, 5_000), "baseline: no other queue pool connected");
  const control = createJobControlPool(env.databaseUrl);
  extraPools.push(control);
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peak = Math.max(peak, await queueConnections());
      await sleep(25);
    }
  })();
  await Promise.all(Array.from({ length: 12 }, () => control.query("SELECT pg_sleep(0.15)")));
  sampling = false;
  await sampler;
  assert.ok(peak >= 1 && peak <= 2, `peak dsh-job-queue connections ${peak}`);
  assert.ok(control.totalCount <= 2);
  await control.end();
  assert.ok(await waitUntil(async () => (await queueConnections()) === 0, 3_000));
});

test("M17 isolation: a payment reconciliation pass completes while the queue is saturated (4 handlers holding app-pool connections)", async (t) => {
  if (!(await needJobs(t))) return;
  const pending = await appPool.query<{ n: number }>("SELECT (SELECT count(*) FROM payment_attempts)::int + (SELECT count(*) FROM payments)::int AS n");
  if (pending.rows[0].n > 0) {
    t.skip("dsh_gateway_test holds payment rows; a real reconciliation pass could change them");
    return;
  }
  const control = createJobControlPool(env.databaseUrl);
  extraPools.push(control);
  let active = 0;
  let peak = 0;
  const reg = realRunnerRegistry(async ({ db }) => {
    active += 1;
    peak = Math.max(peak, active);
    await db.query("SELECT pg_sleep(1.2)");
    active -= 1;
  });
  for (let i = 0; i < 6; i++) await insertJob(appPool as unknown as QueryRunner, { kind: "t.run" });
  const { runner } = realRunner(new PgJobStore(asRunner(control)), reg, { concurrency: 4, leaseMs: 30_000, heartbeatIntervalMs: 10_000, renewalDeadlineMs: 15_000 });
  runner.start();
  assert.ok(await waitUntil(async () => active === 4, 3_000), "queue saturated");
  const mustNotCall = () => Promise.reject(new Error("must not be called"));
  const t0 = Date.now();
  await runPaymentWorkerOnce({
    client: { environment: "sandbox", getAccessToken: mustNotCall, stkPush: mustNotCall, stkQuery: mustNotCall } as never,
    activate: mustNotCall as never,
    onPaymentSucceeded: mustNotCall,
  });
  const took = Date.now() - t0;
  const status = getPaymentWorkerStatus();
  assert.equal(status.lastError, null);
  assert.ok(status.lastRunAt);
  assert.ok(took < 1_000, `payment pass took ${took} ms while the queue was saturated`);
  assert.ok(active === 4, "queue still saturated when the payment pass finished");
  assert.ok(await waitUntil(async () => (await appPool.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE queue = $1 AND status = 'SUCCEEDED'", [Q])).rows[0].n === 6, 8_000));
  await runner.stop();
  await control.end();
  assert.equal(peak, 4);
  await appPool.query("DELETE FROM jobs WHERE queue = $1", [Q]);
});

test("M18 runtime enabled with the real table: ready() passes, the daily purge is enqueued and runs to SUCCEEDED, shutdown closes the pool", async (t) => {
  if (!(await needJobs(t))) return;
  const { rows: d } = await appPool.query<{ key: string }>("SELECT 'jobs.purge:' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS key");
  const key = d[0].key;
  if ((await appPool.query("SELECT 1 FROM jobs WHERE dedupe_key = $1", [key])).rowCount) {
    t.skip("a daily jobs.purge row for today already exists; not touching it");
    return;
  }
  const logs: JobLogEvent[] = [];
  const dead: string[] = [];
  const rt = createJobRuntime({
    enabled: true,
    concurrency: 1,
    leaseMs: 60_000,
    pollMaxMs: 1_000,
    connectionString: () => env.databaseUrl,
    appPool: () => appPool as unknown as TransactionalPool,
    logger: (e) => logs.push(e),
    onDead: async (j) => void dead.push(j.id),
  });
  await rt.ready();
  assert.ok(await waitUntil(async () => (await queueConnections()) === 0, 5_000), "baseline: no other queue pool connected");
  rt.start();
  try {
    assert.ok(
      await waitUntil(async () => (await appPool.query("SELECT 1 FROM jobs WHERE dedupe_key = $1 AND status = 'SUCCEEDED'", [key])).rowCount === 1, 8_000),
      "daily purge enqueued, claimed and completed"
    );
    assert.ok((await queueConnections()) <= 2);
  } finally {
    await rt.shutdown();
    const ids = await appPool.query<{ id: string }>("SELECT id FROM jobs WHERE dedupe_key = $1", [key]);
    purgeRowIds.push(...ids.rows.map((r) => r.id));
  }
  assert.ok(await waitUntil(async () => (await queueConnections()) === 0, 3_000), "control pool closed");
  const r = await appPool.query<{ attempts: number; release_count: number }>("SELECT attempts, release_count FROM jobs WHERE dedupe_key = $1", [key]);
  assert.deepEqual(r.rows[0], { attempts: 1, release_count: 0 });
  assert.equal(dead.length, 0);
  assert.ok(logs.some((l) => l.event === "jobs.runner_started") && logs.some((l) => l.event === "jobs.runner_stopped"));
  await appPool.query("DELETE FROM jobs WHERE id = ANY($1::uuid[])", [purgeRowIds]);
});
