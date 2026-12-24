/**
 * Stage 2A: Wi-Fi session lifecycle hardening (reconnection, wall-clock expiry, MAC cookies, revocation,
 * router outages, credentials). Runs against the stateful FAKE RouterOS in scripts/lib/fake-routeros.ts
 * and rolled-back transactions on the test database. The real CHR is never contacted.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../src/db/client";
import { auditLogs, payments, users, wifiGatewayAttempts, wifiPackages, wifiSessions } from "../src/db/schema";
import { createApp } from "../src/app";
import { MemoryRateLimitStore } from "../src/middleware/rate-limit";
import { DbExecutor } from "../src/services/auth/audit.service";
import { hashPassword } from "../src/services/auth/password.service";
import { createSession, UserRole } from "../src/services/auth/session.service";
import { SESSION_COOKIE_NAME } from "../src/utils/auth-cookie";
import { loadPurchaseStatus } from "../src/services/payments/mpesa/purchase-status";
import {
  activatePaidWifiSession,
  expireDueWifiSessions,
  formatRouterOsDuration,
  ProvisioningError,
  readConnectivity,
  reconnectWifiSession,
  resetConnectivity,
  revokeWifiSessionAccess,
  RouterOsGatewayProvider,
  routerOsUserName,
  runReconnectSweep,
  runRouterCleanupSweep,
  runWifiLifecycleOnce,
} from "../src/services/gateway";
import { FakeOptions, FakeRouter, provCfg, readCfg, removePki, SERVER, SUBNETS, withFake } from "./lib/fake-routeros";

/* ══ Harness ════════════════════════════════════════════════════════════════════════════════ */

const ROLLBACK = Symbol("ROLLBACK");
async function inRolledBackTx(fn: (tx: DbExecutor) => Promise<void>) {
  try {
    await db.transaction(async (tx) => { await fn(tx as unknown as DbExecutor); throw ROLLBACK; });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

/** One clock shared by DSH and the fake router. `tick` moves both. */
function world(f: FakeRouter, start = new Date("2026-12-23T10:00:00.000Z")) {
  let now = start.getTime();
  const passwords: string[] = [];
  const clock = () => new Date(now);
  const tick = (seconds: number) => {
    now += seconds * 1000;
    f.advance(seconds);
  };
  const jump = (ms: number) => { now += ms; };
  const generatePassword = () => {
    const p = `pw${passwords.length}${crypto.randomBytes(10).toString("hex")}`;
    passwords.push(p);
    return p;
  };
  const gw = (o: { provisioning?: boolean } = {}) =>
    new RouterOsGatewayProvider({
      readConfig: readCfg(f.port),
      provisionConfig: o.provisioning === false ? null : provCfg(f.port),
      provisioningRequested: o.provisioning !== false,
      server: SERVER,
      clientSubnets: SUBNETS,
      maxIdleSeconds: 300,
      now: clock,
      generatePassword,
    });
  return { clock, tick, jump, gw, passwords };
}

let macSeq = 0;
const nextMac = () => `02:AA:00:00:${(Math.floor(macSeq / 250) + 1).toString(16).padStart(2, "0").toUpperCase()}:${((macSeq++ % 250) + 1).toString(16).padStart(2, "0").toUpperCase()}`;

let hashP: Promise<string> | null = null;
async function createUser(tx: DbExecutor, role: UserRole) {
  const [u] = await tx.insert(users).values({ firstName: "Life", lastName: role, email: `life.${role.toLowerCase()}.${crypto.randomUUID().slice(0, 8)}@example.com`, passwordHash: await (hashP ??= hashPassword("LifecycleTestPassword123!")), role, status: "ACTIVE", emailVerifiedAt: new Date() }).returning();
  return u;
}

/** A paid, router-verified session, activated through the real provisioning service on the fake router. */
async function activeSession(tx: DbExecutor, f: FakeRouter, w: ReturnType<typeof world>, o: { mac?: string; ip?: string; customerId?: string | null } = {}) {
  const mac = o.mac ?? nextMac();
  const ip = o.ip ?? `10.5.50.${10 + (macSeq % 200)}`;
  f.addHost(mac, ip);
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard"));
  const [session] = await tx.insert(wifiSessions).values({
    customerId: o.customerId ?? null, packageId: pkg.id, packageNameSnapshot: pkg.name, amountSnapshot: pkg.price, currency: pkg.currency, durationMinutesSnapshot: pkg.durationMinutes,
    phoneNumber: "+254700222333", clientMac: mac, clientIp: ip, status: "PENDING_AUTHORIZATION",
    deviceIdentityStatus: "VERIFIED", deviceVerifiedAt: w.clock(), deviceVerifiedBy: "routeros",
  }).returning();
  const [payment] = await tx.insert(payments).values({ reference: `LIFE-${crypto.randomUUID().slice(0, 12)}`, wifiSessionId: session.id, amount: pkg.price, currency: pkg.currency, status: "SUCCESS", paidAt: w.clock() }).returning();
  const r = await activatePaidWifiSession({ wifiSessionId: session.id, paymentId: payment.id }, { executor: tx, provider: w.gw(), now: w.clock });
  assert.equal(r.outcome, "ACTIVATED");
  const row = await sessionRow(tx, session.id);
  return { session: row, payment, mac, ip, userName: routerOsUserName(session.id), pkg };
}

const sessionRow = async (tx: DbExecutor, id: string) => (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, id)))[0];
const auditCount = async (tx: DbExecutor, id: string, action: string) => (await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, id), eq(auditLogs.action, action)))).length;

