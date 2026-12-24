/**
 * Wi-Fi gateway foundation tests: gateway config, the simulated provider, the provisioning state
 * machine, and the Wi-Fi HTTP routes.
 *
 * Needs a database that has migration 0004_wifi_gateway_foundation applied and the catalog seeded.
 * Every database test runs inside a transaction that is always rolled back, so no data is kept.
 * No real router, payment provider or credentials are used.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { env } from "../src/config/env";
import { db, pool } from "../src/db/client";
import {
  auditLogs,
  payments,
  users,
  wifiGatewayAttempts,
  wifiPackages,
  wifiSessions,
} from "../src/db/schema";
import { createApp } from "../src/app";
import { MemoryRateLimitStore } from "../src/middleware/rate-limit";
import { DbExecutor } from "../src/services/auth/audit.service";
import { hashPassword } from "../src/services/auth/password.service";
import { createSession, toSafeAuthenticatedUser, UserRole } from "../src/services/auth/session.service";
import {
  activatePaidWifiSession,
  createGatewayProvider,
  expireDueWifiSessions,
  GatewayError,
  parseGatewayConfig,
  ProvisioningError,
  revokeWifiSessionAccess,
  SimulatedGatewayProvider,
  simulatedGatewayReference,
} from "../src/services/gateway";
import { SESSION_COOKIE_NAME } from "../src/utils/auth-cookie";

const ROLLBACK = Symbol("ROLLBACK");
async function inRolledBackTx(fn: (tx: DbExecutor) => Promise<void>) {
  try {
    await db.transaction(async (tx) => {
      await fn(tx as unknown as DbExecutor);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

async function assertGatewayError(promise: Promise<unknown>, code: string, retryable?: boolean) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof GatewayError, `expected GatewayError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (retryable !== undefined) assert.equal(err.retryable, retryable);
    return true;
  });
}
async function assertProvisioningError(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ProvisioningError, `expected ProvisioningError, got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

/** Drizzle wraps PostgreSQL errors; the violated constraint name is on `cause`. */
function violates(constraint: string) {
  return (err: unknown) => {
    const cause = (err as { cause?: { constraint?: string } }).cause;
    assert.equal(cause?.constraint, constraint);
    return true;
  };
}

function validProvisionRequest(overrides: Record<string, unknown> = {}) {
  return {
    wifiSessionId: crypto.randomUUID(),
    customerId: null,
    macAddress: "aa-bb-cc-dd-ee-01",
    clientIp: "10.20.0.15",
    packageId: crypto.randomUUID(),
    packageSlug: "standard",
    gatewayProfileName: "dsh-standard",
    durationMinutes: 120,
    downloadLimitKbps: 5120,
    uploadLimitKbps: 1024,
    ...overrides,
  };
}

/** A controllable clock so expiry can be tested without waiting. */
function makeClock(start = new Date("2026-12-23T10:00:00.000Z")) {
  let t = start.getTime();
  return { now: () => new Date(t), advanceMinutes: (m: number) => { t += m * 60_000; } };
}

let pwHashPromise: Promise<string> | null = null;
const testPasswordHash = () => (pwHashPromise ??= hashPassword("GatewayTestPassword123!"));

async function createUser(tx: DbExecutor, role: UserRole, label: string) {
  const [user] = await tx
    .insert(users)
    .values({
      firstName: "Gateway",
      lastName: label,
      email: `gw.${label.toLowerCase()}.${crypto.randomUUID().slice(0, 8)}@example.com`,
      passwordHash: await testPasswordHash(),
      role,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    })
    .returning();
  return user;
}

async function standardPackage(tx: DbExecutor) {
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard"));
  assert.ok(pkg, "Seeded 'standard' Wi-Fi package must exist (run the catalog seed on the test database)");
  assert.ok(pkg.gatewayProfileName, "Seed must give packages a gateway profile name");
  return pkg;
}

/** 02:xx:... locally administered unicast MAC, unique per call. */
function randomMac(): string {
  const bytes = crypto.randomBytes(5);
  return ["02", ...Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))].join(":").toUpperCase();
}

/** A Wi-Fi session plus its payment, as the future checkout flow would create them. */
async function createPaidSession(
  tx: DbExecutor,
  opts: {
    customerId?: string | null;
    paymentStatus?: "PENDING" | "SUCCESS" | "FAILED";
    sessionStatus?: "PENDING_PAYMENT" | "PENDING_AUTHORIZATION" | "ACTIVE" | "EXPIRED" | "REVOKED" | "FAILED";
    clientMac?: string | null;
    packageId?: string;
    amount?: string;
  } = {}
) {
  const pkg = await standardPackage(tx);
  const packageId = opts.packageId ?? pkg.id;
  const [session] = await tx
    .insert(wifiSessions)
    .values({
      customerId: opts.customerId ?? null,
      packageId,
      packageNameSnapshot: pkg.name,
      amountSnapshot: pkg.price,
      currency: pkg.currency,
      durationMinutesSnapshot: pkg.durationMinutes,
      phoneNumber: "+254700111222",
      // A unique, gateway-verified device per session (device verification itself is tested in test-guest-checkout).
      ...(opts.clientMac === null
        ? { clientMac: null, deviceIdentityStatus: "NOT_PROVIDED" as const }
        : { clientMac: opts.clientMac ?? randomMac(), deviceIdentityStatus: "VERIFIED" as const, deviceVerifiedAt: new Date(), deviceVerifiedBy: "simulated" }),
      clientIp: "10.20.0.30",
      status: opts.sessionStatus ?? "PENDING_PAYMENT",
    })
    .returning();
  const [payment] = await tx
    .insert(payments)
    .values({
      reference: `GWTEST-${crypto.randomUUID().slice(0, 12)}`,
      wifiSessionId: session.id,
      amount: opts.amount ?? pkg.price,
      currency: pkg.currency,
      status: opts.paymentStatus ?? "SUCCESS",
      paidAt: (opts.paymentStatus ?? "SUCCESS") === "SUCCESS" ? new Date() : null,
    })
    .returning();
  return { session, payment, pkg };
}

