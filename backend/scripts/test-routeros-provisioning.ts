/**
 * Stage 2 tests: RouterOS HotSpot device verification and Wi-Fi provisioning.
 *
 * Everything runs against a local, stateful FAKE RouterOS (a real TLS server speaking the RouterOS API
 * wire protocol, with its own throwaway PKI). The real CHR is never contacted and nothing is written to
 * any real router. Database tests run inside transactions that are rolled back (use dsh_gateway_test).
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { db, pool } from "../src/db/client";
import { payments, users, wifiGatewayAttempts, wifiPackages, wifiSessions } from "../src/db/schema";
import { createApp } from "../src/app";
import { MemoryRateLimitStore } from "../src/middleware/rate-limit";
import { DbExecutor } from "../src/services/auth/audit.service";
import { hashPassword } from "../src/services/auth/password.service";
import { createSession, UserRole } from "../src/services/auth/session.service";
import { SESSION_COOKIE_NAME } from "../src/utils/auth-cookie";
import {
  activatePaidWifiSession,
  buildProvisioningPlan,
  checkProfile,
  createGatewayProvider,
  createRouterOsDeviceVerifier,
  createRouterOsGatewayProvider,
  DisabledRouterOsDeviceVerifier,
  evaluateHostVerification,
  expireDueWifiSessions,
  formatRouterOsDuration,
  GatewayError,
  GatewayProvider,
  HostVerificationInput,
  normalizeHotspotMac,
  parseRouterOsDuration,
  parseRouterOsFeatureFlags,
  ProvisioningError,
  provisioningLifecycleState,
  provisionAccessRequestSchema,
  requireRouterOsProvisioningConfig,
  RouterOsApiClient,
  RouterOsConnectionConfig,
  RouterOsDeviceVerifier,
  RouterOsError,
  RouterOsGatewayProvider,
  routerOsUserName,
  SimulatedGatewayProvider,
  withRouterOsClient,
} from "../src/services/gateway";
import { CA_PATH, FakeRouter, PROV_PASS, PROV_USER, provCfg, READ_PASS, READ_USER, readCfg, removePki, Row, SERVER, SUBNETS, withFake } from "./lib/fake-routeros";

/* ══ Shared fake RouterOS (scripts/lib/fake-routeros.ts) ═══════════════════════════════════ */

function provider(f: FakeRouter, o: { provisioning?: boolean; dryRun?: boolean; now?: () => Date; requestTimeoutMs?: number } = {}) {
  const enabled = o.provisioning ?? true;
  return new RouterOsGatewayProvider({
    readConfig: readCfg(f.port),
    provisionConfig: enabled ? provCfg(f.port, o.requestTimeoutMs ? { requestTimeoutMs: o.requestTimeoutMs } : {}) : o.dryRun ? provCfg(f.port, { allowMutations: false }) : null,
    provisioningRequested: enabled || o.dryRun === true,
    server: SERVER,
    clientSubnets: SUBNETS,
    maxIdleSeconds: 300,
    ...(o.now ? { now: o.now } : {}),
  });
}

const MAC = "02:AA:BB:CC:DD:01";
const IP = "10.5.50.23";
function request(o: Record<string, unknown> = {}) {
  return {
    wifiSessionId: crypto.randomUUID(),
    customerId: null,
    macAddress: MAC,
    clientIp: IP,
    packageId: crypto.randomUUID(),
    packageSlug: "standard",
    gatewayProfileName: "dsh-standard",
    durationMinutes: 120,
    downloadLimitKbps: null,
    uploadLimitKbps: null,
    ...o,
  };
}

async function rejectsWith(p: Promise<unknown>, code: string, opts: { retryable?: boolean; message?: RegExp } = {}) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof GatewayError || err instanceof RouterOsError || err instanceof ProvisioningError, `unexpected ${String(err)}`);
    assert.equal((err as { code: string }).code, code);
    if (opts.retryable !== undefined) assert.equal((err as GatewayError).retryable, opts.retryable);
    if (opts.message) assert.match((err as Error).message, opts.message);
    return true;
  });
}

/* ══ 1. Pure verification decisions ═════════════════════════════════════════════════════════ */