async function provisioningError(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (e: unknown) => e instanceof ProvisioningError && e.code === code);
}

async function scenario(o: FakeOptions, fn: (tx: DbExecutor, f: FakeRouter, w: ReturnType<typeof world>) => Promise<void>) {
  resetConnectivity();
  await withFake(o, (f) => inRolledBackTx((tx) => fn(tx, f, world(f))));
}

/* ══ Reconnection ═══════════════════════════════════════════════════════════════════════════ */

test("R1. A dropped device that returns with a new IP is logged back in; expiry is unchanged and the router stops it at the original expiry", async () => {
  await scenario({}, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    const expiresAt = s.session.expiresAt!.getTime();
    w.tick(600); // 10 minutes online
    f.keepaliveDrop(s.mac); // phone sleeps: keepalive-timeout logs it out
    w.tick(1200); // 20 minutes away
    assert.equal((await runReconnectSweep({ executor: tx, provider: w.gw(), now: w.clock }))[0].observed, "NOT_PRESENT");
    assert.equal(readConnectivity(s.session.id, w.clock()).state, "TEMPORARILY_DISCONNECTED");
    assert.equal((await sessionRow(tx, s.session.id)).status, "ACTIVE", "the pass stays valid while the device is away");

    f.deviceReturns(s.mac, "10.5.50.201"); // new DHCP address, same MAC
    const swept = await runReconnectSweep({ executor: tx, provider: w.gw(), now: w.clock });
    assert.deepEqual(swept.map((x) => x.outcome), ["RECONNECTED"]);
    const row = await sessionRow(tx, s.session.id);
    assert.equal(row.expiresAt!.getTime(), expiresAt, "reconnection never extends the paid expiry");
    assert.equal(row.clientIp, "10.5.50.201");
    assert.equal(f.users.filter((u) => u.name === s.userName).length, 1, "no duplicate HotSpot user");
    assert.deepEqual(f.active.filter((a) => a["mac-address"] === s.mac).map((a) => a.address), ["10.5.50.201"], "exactly one login, at the new address");
    // limit-uptime = online time used (600 s) + wall-clock time left (7200 - 1800 = 5400 s).
    assert.equal(f.userByName(s.userName)!["limit-uptime"], formatRouterOsDuration(6000));
    assert.equal(readConnectivity(s.session.id, w.clock()).state, "CONNECTED");
    assert.equal(await auditCount(tx, s.session.id, "wifi.gateway.reconnect.succeeded"), 1);

    // DSH does nothing more: the router alone ends the continuous login exactly at the paid expiry.
    w.tick(5399);
    assert.equal(f.active.length, 1);
    w.tick(1);
    assert.equal(w.clock().getTime(), expiresAt);
    assert.equal(f.active.length, 0, "router-side limit-uptime ended the login at expiresAt");
    // DSH expiry then removes the user.
    await expireDueWifiSessions({ executor: tx, provider: w.gw(), now: w.clock });
    assert.equal((await sessionRow(tx, s.session.id)).status, "EXPIRED");
    assert.equal(f.userByName(s.userName), undefined);
  });
});