const sessionRow = async (tx: DbExecutor, id: string) => (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, id)))[0];
const attemptsFor = (tx: DbExecutor, id: string) =>
  tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, id)).orderBy(wifiGatewayAttempts.operation, wifiGatewayAttempts.attemptNumber);

/* ══ Preflight ══════════════════════════════════════════════════════════════════════════════ */

test("0. Test database has the gateway migration (refuses to run otherwise)", async () => {
  const result = await db.execute<{ present: boolean }>(
    sql`SELECT to_regclass('public.wifi_gateway_attempts') IS NOT NULL AS present`
  );
  assert.equal(
    result.rows[0]?.present,
    true,
    "Migration 0004_wifi_gateway_foundation is not applied to this DATABASE_URL. Point DATABASE_URL at a migrated test database."
  );
});

/* ══ Gateway configuration ══════════════════════════════════════════════════════════════════ */

test("1. Gateway configuration: one canonical setting, legacy support, safe failures", () => {
  assert.deepEqual(parseGatewayConfig({ NODE_ENV: "development" }), { mode: "simulated", source: "default" });
  assert.deepEqual(parseGatewayConfig({ GATEWAY_MODE: "simulated" }), { mode: "simulated", source: "GATEWAY_MODE" });
  assert.deepEqual(parseGatewayConfig({ GATEWAY_SIMULATED: "true" }), { mode: "simulated", source: "GATEWAY_SIMULATED" });
  assert.equal(parseGatewayConfig({ GATEWAY_SIMULATED: "false", ROUTEROS_ENABLED: "true" }).mode, "routeros");
  // RouterOS mode must also be switched on explicitly (ROUTEROS_ENABLED defaults to false).
  assert.throws(() => parseGatewayConfig({ GATEWAY_MODE: "routeros" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID" && /ROUTEROS_ENABLED/.test(e.message));
  // Agreeing settings are fine; contradicting settings are an error, never a guess.
  assert.equal(parseGatewayConfig({ GATEWAY_MODE: "simulated", GATEWAY_SIMULATED: "true" }).mode, "simulated");
  assert.throws(() => parseGatewayConfig({ GATEWAY_MODE: "routeros", GATEWAY_SIMULATED: "true" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");
  assert.throws(() => parseGatewayConfig({ GATEWAY_MODE: "omada" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");
  assert.throws(() => parseGatewayConfig({ GATEWAY_SIMULATED: "yes" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");
  // Production must choose explicitly.
  assert.throws(() => parseGatewayConfig({ NODE_ENV: "production" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");

  // RouterOS: TLS-only, secrets summarised as booleans, never echoed.
  const fakeSecret = "not-a-real-password-123";
  const rosEnv = { GATEWAY_MODE: "routeros", ROUTEROS_ENABLED: "true", MIKROTIK_HOST: "10.99.0.2", MIKROTIK_USER: "dsh-api", MIKROTIK_PASSWORD: fakeSecret };
  const ros = parseGatewayConfig(rosEnv);
  assert.equal(ros.routeros?.port, 8729);
  assert.equal(ros.routeros?.tls, true);
  assert.equal(ros.routeros?.passwordConfigured, true);
  assert.equal(JSON.stringify(ros).includes(fakeSecret), false, "Config summary must never contain the password");
  assert.equal(JSON.stringify(ros).includes("10.99.0.2"), false, "Config summary must not expose the router address");
  assert.throws(() => parseGatewayConfig({ GATEWAY_MODE: "routeros", ROUTEROS_ENABLED: "true", MIKROTIK_TLS: "false" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");
  assert.throws(() => parseGatewayConfig({ GATEWAY_MODE: "routeros", ROUTEROS_ENABLED: "true", MIKROTIK_PORT: "99999" }), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID");

  // RouterOS mode with incomplete settings (no CA certificate) fails explicitly: no silent fallback to the simulator.
  assert.throws(() => createGatewayProvider(ros, rosEnv), (e: unknown) => e instanceof GatewayError && e.code === "GATEWAY_CONFIG_INVALID" && !e.retryable && !e.message.includes(fakeSecret));
  assert.ok(createGatewayProvider({ mode: "simulated", source: "GATEWAY_MODE" }) instanceof SimulatedGatewayProvider);
});

/* ══ Simulated provider (no database) ═══════════════════════════════════════════════════════ */

test("2. Simulated gateway: availability, provisioning, idempotency and validation", async () => {
  const clock = makeClock();
  const gw = new SimulatedGatewayProvider({ now: clock.now });

  // (1) availability, clearly labelled as simulated
  const availability = await gw.checkAvailability();
  assert.equal(availability.available, true);
  assert.equal(availability.simulated, true);
  assert.equal(availability.mode, "simulated");
  assert.match(availability.detail, /no router is contacted/i);

  // (2) successful provisioning with a deterministic reference
  const req = validProvisionRequest();
  const first = await gw.provisionAccess(req);
  assert.equal(first.state, "ACTIVE");
  assert.equal(first.simulated, true);
  assert.equal(first.created, true);
  assert.equal(first.gatewayReference, simulatedGatewayReference(req.wifiSessionId));
  assert.equal(first.expiresAt.getTime() - first.activatedAt.getTime(), 120 * 60_000);
  const status = await gw.getAccessStatus(req.wifiSessionId);
  assert.equal(status.state, "ACTIVE");
  assert.equal(status.gatewayProfileName, "dsh-standard");
  assert.equal(status.downloadLimitKbps, 5120);
  assert.equal(status.uploadLimitKbps, 1024);

  // (3) duplicate request: same result, nothing new created (MAC formats normalise to the same device)
  const again = await gw.provisionAccess({ ...req, macAddress: "AA:BB:CC:DD:EE:01" });
  assert.equal(again.created, false);
  assert.equal(again.gatewayReference, first.gatewayReference);
  assert.equal(gw.describe().trackedAccessCount, 1);
  // ...but the same session cannot be moved to a different device
  await assertGatewayError(gw.provisionAccess({ ...req, macAddress: "AA:BB:CC:DD:EE:99" }), "GATEWAY_REJECTED", false);

  // (4) invalid MAC addresses
  for (const macAddress of ["", "not-a-mac", "AA:BB:CC:DD:EE", "GG:HH:II:JJ:KK:LL"]) {
    await assertGatewayError(gw.provisionAccess(validProvisionRequest({ macAddress })), "GATEWAY_INVALID_REQUEST", false);
  }
  // (5) invalid package information
  for (const bad of [
    { gatewayProfileName: "bad profile name!" },
    { gatewayProfileName: "" },
    { durationMinutes: 0 },
    { durationMinutes: 60 * 24 * 365 },
    { downloadLimitKbps: -5 },
    { uploadLimitKbps: 1.5 },
    { packageId: "not-a-uuid" },
    { clientIp: "999.1.1.1" },
  ]) {
    await assertGatewayError(gw.provisionAccess(validProvisionRequest(bad)), "GATEWAY_INVALID_REQUEST", false);
  }
  assert.equal(gw.describe().trackedAccessCount, 1, "Rejected requests must not create access");

  // Diagnostics never contain MAC or IP addresses.
  const diag = JSON.stringify(gw.describe());
  assert.equal(diag.includes("AA:BB:CC:DD:EE:01"), false);
  assert.equal(diag.includes("10.20.0.15"), false);
  assert.equal(gw.describe().persistent, false);
});

test("3. Simulated gateway: revocation, updates, unavailability, injected failures, expiry", async () => {
  const clock = makeClock();
  const gw = new SimulatedGatewayProvider({ now: clock.now });
  const req = validProvisionRequest();
  await gw.provisionAccess(req);

  // (7) updates
  const updated = await gw.updateAccess({ wifiSessionId: req.wifiSessionId, downloadLimitKbps: 10240, gatewayProfileName: "dsh-fast" });
  assert.equal(updated.status.downloadLimitKbps, 10240);
  assert.equal(updated.status.uploadLimitKbps, 1024, "Fields not in the update stay unchanged");
  assert.equal(updated.status.gatewayProfileName, "dsh-fast");
  const newExpiry = new Date(clock.now().getTime() + 300 * 60_000);
  assert.equal((await gw.updateAccess({ wifiSessionId: req.wifiSessionId, expiresAt: newExpiry })).status.expiresAt?.getTime(), newExpiry.getTime());
  await assertGatewayError(gw.updateAccess({ wifiSessionId: req.wifiSessionId, expiresAt: new Date(clock.now().getTime() - 1000) }), "GATEWAY_INVALID_REQUEST");
  await assertGatewayError(gw.updateAccess({ wifiSessionId: req.wifiSessionId }), "GATEWAY_INVALID_REQUEST");
  await assertGatewayError(gw.updateAccess({ wifiSessionId: crypto.randomUUID(), downloadLimitKbps: 100 }), "GATEWAY_ACCESS_NOT_FOUND");

  // (6) revocation
  const revoked = await gw.revokeAccess({ wifiSessionId: req.wifiSessionId, reason: "ADMIN_REVOKED" });
  assert.equal(revoked.state, "REVOKED");
  assert.equal(revoked.alreadyInactive, false);
  assert.equal((await gw.getAccessStatus(req.wifiSessionId)).state, "REVOKED");
  assert.equal((await gw.revokeAccess({ wifiSessionId: req.wifiSessionId, reason: "ADMIN_REVOKED" })).alreadyInactive, true);
  assert.equal((await gw.revokeAccess({ wifiSessionId: crypto.randomUUID(), reason: "OTHER" })).state, "NOT_FOUND");
  await assertGatewayError(gw.updateAccess({ wifiSessionId: req.wifiSessionId, downloadLimitKbps: 100 }), "GATEWAY_REJECTED");
  await assertGatewayError(gw.provisionAccess(req), "GATEWAY_REJECTED", false);

  // Expiry is enforced by time: status turns EXPIRED once paid time is over.
  const req2 = validProvisionRequest({ durationMinutes: 60 });
  await gw.provisionAccess(req2);
  clock.advanceMinutes(61);
  assert.equal((await gw.getAccessStatus(req2.wifiSessionId)).state, "EXPIRED");

  // (8) gateway unavailable: retryable, nothing created
  gw.setAvailable(false);
  assert.equal((await gw.checkAvailability()).available, false);
  const req3 = validProvisionRequest();
  await assertGatewayError(gw.provisionAccess(req3), "GATEWAY_UNAVAILABLE", true);
  gw.setAvailable(true);
  assert.equal((await gw.getAccessStatus(req3.wifiSessionId)).state, "NOT_FOUND");

  // (9) injected provisioning failure, then success on retry
  gw.failNext("provision", "GATEWAY_TIMEOUT", true);
  await assertGatewayError(gw.provisionAccess(req3), "GATEWAY_TIMEOUT", true);
  assert.equal((await gw.provisionAccess(req3)).created, true);
});

/* ══ Provisioning service (database, rolled back) ═══════════════════════════════════════════ */

test("4. Provisioning: verified payment activates the session through the gateway", async () => {
  await inRolledBackTx(async (tx) => {
    const clock = makeClock();
    const gw = new SimulatedGatewayProvider({ now: clock.now });
    const customer = await createUser(tx, "CUSTOMER", "Paid");
    const { session, payment, pkg } = await createPaidSession(tx, { customerId: customer.id });

    const outcome = await activatePaidWifiSession({ wifiSessionId: session.id, paymentId: payment.id }, { executor: tx, provider: gw, now: clock.now });
    assert.equal(outcome.outcome, "ACTIVATED");
    assert.equal(outcome.sessionStatus, "ACTIVE");
    assert.equal(outcome.simulated, true);
    assert.equal(outcome.gatewayMode, "simulated");

    const row = await sessionRow(tx, session.id);
    assert.equal(row.status, "ACTIVE");
    assert.equal(row.gatewayReference, simulatedGatewayReference(session.id));
    assert.ok(row.authorizedAt && row.startedAt && row.expiresAt);
    assert.equal(row.expiresAt.getTime() - row.startedAt.getTime(), pkg.durationMinutes * 60_000);

    // The gateway received the package's profile and the session's device.
    const gwStatus = await gw.getAccessStatus(session.id);
    assert.equal(gwStatus.state, "ACTIVE");
    assert.equal(gwStatus.gatewayProfileName, pkg.gatewayProfileName);

    // Durable attempt record, labelled as simulated.
    const attempts = await attemptsFor(tx, session.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "SUCCEEDED");
    assert.equal(attempts[0].simulated, true);
    assert.equal(attempts[0].gatewayMode, "simulated");
    assert.equal(attempts[0].paymentId, payment.id);

    // Payment state is untouched: activation never edits payments.
    const [paymentAfter] = await tx.select().from(payments).where(eq(payments.id, payment.id));
    assert.equal(paymentAfter.status, "SUCCESS");
    assert.equal(paymentAfter.updatedAt.getTime(), payment.updatedAt.getTime());

    // Audit trail without MAC/IP addresses.
    const [audit] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, session.id), eq(auditLogs.action, "wifi.gateway.provision.succeeded")));
    assert.ok(audit);
    assert.equal((audit.metadata as Record<string, unknown>).simulated, true);
    assert.equal(JSON.stringify(audit.metadata).includes("AA:BB:CC:00:11:22"), false);

    // (12) duplicate activation attempt: idempotent, no second gateway call, no second attempt row
    const again = await activatePaidWifiSession({ wifiSessionId: session.id, paymentId: payment.id }, { executor: tx, provider: gw, now: clock.now });
    assert.equal(again.outcome, "ALREADY_ACTIVE");
    assert.equal((await attemptsFor(tx, session.id)).length, 1);
    assert.equal(gw.describe().recentEvents.filter((e) => e.operation === "provision").length, 1);

    // The database itself refuses a second successful provisioning row or a second in-flight row.
    await assert.rejects(
      tx.transaction(async (sp) => {
        await sp.insert(wifiGatewayAttempts).values({ wifiSessionId: session.id, operation: "PROVISION", attemptNumber: 9, status: "SUCCEEDED", gatewayMode: "simulated", simulated: true, completedAt: new Date() });
      }),
      violates("wifi_gateway_attempts_one_provision_success_unique")
    );
  });
});

test("5. Provisioning: refuses unverified, mismatched or ineligible payments and sessions", async () => {
  await inRolledBackTx(async (tx) => {
    const gw = new SimulatedGatewayProvider();
    const deps = { executor: tx, provider: gw };

    // (10) payment not successful → nothing changes
    for (const paymentStatus of ["PENDING", "FAILED"] as const) {
      const { session, payment } = await createPaidSession(tx, { paymentStatus });
      await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: session.id, paymentId: payment.id }, deps), "PAYMENT_NOT_SUCCESSFUL");
      assert.equal((await sessionRow(tx, session.id)).status, "PENDING_PAYMENT");
      assert.equal((await attemptsFor(tx, session.id)).length, 0);
    }

    // (11) payment attached to a different session
    const a = await createPaidSession(tx);
    const b = await createPaidSession(tx);
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: a.session.id, paymentId: b.payment.id }, deps), "PAYMENT_SESSION_MISMATCH");
    assert.equal((await sessionRow(tx, a.session.id)).status, "PENDING_PAYMENT");

    // amount does not match the package price snapshot
    const cheap = await createPaidSession(tx, { amount: "1.00" });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: cheap.session.id, paymentId: cheap.payment.id }, deps), "PAYMENT_AMOUNT_MISMATCH");

    // unknown ids and malformed input
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: crypto.randomUUID(), paymentId: a.payment.id }, deps), "SESSION_NOT_FOUND");
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: a.session.id, paymentId: crypto.randomUUID() }, deps), "PAYMENT_NOT_FOUND");
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: "x", paymentId: "y" }, deps), "INVALID_REQUEST");

    // (13) state transitions: ended sessions can never be (re)activated
    for (const sessionStatus of ["EXPIRED", "REVOKED", "FAILED"] as const) {
      const s = await createPaidSession(tx, { sessionStatus });
      await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: s.session.id, paymentId: s.payment.id }, deps), "INVALID_SESSION_STATE");
      assert.equal((await sessionRow(tx, s.session.id)).status, sessionStatus);
    }
    // ACTIVE without a recorded gateway success is treated as inconsistent, not as already done
    const fakeActive = await createPaidSession(tx, { sessionStatus: "ACTIVE" });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: fakeActive.session.id, paymentId: fakeActive.payment.id }, deps), "INVALID_SESSION_STATE");

    // package and device preconditions
    const pkg = await standardPackage(tx);
    const [inactivePkg] = await tx.insert(wifiPackages).values({ name: "Old pass", slug: `old-${crypto.randomUUID().slice(0, 8)}`, price: pkg.price, durationMinutes: 60, isActive: false, gatewayProfileName: "dsh-old" }).returning();
    const inactive = await createPaidSession(tx, { packageId: inactivePkg.id });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: inactive.session.id, paymentId: inactive.payment.id }, deps), "PACKAGE_INACTIVE");
    const [noProfilePkg] = await tx.insert(wifiPackages).values({ name: "No profile", slug: `np-${crypto.randomUUID().slice(0, 8)}`, price: pkg.price, durationMinutes: 60, isActive: true }).returning();
    const noProfile = await createPaidSession(tx, { packageId: noProfilePkg.id });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: noProfile.session.id, paymentId: noProfile.payment.id }, deps), "PACKAGE_NOT_PROVISIONABLE");
    const noMac = await createPaidSession(tx, { clientMac: null });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: noMac.session.id, paymentId: noMac.payment.id }, deps), "DEVICE_MAC_MISSING");

    // Package constraints reject malformed gateway data at the database level too.
    await assert.rejects(
      tx.transaction(async (sp) => {
        await sp.insert(wifiPackages).values({ name: "Bad", slug: `bad-${crypto.randomUUID().slice(0, 8)}`, price: "10.00", durationMinutes: 60, downloadLimitKbps: 0 });
      }),
      violates("wifi_packages_download_limit_positive_chk")
    );

    assert.equal(gw.describe().trackedAccessCount, 0, "No refused request may reach the gateway");
  });
});

