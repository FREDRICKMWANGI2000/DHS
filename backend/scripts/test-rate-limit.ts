/**
 * Stage 6 rate-limit tests (PostgreSQL store, HMAC keys, memory fallback).
 *
 * Run only through scripts/test-env.sh (database dsh_gateway_test, never dsh_db).
 *
 * Groups:
 *   U*  unit and HTTP tests: fake stores and fake executors, no database access.
 *   P*  real PostgreSQL, READ-ONLY: connection/statement timeouts and the missing-table behaviour.
 *   M*  need the `rate_limit_buckets` table (migration not yet approved). While the table is missing
 *       they are reported as SKIPPED, never as passed. When it exists they write only rows under a
 *       random test scope and delete them afterwards.
 *
 * This file never creates, alters or drops a table.
 */
import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import express, { Request, Response } from "express";
import { Pool } from "pg";
import {
  env,
  parseRateLimitQueryTimeoutMs,
  parseRateLimitStoreMode,
  validateRateLimitHmacSecret,
} from "../src/config/env";
import { pool as appPool } from "../src/db/client";
import {
  checkIdentifierRateLimit,
  createIpRateLimiter,
  defaultRateLimitStore,
  localOnlyRateLimitStore,
  MemoryRateLimitStore,
  RateLimitEntry,
  RateLimitStore,
} from "../src/middleware/rate-limit";
import { createPaymentsRouter } from "../src/routes/payments";
import { DbExecutor } from "../src/services/auth/audit.service";
import {
  computeRateLimitKey,
  HASHED_RATE_LIMIT_KEY_PATTERN,
  isHashedRateLimitKey,
  RateLimitKeyError,
} from "../src/services/rate-limit/key";
import {
  assertRateLimitTableExists,
  createRateLimitPool,
  deleteExpiredRateLimitBuckets,
  PostgresRateLimitStore,
  RATE_LIMIT_POOL_MAX,
  RateLimitResultError,
  RateLimitTableMissingError,
} from "../src/services/rate-limit/postgres-store";
import {
  RateLimitLogEvent,
  rateLimitFailureReason,
  ResilientRateLimitStore,
} from "../src/services/rate-limit/resilient-store";
import { createRateLimitRuntime } from "../src/services/rate-limit/runtime";

// ---------------------------------------------------------------------------------------------
// Fixtures. Values are generated per run; none is a real credential.
// ---------------------------------------------------------------------------------------------
const HMAC_HEX = crypto.randomBytes(32).toString("hex");
const HMAC_KEY = Buffer.from(HMAC_HEX, "hex");
const SESSION_LIKE = crypto.randomBytes(32).toString("hex");
const PHONE = "+254712345678";
const IP = "198.51.100.7";
const DB_DETAIL_MARKER = "Failing row contains (secret-detail-marker)";
const RUN = crypto.randomBytes(4).toString("hex");
const SCOPE = `t_rl_${RUN}`;

// Captures every console line written during the run, to prove nothing sensitive is logged.
const consoleLines: string[] = [];
for (const method of ["log", "warn", "error", "info"] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    consoleLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    original(...args);
  };
}

function collectLogs(): { events: RateLimitLogEvent[]; logger: (e: RateLimitLogEvent) => void } {
  const events: RateLimitLogEvent[] = [];
  return { events, logger: (e) => events.push(e) };
}

/** Controllable stand-in for the PostgreSQL store. */
class FakePrimary implements RateLimitStore {
  public mode: "ok" | "fail" | "hang" | "bad" = "ok";
  public calls = 0;
  private readonly memory = new MemoryRateLimitStore();
  public async increment(key: string, windowMs: number, nowMs?: number): Promise<RateLimitEntry> {
    this.calls += 1;
    if (this.mode === "fail") throw Object.assign(new Error(`connection lost; ${DB_DETAIL_MARKER}`), { code: "ECONNREFUSED" });
    if (this.mode === "hang") return new Promise<RateLimitEntry>(() => undefined);
    if (this.mode === "bad") throw new RateLimitResultError();
    return this.memory.increment(key, windowMs, nowMs);
  }
  public async reset(key: string): Promise<void> { await this.memory.reset(key); }
  public async clearAll(): Promise<void> { await this.memory.clearAll(); }
}