test("R4. A login that hits the profile session-timeout exactly is logged out; DSH logs it back in without extending the paid expiry", async () => {
  await scenario({}, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    const expiresAt = s.session.expiresAt!.getTime();
    // A shorter per-login session-timeout than the pass (regression: the fake ignored a step landing exactly on a limit).
    const profile = f.profiles.find((p) => p.name === s.pkg.gatewayProfileName)!;
    const original = profile["session-timeout"];
    profile["session-timeout"] = "30m";
    try {
      w.tick(1799);
      assert.equal(f.active.length, 1);
      w.tick(1);
      assert.equal(f.active.length, 0, "session-timeout logs the user out the moment it is reached");
      assert.equal(f.userByName(s.userName)!.uptime, "1800s", "the login's time is added to the user's uptime");

      const swept = await runReconnectSweep({ executor: tx, provider: w.gw(), now: w.clock });
      assert.deepEqual(swept.map((x) => x.outcome), ["RECONNECTED"]);
      assert.equal((await sessionRow(tx, s.session.id)).expiresAt!.getTime(), expiresAt, "a fresh login never extends the paid expiry");
      // limit-uptime = 1800 s used + 5400 s of wall-clock time left: the router still stops at expiresAt.
      assert.equal(f.userByName(s.userName)!["limit-uptime"], formatRouterOsDuration(7200));
      assert.equal(f.active.length, 1);
    } finally {
      profile["session-timeout"] = original;
    }
  });
});

test("R2. Duplicate and concurrent reconnect requests create one login; an already connected device is left alone", async () => {
  await scenario({}, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    w.tick(300);
    f.keepaliveDrop(s.mac);
    w.tick(300);
    f.deviceReturns(s.mac, s.ip);
    const results = await Promise.allSettled([
      reconnectWifiSession({ wifiSessionId: s.session.id, trigger: "customer" }, { executor: tx, provider: w.gw(), now: w.clock }),
      reconnectWifiSession({ wifiSessionId: s.session.id, trigger: "customer" }, { executor: tx, provider: w.gw(), now: w.clock }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ outcome: string }>).value.outcome);
    const refused = results.filter((r) => r.status === "rejected").map((r) => ((r as PromiseRejectedResult).reason as ProvisioningError).code);
    assert.deepEqual(ok, ["RECONNECTED"]);
    assert.deepEqual(refused, ["OPERATION_IN_PROGRESS"]);
    const writes = f.writes().length;
    const again = await reconnectWifiSession({ wifiSessionId: s.session.id, trigger: "customer" }, { executor: tx, provider: w.gw(), now: w.clock });
    assert.equal(again.outcome, "ALREADY_CONNECTED");
    assert.equal(f.writes().length, writes, "nothing sent for an already connected device");
    assert.equal(f.active.filter((a) => a.user === s.userName).length, 1);
    assert.equal(f.users.filter((u) => u.name === s.userName).length, 1);
  });
});