test("6. Provisioning: gateway failures never produce an ACTIVE session", async () => {
  await inRolledBackTx(async (tx) => {
    const gw = new SimulatedGatewayProvider();
    const deps = { executor: tx, provider: gw, maxAttempts: 3 };

    // (15) retryable failure: paid, waiting for authorization, not active
    const s1 = await createPaidSession(tx);
    gw.failNext("provision", "GATEWAY_TIMEOUT", true);
    const failed = await activatePaidWifiSession({ wifiSessionId: s1.session.id, paymentId: s1.payment.id }, deps);
    assert.equal(failed.outcome, "FAILED_RETRYABLE");
    assert.equal(failed.sessionStatus, "PENDING_AUTHORIZATION");
    let row = await sessionRow(tx, s1.session.id);
    assert.equal(row.status, "PENDING_AUTHORIZATION");
    assert.equal(row.expiresAt, null);
    assert.equal(row.gatewayReference, null);
    let attempts = await attemptsFor(tx, s1.session.id);
    assert.equal(attempts[0].status, "FAILED");
    assert.equal(attempts[0].errorCode, "GATEWAY_TIMEOUT");
    assert.equal(attempts[0].retryable, true);
    // ...recoverable: the retry is attempt 2 and succeeds
    const retried = await activatePaidWifiSession({ wifiSessionId: s1.session.id, paymentId: s1.payment.id }, deps);
    assert.equal(retried.outcome, "ACTIVATED");
    assert.equal(retried.attemptNumber, 2);
    assert.equal((await sessionRow(tx, s1.session.id)).status, "ACTIVE");

    // (8) gateway unavailable is retryable; exhausting attempts marks the session FAILED
    const s2 = await createPaidSession(tx);
    gw.setAvailable(false);
    for (let i = 1; i <= 3; i++) {
      const r = await activatePaidWifiSession({ wifiSessionId: s2.session.id, paymentId: s2.payment.id }, deps);
      assert.equal(r.outcome, i < 3 ? "FAILED_RETRYABLE" : "FAILED_PERMANENT");
      assert.notEqual((await sessionRow(tx, s2.session.id)).status, "ACTIVE");
    }
    gw.setAvailable(true);
    assert.equal((await sessionRow(tx, s2.session.id)).status, "FAILED");
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: s2.session.id, paymentId: s2.payment.id }, deps), "INVALID_SESSION_STATE");

    // permanent rejection → FAILED immediately, never ACTIVE
    const s3 = await createPaidSession(tx);
    gw.failNext("provision", "GATEWAY_REJECTED", false);
    const rejected = await activatePaidWifiSession({ wifiSessionId: s3.session.id, paymentId: s3.payment.id }, deps);
    assert.equal(rejected.outcome, "FAILED_PERMANENT");
    row = await sessionRow(tx, s3.session.id);
    assert.equal(row.status, "FAILED");
    assert.equal(row.authorizedAt, null);
    const [failAudit] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, s3.session.id), eq(auditLogs.action, "wifi.gateway.provision.failed")));
    assert.equal((failAudit.metadata as Record<string, unknown>).errorCode, "GATEWAY_REJECTED");

    // Interrupted attempt (process died mid-call): a fresh one blocks a parallel activation,
    // a stale one is marked INTERRUPTED and the retry proceeds safely.
    const clock = makeClock();
    const s4 = await createPaidSession(tx, { sessionStatus: "PENDING_AUTHORIZATION" });
    await tx.insert(wifiGatewayAttempts).values({ wifiSessionId: s4.session.id, paymentId: s4.payment.id, operation: "PROVISION", attemptNumber: 1, status: "PENDING", gatewayMode: "simulated", simulated: true, requestedAt: clock.now() });
    await assertProvisioningError(activatePaidWifiSession({ wifiSessionId: s4.session.id, paymentId: s4.payment.id }, { ...deps, now: clock.now }), "OPERATION_IN_PROGRESS");
    assert.equal((await sessionRow(tx, s4.session.id)).status, "PENDING_AUTHORIZATION");
    clock.advanceMinutes(5);
    const recovered = await activatePaidWifiSession({ wifiSessionId: s4.session.id, paymentId: s4.payment.id }, { ...deps, now: clock.now });
    assert.equal(recovered.outcome, "ACTIVATED");
    attempts = await attemptsFor(tx, s4.session.id);
    assert.deepEqual(attempts.map((a) => [a.attemptNumber, a.status, a.errorCode]), [[1, "FAILED", "INTERRUPTED"], [2, "SUCCEEDED", null]]);

    // An unexpected provider crash is recorded as a retryable internal error, not as success.
    const s5 = await createPaidSession(tx);
    const crashing = new SimulatedGatewayProvider();
    crashing.provisionAccess = async () => { throw new Error("socket hang up: secret-ish internal detail"); };
    const crashed = await activatePaidWifiSession({ wifiSessionId: s5.session.id, paymentId: s5.payment.id }, { ...deps, provider: crashing });
    assert.equal(crashed.outcome, "FAILED_RETRYABLE");
    const [crashAttempt] = await attemptsFor(tx, s5.session.id);
    assert.equal(crashAttempt.errorCode, "GATEWAY_INTERNAL_ERROR");
    assert.equal(crashAttempt.errorMessage?.includes("secret-ish"), false, "Raw provider errors are not stored");
  });
});