test("1. Host verification: valid, invalid input, mismatches, stale, missing, ambiguous and conflicts", () => {
  assert.equal(parseRouterOsDuration("1w2d3h4m5s"), 604800 + 172800 + 10800 + 240 + 5);
  assert.equal(parseRouterOsDuration("00:05:00"), 300);
  assert.equal(parseRouterOsDuration("1d00:00:10"), 86410);
  assert.equal(parseRouterOsDuration("500ms"), 0.5);
  assert.equal(parseRouterOsDuration("soon"), null);
  assert.equal(formatRouterOsDuration(7200), "2h");
  assert.equal(formatRouterOsDuration(90060), "1d1h1m");
  assert.equal(normalizeHotspotMac("02-aa-bb-cc-dd-01"), MAC);
  assert.equal(normalizeHotspotMac("01:00:5E:00:00:01"), null, "multicast is never a device");

  const host = (o: Row = {}) => ({ id: "*1", macAddress: MAC, address: IP, toAddress: IP, server: SERVER, authorized: false, bypassed: false, idleSeconds: 5, hostDeadSeconds: 0, ...o }) as never;
  const base: HostVerificationInput = {
    claimedMac: MAC, claimedIp: IP, claimedIdentity: null, routerIdentity: "CHR",
    servers: [{ name: SERVER, interface: "ether2", profile: null, disabled: false }], expectedServer: SERVER, clientSubnets: SUBNETS,
    hostsForMac: [host()], hostsForIp: [host()], maxIdleSeconds: 300,
  };
  const v = (o: Partial<HostVerificationInput>) => evaluateHostVerification({ ...base, ...o });
  assert.deepEqual(v({}), { outcome: "VERIFIED", code: "VERIFIED" });
  assert.deepEqual(v({ claimedMac: "zz" }), { outcome: "REJECTED", code: "INVALID_MAC" });
  assert.deepEqual(v({ claimedIp: "10.5.50.300" }), { outcome: "REJECTED", code: "INVALID_IP" });
  assert.deepEqual(v({ claimedIp: "010.5.50.23" }), { outcome: "REJECTED", code: "INVALID_IP" });
  assert.deepEqual(v({ claimedIp: null }), { outcome: "UNAVAILABLE", code: "IP_REQUIRED" }, "never verify by MAC without the IP");
  assert.deepEqual(v({ servers: [] }), { outcome: "UNAVAILABLE", code: "HOTSPOT_NOT_CONFIGURED" });
  assert.deepEqual(v({ servers: [{ name: SERVER, interface: null, profile: null, disabled: true }] }), { outcome: "UNAVAILABLE", code: "HOTSPOT_SERVER_DISABLED" });
  assert.deepEqual(v({ clientSubnets: [] }), { outcome: "UNAVAILABLE", code: "HOTSPOT_SUBNETS_NOT_CONFIGURED" });
  assert.deepEqual(v({ claimedIdentity: "OtherRouter" }), { outcome: "REJECTED", code: "ROUTER_IDENTITY_MISMATCH" });
  assert.deepEqual(v({ hostsForMac: [] }), { outcome: "REJECTED", code: "NOT_ON_HOTSPOT" });
  assert.deepEqual(v({ hostsForMac: [host({ macAddress: "02:AA:BB:CC:DD:99" } as never)] }), { outcome: "REJECTED", code: "NOT_ON_HOTSPOT" }, "MAC mismatch");
  assert.deepEqual(v({ hostsForMac: [host(), host({ id: "*2" } as never)] }), { outcome: "REJECTED", code: "AMBIGUOUS_HOST" });
  assert.deepEqual(v({ hostsForMac: [host({ address: "10.5.50.99", toAddress: "10.5.50.99" } as never)] }), { outcome: "REJECTED", code: "IP_MISMATCH" });
  assert.deepEqual(v({ claimedIp: "10.6.0.5", hostsForMac: [host({ address: "10.6.0.5", toAddress: "10.6.0.5" } as never)] }), { outcome: "REJECTED", code: "OUTSIDE_HOTSPOT_NETWORK" });
  assert.deepEqual(v({ hostsForMac: [host({ server: "guest-other" } as never)] }), { outcome: "REJECTED", code: "WRONG_HOTSPOT_SERVER" });
  assert.deepEqual(v({ hostsForMac: [host({ idleSeconds: 900 } as never)] }), { outcome: "UNAVAILABLE", code: "HOST_STALE" });
  assert.deepEqual(v({ hostsForMac: [host({ hostDeadSeconds: 900 } as never)] }), { outcome: "UNAVAILABLE", code: "HOST_STALE" });
  assert.deepEqual(v({ hostsForMac: [host({ bypassed: true } as never)] }), { outcome: "REJECTED", code: "HOST_BYPASSED" });
  assert.deepEqual(v({ hostsForIp: [host(), host({ id: "*9", macAddress: "02:AA:BB:CC:DD:77" } as never)] }), { outcome: "REJECTED", code: "IP_CONFLICT" });
});

/* ══ 2. Verifier against the fake router ════════════════════════════════════════════════════ */

test("2. RouterOS device verifier reads the host table; HotSpot not configured, unreachable and TLS failures are UNAVAILABLE", async () => {
  const verifier = (port: number, leafOverride?: Partial<RouterOsConnectionConfig>) =>
    new RouterOsDeviceVerifier({ config: readCfg(port, leafOverride), clientSubnets: SUBNETS, expectedServer: SERVER, maxIdleSeconds: 300 });
  const req = { wifiSessionId: crypto.randomUUID(), macAddress: MAC, ipAddress: IP, hotspotIdentity: "CHR" };

  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    const ok = await verifier(f.port).verifyDevice(req);
    assert.equal(ok.outcome, "VERIFIED");
    assert.equal(ok.mode, "routeros");
    assert.equal(ok.simulated, false);
    assert.equal((await verifier(f.port).verifyDevice({ ...req, ipAddress: "10.5.50.99" })).code, "IP_MISMATCH");
    assert.equal((await verifier(f.port).verifyDevice({ ...req, macAddress: "02:AA:BB:CC:DD:02" })).code, "NOT_ON_HOTSPOT");
    assert.equal((await verifier(f.port).verifyDevice({ ...req, ipAddress: "999.1.1.1" })).code, "INVALID_IP");
    assert.equal(f.writes().length, 0, "verification never writes");
  });
  await withFake({ noHotspot: true }, async (f) => {
    const r = await verifier(f.port).verifyDevice(req);
    assert.deepEqual([r.outcome, r.code], ["UNAVAILABLE", "HOTSPOT_NOT_CONFIGURED"]);
  });
  await withFake({ leaf: "router-wrong-ip" }, async (f) => {
    const r = await verifier(f.port).verifyDevice(req);
    assert.deepEqual([r.outcome, r.code], ["UNAVAILABLE", "ROUTEROS_TLS_ERROR"]);
  });
  const closed = await new FakeRouter().start();
  const port = closed.port;
  await closed.stop();
  const down = await verifier(port).verifyDevice(req);
  assert.deepEqual([down.outcome, down.code], ["UNAVAILABLE", "ROUTEROS_UNREACHABLE"]);

  const disabled = await new DisabledRouterOsDeviceVerifier().verifyDevice();
  assert.deepEqual([disabled.outcome, disabled.code, disabled.simulated], ["UNAVAILABLE", "DEVICE_VERIFICATION_DISABLED", false]);
  const fromEnv = createRouterOsDeviceVerifier({ ROUTEROS_ENABLED: "true", ROUTEROS_HOST: "10.99.0.10", ROUTEROS_USERNAME: READ_USER, ROUTEROS_PASSWORD: READ_PASS, ROUTEROS_CA_CERT_PATH: CA_PATH });
  assert.ok(fromEnv instanceof DisabledRouterOsDeviceVerifier, "verification is off unless explicitly enabled");
  assert.equal(fromEnv.simulated, false, "RouterOS mode never falls back to the simulated verifier");
});