test("R3. Reconnection is refused after expiry or revocation, for conflicting or absent devices, and when the router is down", async () => {
  await scenario({}, async (tx, f, w) => {
    const deps = () => ({ executor: tx, provider: w.gw(), now: w.clock });

    // Expired (still ACTIVE in the database until the sweep runs): refused, never extended.
    const a = await activeSession(tx, f, w);
    f.keepaliveDrop(a.mac);
    w.jump(a.pkg.durationMinutes * 60_000);
    f.deviceReturns(a.mac, a.ip);
    await provisioningError(reconnectWifiSession({ wifiSessionId: a.session.id, trigger: "customer" }, deps()), "PASS_EXPIRED");
    assert.equal((await sessionRow(tx, a.session.id)).expiresAt!.getTime(), a.session.expiresAt!.getTime());
    await expireDueWifiSessions(deps());
    await provisioningError(reconnectWifiSession({ wifiSessionId: a.session.id, trigger: "customer" }, deps()), "INVALID_SESSION_STATE");
    assert.equal((await sessionRow(tx, a.session.id)).status, "EXPIRED");

    // Revoked: refused by reconnect, by the sweep and by activation.
    const b = await activeSession(tx, f, w);
    await revokeWifiSessionAccess({ wifiSessionId: b.session.id, reason: "ADMIN_REVOKED", actor: { type: "system" } }, deps());
    f.deviceReturns(b.mac, b.ip);
    await provisioningError(reconnectWifiSession({ wifiSessionId: b.session.id, trigger: "customer" }, deps()), "INVALID_SESSION_STATE");
    await runReconnectSweep(deps());
    await provisioningError(activatePaidWifiSession({ wifiSessionId: b.session.id, paymentId: b.payment.id }, deps()), "INVALID_SESSION_STATE");
    assert.equal((await sessionRow(tx, b.session.id)).status, "REVOKED");
    assert.equal(f.active.some((x) => x.user === b.userName), false);

    // Different MAC holding the same IP: refused.
    const c = await activeSession(tx, f, w);
    f.keepaliveDrop(c.mac);
    f.deviceReturns(c.mac, "10.5.50.150");
    f.addHost("02:BB:00:00:00:01", "10.5.50.150");
    const conflict = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "customer" }, deps());
    assert.equal(conflict.outcome, "FAILED");
    assert.equal(conflict.outcome === "FAILED" && conflict.retryable, false);
    f.hosts = f.hosts.filter((h) => h["mac-address"] !== "02:BB:00:00:00:01");

    // Host missing, then stale: retryable, session stays ACTIVE.
    f.deviceLeaves(c.mac);
    const missing = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, deps());
    assert.deepEqual([missing.outcome, missing.outcome === "FAILED" && missing.retryable], ["FAILED", true]);
    f.addHost(c.mac, c.ip, { "idle-time": "20m" });
    const stale = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, deps());
    assert.deepEqual([stale.outcome, stale.outcome === "FAILED" && stale.retryable], ["FAILED", true]);
    assert.equal((await sessionRow(tx, c.session.id)).status, "ACTIVE");

    // Logged in under another DSH session's user: refused, nothing written.
    f.addHost(c.mac, c.ip);
    f.active.push({ ".id": f.id(), user: `dsh-${"f".repeat(32)}`, "mac-address": c.mac, address: c.ip, server: SERVER, uptime: "1s" });
    const w0 = f.writes().length;
    const other = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, deps());
    assert.equal(other.outcome, "FAILED");
    assert.equal(f.writes().length, w0);
    f.active = f.active.filter((x) => x.user !== `dsh-${"f".repeat(32)}`);

    // Router unavailable: retryable failure, nothing changes in DSH.
    await f.goOffline();
    const down = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, deps());
    assert.deepEqual([down.outcome, down.outcome === "FAILED" && down.errorCode], ["FAILED", "GATEWAY_UNAVAILABLE"]);
    assert.equal((await sessionRow(tx, c.session.id)).expiresAt!.getTime(), c.session.expiresAt!.getTime());
    await f.goOnline();

    // A router user deleted outside DSH is never silently recreated.
    f.users = f.users.filter((u) => u.name !== routerOsUserName(c.session.id));
    const gone = await reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, deps());
    assert.equal(gone.outcome === "FAILED" && gone.retryable, false);
    assert.equal(f.userByName(routerOsUserName(c.session.id)), undefined);

    // Provisioning switched off: refused before anything is recorded.
    await provisioningError(reconnectWifiSession({ wifiSessionId: c.session.id, trigger: "worker" }, { executor: tx, provider: w.gw({ provisioning: false }), now: w.clock }), "PROVISIONING_DISABLED");
  });
});