test("7. Revocation and expiry: only after gateway confirmation, only by trusted actors", async () => {
  await inRolledBackTx(async (tx) => {
    const clock = makeClock();
    const gw = new SimulatedGatewayProvider({ now: clock.now });
    const deps = { executor: tx, provider: gw, now: clock.now };
    const customer = await createUser(tx, "CUSTOMER", "Owner");
    const staff = await createUser(tx, "STAFF", "Staff");
    const admin = await createUser(tx, "ADMIN", "Admin");

    const s1 = await createPaidSession(tx, { customerId: customer.id });
    await activatePaidWifiSession({ wifiSessionId: s1.session.id, paymentId: s1.payment.id }, deps);

    // Customers (even the owner) and staff cannot revoke access.
    for (const user of [customer, staff]) {
      await assertProvisioningError(
        revokeWifiSessionAccess({ wifiSessionId: s1.session.id, reason: "ADMIN_REVOKED", actor: { type: "user", user: toSafeAuthenticatedUser(user) } }, deps),
        "FORBIDDEN"
      );
    }
    assert.equal((await sessionRow(tx, s1.session.id)).status, "ACTIVE");

    // Gateway failure during revoke: DSH (the authority) ends the session at once and the router cleanup
    // is recorded as pending; the session never stays ACTIVE after a revocation.
    gw.failNext("revoke", "GATEWAY_UNAVAILABLE", true);
    const failedRevoke = await revokeWifiSessionAccess({ wifiSessionId: s1.session.id, reason: "ADMIN_REVOKED", actor: { type: "user", user: toSafeAuthenticatedUser(admin) } }, deps);
    assert.equal(failedRevoke.outcome, "CLEANUP_PENDING");
    assert.equal(failedRevoke.sessionStatus, "REVOKED");
    assert.equal((await sessionRow(tx, s1.session.id)).status, "REVOKED");
    assert.equal((await gw.getAccessStatus(s1.session.id)).state, "ACTIVE", "the gateway still holds access until cleanup succeeds");

    // Repeating the revocation completes the pending gateway cleanup; it stays REVOKED.
    const again = await revokeWifiSessionAccess({ wifiSessionId: s1.session.id, reason: "ADMIN_REVOKED", actor: { type: "user", user: toSafeAuthenticatedUser(admin) } }, deps);
    assert.equal(again.outcome, "ALREADY_INACTIVE");
    assert.equal((await sessionRow(tx, s1.session.id)).status, "REVOKED");
    assert.equal((await gw.getAccessStatus(s1.session.id)).state, "REVOKED");
    assert.equal((await revokeWifiSessionAccess({ wifiSessionId: s1.session.id, reason: "ADMIN_REVOKED", actor: { type: "system" } }, deps)).outcome, "ALREADY_INACTIVE");
    const [revokeAudit] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, s1.session.id), eq(auditLogs.action, "wifi.session.revoked")));
    assert.equal(revokeAudit.actorUserId, admin.id);
    const [cleanupAudit] = await tx.select().from(auditLogs).where(and(eq(auditLogs.entityId, s1.session.id), eq(auditLogs.action, "wifi.gateway.revoke.succeeded")));
    assert.ok(cleanupAudit, "the completed router cleanup is audited");

    // A session that never became active has nothing to revoke.
    const pending = await createPaidSession(tx);
    await assertProvisioningError(revokeWifiSessionAccess({ wifiSessionId: pending.session.id, reason: "OTHER", actor: { type: "system" } }, deps), "INVALID_SESSION_STATE");

    // Expiry sweep: only sessions whose paid time is over are ended, as EXPIRED.
    const s2 = await createPaidSession(tx);
    await activatePaidWifiSession({ wifiSessionId: s2.session.id, paymentId: s2.payment.id }, deps);
    assert.equal((await expireDueWifiSessions({ ...deps })).filter((r) => r.wifiSessionId === s2.session.id).length, 0);
    clock.advanceMinutes(s2.pkg.durationMinutes + 1);
    const swept = await expireDueWifiSessions({ ...deps });
    const mine = swept.find((r) => r.wifiSessionId === s2.session.id);
    assert.equal(mine?.result.outcome, "REVOKED");
    assert.equal((await sessionRow(tx, s2.session.id)).status, "EXPIRED");
  });
});