/* ══ 3. Feature flags and the separate provisioning account ═════════════════════════════════ */

test("3. Flags default to off; provisioning needs a separate account and both switches", () => {
  const env = { ROUTEROS_ENABLED: "true", ROUTEROS_HOST: "10.99.0.10", ROUTEROS_USERNAME: READ_USER, ROUTEROS_PASSWORD: READ_PASS, ROUTEROS_CA_CERT_PATH: CA_PATH };
  const flags = parseRouterOsFeatureFlags(env);
  assert.deepEqual([flags.deviceVerificationEnabled, flags.provisioningEnabled, flags.allowMutations], [false, false, false]);

  const withCreds = { ...env, ROUTEROS_PROVISION_USERNAME: PROV_USER, ROUTEROS_PROVISION_PASSWORD: PROV_PASS };
  const p0 = createRouterOsGatewayProvider(withCreds);
  assert.equal(p0.provisioningEnabled, false, "credentials alone never enable provisioning");
  assert.equal(p0.dryRun, false);

  const dry = createRouterOsGatewayProvider({ ...withCreds, ROUTEROS_PROVISIONING_ENABLED: "true" });
  assert.equal(dry.provisioningEnabled, false, "without ROUTEROS_ALLOW_MUTATIONS it is a dry run");
  assert.equal(dry.dryRun, true);

  const live = createRouterOsGatewayProvider({ ...withCreds, ROUTEROS_PROVISIONING_ENABLED: "true", ROUTEROS_ALLOW_MUTATIONS: "true" });
  assert.equal(live.provisioningEnabled, true);
  assert.equal(createRouterOsGatewayProvider({ ...withCreds, ROUTEROS_ALLOW_MUTATIONS: "true" }).provisioningEnabled, false, "mutations alone do nothing");

  const on = { ...env, ROUTEROS_PROVISIONING_ENABLED: "true" };
  assert.throws(() => requireRouterOsProvisioningConfig(on), /separate account/);
  assert.throws(() => requireRouterOsProvisioningConfig({ ...on, ROUTEROS_PROVISION_USERNAME: READ_USER, ROUTEROS_PROVISION_PASSWORD: PROV_PASS }), /differ/);
  assert.throws(() => requireRouterOsProvisioningConfig({ ...on, ROUTEROS_PROVISION_USERNAME: "admin", ROUTEROS_PROVISION_PASSWORD: PROV_PASS }), /never admin/);
  assert.throws(() => requireRouterOsProvisioningConfig({ ...on, ROUTEROS_PROVISION_USERNAME: PROV_USER, ROUTEROS_PROVISION_PASSWORD: READ_PASS }), /reuse/);
  assert.throws(() => parseRouterOsFeatureFlags({ ...env, ROUTEROS_HOTSPOT_SERVER: "bad name;" }), /ROUTEROS_HOTSPOT_SERVER/);
  assert.equal(requireRouterOsProvisioningConfig({ ...on, ROUTEROS_PROVISION_USERNAME: PROV_USER, ROUTEROS_PROVISION_PASSWORD: PROV_PASS }).allowMutations, false);

  // The factory wires the RouterOS provider with provisioning off by default.
  const fromFactory = createGatewayProvider({ mode: "routeros", source: "GATEWAY_MODE" } as never, withCreds);
  assert.ok(fromFactory instanceof RouterOsGatewayProvider);
  assert.equal(fromFactory.provisioningEnabled, false);
});

/* ══ 4. Command allowlist and injection prevention ══════════════════════════════════════════ */