/* ══ Expiry ═════════════════════════════════════════════════════════════════════════════════ */

test("E1. Expiry is exact wall-clock; repeated and overlapping runs end each session once; online and offline devices are cleaned up", async () => {
  await scenario({}, async (tx, f, w) => {
    const deps = () => ({ executor: tx, provider: w.gw(), now: w.clock });
    const online = await activeSession(tx, f, w);
    const offline = await activeSession(tx, f, w);
    w.tick(1800);
    f.keepaliveDrop(offline.mac);
    const expiresAt = online.session.expiresAt!.getTime();
    w.jump(expiresAt - w.clock().getTime() - 1);
    assert.equal((await expireDueWifiSessions(deps())).length, 0, "1 ms before expiry nothing ends");
    w.jump(1);
    assert.equal(w.clock().getTime(), expiresAt);
    const [r1, r2] = await Promise.all([expireDueWifiSessions(deps()), expireDueWifiSessions(deps())]);
    const ended = [...r1, ...r2].filter((r) => r.result.outcome === "REVOKED").map((r) => r.wifiSessionId).sort();
    assert.deepEqual(ended, [online.session.id, offline.session.id].sort(), "each session ended exactly once");
    for (const s of [online, offline]) {
      assert.equal((await sessionRow(tx, s.session.id)).status, "EXPIRED");
      assert.equal(await auditCount(tx, s.session.id, "wifi.session.expired"), 1);
      assert.equal(await auditCount(tx, s.session.id, "wifi.gateway.revoke.succeeded"), 1);
      assert.equal(f.userByName(s.userName), undefined);
      assert.equal(f.active.some((a) => a.user === s.userName), false);
      assert.equal(f.cookies.some((c) => c.user === s.userName), false);
    }
    assert.equal((await expireDueWifiSessions(deps())).length, 0, "a third run finds nothing");
  });
});

test("E2. Router offline at expiry: the session ends in DSH at once, cleanup is retried and completes when the router is back", async () => {
  await scenario({}, async (tx, f, w) => {
    const deps = () => ({ executor: tx, provider: w.gw(), now: w.clock });
    const s = await activeSession(tx, f, w);
    await f.goOffline();
    w.jump(s.pkg.durationMinutes * 60_000);
    const [r] = await expireDueWifiSessions(deps());
    assert.equal(r.result.outcome, "CLEANUP_PENDING");
    assert.equal((await sessionRow(tx, s.session.id)).status, "EXPIRED", "never left ACTIVE because the router was down");
    const status = (await loadPurchaseStatus(s.payment.id, null, tx, w.clock()))!;
    assert.deepEqual([status.access.pass, status.access.connectivity, status.access.realInternet], ["EXPIRED", null, false]);
    // While offline, sweeps retry (with backoff) and nothing reactivates the session.
    assert.deepEqual((await runRouterCleanupSweep({ ...deps(), backoffMs: [0] })).map((x) => x.outcome), ["PENDING"]);
    await runReconnectSweep(deps());
    assert.equal((await sessionRow(tx, s.session.id)).status, "EXPIRED");
    await f.goOnline();
    assert.deepEqual((await runRouterCleanupSweep({ ...deps(), backoffMs: [60_000] })).map((x) => x.outcome), [], "backoff respected");
    w.jump(60_000);
    assert.deepEqual((await runRouterCleanupSweep({ ...deps(), backoffMs: [60_000] })).map((x) => x.outcome), ["CLEANED"]);
    assert.equal(f.userByName(s.userName), undefined);
    assert.equal(f.cookies.some((c) => c.user === s.userName), false);
    assert.deepEqual(await runRouterCleanupSweep({ ...deps(), backoffMs: [0] }), [], "nothing left to clean");
    const revokes = await tx.select().from(wifiGatewayAttempts).where(and(eq(wifiGatewayAttempts.wifiSessionId, s.session.id), eq(wifiGatewayAttempts.operation, "REVOKE")));
    assert.deepEqual(revokes.map((x) => x.status).sort(), ["FAILED", "FAILED", "SUCCEEDED"]);
  });
});