class ThrowingStore implements RateLimitStore {
  public async increment(): Promise<RateLimitEntry> { throw new Error("store down"); }
  public async reset(): Promise<void> { throw new Error("store down"); }
  public async clearAll(): Promise<void> { throw new Error("store down"); }
}

/** An executor whose audit insert fails like a database outage, with a detail that must not be logged. */
const failingAuditExecutor = {
  insert: () => {
    throw Object.assign(new Error(`insert failed: ${DB_DETAIL_MARKER} ${PHONE}`), { code: "08006" });
  },
} as unknown as DbExecutor;

function resilient(primary: RateLimitStore, opts: Partial<ConstructorParameters<typeof ResilientRateLimitStore>[0]> = {}) {
  return new ResilientRateLimitStore({ primary, fallback: new MemoryRateLimitStore(), hmacKey: HMAC_KEY, deadlineMs: 150, ...opts });
}

async function withServer<T>(app: express.Express, fn: (base: string) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------------------------
// Database guard: every database access below goes through this check first.
// ---------------------------------------------------------------------------------------------
let guardChecked = false;
async function assertTestDatabase(): Promise<void> {
  if (guardChecked) return;
  const { rows } = await appPool.query<{ db: string }>("SELECT current_database() AS db");
  const name = rows[0]?.db ?? "";
  assert.notEqual(name, "dsh_db", "refusing to run against dsh_db");
  assert.match(name, /^dsh_[a-z0-9_]*test[a-z0-9_]*$/, "tests must run against a dsh_*test* database (use scripts/test-env.sh)");
  guardChecked = true;
}

let tablePresent: boolean | null = null;
async function hasTable(): Promise<boolean> {
  await assertTestDatabase();
  if (tablePresent === null) {
    const { rows } = await appPool.query<{ present: boolean }>("SELECT to_regclass('public.rate_limit_buckets') IS NOT NULL AS present");
    tablePresent = rows[0]?.present === true;
  }
  return tablePresent;
}
const PENDING = "PENDING: table rate_limit_buckets missing (migration 0007 not yet approved/applied)";
async function needTable(t: TestContext): Promise<boolean> {
  if (await hasTable()) return true;
  t.skip(PENDING);
  return false;
}

const extraPools: Pool[] = [];
function testPool(timeoutMs = 300): Pool {
  const p = createRateLimitPool({ connectionString: env.databaseUrl, timeoutMs });
  extraPools.push(p);
  return p;
}

test.after(async () => {
  if (tablePresent) await appPool.query("DELETE FROM rate_limit_buckets WHERE key LIKE $1", [`%:${SCOPE}%`]).catch(() => undefined);
  await Promise.all(extraPools.map((p) => p.end().catch(() => undefined)));
  await appPool.end();
});

// =============================================================================================
// U: configuration (feature flag, timeout, R20 secret)
// =============================================================================================
test("U1. RATE_LIMIT_STORE defaults to memory; unknown values are rejected, not silently defaulted", () => {
  assert.equal(parseRateLimitStoreMode(undefined), "memory");
  assert.equal(parseRateLimitStoreMode(""), "memory");
  assert.equal(parseRateLimitStoreMode("postgres"), "postgres");
  assert.equal(parseRateLimitStoreMode(" Memory "), "memory");
  assert.throws(() => parseRateLimitStoreMode("redis"), /RATE_LIMIT_STORE/);
  assert.equal(parseRateLimitQueryTimeoutMs(undefined), 300);
  assert.equal(parseRateLimitQueryTimeoutMs("250"), 250);
  for (const bad of ["49", "2001", "abc", "1.5", "-1"]) assert.throws(() => parseRateLimitQueryTimeoutMs(bad), /RATE_LIMIT_QUERY_TIMEOUT_MS/);
});

test("U2. RATE_LIMIT_HMAC_SECRET: required, hex, >= 32 bytes, not repeated, never the session secret; errors never echo the value", () => {
  const cases: Array<[string | undefined, RegExp]> = [
    [undefined, /Missing required environment variable 'RATE_LIMIT_HMAC_SECRET'/],
    ["   ", /Missing/],
    ["z".repeat(64), /hexadecimal/],
    ["a".repeat(65), /hexadecimal/],
    ["ab".repeat(31), /at least 32 bytes/],
    ["0".repeat(64), /repeated/],
  ];
  for (const [value, expected] of cases) {
    assert.throws(() => validateRateLimitHmacSecret(value, SESSION_LIKE), (err: Error) => {
      assert.match(err.message, expected);
      if (value && value.trim()) assert.ok(!err.message.includes(value.trim()), "error message must not contain the value");
      return true;
    });
  }
  // Key separation: the session secret (any letter case) is refused, with no fallback.
  assert.throws(() => validateRateLimitHmacSecret(SESSION_LIKE, SESSION_LIKE), /different from 'SESSION_SECRET'/);
  assert.throws(() => validateRateLimitHmacSecret(SESSION_LIKE.toUpperCase(), SESSION_LIKE), /different from 'SESSION_SECRET'/);
  const key = validateRateLimitHmacSecret(HMAC_HEX, SESSION_LIKE);
  assert.equal(key.length, 32);
  assert.ok(key.equals(HMAC_KEY));
});

// =============================================================================================
// U: HMAC keys
// =============================================================================================
test("U3. HMAC keys are deterministic, scoped, shaped for the table and unrelated to plain hashes or the session secret", () => {
  const a = computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_payer", PHONE);
  assert.equal(a, computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_payer", PHONE), "deterministic");
  assert.notEqual(a, computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_payer", "+254712345679"), "identifier changes the key");
  assert.notEqual(a, computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_device", PHONE), "scope changes the digest");
  assert.notEqual(a.split(":").pop(), computeRateLimitKey(HMAC_KEY, "ip", "wifi_guest_payer", PHONE).split(":").pop(), "kind changes the digest");
  assert.notEqual(a, computeRateLimitKey(crypto.randomBytes(32), "id", "wifi_guest_payer", PHONE), "different secret, different key");

  const digest = a.split(":").pop()!;
  assert.notEqual(digest, crypto.createHash("sha256").update(PHONE).digest("hex"), "not a plain SHA-256");
  const underSession = crypto.createHmac("sha256", Buffer.from(SESSION_LIKE, "hex")).update(`id\u0000wifi_guest_payer\u0000${PHONE}`).digest("hex");
  assert.notEqual(digest, underSession, "not derived from the session secret");

  assert.ok(!a.includes(PHONE) && !a.includes("254712345678"));
  assert.match(a, HASHED_RATE_LIMIT_KEY_PATTERN);
  // Every scope name used by the application fits the 128-character column.
  for (const scope of ["auth:public_resend_verification:email", "auth:forgot_password:identifier", "receipts:view:ip", "wifi_purchase_reconnect", "mpesa_callback"]) {
    const key = computeRateLimitKey(HMAC_KEY, "ip", scope, "2001:db8::1");
    assert.ok(isHashedRateLimitKey(key) && key.length <= 128, scope);
  }
  assert.throws(() => computeRateLimitKey(HMAC_KEY, "id", "Bad Scope", PHONE), RateLimitKeyError);
  // Raw keys (what the memory store uses) never pass the hashed-key check.
  for (const raw of [`id:wifi_guest_payer:${PHONE}`, `ip:auth:login:ip:${IP}`, "ip:auth:login:ip:2001:db8::1", "id:auth:login:identifier:user@example.com"]) {
    assert.equal(isHashedRateLimitKey(raw), false, raw);
  }
});

// =============================================================================================
// U: store selection (feature flag)
// =============================================================================================
test("U4. Memory mode (default): memory store, no secret, no pool and no table check; status store is the same object", async () => {
  if (!process.env.RATE_LIMIT_STORE) {
    assert.equal(env.rateLimitStore, "memory");
    assert.ok(defaultRateLimitStore instanceof MemoryRateLimitStore, "this process uses the memory store");
    assert.equal(localOnlyRateLimitStore, defaultRateLimitStore, "memory mode: status scopes share the default store, behaviour unchanged");
  }
  const touched: string[] = [];
  const { events, logger } = collectLogs();
  const runtime = createRateLimitRuntime(() => new MemoryRateLimitStore(), {
    mode: "memory",
    queryTimeoutMs: 300,
    hmacKey: () => { touched.push("secret"); throw new Error("secret must not be read in memory mode"); },
    connectionString: () => { touched.push("db"); return "unused"; },
    adminPool: () => { touched.push("admin"); throw new Error("no database in memory mode"); },
  }, logger);
  await runtime.ready();
  await runtime.shutdown();
  assert.ok(runtime.store instanceof MemoryRateLimitStore);
  assert.equal(runtime.localStore, runtime.store);
  assert.equal((runtime.store as RateLimitStore).keyFor, undefined, "memory mode keeps today's plain keys");
  assert.deepEqual(touched, []);
  assert.deepEqual(events, [{ event: "rate_limit.store_selected", store: "memory" }]);
});

test("U5. Postgres mode: an invalid secret stops startup (no fallback); a valid one gives a separate local store and no early connection", () => {
  const base = { mode: "postgres" as const, queryTimeoutMs: 300, connectionString: () => { throw new Error("must not connect at construction"); }, adminPool: () => { throw new Error("unused"); } };
  assert.throws(() => createRateLimitRuntime(() => new MemoryRateLimitStore(), { ...base, hmacKey: () => validateRateLimitHmacSecret(undefined, SESSION_LIKE) }), /RATE_LIMIT_HMAC_SECRET/);
  assert.throws(() => createRateLimitRuntime(() => new MemoryRateLimitStore(), { ...base, hmacKey: () => validateRateLimitHmacSecret(SESSION_LIKE, SESSION_LIKE) }), /different from 'SESSION_SECRET'/);
  const runtime = createRateLimitRuntime(() => new MemoryRateLimitStore(), { ...base, hmacKey: () => HMAC_KEY });
  assert.ok(runtime.store instanceof ResilientRateLimitStore);
  assert.ok(runtime.localStore instanceof MemoryRateLimitStore, "status scopes stay in memory (S6-D6)");
  assert.notEqual(runtime.localStore, runtime.store);
  assert.equal(RATE_LIMIT_POOL_MAX, 4);
});

// =============================================================================================
// U: PostgreSQL store input/output checks (fake pool, no database)
// =============================================================================================
test("U6. PostgreSQL store: refuses raw keys before any query, rejects malformed results, and uses the database's time left", async () => {
  let queries = 0;
  let rows: Array<Record<string, unknown>> = [{ count: 3, ttl_ms: "60000" }];
  const fakePool = { query: async () => { queries += 1; return { rows }; } } as unknown as Pool;
  const store = new PostgresRateLimitStore(fakePool);
  await assert.rejects(store.increment(`id:wifi_guest_payer:${PHONE}`, 60_000), RateLimitKeyError);
  await assert.rejects(store.reset(`ip:auth:login:ip:${IP}`), RateLimitKeyError);
  assert.equal(queries, 0, "a raw key never reaches SQL");

  const key = computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_payer", PHONE);
  await assert.rejects(store.increment(key, 0), RateLimitKeyError);
  // App clock 1000 ms, database says 60 s left: reset is 61000 whatever the database clock reads.
  assert.deepEqual(await store.increment(key, 60_000, 1_000), { count: 3, resetAtMs: 61_000 });
  for (const bad of [[], [{ count: null, ttl_ms: 5 }], [{ count: 0, ttl_ms: 5 }], [{ count: 2, ttl_ms: "x" }], [{ count: 2, ttl_ms: -1 }]]) {
    rows = bad as Array<Record<string, unknown>>;
    await assert.rejects(store.increment(key, 60_000, 1_000), RateLimitResultError, JSON.stringify(bad));
  }
});

// =============================================================================================
// U: fallback, deadline, retry interval, recovery, no fail-open
// =============================================================================================
test("U7. Fallback: a failing PostgreSQL store is replaced by memory that still enforces the limit", async () => {
  const primary = new FakePrimary();
  primary.mode = "fail";
  const { events, logger } = collectLogs();
  const store = resilient(primary, { logger });
  const key = store.keyFor("ip", SCOPE, IP);
  const counts: number[] = [];
  for (let i = 0; i < 4; i += 1) counts.push((await store.increment(key, 60_000)).count);
  assert.deepEqual(counts, [1, 2, 3, 4], "every request is counted (memory)");
  assert.equal(store.isDegraded, true);
  assert.deepEqual(events.map((e) => e.event), ["rate_limit.store_degraded"], "degraded logged once, not per request");
  assert.deepEqual(events[0], { event: "rate_limit.store_degraded", reason: "connect", fallbackRequests: 0 });
});

test("U8. Deadline: a hung PostgreSQL call is abandoned at the deadline and the request is counted in memory", async () => {
  const primary = new FakePrimary();
  primary.mode = "hang";
  const { events, logger } = collectLogs();
  const store = resilient(primary, { deadlineMs: 120, logger });
  const started = Date.now();
  const entry = await store.increment(store.keyFor("id", SCOPE, PHONE), 60_000);
  const elapsed = Date.now() - started;
  assert.equal(entry.count, 1);
  assert.ok(elapsed >= 110 && elapsed < 600, `answered after ${elapsed} ms`);
  assert.equal((events[0] as { reason: string }).reason, "deadline");
});

test("U9. Retry interval (5 s): while degraded only one call per interval tries PostgreSQL, then recovery is logged", async () => {
  let now = 1_000_000;
  const primary = new FakePrimary();
  primary.mode = "fail";
  const { events, logger } = collectLogs();
  const store = resilient(primary, { logger, clock: () => now, retryIntervalMs: 5_000 });
  const key = store.keyFor("ip", SCOPE, "203.0.113.9");
  await store.increment(key, 60_000);
  assert.equal(primary.calls, 1);
  for (let i = 0; i < 10; i += 1) await store.increment(key, 60_000);
  assert.equal(primary.calls, 1, "no retries inside the interval");

  now += 5_001;
  primary.mode = "hang";
  await Promise.all(Array.from({ length: 8 }, () => store.increment(key, 60_000)));
  assert.equal(primary.calls, 2, "concurrent requests at the probe time make exactly one probe");

  now += 5_001;
  primary.mode = "ok";
  const entry = await store.increment(key, 60_000);
  assert.equal(entry.count, 1, "back on the shared store (fresh counter there)");
  assert.equal(store.isDegraded, false);
  const recovered = events.find((e) => e.event === "rate_limit.store_recovered") as { degradedForMs: number; fallbackRequests: number };
  assert.ok(recovered, "recovery logged");
  assert.equal(recovered.fallbackRequests, 19);
  assert.equal(recovered.degradedForMs, 10_002);
});

test("U10. Degraded warnings repeat at most once a minute", async () => {
  let now = 0;
  const primary = new FakePrimary();
  primary.mode = "fail";
  const { events, logger } = collectLogs();
  const store = resilient(primary, { logger, clock: () => now, retryIntervalMs: 1_000, degradedLogIntervalMs: 60_000 });
  const key = store.keyFor("ip", SCOPE, "203.0.113.10");
  for (let i = 0; i < 30; i += 1) { now += 5_000; await store.increment(key, 600_000); }
  assert.equal(events.filter((e) => e.event === "rate_limit.store_degraded").length, 3, "150 s of failures -> 3 warnings");
});

test("U11. No fail-open: if both stores fail the call rejects; a raw key is refused; a malformed result falls back, never allows", async () => {
  const both = new ResilientRateLimitStore({ primary: new ThrowingStore(), fallback: new ThrowingStore(), hmacKey: HMAC_KEY, deadlineMs: 100, logger: () => undefined });
  await assert.rejects(both.increment(both.keyFor("ip", SCOPE, IP), 60_000), /store down/);
  const primary = new FakePrimary();
  const store = resilient(primary, { logger: () => undefined });
  await assert.rejects(store.increment(`ip:${SCOPE}:${IP}`, 60_000), RateLimitKeyError);
  assert.equal(primary.calls, 0);
  primary.mode = "bad";
  const entry = await store.increment(store.keyFor("ip", SCOPE, IP), 60_000);
  assert.equal(entry.count, 1, "counted in memory");
  assert.equal(rateLimitFailureReason(new RateLimitResultError()), "bad_result");
});

test("U12. Several instances (documented limitation): two fallback stores each allow the full limit", async () => {
  const a = resilient(Object.assign(new FakePrimary(), { mode: "fail" as const }), { logger: () => undefined });
  const b = resilient(Object.assign(new FakePrimary(), { mode: "fail" as const }), { logger: () => undefined });
  const key = a.keyFor("id", SCOPE, PHONE);
  assert.equal(key, b.keyFor("id", SCOPE, PHONE), "same secret, same key on every instance");
  const limit = 5;
  let allowed = 0;
  for (let i = 0; i < limit * 2; i += 1) {
    const entry = await (i % 2 === 0 ? a : b).increment(key, 60_000);
    if (entry.count <= limit) allowed += 1;
  }
  assert.equal(allowed, limit * 2, "during an outage N instances allow N x the limit (spec 7.3)");
});

test("U13. Failure reasons are codes only, never messages or details", () => {
  assert.equal(rateLimitFailureReason(Object.assign(new Error(DB_DETAIL_MARKER), { code: "23514" })), "query_error_23514");
  assert.equal(rateLimitFailureReason(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })), "timeout");
  assert.equal(rateLimitFailureReason(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), "connect");
  assert.equal(rateLimitFailureReason(new Error("timeout exceeded when trying to connect")), "connect_timeout");
  assert.equal(rateLimitFailureReason(new Error(DB_DETAIL_MARKER)), "error");
});

// =============================================================================================
// U: HTTP behaviour (express, fake executors)
// =============================================================================================
test("U14. Over the limit returns 429 even when the audit write fails (S6-D1); within the limit passes", async () => {
  const app = express();
  app.set("trust proxy", false);
  const store = resilient(Object.assign(new FakePrimary(), { mode: "fail" as const }), { logger: () => undefined });
  let reached = 0;
  app.get("/x", createIpRateLimiter({ scope: SCOPE, maxRequests: 2, windowMs: 60_000, store, executor: failingAuditExecutor }), (_req: Request, res: Response) => {
    reached += 1;
    res.json({ ok: true });
  });
  await withServer(app, async (base) => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await fetch(`${base}/x`)).status);
    assert.deepEqual(statuses, [200, 200, 429]);
    const res = await fetch(`${base}/x`);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
  });
  assert.equal(reached, 2);
  assert.ok(consoleLines.some((l) => l.includes("rate_limit.audit_failed") && l.includes("query_error_08006")));

  const result = await checkIdentifierRateLimit({ scope: SCOPE, normalizedIdentifier: PHONE, clientIp: IP, maxRequests: 0, store, executor: failingAuditExecutor });
  assert.equal(result.allowed, false, "identifier limit still refuses when the audit write fails");
});