test("4. Writes are refused before sending unless allowed; values, ids and filters cannot inject protocol words", async () => {
  await withFake({}, async (f) => {
    await withRouterOsClient(readCfg(f.port), async (c) => {
      await rejectsWith(c.mutate("/ip/hotspot/user/add", { name: "x" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
    });
    await withRouterOsClient(provCfg(f.port), async (c: RouterOsApiClient) => {
      await rejectsWith(c.mutate("/ip/firewall/filter/remove" as never, { ".id": "*1" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.mutate("/ip/hotspot/user/set", { ".id": "*1", profile: "default" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.mutate("/ip/hotspot/user/add", { name: "a\n=disabled=no" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.mutate("/ip/hotspot/user/add", { name: "a\u0000b" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.mutate("/ip/hotspot/user/remove", { ".id": "*1 =x" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.mutate("/ip/hotspot/user/remove", { ".id": "1" }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.print("/ip/hotspot/user", { where: { name: "x\n/system/reboot" } }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.print("/ip/hotspot/user", { where: { "name=x": "y" } }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.print("/ip/hotspot/user", { proplist: ["password,name"] }), "ROUTEROS_COMMAND_NOT_ALLOWED");
      await rejectsWith(c.print("/ip/firewall/filter"), "ROUTEROS_COMMAND_NOT_ALLOWED");
    });
    assert.equal(f.writes().length, 0, "nothing refused ever reached the router");
    assert.equal(f.commands.some((c) => c.some((w) => w.includes("reboot") || w.includes("firewall"))), false);
  });
  // Request-level validation rejects unsafe identifiers before any connection.
  assert.equal(provisionAccessRequestSchema.safeParse(request({ gatewayProfileName: "dsh;/system reboot" })).success, false);
  assert.equal(provisionAccessRequestSchema.safeParse(request({ macAddress: "02:AA:BB:CC:DD:01\n" })).success, true, "normalised");
  assert.equal(provisionAccessRequestSchema.safeParse(request({ wifiSessionId: "../../etc" })).success, false);
  assert.throws(() => routerOsUserName("not-a-uuid"), GatewayError);
});

/* ══ 5. Package mapping ═════════════════════════════════════════════════════════════════════ */

test("5. Package mapping uses the database snapshot; profiles are checked, never invented", () => {
  const r = provisionAccessRequestSchema.parse(request());
  const plan = buildProvisioningPlan(r, SERVER);
  assert.match(plan.userName, /^dsh-[0-9a-f]{32}$/);
  assert.equal(plan.comment, `dsh-session:${r.wifiSessionId}`);
  assert.equal(plan.limitUptime, "2h");
  assert.equal(plan.durationSemantics, "WALL_CLOCK");
  assert.deepEqual(plan.profile, { name: "dsh-standard", sharedUsers: "1", minSessionTimeoutSeconds: 7200, rateLimit: null });
  assert.deepEqual(plan.commands[0].attributes, { name: plan.userName, password: "<generated>", profile: "dsh-standard", "mac-address": MAC, "limit-uptime": "2h", comment: plan.comment, server: SERVER });
  assert.equal(JSON.stringify(plan).includes("+254"), false, "no customer data on the router");
  const speeds = buildProvisioningPlan(provisionAccessRequestSchema.parse(request({ downloadLimitKbps: 2048, uploadLimitKbps: 512 })), null);
  assert.equal(speeds.profile.rateLimit, "512k/2048k", "rx/tx from the router's side = client upload/download");
  assert.equal("server" in speeds.commands[0].attributes, false);
  assert.throws(() => buildProvisioningPlan(provisionAccessRequestSchema.parse(request({ downloadLimitKbps: 2048 })), null), GatewayError);

  const prof = (o: Record<string, unknown> = {}) => ({ id: "*1", name: "dsh-standard", sharedUsers: "1", rateLimit: null, sessionTimeoutSeconds: 7200, ...o });
  assert.equal(checkProfile(prof(), plan.profile), "PROFILE_OK");
  assert.equal(checkProfile(null, plan.profile), "PROFILE_MISSING");
  assert.equal(checkProfile(prof({ sharedUsers: "2" }), plan.profile), "PROFILE_SHARED_USERS_MISMATCH");
  assert.equal(checkProfile(prof({ sessionTimeoutSeconds: 3600 }), plan.profile), "PROFILE_SESSION_TIMEOUT_MISMATCH");
  assert.equal(checkProfile(prof({ sessionTimeoutSeconds: null }), plan.profile), "PROFILE_SESSION_TIMEOUT_MISMATCH");
  assert.equal(checkProfile(prof({ rateLimit: "1M/1M" }), speeds.profile), "PROFILE_RATE_LIMIT_MISMATCH");

  const life = (o: Partial<Parameters<typeof provisioningLifecycleState>[0]>) =>
    provisioningLifecycleState({ sessionStatus: "PENDING_AUTHORIZATION", paymentSucceeded: true, deviceIdentityStatus: "CLAIMED", deviceVerifiedBy: null, gatewayMode: "routeros", hasPendingAttempt: false, ...o });
  assert.equal(life({ sessionStatus: "PENDING_PAYMENT", paymentSucceeded: false }), "PENDING_PAYMENT");
  assert.equal(life({}), "PAYMENT_CONFIRMED");
  assert.equal(life({ deviceIdentityStatus: "VERIFIED", deviceVerifiedBy: "simulated" }), "PAYMENT_CONFIRMED", "a simulated verification is not a RouterOS verification");
  assert.equal(life({ deviceIdentityStatus: "VERIFIED", deviceVerifiedBy: "routeros" }), "DEVICE_VERIFIED");
  assert.equal(life({ hasPendingAttempt: true }), "PROVISIONING_PENDING");
  for (const [s, l] of [["ACTIVE", "ACTIVE"], ["EXPIRED", "EXPIRED"], ["REVOKED", "REVOKED"], ["FAILED", "PROVISIONING_FAILED"]] as const) assert.equal(life({ sessionStatus: s }), l);
});

/* ══ 6. Provision, duplicate, status, revoke ════════════════════════════════════════════════ */

test("6. Provisioning creates one device-bound user, logs it in, is idempotent, and revocation removes only DSH entries", async () => {
  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    f.users.push({ ".id": "*AA", name: "staff-voucher", password: "x", profile: "default", comment: "not dsh", disabled: "false" });
    f.active.push({ ".id": "*AB", user: "staff-voucher", "mac-address": "02:00:00:00:00:09", address: "10.5.50.9", server: SERVER, uptime: "1m" });
    const gw = provider(f);
    const req = request();
    const result = await gw.provisionAccess(req);
    assert.equal(result.state, "ACTIVE");
    assert.equal(result.mode, "routeros");
    assert.equal(result.simulated, false);
    assert.equal(result.created, true);
    assert.equal(result.expiresAt.getTime() - result.activatedAt.getTime(), 120 * 60_000);
    const user = f.users.find((u) => u.comment === `dsh-session:${req.wifiSessionId}`)!;
    assert.equal(user["mac-address"], MAC);
    assert.equal(user.profile, "dsh-standard");
    assert.equal(user["limit-uptime"], "2h");
    assert.equal(user.server, SERVER);
    assert.match(user.password, /^[0-9a-f]{36}$/);
    assert.equal(result.gatewayReference, `routeros:${user.name}`);
    assert.equal(JSON.stringify(result).includes(user.password), false, "password never returned");

    const writesBefore = f.writes().length;
    const again = await gw.provisionAccess(req);
    assert.equal(again.created, false);
    assert.equal(f.writes().length, writesBefore, "duplicate provisioning sends no writes");
    assert.equal(f.users.filter((u) => u.comment === `dsh-session:${req.wifiSessionId}`).length, 1);

    const status = await gw.getAccessStatus(req.wifiSessionId);
    assert.deepEqual([status.state, status.detail], ["ACTIVE", "LOGGED_IN"]);

    const revoked = await gw.revokeAccess({ wifiSessionId: req.wifiSessionId, reason: "ADMIN_REVOKED" });
    assert.deepEqual([revoked.state, revoked.alreadyInactive], ["REVOKED", false]);
    assert.equal(f.users.some((u) => u.name === user.name), false);
    assert.equal(f.active.some((a) => a.user === user.name), false);
    assert.ok(f.users.some((u) => u.name === "staff-voucher") && f.active.some((a) => a.user === "staff-voucher"), "non-DSH entries untouched");
    const twice = await gw.revokeAccess({ wifiSessionId: req.wifiSessionId, reason: "ADMIN_REVOKED" });
    assert.deepEqual([twice.state, twice.alreadyInactive], ["NOT_FOUND", true]);
    assert.equal((await gw.getAccessStatus(req.wifiSessionId)).state, "NOT_FOUND");

    // The device already logged in under someone else's account: refuse, change nothing.
    f.active.push({ ".id": "*AC", user: "staff-voucher", "mac-address": MAC, address: IP, server: SERVER, uptime: "1m" });
    const w = f.writes().length;
    await rejectsWith(gw.provisionAccess(request()), "GATEWAY_REJECTED", { message: /DEVICE_ALREADY_ACTIVE/ });
    assert.equal(f.writes().length, w);
    await rejectsWith(gw.updateAccess({ wifiSessionId: req.wifiSessionId, expiresAt: new Date() }), "GATEWAY_REJECTED");
    assert.equal(f.openSockets, 0, "every connection is closed");
  });
});

/* ══ 7. Disabled and dry-run ════════════════════════════════════════════════════════════════ */

test("7. With provisioning disabled or in dry-run nothing is written; the preview is read-only and secret-free", async () => {
  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    for (const gw of [provider(f, { provisioning: false }), provider(f, { provisioning: false, dryRun: true })]) {
      assert.equal(gw.provisioningEnabled, false);
      await rejectsWith(gw.provisionAccess(request()), "GATEWAY_CONFIG_INVALID", { retryable: false });
      await rejectsWith(gw.revokeAccess({ wifiSessionId: crypto.randomUUID(), reason: "EXPIRED" }), "GATEWAY_CONFIG_INVALID");
      const preview = await gw.previewProvisioning(request());
      assert.equal(preview.profileCheck, "PROFILE_OK");
      assert.deepEqual(preview.deviceCheck, { outcome: "VERIFIED", code: "VERIFIED" });
      assert.equal(preview.mutationsAllowed, false);
      const text = JSON.stringify(preview);
      for (const secret of [READ_PASS, PROV_PASS]) assert.equal(text.includes(secret), false);
      assert.ok(text.includes("<generated>"));
    }
    assert.equal(f.writes().length, 0);
    assert.equal(f.commands.filter((c) => c[0] === "/login").every((c) => c.includes(`=name=${READ_USER}`)), true, "only the read-only account was used");

    const missing = await provider(f, { provisioning: false }).previewProvisioning(request({ gatewayProfileName: "dsh-not-on-router" }));
    assert.equal(missing.profileCheck, "PROFILE_MISSING");
  });
});

/* ══ 8. Partial failure, recovery, router errors ═══════════════════════════════════════════ */

test("8. Partial failures are retryable and repaired; profile problems and conflicts are rejected", async () => {
  await withFake({ dropAfter: "/ip/hotspot/user/add" }, async (f) => {
    f.addHost(MAC, IP);
    const req = request();
    await rejectsWith(provider(f).provisionAccess(req), "GATEWAY_UNAVAILABLE", { retryable: true });
    assert.equal(f.users.length, 1, "the user was created before the connection dropped");
    assert.equal(f.active.length, 0, "no access was granted");
    f.o.dropAfter = undefined;
    const ok = await provider(f).provisionAccess(req);
    assert.equal(ok.created, true);
    assert.equal(f.users.length, 1, "the existing user was reused, not duplicated");
    assert.ok(f.commands.some((c) => c[0] === "/ip/hotspot/user/set"), "its password was reset");
    assert.equal(f.active.length, 1);
  });
  await withFake({ loginNotListed: true }, async (f) => {
    f.addHost(MAC, IP);
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_UNAVAILABLE", { retryable: true, message: /LOGIN_NOT_CONFIRMED/ });
  });
  await withFake({ loginTrap: true }, async (f) => {
    f.addHost(MAC, IP);
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_UNAVAILABLE", { retryable: true, message: /LOGIN_REJECTED/ });
  });
  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    await rejectsWith(provider(f).provisionAccess(request({ gatewayProfileName: "dsh-not-on-router" })), "GATEWAY_REJECTED", { retryable: false, message: /PROFILE_MISSING/ });
    f.profiles[1]["session-timeout"] = "30m";
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_REJECTED", { message: /PROFILE_SESSION_TIMEOUT_MISMATCH/ });
    f.profiles[1]["session-timeout"] = "2h";
    f.hosts[0]["idle-time"] = "20m";
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_UNAVAILABLE", { retryable: true, message: /HOST_STALE/ });
    f.hosts[0]["idle-time"] = "1s";
    await rejectsWith(provider(f).provisionAccess(request({ clientIp: "10.5.50.99" })), "GATEWAY_REJECTED", { message: /IP_MISMATCH/ });
    await rejectsWith(provider(f).provisionAccess(request({ clientIp: null })), "GATEWAY_INVALID_REQUEST");
    const req = request();
    f.users.push({ ".id": "*BB", name: routerOsUserName(req.wifiSessionId), password: "x", profile: "dsh-standard", "mac-address": "02:00:00:00:00:42", comment: `dsh-session:${req.wifiSessionId}`, disabled: "false" });
    await rejectsWith(provider(f).provisionAccess(req), "GATEWAY_REJECTED", { message: /ROUTER_USER_CONFLICT/ });
    assert.equal(f.writes().length, 0, "every rejection happened before any write");
  });
  await withFake({ noHotspot: true }, async (f) => {
    f.addHost(MAC, IP);
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_UNAVAILABLE", { message: /HOTSPOT_NOT_CONFIGURED/ });
  });
});

/* ══ 9. Unavailable, TLS failure, timeout ══════════════════════════════════════════════════ */

test("9. Router unavailable, TLS failure and timeouts map to safe gateway errors and leave no sockets", async () => {
  const closed = await new FakeRouter().start();
  const port = closed.port;
  await closed.stop();
  const gwDown = new RouterOsGatewayProvider({ readConfig: readCfg(port), provisionConfig: provCfg(port), server: SERVER, clientSubnets: SUBNETS });
  await rejectsWith(gwDown.provisionAccess(request()), "GATEWAY_UNAVAILABLE", { retryable: true });
  await withFake({ leaf: "router-wrong-ip" }, async (f) => {
    await rejectsWith(provider(f).provisionAccess(request()), "GATEWAY_CONFIG_INVALID", { retryable: false });
  });
  await withFake({ delay: { "/ip/hotspot/active/login": 1500 } }, async (f) => {
    f.addHost(MAC, IP);
    await rejectsWith(provider(f, { requestTimeoutMs: 300 }).provisionAccess(request()), "GATEWAY_TIMEOUT", { retryable: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(f.openSockets, 0, "the timed-out connection was closed");
  });
});

/* ══ Database fixtures ══════════════════════════════════════════════════════════════════════ */

const ROLLBACK = Symbol("ROLLBACK");
async function inRolledBackTx(fn: (tx: DbExecutor) => Promise<void>) {
  try {
    await db.transaction(async (tx) => { await fn(tx as unknown as DbExecutor); throw ROLLBACK; });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}
let hashP: Promise<string> | null = null;
async function createUser(tx: DbExecutor, role: UserRole) {
  const [u] = await tx.insert(users).values({ firstName: "Prov", lastName: role, email: `prov.${role.toLowerCase()}.${crypto.randomUUID().slice(0, 8)}@example.com`, passwordHash: await (hashP ??= hashPassword("ProvisionTestPassword123!")), role, status: "ACTIVE", emailVerifiedAt: new Date() }).returning();
  return u;
}
async function paidSession(tx: DbExecutor, o: { verifiedBy?: string | null; mac?: string; ip?: string; status?: "PENDING_AUTHORIZATION" | "ACTIVE" } = {}) {
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard"));
  assert.ok(pkg?.gatewayProfileName === "dsh-standard", "seeded standard package with profile dsh-standard");
  const verified = o.verifiedBy !== null;
  const [session] = await tx.insert(wifiSessions).values({
    packageId: pkg.id, packageNameSnapshot: pkg.name, amountSnapshot: pkg.price, currency: pkg.currency, durationMinutesSnapshot: pkg.durationMinutes,
    phoneNumber: "+254700111333", clientMac: o.mac ?? MAC, clientIp: o.ip ?? IP, status: o.status ?? "PENDING_AUTHORIZATION",
    ...(verified ? { deviceIdentityStatus: "VERIFIED" as const, deviceVerifiedAt: new Date(), deviceVerifiedBy: o.verifiedBy ?? "routeros" } : { deviceIdentityStatus: "CLAIMED" as const }),
  }).returning();
  const [payment] = await tx.insert(payments).values({ reference: `ROSTEST-${crypto.randomUUID().slice(0, 12)}`, wifiSessionId: session.id, amount: pkg.price, currency: pkg.currency, status: "SUCCESS", paidAt: new Date() }).returning();
  return { session, payment, pkg };
}
const row = async (tx: DbExecutor, id: string) => (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, id)))[0];
const attempts = (tx: DbExecutor, id: string) => tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, id));

/* ══ 10. Lifecycle through the provisioning service ════════════════════════════════════════ */

test("10. Service: disabled refuses without an attempt; simulated verification is not enough; activation, duplicate, unavailable and expiry", async () => {
  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    await inRolledBackTx(async (tx) => {
      // Provisioning disabled: refused before anything is recorded or sent.
      const a = await paidSession(tx);
      await rejectsWith(activatePaidWifiSession({ wifiSessionId: a.session.id, paymentId: a.payment.id }, { executor: tx, provider: provider(f, { provisioning: false }) }), "PROVISIONING_DISABLED");
      assert.equal((await attempts(tx, a.session.id)).length, 0);
      assert.equal((await row(tx, a.session.id)).status, "PENDING_AUTHORIZATION");

      // A device "verified" by the simulator never unlocks real RouterOS access.
      const b = await paidSession(tx, { verifiedBy: "simulated", mac: "02:AA:BB:CC:DD:02" });
      await rejectsWith(activatePaidWifiSession({ wifiSessionId: b.session.id, paymentId: b.payment.id }, { executor: tx, provider: provider(f) }), "DEVICE_NOT_VERIFIED");
      assert.equal(f.writes().length, 0);

      // Router-verified device: activated, recorded, idempotent.
      let now = new Date("2026-12-23T10:00:00.000Z");
      const clock = () => now;
      const gw = provider(f, { now: clock });
      const c = await paidSession(tx);
      const first = await activatePaidWifiSession({ wifiSessionId: c.session.id, paymentId: c.payment.id }, { executor: tx, provider: gw, now: clock });
      assert.equal(first.outcome, "ACTIVATED");
      assert.equal(first.simulated, false);
      const active = await row(tx, c.session.id);
      assert.equal(active.status, "ACTIVE");
      assert.equal(active.gatewayReference, `routeros:${routerOsUserName(c.session.id)}`);
      assert.equal(active.expiresAt!.getTime() - active.startedAt!.getTime(), c.pkg.durationMinutes * 60_000);
      const writes = f.writes().length;
      const dup = await activatePaidWifiSession({ wifiSessionId: c.session.id, paymentId: c.payment.id }, { executor: tx, provider: gw, now: clock });
      assert.equal(dup.outcome, "ALREADY_ACTIVE");
      assert.equal(f.writes().length, writes, "duplicate activation does not touch the router");
      assert.deepEqual((await attempts(tx, c.session.id)).map((x) => x.status), ["SUCCEEDED"]);

      // Expiry (wall clock): the sweep ends the session and removes the router user.
      now = new Date(active.expiresAt!.getTime() + 1000);
      const swept = await expireDueWifiSessions({ executor: tx, provider: gw, now: clock });
      assert.ok(swept.some((s) => s.wifiSessionId === c.session.id && "outcome" in s.result && s.result.outcome === "REVOKED"));
      assert.equal((await row(tx, c.session.id)).status, "EXPIRED");
      assert.equal(f.users.some((u) => u.name === routerOsUserName(c.session.id)), false);
      assert.equal(f.active.length, 0);

      // Router unavailable: retryable failure, session keeps waiting, never ACTIVE.
      const closed = await new FakeRouter().start();
      const port = closed.port;
      await closed.stop();
      const d = await paidSession(tx, { mac: "02:AA:BB:CC:DD:03" });
      const down = await activatePaidWifiSession({ wifiSessionId: d.session.id, paymentId: d.payment.id }, { executor: tx, provider: new RouterOsGatewayProvider({ readConfig: readCfg(port), provisionConfig: provCfg(port), server: SERVER, clientSubnets: SUBNETS }) });
      assert.deepEqual([down.outcome, down.sessionStatus], ["FAILED_RETRYABLE", "PENDING_AUTHORIZATION"]);
      assert.equal((await row(tx, d.session.id)).status, "PENDING_AUTHORIZATION");
    });
  });
});

/* ══ 11. Admin HTTP endpoints ═══════════════════════════════════════════════════════════════ */

async function withServer(tx: DbExecutor, wifiOptions: Parameters<typeof createApp>[3], fn: (base: string) => Promise<void>) {
  const server = http.createServer(createApp(tx, undefined, { rateLimitStore: new MemoryRateLimitStore() }, wifiOptions));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("11. Admin RouterOS endpoints: RBAC, CSRF, masked output, verification by the router, provisioning refused while disabled", async () => {
  const { env } = await import("../src/config/env");
  await withFake({}, async (f) => {
    f.addHost(MAC, IP);
    f.active.push({ ".id": "*CC", user: "staff-voucher", "mac-address": "02:00:00:00:00:09", address: "10.5.50.9", server: SERVER, uptime: "1m" });
    await inRolledBackTx(async (tx) => {
      const customer = await createUser(tx, "CUSTOMER");
      const staff = await createUser(tx, "STAFF");
      const admin = await createUser(tx, "ADMIN");
      const s = await paidSession(tx, { verifiedBy: null });
      const verifier = new RouterOsDeviceVerifier({ config: readCfg(f.port), clientSubnets: SUBNETS, expectedServer: SERVER, maxIdleSeconds: 300 });
      const gw = provider(f, { provisioning: false });
      await withServer(tx, { gatewayProvider: gw, paymentDeps: { deviceVerifier: verifier } }, async (base) => {
        const cookie = async (id: string) => `${SESSION_COOKIE_NAME}=${(await createSession({ userId: id }, tx)).rawToken}`;
        const csrf = async (c: string) => ((await (await fetch(`${base}/api/v1/auth/csrf`, { headers: { Cookie: c } })).json()) as { data: { csrfToken: string } }).data.csrfToken;
        const post = async (p: string, c?: string) => {
          const headers: Record<string, string> = { "Content-Type": "application/json", Origin: env.frontendUrl };
          if (c) Object.assign(headers, { Cookie: c, "X-CSRF-Token": await csrf(c) });
          return fetch(`${base}${p}`, { method: "POST", headers, body: "{}" });
        };
        const sp = `/api/v1/admin/wifi/sessions/${s.session.id}/routeros`;

        assert.equal((await fetch(`${base}${sp}/provisioning-preview`)).status, 401);
        assert.equal((await post(`${sp}/provision`)).status, 403, "no session/CSRF");
        for (const u of [customer, staff]) {
          const c = await cookie(u.id);
          assert.equal((await fetch(`${base}${sp}/provisioning-preview`, { headers: { Cookie: c } })).status, 403);
          for (const action of ["verify-device", "provision", "reconcile", "revoke"]) assert.equal((await post(`${sp}/${action}`, c)).status, 403, `${u.role} ${action}`);
          assert.equal((await fetch(`${base}/api/v1/admin/gateway/routeros/active-sessions`, { headers: { Cookie: c } })).status, 403);
        }
        const loginsBefore = f.commands.filter((c) => c[0] === "/login").length;
        assert.equal(loginsBefore, 0, "unauthorised requests never reach the router");

        const ac = await cookie(admin.id);
        const noCsrf = await fetch(`${base}${sp}/provision`, { method: "POST", headers: { "Content-Type": "application/json", Origin: env.frontendUrl, Cookie: ac }, body: "{}" });
        assert.equal(noCsrf.status, 403, "admin POST without CSRF token is refused");
        assert.equal((await fetch(`${base}/api/v1/admin/wifi/sessions/not-a-uuid/routeros/provisioning-preview`, { headers: { Cookie: ac } })).status, 400);

        const preview = await fetch(`${base}${sp}/provisioning-preview`, { headers: { Cookie: ac } });
        assert.equal(preview.status, 200);
        const pText = await preview.text();
        const pBody = JSON.parse(pText) as { data: { lifecycle: string; preview: { profileCheck: string; plan: { macAddress: string }; provisioningEnabled: boolean } } };
        assert.equal(pBody.data.lifecycle, "PAYMENT_CONFIRMED");
        assert.equal(pBody.data.preview.profileCheck, "PROFILE_OK");
        assert.equal(pBody.data.preview.provisioningEnabled, false);
        assert.equal(pText.includes(MAC), false, "MAC masked");
        for (const secret of [READ_PASS, PROV_PASS, "+254700111333"]) assert.equal(pText.includes(secret), false);

        const verify = await post(`${sp}/verify-device`, ac);
        assert.equal(verify.status, 200);
        assert.equal(((await verify.json()) as { data: { verification: { outcome: string } } }).data.verification.outcome, "VERIFIED");
        const verifiedRow = await row(tx, s.session.id);
        assert.equal(verifiedRow.deviceIdentityStatus, "VERIFIED");
        assert.equal(verifiedRow.deviceVerifiedBy, "routeros");

        const prov = await post(`${sp}/provision`, ac);
        assert.equal(prov.status, 409);
        assert.equal(((await prov.json()) as { code: string }).code, "PROVISIONING_DISABLED");
        assert.equal((await row(tx, s.session.id)).status, "PENDING_AUTHORIZATION");

        const rec = await post(`${sp}/reconcile`, ac);
        assert.equal(rec.status, 200);
        assert.equal(((await rec.json()) as { data: { reconciliation: { finding: string } } }).data.reconciliation.finding, "IN_SYNC_NO_ROUTER_ENTRY");

        const list = await fetch(`${base}/api/v1/admin/gateway/routeros/active-sessions`, { headers: { Cookie: ac } });
        assert.equal(list.status, 200);
        const lBody = (await list.json()) as { data: { sessions: unknown[] } };
        assert.equal(lBody.data.sessions.length, 0, "non-DSH logins are not listed");
        assert.equal(f.writes().length, 0, "no router writes through the admin API while disabled");
      });

      // Simulated gateway: RouterOS actions are not available.
      await withServer(tx, { gatewayProvider: new SimulatedGatewayProvider() }, async (base) => {
        const ac = `${SESSION_COOKIE_NAME}=${(await createSession({ userId: admin.id }, tx)).rawToken}`;
        const r = await fetch(`${base}/api/v1/admin/wifi/sessions/${s.session.id}/routeros/provisioning-preview`, { headers: { Cookie: ac } });
        assert.equal(r.status, 409);
      });
    });
  });
});

/* ══ 12. Simulated gateway regression ══════════════════════════════════════════════════════ */

test("12. Simulated gateway still activates simulator-verified sessions", async () => {
  await inRolledBackTx(async (tx) => {
    const sim = new SimulatedGatewayProvider();
    assert.equal((sim as GatewayProvider).provisioningEnabled, undefined);
    const s = await paidSession(tx, { verifiedBy: "simulated", mac: "02:AA:BB:CC:DD:0F" });
    const r = await activatePaidWifiSession({ wifiSessionId: s.session.id, paymentId: s.payment.id }, { executor: tx, provider: sim });
    assert.equal(r.outcome, "ACTIVATED");
    assert.equal(r.simulated, true);
  });
});

test.after(async () => {
  removePki();
  await pool.end();
});