test("E3. Backend restarted hours after expiry: the startup pass ends the session without extending it", async () => {
  await scenario({}, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    w.jump((s.pkg.durationMinutes + 180) * 60_000); // backend down for 3 h past expiry
    resetConnectivity(); // process restart: in-memory state is gone
    const result = await runWifiLifecycleOnce({ executor: tx, provider: w.gw(), now: w.clock });
    assert.equal(result.lastExpired, 1);
    const row = await sessionRow(tx, s.session.id);
    assert.equal(row.status, "EXPIRED");
    assert.equal(row.expiresAt!.getTime(), s.session.expiresAt!.getTime());
    const [audit] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, s.session.id), eq(auditLogs.action, "wifi.session.expired")));
    assert.ok(((audit.metadata as { processedLateMs: number }).processedLateMs) >= 180 * 60_000);
    assert.equal(f.userByName(s.userName), undefined);
  });
});

/* ══ MAC cookies ════════════════════════════════════════════════════════════════════════════ */

test("C1. MAC cookies: created on login, re-login the device by themselves, expire, and are removed on revocation; others are untouched", async () => {
  await scenario({ cookieLogin: true }, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    const cookie = f.cookies.find((c) => c.user === s.userName)!;
    assert.ok(cookie, "the router created a MAC cookie at login");
    assert.equal(cookie["expires-in"], "2h", "valid for the profile's mac-cookie-timeout");
    w.tick(600);
    f.keepaliveDrop(s.mac);
    w.tick(600);
    const auto = f.deviceReturns(s.mac, s.ip);
    assert.equal(auto?.["login-by"], "mac-cookie", "with mac-cookie login enabled the router logs the device in without DSH");

    // Unrelated cookies: a non-DSH user's and another DSH session's.
    const other = await activeSession(tx, f, w);
    f.cookies.push({ ".id": f.id(), user: "staff-voucher", "mac-address": "02:CC:00:00:00:01", "expires-in": "1d", "mac-cookie": "true" });
    await revokeWifiSessionAccess({ wifiSessionId: s.session.id, reason: "ADMIN_REVOKED", actor: { type: "system" } }, { executor: tx, provider: w.gw(), now: w.clock });
    assert.equal(f.cookies.some((c) => c.user === s.userName), false, "this session's cookies removed");
    assert.ok(f.cookies.some((c) => c.user === "staff-voucher"), "non-DSH cookie untouched");
    assert.ok(f.cookies.some((c) => c.user === other.userName), "other customer's cookie untouched");
    assert.ok(f.userByName(other.userName) && f.active.some((a) => a.user === other.userName), "other customer still online");

    // Cookie expiry on the router.
    w.tick(2 * 3600 + 1);
    assert.equal(f.cookies.some((c) => c.user === other.userName), false);
  });
});