test("U15. No fail-open over HTTP: when both stores fail the request gets 500 and the handler never runs", async () => {
  const app = express();
  const store = new ResilientRateLimitStore({ primary: new ThrowingStore(), fallback: new ThrowingStore(), hmacKey: HMAC_KEY, deadlineMs: 100, logger: () => undefined });
  let reached = 0;
  app.get("/x", createIpRateLimiter({ scope: SCOPE, maxRequests: 100, store, executor: failingAuditExecutor }), (_req: Request, res: Response) => {
    reached += 1;
    res.json({ ok: true });
  });
  await withServer(app, async (base) => {
    assert.equal((await fetch(`${base}/x`)).status, 500);
  });
  assert.equal(reached, 0);
  await assert.rejects(checkIdentifierRateLimit({ scope: SCOPE, normalizedIdentifier: PHONE, clientIp: IP, store, executor: failingAuditExecutor }));
});

test("U16. Payment status polls use the local store (S6-D6); purchases keep the shared store", async () => {
  const seen: Record<string, string[]> = { shared: [], status: [] };
  const spy = (name: "shared" | "status"): RateLimitStore => {
    const memory = new MemoryRateLimitStore();
    return { increment: (k, w, n) => { seen[name].push(k); return memory.increment(k, w, n); }, reset: (k) => memory.reset(k), clearAll: () => memory.clearAll() };
  };
  const router = createPaymentsRouter({ executor: failingAuditExecutor, rateLimitStore: spy("shared"), statusRateLimitStore: spy("status") });
  const app = express();
  app.use(router);
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/wifi/guest/purchase`);
    assert.equal(res.status, 404, "no guest cookie");
  });
  assert.equal(seen.status.length, 1);
  assert.ok(seen.status[0].startsWith("ip:wifi_guest_status:"));
  assert.equal(seen.shared.length, 0);
});

// =============================================================================================
// P: real PostgreSQL, read-only
// =============================================================================================
test("P1. Database unavailable (closed port): the dedicated pool fails fast and requests fall back to memory", async () => {
  const deadPool = createRateLimitPool({ connectionString: "postgresql://nobody@127.0.0.1:1/none", timeoutMs: 300 });
  extraPools.push(deadPool);
  const { events, logger } = collectLogs();
  const store = resilient(new PostgresRateLimitStore(deadPool), { deadlineMs: 350, logger });
  const started = Date.now();
  const entry = await store.increment(store.keyFor("ip", SCOPE, IP), 60_000);
  assert.equal(entry.count, 1);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(["connect", "connect_timeout", "deadline"].includes((events[0] as { reason: string }).reason));
});

test("P2. Real PostgreSQL: the dedicated pool enforces the 300 ms statement timeout (server-side cancel)", async () => {
  await assertTestDatabase();
  const p = testPool(300);
  const started = Date.now();
  const err = await p.query("SELECT pg_sleep(2)").then(() => null, (e: unknown) => e);
  const elapsed = Date.now() - started;
  assert.ok(err, "the sleep must be cancelled");
  assert.equal(rateLimitFailureReason(err), "timeout");
  assert.ok(elapsed < 1_500, `cancelled after ${elapsed} ms`);
});

test("P3. Real PostgreSQL: startup check and runtime behaviour match whether the table exists", async () => {
  if (await hasTable()) {
    await assertRateLimitTableExists(appPool);
    return;
  }
  await assert.rejects(assertRateLimitTableExists(appPool), RateLimitTableMissingError, "S6-D2: postgres mode refuses to start");
  // At runtime a missing table is just another failure: the request is counted in memory.
  const { events, logger } = collectLogs();
  const store = resilient(new PostgresRateLimitStore(testPool()), { deadlineMs: 350, logger });
  const entry = await store.increment(store.keyFor("id", SCOPE, PHONE), 60_000);
  assert.equal(entry.count, 1);
  assert.equal((events[0] as { reason: string }).reason, "query_error_42P01");
});

// =============================================================================================
// M: need the rate_limit_buckets table (pending migration approval)
// =============================================================================================
test("M1. Within the limit and over it, on PostgreSQL", async (t) => {
  if (!(await needTable(t))) return;
  const store = resilient(new PostgresRateLimitStore(testPool()), { deadlineMs: 350, logger: () => undefined });
  const key = store.keyFor("ip", SCOPE, "192.0.2.1");
  const counts: number[] = [];
  for (let i = 0; i < 4; i += 1) counts.push((await store.increment(key, 60_000)).count);
  assert.deepEqual(counts, [1, 2, 3, 4]);
  assert.equal(store.isDegraded, false);
});

test("M2. 50 concurrent requests over two pools at limit 10: counts are exactly 1..50 and exactly 10 are allowed", async (t) => {
  if (!(await needTable(t))) return;
  const a = new PostgresRateLimitStore(testPool(2_000));
  const b = new PostgresRateLimitStore(testPool(2_000));
  const key = computeRateLimitKey(HMAC_KEY, "id", SCOPE, "concurrent");
  const entries = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b).increment(key, 60_000)));
  const counts = entries.map((e) => e.count).sort((x, y) => x - y);
  assert.deepEqual(counts, Array.from({ length: 50 }, (_, i) => i + 1));
  assert.equal(counts.filter((c) => c <= 10).length, 10);
});

test("M3. Two identifiers keep separate counters; stored keys are HMACs, not raw values or plain hashes", async (t) => {
  if (!(await needTable(t))) return;
  const store = new PostgresRateLimitStore(testPool());
  const k1 = computeRateLimitKey(HMAC_KEY, "id", SCOPE, PHONE);
  const k2 = computeRateLimitKey(HMAC_KEY, "id", SCOPE, "+254700000001");
  await store.increment(k1, 60_000);
  await store.increment(k1, 60_000);
  assert.equal((await store.increment(k2, 60_000)).count, 1);
  const { rows } = await appPool.query<{ key: string }>("SELECT key FROM rate_limit_buckets WHERE key LIKE $1", [`%:${SCOPE}:%`]);
  assert.ok(rows.length >= 2);
  const plain = crypto.createHash("sha256").update(PHONE).digest("hex");
  for (const { key } of rows) {
    assert.match(key, HASHED_RATE_LIMIT_KEY_PATTERN);
    assert.ok(!key.includes(PHONE) && !key.includes("254712345678") && !key.includes(plain));
  }
});

test("M4. The CHECK constraint refuses a raw identifier even if code tried to store one", async (t) => {
  if (!(await needTable(t))) return;
  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await assert.rejects(
      client.query("INSERT INTO rate_limit_buckets (key, count, reset_at) VALUES ($1, 1, now())", [`id:${SCOPE}:${PHONE}`]),
      (err: { code?: string }) => err.code === "23514"
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("M5. Timeout on real PostgreSQL: a locked table makes the limiter answer from memory within the deadline", async (t) => {
  if (!(await needTable(t))) return;
  const locker = await appPool.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE rate_limit_buckets IN ACCESS EXCLUSIVE MODE");
    const { events, logger } = collectLogs();
    const store = resilient(new PostgresRateLimitStore(testPool(300)), { deadlineMs: 350, logger });
    const started = Date.now();
    const entry = await store.increment(store.keyFor("ip", SCOPE, "192.0.2.50"), 60_000);
    assert.equal(entry.count, 1);
    assert.ok(Date.now() - started < 800);
    assert.ok(["timeout", "deadline"].includes((events[0] as { reason: string }).reason));
  } finally {
    await locker.query("ROLLBACK");
    locker.release();
  }
});

test("M6. Cleanup deletes only rows expired more than an hour ago, in batches", async (t) => {
  if (!(await needTable(t))) return;
  const key = (label: string) => computeRateLimitKey(HMAC_KEY, "id", `${SCOPE}_cleanup`, label);
  const old = [key("old1"), key("old2"), key("old3")];
  const recent = key("recent");
  const live = key("live");
  await appPool.query(
    `INSERT INTO rate_limit_buckets (key, count, reset_at) VALUES
       ($1, 1, now() - interval '2 hours'), ($2, 1, now() - interval '3 hours'), ($3, 1, now() - interval '90 minutes'),
       ($4, 1, now() - interval '30 minutes'), ($5, 1, now() + interval '10 minutes')`,
    [...old, recent, live]
  );
  await deleteExpiredRateLimitBuckets(appPool, { retentionMs: 60 * 60 * 1000, batchSize: 2, maxBatches: 10 });
  const { rows } = await appPool.query<{ key: string }>("SELECT key FROM rate_limit_buckets WHERE key = ANY($1)", [[...old, recent, live]]);
  assert.deepEqual(rows.map((r) => r.key).sort(), [recent, live].sort());
});

test("M7. Several instances share one PostgreSQL counter; the reset time follows the database window", async (t) => {
  if (!(await needTable(t))) return;
  const one = resilient(new PostgresRateLimitStore(testPool()), { deadlineMs: 350, logger: () => undefined });
  const two = resilient(new PostgresRateLimitStore(testPool()), { deadlineMs: 350, logger: () => undefined });
  const key = one.keyFor("ip", SCOPE, "192.0.2.77");
  const nowMs = Date.now();
  await one.increment(key, 60_000, nowMs);
  const entry = await two.increment(key, 60_000, nowMs);
  assert.equal(entry.count, 2, "the second instance sees the first one's request");
  assert.ok(Math.abs(entry.resetAtMs - nowMs - 60_000) < 2_000);
});

test("M8. Recovery on real PostgreSQL: after an outage the store returns to the shared counter", async (t) => {
  if (!(await needTable(t))) return;
  let now = 0;
  const real = new PostgresRateLimitStore(testPool());
  let broken = true;
  const flaky: RateLimitStore = {
    increment: (k, w, n) => (broken ? Promise.reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" })) : real.increment(k, w, n)),
    reset: (k) => real.reset(k),
    clearAll: () => real.clearAll(),
  };
  const { events, logger } = collectLogs();
  const store = resilient(flaky, { deadlineMs: 350, logger, clock: () => now });
  const key = store.keyFor("ip", SCOPE, "192.0.2.88");
  await store.increment(key, 60_000);
  broken = false;
  now += 5_001;
  assert.equal((await store.increment(key, 60_000)).count, 1);
  assert.ok(events.some((e) => e.event === "rate_limit.store_recovered"));
});

// =============================================================================================
// Log hygiene: runs last, over everything printed above
// =============================================================================================
test("Z1. Nothing sensitive was logged: no identifiers, IPs, HMAC secret or digests, or database error details", () => {
  const digest = computeRateLimitKey(HMAC_KEY, "id", "wifi_guest_payer", PHONE).split(":").pop()!;
  const all = consoleLines.join("\n");
  for (const forbidden of [PHONE, "254712345678", IP, HMAC_HEX, digest, DB_DETAIL_MARKER, "secret-detail-marker", SESSION_LIKE]) {
    assert.ok(!all.includes(forbidden), `log output contains a forbidden value (${forbidden.slice(0, 6)}...)`);
  }
});