/* ══ HTTP routes ════════════════════════════════════════════════════════════════════════════ */

async function withServer(tx: DbExecutor, wifiOptions: Parameters<typeof createApp>[3], fn: (baseUrl: string) => Promise<void>) {
  const app = createApp(tx, undefined, { rateLimitStore: new MemoryRateLimitStore() }, wifiOptions);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const cookieFor = async (tx: DbExecutor, userId: string) => `${SESSION_COOKIE_NAME}=${(await createSession({ userId }, tx)).rawToken}`;

test("8. GET /api/v1/wifi/packages is public and exposes only customer-facing fields", async () => {
  await inRolledBackTx(async (tx) => {
    const [hidden] = await tx.insert(wifiPackages).values({ name: "Hidden", slug: `hidden-${crypto.randomUUID().slice(0, 8)}`, price: "10.00", durationMinutes: 30, isActive: false, gatewayProfileName: "dsh-hidden" }).returning();
    await withServer(tx, undefined, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/wifi/packages`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { packages: Array<Record<string, unknown>> } };
      const list = body.data.packages;
      assert.ok(list.length >= 5);
      assert.equal(list.some((p) => p.id === hidden.id), false, "Inactive packages are not listed");
      const standard = list.find((p) => p.slug === "standard")!;
      assert.deepEqual(Object.keys(standard).sort(), ["currency", "description", "downloadLimitKbps", "durationMinutes", "id", "name", "price", "slug", "uploadLimitKbps"]);
      assert.equal(JSON.stringify(body).includes("gatewayProfileName"), false);
      assert.equal(JSON.stringify(body).includes("dsh-standard"), false);
    });
  });
});

test("9. Gateway diagnostics are admin-only and state clearly that the gateway is simulated", async () => {
  await inRolledBackTx(async (tx) => {
    const customer = await createUser(tx, "CUSTOMER", "Diag");
    const staff = await createUser(tx, "STAFF", "DiagStaff");
    const admin = await createUser(tx, "ADMIN", "DiagAdmin");
    const gw = new SimulatedGatewayProvider();

    await withServer(tx, { gatewayProvider: gw, gatewayConfig: { mode: "simulated", source: "GATEWAY_MODE" } }, async (baseUrl) => {
      assert.equal((await fetch(`${baseUrl}/api/v1/admin/gateway/status`)).status, 401);
      for (const user of [customer, staff]) {
        const res = await fetch(`${baseUrl}/api/v1/admin/gateway/status`, { headers: { Cookie: await cookieFor(tx, user.id) } });
        assert.equal(res.status, 403);
      }
      const res = await fetch(`${baseUrl}/api/v1/admin/gateway/status`, { headers: { Cookie: await cookieFor(tx, admin.id) } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { gateway: Record<string, unknown> & { simulation?: { notice: string; persistent: boolean } } } };
      assert.equal(body.data.gateway.mode, "simulated");
      assert.equal(body.data.gateway.simulated, true);
      assert.equal(body.data.gateway.available, true);
      assert.equal(body.data.gateway.simulation?.persistent, false);
      assert.match(body.data.gateway.simulation?.notice ?? "", /no router is contacted/i);
    });

    // RouterOS configured but incomplete: diagnostics say so; no credentials or address in the response.
    const fakeSecret = "diag-fake-password-456";
    const rosConfig = parseGatewayConfig({ GATEWAY_MODE: "routeros", ROUTEROS_ENABLED: "true", MIKROTIK_HOST: "10.99.0.2", MIKROTIK_USER: "dsh-api", MIKROTIK_PASSWORD: fakeSecret });
    // Hermetic: the developer's own .env.local may hold a complete RouterOS setup.
    const savedEnabled = process.env.ROUTEROS_ENABLED;
    process.env.ROUTEROS_ENABLED = "false";
    try {
    await withServer(tx, { gatewayConfig: rosConfig }, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/v1/admin/gateway/status`, { headers: { Cookie: await cookieFor(tx, admin.id) } });
      assert.equal(res.status, 200);
      const text = await res.text();
      const body = JSON.parse(text) as { data: { gateway: Record<string, unknown> } };
      assert.equal(body.data.gateway.mode, "routeros");
      assert.equal(body.data.gateway.simulated, false);
      assert.equal(body.data.gateway.providerReady, false);
      // The provider can't be built from this process's environment (RouterOS not enabled/complete here).
      assert.equal(body.data.gateway.errorCode, "GATEWAY_CONFIG_INVALID");
      assert.equal(body.data.gateway.available, false);
      assert.equal(text.includes(fakeSecret), false);
      assert.equal(text.includes("10.99.0.2"), false);
    });
    } finally {
      if (savedEnabled === undefined) delete process.env.ROUTEROS_ENABLED;
      else process.env.ROUTEROS_ENABLED = savedEnabled;
    }
  });
});