test("C2. Cookies cannot restore access after revocation or expiry, even on a router where cookies outlive their user", async () => {
  await scenario({ cookieLogin: true, cookieLoginWithoutUser: true }, async (tx, f, w) => {
    const deps = () => ({ executor: tx, provider: w.gw(), now: w.clock });
    const a = await activeSession(tx, f, w);
    await revokeWifiSessionAccess({ wifiSessionId: a.session.id, reason: "ADMIN_REVOKED", actor: { type: "system" } }, deps());
    assert.equal(f.deviceReturns(a.mac, a.ip), null, "no cookie login after revocation");

    const b = await activeSession(tx, f, w);
    f.keepaliveDrop(b.mac);
    w.jump(b.pkg.durationMinutes * 60_000);
    await expireDueWifiSessions(deps());
    assert.equal(f.deviceReturns(b.mac, b.ip), null, "no cookie login after expiry");

    // Control: a leftover cookie WOULD log the device in on this router, so the checks above are meaningful.
    f.cookies.push({ ".id": f.id(), user: b.userName, "mac-address": b.mac, "expires-in": "1h", "mac-cookie": "true" });
    f.keepaliveDrop(b.mac);
    assert.ok(f.deviceReturns(b.mac, b.ip), "a cookie left behind would restore access");
  });
});

test("C3. Documented limit: with mac-cookie login enabled and DSH down, a returning device can overrun expiry by its offline time", async () => {
  await scenario({ cookieLogin: true }, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    w.tick(1800);
    f.keepaliveDrop(s.mac);
    w.tick(1800); // 30 minutes offline; DSH is "down" from here on (no worker runs)
    f.deviceReturns(s.mac, s.ip); // cookie login, not controlled by DSH: limit-uptime is still the full 2h
    w.tick(3600); // reaches the paid expiry
    assert.equal(w.clock().getTime(), s.session.expiresAt!.getTime());
    assert.equal(f.active.length, 1, "still online at expiresAt: router cookie logins are not wall-clock aware");
    w.tick(1800);
    assert.equal(f.active.length, 0, "ended by limit-uptime exactly one offline period (30 min) late");
  });
});

/* ══ Credentials ════════════════════════════════════════════════════════════════════════════ */

test("K1. Credentials: rotated on every login, never stored in the database, audit or logs; reconnection works after a restart", async () => {
  await scenario({}, async (tx, f, w) => {
    const logged: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ["log", "warn", "error"] as const) console[k] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    try {
      const s = await activeSession(tx, f, w);
      const first = f.userByName(s.userName)!.password;
      f.keepaliveDrop(s.mac);
      w.tick(60);
      f.deviceReturns(s.mac, s.ip);
      resetConnectivity(); // simulated process restart: a brand-new provider instance, nothing remembered
      const r = await reconnectWifiSession({ wifiSessionId: s.session.id, trigger: "worker" }, { executor: tx, provider: w.gw(), now: w.clock });
      assert.equal(r.outcome, "RECONNECTED");
      assert.notEqual(f.userByName(s.userName)!.password, first, "password rotated for the new login");
      assert.equal(f.userByName(s.userName)!.comment, `dsh-session:${s.session.id}`, "the comment carries only the correlation id");
      assert.ok(w.passwords.length >= 2);
      const stored = JSON.stringify([
        await tx.select().from(wifiSessions).where(eq(wifiSessions.id, s.session.id)),
        await tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, s.session.id)),
        await tx.select().from(auditLogs).where(eq(auditLogs.entityId, s.session.id)),
      ]);
      for (const p of w.passwords) {
        assert.equal(stored.includes(p), false, "no password in the database");
        assert.equal(logged.join("\n").includes(p), false, "no password in logs");
      }
    } finally {
      Object.assign(console, orig);
    }
  });
});

/* ══ Status ═════════════════════════════════════════════════════════════════════════════════ */

test("S1. Status separates pass validity from connectivity and never says connected from the database alone", async () => {
  await scenario({}, async (tx, f, w) => {
    const s = await activeSession(tx, f, w);
    const st = async () => (await loadPurchaseStatus(s.payment.id, null, tx, w.clock()))!.access;
    let a = await st();
    assert.deepEqual([a.stage, a.pass, a.connectivity, a.realInternet], ["ACTIVE", "VALID", "CONNECTED", true]);
    f.keepaliveDrop(s.mac);
    await runReconnectSweep({ executor: tx, provider: w.gw(), now: w.clock });
    a = await st();
    assert.deepEqual([a.pass, a.connectivity, a.realInternet], ["VALID", "TEMPORARILY_DISCONNECTED", false]);
    assert.match(a.message, /don't need to pay again/);
    resetConnectivity();
    a = await st();
    assert.deepEqual([a.connectivity, a.realInternet], ["UNKNOWN", false], "no observation: unknown, not connected");
    await tx.insert(wifiGatewayAttempts).values({ wifiSessionId: s.session.id, operation: "UPDATE", attemptNumber: 99, status: "PENDING", gatewayMode: "routeros", simulated: false, requestedAt: w.clock() });
    assert.equal((await st()).connectivity, "RECONNECTING");
    w.jump(s.pkg.durationMinutes * 60_000);
    a = await st();
    assert.deepEqual([a.pass, a.connectivity, a.realInternet], ["EXPIRED", null, false], "past expiresAt the pass is expired even before the sweep runs");
  });
});

/* ══ HTTP ═══════════════════════════════════════════════════════════════════════════════════ */

test("H1. Reconnect endpoints: owner only, CSRF-protected, admin endpoint admin-only", async () => {
  const { env } = await import("../src/config/env");
  await scenario({}, async (tx, f, w) => {
    const owner = await createUser(tx, "CUSTOMER");
    const stranger = await createUser(tx, "CUSTOMER");
    const s = await activeSession(tx, f, w, { customerId: owner.id });
    f.keepaliveDrop(s.mac);
    w.tick(60);
    f.deviceReturns(s.mac, s.ip);
    const provider = w.gw();
    const app = createApp(tx, undefined, { rateLimitStore: new MemoryRateLimitStore() }, { gatewayProvider: provider }, { gatewayProvider: provider, now: w.clock, rateLimitStore: new MemoryRateLimitStore() });
    const server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const cookie = async (id: string) => `${SESSION_COOKIE_NAME}=${(await createSession({ userId: id }, tx)).rawToken}`;
      const csrf = async (c: string) => ((await (await fetch(`${base}/api/v1/auth/csrf`, { headers: { Cookie: c } })).json()) as { data: { csrfToken: string } }).data.csrfToken;
      const post = async (p: string, c?: string, withToken = true) => {
        const headers: Record<string, string> = { "Content-Type": "application/json", Origin: env.frontendUrl };
        if (c) headers.Cookie = c;
        if (c && withToken) headers["X-CSRF-Token"] = await csrf(c);
        return fetch(`${base}${p}`, { method: "POST", headers, body: "{}" });
      };
      const path = `/api/v1/wifi/purchases/${s.payment.id}/reconnect`;
      assert.equal((await post(path)).status, 403, "no CSRF context");
      const oc = await cookie(owner.id);
      assert.equal((await post(path, oc, false)).status, 403, "owner without CSRF token");
      assert.equal((await post(path, await cookie(stranger.id))).status, 404, "someone else's pass");
      assert.equal((await post(`/api/v1/admin/wifi/sessions/${s.session.id}/routeros/reconnect`, oc)).status, 403, "customers cannot use the admin endpoint");
      const res = await post(path, oc);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { reconnect: { outcome: string; connected: boolean; expiresAt: string } } };
      assert.deepEqual([body.data.reconnect.outcome, body.data.reconnect.connected], ["RECONNECTED", true]);
      assert.equal(new Date(body.data.reconnect.expiresAt).getTime(), s.session.expiresAt!.getTime());
      assert.equal((await post("/api/v1/wifi/guest/purchase/reconnect", oc)).status, 404, "no guest checkout on this browser");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

test.after(async () => {
  removePki();
  await pool.end();
});