test("10. Customers see only their own Wi-Fi sessions, and cannot activate access over HTTP", async () => {
  await inRolledBackTx(async (tx) => {
    const gw = new SimulatedGatewayProvider();
    const owner = await createUser(tx, "CUSTOMER", "SessOwner");
    const other = await createUser(tx, "CUSTOMER", "SessOther");
    const s = await createPaidSession(tx, { customerId: owner.id });
    await activatePaidWifiSession({ wifiSessionId: s.session.id, paymentId: s.payment.id }, { executor: tx, provider: gw });

    await withServer(tx, { gatewayProvider: gw }, async (baseUrl) => {
      const ownerCookie = await cookieFor(tx, owner.id);
      const otherCookie = await cookieFor(tx, other.id);

      const own = await fetch(`${baseUrl}/api/v1/wifi/sessions/${s.session.id}`, { headers: { Cookie: ownerCookie } });
      assert.equal(own.status, 200);
      const ownBody = (await own.json()) as { data: { wifiSession: { status: string } } };
      assert.equal(ownBody.data.wifiSession.status, "ACTIVE");

      const foreign = await fetch(`${baseUrl}/api/v1/wifi/sessions/${s.session.id}`, { headers: { Cookie: otherCookie } });
      assert.ok([403, 404].includes(foreign.status), `other customer must be refused, got ${foreign.status}`);
      const otherList = (await (await fetch(`${baseUrl}/api/v1/wifi/sessions`, { headers: { Cookie: otherCookie } })).json()) as { data: { wifiSessions: Array<{ id: string }> } };
      assert.equal(otherList.data.wifiSessions.some((w) => w.id === s.session.id), false);

      // There is no HTTP route that activates or revokes access or marks payments paid.
      for (const path of [`/api/v1/wifi/sessions/${s.session.id}/activate`, `/api/v1/wifi/sessions/${s.session.id}/revoke`, `/api/v1/payments/${s.payment.id}/confirm`, "/api/v1/admin/gateway/provision"]) {
        const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { Cookie: ownerCookie, Origin: env.frontendUrl, "Content-Type": "application/json" }, body: "{}" });
        assert.ok(res.status === 403 || res.status === 404, `${path} must not exist (got ${res.status})`);
      }
    });
  });
});

test.after(async () => {
  await pool.end();
});
