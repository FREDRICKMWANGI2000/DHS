/**
 * Captive portal guest checkout tests: portal redirect parsing, guest capability tokens, guest and
 * pay-for-someone-else purchases, device claims vs verification, payment-to-device association,
 * activation of only the verified receiving device, and the guest HTTP routes.
 *
 * Safaricom is replaced by a scripted fake `fetch` (no sandbox calls) and the device verifier and gateway
 * are simulated: these tests prove the software contract, not a real router or a real payment.
 * Needs a database with migrations up to 0006. Every database test is rolled back.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../src/db/client";
import { auditLogs, guestCheckouts, paymentAttempts, payments, wifiGatewayAttempts, wifiPackages, wifiSessions } from "../src/db/schema";
import { createApp } from "../src/app";
import { MemoryRateLimitStore } from "../src/middleware/rate-limit";
import { DbExecutor } from "../src/services/auth/audit.service";
import { validateRequestOrigin } from "../src/services/auth/csrf.service";
import { activatePaidWifiSession, NoVisibilityDeviceVerifier, parseSimulatedHosts, ProvisioningError, SimulatedDeviceVerifier, SimulatedGatewayProvider } from "../src/services/gateway";
import { parsePortalConfig, parsePortalContext, PortalContextError } from "../src/services/portal/portal-context";
import {
  DarajaClient,
  FetchLike,
  generateGuestToken,
  hashGuestToken,
  initiateGuestWifiPurchase,
  isWellFormedGuestToken,
  loadGuestPurchase,
  parseMpesaConfig,
  PaymentFlowError,
  reconcileAttempt,
  recordStkCallback,
  runActivationSweep,
  MPESA_CALLBACK_PATH,
  GuestPurchaseDeps,
} from "../src/services/payments/mpesa";
import { GUEST_COOKIE_NAME } from "../src/routes/payments";

/* ══ Helpers ════════════════════════════════════════════════════════════════════════════════ */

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

const mpesaConfig = () =>
  parseMpesaConfig({
    MPESA_ENVIRONMENT: "sandbox",
    MPESA_CONSUMER_KEY: "guest-test-consumer-key-01",
    MPESA_CONSUMER_SECRET: "guest-test-consumer-secret-02",
    MPESA_PASSKEY: "guest-test-passkey-03",
    MPESA_SHORTCODE: "174379",
    MPESA_CALLBACK_URL: `https://dsh-callbacks.sandbox-tunnel.dev${MPESA_CALLBACK_PATH}`,
    MPESA_CONNECT_TIMEOUT_MS: "1000",
    MPESA_REQUEST_TIMEOUT_MS: "1500",
  });
const PORTAL = parsePortalConfig({ HOTSPOT_ROUTER_HOSTS: "10.5.50.1,hotspot.dsh.lan:8080", HOTSPOT_CLIENT_SUBNETS: "10.5.50.0/24", PORTAL_URL: "http://portal.dsh.lan" });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
type Handler = (body: Record<string, unknown> | null) => Response;
function fakeDaraja(script: { push?: Handler[]; query?: Handler[] } = {}) {
  const calls = { token: 0, push: 0, query: 0 };
  const pushBodies: Array<Record<string, unknown>> = [];
  const pick = (list: Handler[] | undefined, n: number) => (list && list.length ? list[Math.min(n, list.length - 1)] : null);
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://sandbox.safaricom.co.ke");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    if (url.pathname === "/oauth/v1/generate") {
      calls.token++;
      return json(200, { access_token: "guest-test-token-abcdefghijklmnop", expires_in: "3599" });
    }
    if (url.pathname === "/mpesa/stkpush/v1/processrequest") {
      pushBodies.push(body!);
      const h = pick(script.push, calls.push++);
      return h ? h(body) : json(200, { MerchantRequestID: `mr-${crypto.randomUUID()}`, CheckoutRequestID: `ws_CO_${crypto.randomUUID()}`, ResponseCode: "0" });
    }
    if (url.pathname === "/mpesa/stkpushquery/v1/query") {
      const h = pick(script.query, calls.query++);
      return h ? h(body) : json(500, { errorCode: "500.001.1001", errorMessage: "The transaction is being processed" });
    }
    throw new Error(`unexpected path ${url.pathname}`);
  };
  return { fetchImpl, calls, pushBodies };
}
const querySays = (code: string): Handler => (body) => json(200, { ResponseCode: "0", CheckoutRequestID: body?.CheckoutRequestID, ResultCode: code, ResultDesc: code === "0" ? "The service request is processed successfully." : "Request Cancelled by user." });

let macCounter = 0;
/** Locally administered unicast test MAC, unique per call. */
const testMac = () => `02:5A:${crypto.randomBytes(3).toString("hex").toUpperCase().match(/.{2}/g)!.join(":")}:${(++macCounter % 256).toString(16).padStart(2, "0").toUpperCase()}`;
const deviceCtx = (mac: string, ip = "10.5.50.23", extra: Record<string, string> = {}) => ({
  mac,
  ip,
  loginUrl: "http://10.5.50.1/login",
  originalUrl: "http://neverssl.com/",
  identity: "DSH-Hotspot",
  ...extra,
});

async function standardPackage(tx: DbExecutor) {
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard"));
  assert.ok(pkg?.gatewayProfileName, "seeded 'standard' package required");
  return pkg;
}

function deps(tx: DbExecutor, fake = fakeDaraja(), extra: Partial<GuestPurchaseDeps> = {}): GuestPurchaseDeps {
  return {
    executor: tx,
    client: new DarajaClient(mpesaConfig(), { fetchImpl: fake.fetchImpl }),
    portalConfig: PORTAL,
    onPaymentSucceeded: async () => undefined,
    gatewayProvider: new SimulatedGatewayProvider(),
    deviceVerifier: new NoVisibilityDeviceVerifier(),
    ...extra,
  };
}

async function guestBuy(tx: DbExecutor, d: GuestPurchaseDeps, opts: { mac?: string; phone?: string; payer?: { mode: "SELF" } | { mode: "OTHER"; phoneNumber: string }; extra?: Record<string, unknown>; clientRequestId?: string } = {}) {
  const pkg = await standardPackage(tx);
  return initiateGuestWifiPurchase(
    {
      packageId: pkg.id,
      clientRequestId: opts.clientRequestId ?? crypto.randomUUID(),
      phoneNumber: opts.phone ?? "0708374149",
      payer: opts.payer ?? { mode: "SELF" },
      device: deviceCtx(opts.mac ?? testMac()),
      ...opts.extra,
    },
    { ipAddress: "10.5.50.23" },
    d
  );
}

const paymentOf = async (tx: DbExecutor, id: string) => (await tx.select().from(payments).where(eq(payments.id, id)))[0];
const attemptOf = async (tx: DbExecutor, paymentId: string) => (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.paymentId, paymentId)))[0];
const sessionOf = async (tx: DbExecutor, paymentId: string) => {
  const p = await paymentOf(tx, paymentId);
  return (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, p.wifiSessionId!)))[0];
};
const gatewayAttempts = (tx: DbExecutor, sessionId: string) => tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, sessionId));

async function assertFlowError(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof PaymentFlowError, `expected PaymentFlowError, got ${String(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    return true;
  });
}
/** Runs a statement expected to violate `constraint` inside a savepoint, so the test transaction survives. */
async function expectViolation(tx: DbExecutor, constraint: string, run: () => Promise<unknown>) {
  await tx.execute(sql`SAVEPOINT expect_violation`);
  await assert.rejects(run(), (err: unknown) => {
    const cause = (err as { cause?: { constraint?: string } }).cause;
    assert.equal(cause?.constraint, constraint);
    return true;
  });
  await tx.execute(sql`ROLLBACK TO SAVEPOINT expect_violation`);
}

/** Pays for a guest purchase: success callback + successful STK Query, then the handoff. */
async function payAndVerify(tx: DbExecutor, paymentId: string, d: GuestPurchaseDeps) {
  const att = await attemptOf(tx, paymentId);
  await recordStkCallback(
    { Body: { stkCallback: { MerchantRequestID: att.merchantRequestId, CheckoutRequestID: att.checkoutRequestId, ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 30 }, { Name: "MpesaReceiptNumber", Value: `UL${crypto.randomBytes(4).toString("hex").toUpperCase()}` }, { Name: "PhoneNumber", Value: Number(att.phoneNumber!.slice(1)) }] } } } },
    { ipAddress: null },
    d
  );
  return reconcileAttempt(att.id, d);
}

/* ══ 0–3. Contract units ════════════════════════════════════════════════════════════════════ */

test("0. Test database has migration 0006 (refuses to run otherwise)", async () => {
  const r = await db.execute<{ ok: boolean }>(sql`SELECT to_regclass('public.guest_checkouts') IS NOT NULL AS ok`);
  assert.equal(r.rows[0]?.ok, true, "Migration 0006_guest_checkout_device_identity is not applied to this DATABASE_URL.");
});

test("1. Portal configuration is validated and the portal origin is an allowed CSRF origin", () => {
  assert.deepEqual(PORTAL.routerHosts, ["10.5.50.1", "hotspot.dsh.lan:8080"]);
  assert.equal(PORTAL.portalUrl, "http://portal.dsh.lan");
  assert.throws(() => parsePortalConfig({ HOTSPOT_CLIENT_SUBNETS: "10.5.50.0/33" }), /HOTSPOT_CLIENT_SUBNETS/);
  assert.throws(() => parsePortalConfig({ HOTSPOT_ROUTER_HOSTS: "http://10.5.50.1" }), /HOTSPOT_ROUTER_HOSTS/);
  assert.throws(() => parsePortalConfig({ PORTAL_URL: "http://portal.dsh.lan/connect" }), /PORTAL_URL/);
  assert.throws(() => parsePortalConfig({ PORTAL_URL: "javascript:alert(1)" }), /PORTAL_URL/);
  const allowed = ["http://localhost:3000", "http://portal.dsh.lan"];
  assert.equal(validateRequestOrigin({ headers: { origin: "http://portal.dsh.lan" } }, allowed), true);
  assert.equal(validateRequestOrigin({ headers: { origin: "http://localhost:3000" } }, allowed), true);
  assert.equal(validateRequestOrigin({ headers: { origin: "http://evil.dsh.lan" } }, allowed), false);
  assert.equal(validateRequestOrigin({ headers: {} }, allowed), false);
});

test("2. Captive portal context: MAC/IP validated, router login URL restricted, injections refused", () => {
  const ok = parsePortalContext(deviceCtx("aa-bb-cc-dd-ee-0f"), PORTAL);
  assert.deepEqual(ok, { mac: "AA:BB:CC:DD:EE:0F", ip: "10.5.50.23", routerLoginUrl: "http://10.5.50.1/login", originalUrl: "http://neverssl.com/", hotspotIdentity: "DSH-Hotspot" });
  assert.equal(parsePortalContext({ mac: "aabbccddee10" }, PORTAL).mac, "AA:BB:CC:DD:EE:10");
  assert.equal(parsePortalContext({ mac: "AA:BB:CC:DD:EE:11", loginUrl: "http://hotspot.dsh.lan:8080/login" }, PORTAL).routerLoginUrl, "http://hotspot.dsh.lan:8080/login");

  const field = (raw: unknown) => {
    try {
      parsePortalContext(raw, PORTAL);
      return "accepted";
    } catch (err) {
      assert.ok(err instanceof PortalContextError);
      assert.equal(err.message.includes("evil"), false, "errors never echo the value");
      return err.field;
    }
  };
  // MAC
  for (const mac of ["", "AA:BB:CC:DD:EE", "GG:BB:CC:DD:EE:FF", "00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF", "01:00:5E:00:00:FB", "AA:BB:CC:DD:EE:FF:00"]) {
    assert.equal(field({ mac }), "mac", mac);
  }
  assert.equal(field({}), "mac", "missing MAC");
  // IP: IPv4 only (MikroTik HotSpot is IPv4-only), inside the configured hotspot subnet
  for (const ip of ["999.1.1.1", "10.5.50", "fe80::1", "10.5.51.4", "192.168.100.150", "10.5.50.23; rm -rf"]) {
    assert.equal(field({ mac: "AA:BB:CC:DD:EE:01", ip }), "ip", ip);
  }
  // Router login URL: only configured routers' /login page; no injection
  for (const loginUrl of [
    "http://evil.example/login",
    "http://10.5.50.1.evil.example/login",
    "http://10.5.50.1@evil.example/login",
    "http://user:pass@10.5.50.1/login",
    "http://10.5.50.1/login?dst=http://evil.example",
    "http://10.5.50.1/logout",
    "javascript:alert(1)",
    "//10.5.50.1/login",
    "http://10.5.50.1:8080/login",
    "not a url",
  ]) {
    assert.equal(field({ mac: "AA:BB:CC:DD:EE:01", loginUrl }), "loginUrl", loginUrl);
  }
  // Unexpected parameters and unsafe identity text are refused.
  assert.notEqual(field({ mac: "AA:BB:CC:DD:EE:01", password: "x" }), "accepted");
  assert.equal(field({ mac: "AA:BB:CC:DD:EE:01", identity: "<script>evil</script>" }), "identity");
  // Unsafe "original page" values are dropped (never used as a redirect).
  for (const originalUrl of ["javascript:alert(1)", "data:text/html,evil", "http://user:pw@evil.example/", "file:///etc/passwd"]) {
    assert.equal(parsePortalContext({ mac: "AA:BB:CC:DD:EE:01", originalUrl }, PORTAL).originalUrl, null, originalUrl);
  }
  // No subnets configured: any IPv4 accepted, IPv6 still refused.
  const open = parsePortalConfig({});
  assert.equal(parsePortalContext({ mac: "AA:BB:CC:DD:EE:01", ip: "172.16.0.9" }, open).ip, "172.16.0.9");
  assert.throws(() => parsePortalContext({ mac: "AA:BB:CC:DD:EE:01", loginUrl: "http://10.5.50.1/login" }, open), PortalContextError, "no routers configured: no login URL is trusted");
});

test("3. Guest capability tokens: high entropy, only the hash is stored, format checked", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const t = generateGuestToken();
    assert.equal(t.raw.length, 43, "32 random bytes, base64url");
    assert.ok(isWellFormedGuestToken(t.raw));
    assert.match(t.hash, /^[0-9a-f]{64}$/);
    assert.equal(hashGuestToken(t.raw), t.hash);
    assert.notEqual(t.hash.includes(t.raw), true);
    seen.add(t.raw);
  }
  assert.equal(seen.size, 200);
  for (const bad of ["", "short", "x".repeat(44), "a/b+c".padEnd(43, "a"), null, 42]) assert.equal(isWellFormedGuestToken(bad), false);
  assert.deepEqual(parseSimulatedHosts("aa-bb-cc-dd-ee-01=10.5.50.10,AABBCCDDEE02"), [
    { mac: "AA:BB:CC:DD:EE:01", ip: "10.5.50.10" },
    { mac: "AA:BB:CC:DD:EE:02", ip: null },
  ]);
});

/* ══ 4–6. Guest purchases ═══════════════════════════════════════════════════════════════════ */

test("4. Guest purchase: no account, DB price, device stored as a CLAIM, token hashed, status by token only", async () => {
  await inRolledBackTx(async (tx) => {
    const fake = fakeDaraja();
    const d = deps(tx, fake);
    const pkg = await standardPackage(tx);
    const mac = testMac();
    const usersBefore = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from users`)).rows[0].n;

    const r = await guestBuy(tx, d, { mac, extra: { amount: 1, price: "1.00" } });
    assert.equal(r.created, true);
    assert.equal(fake.pushBodies[0].Amount, Number(pkg.price), "price from the database, not the browser");
    assert.equal(fake.pushBodies[0].PhoneNumber, "254708374149");
    const usersAfter = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from users`)).rows[0].n;
    assert.equal(usersAfter, usersBefore, "no user account is created for a guest");

    const session = await sessionOf(tx, r.status.paymentId);
    assert.equal(session.customerId, null);
    assert.equal(session.clientMac, mac);
    assert.equal(session.clientIp, "10.5.50.23");
    assert.equal(session.deviceIdentityStatus, "CLAIMED", "a portal MAC is only a claim");
    assert.equal(session.deviceVerifiedAt, null);
    const pay = await paymentOf(tx, r.status.paymentId);
    assert.equal(pay.payerRelationship, "SELF");
    assert.equal(pay.payerPhoneNumber, "+254708374149");
    const [guest] = await tx.select().from(guestCheckouts).where(eq(guestCheckouts.wifiSessionId, session.id));
    assert.equal(guest.accessTokenHash, hashGuestToken(r.guestToken));
    assert.notEqual(guest.accessTokenHash, r.guestToken, "raw token is never stored");
    assert.equal(guest.routerLoginUrl, "http://10.5.50.1/login");
    assert.ok(guest.expiresAt.getTime() > Date.now() + 24 * 3600_000);
    const audit = JSON.stringify(await tx.select().from(auditLogs).where(eq(auditLogs.entityId, pay.id)));
    assert.equal(audit.includes(r.guestToken), false, "token never logged");
    assert.equal(audit.includes(mac), false, "full MAC not logged");

    assert.equal(r.status.device.stage, "CLAIMED");
    assert.equal(r.status.payer.message, "You are paying for your own connection.");

    const viaToken = await loadGuestPurchase(r.guestToken, d);
    assert.equal(viaToken?.status.paymentId, r.status.paymentId);
    assert.equal(viaToken?.originalUrl ?? null, null, "no 'continue' link before real access");
    assert.equal(await loadGuestPurchase(generateGuestToken().raw, d), null, "unknown token");
    assert.equal(await loadGuestPurchase("garbage", d), null, "malformed token");
    await tx.update(guestCheckouts).set({ expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 5000) }).where(eq(guestCheckouts.id, guest.id));
    assert.equal(await loadGuestPurchase(r.guestToken, d), null, "expired capability");

    // A guest checkout needs a device from the captive portal.
    await assertFlowError(initiateGuestWifiPurchase({ packageId: pkg.id, clientRequestId: crypto.randomUUID(), phoneNumber: "0708374149", payer: { mode: "SELF" } }, { ipAddress: null }, d), 400, "DEVICE_CONTEXT_REQUIRED");
    await assertFlowError(guestBuy(tx, d, { extra: { device: deviceCtx(testMac(), "10.5.50.24", { loginUrl: "http://evil.example/login" }) } }), 400, "INVALID_DEVICE_CONTEXT");
    await assertFlowError(guestBuy(tx, d, { phone: "12345" }), 400, "INVALID_PHONE");
    await assertFlowError(guestBuy(tx, d, { phone: "0790000123", extra: { packageId: crypto.randomUUID() } }), 404, "PACKAGE_NOT_FOUND");
  });
});

test("5. Pay for someone else: prompt to the payer, access only for the receiving device", async () => {
  await inRolledBackTx(async (tx) => {
    const recipientMac = testMac();
    const verifier = new SimulatedDeviceVerifier([{ mac: recipientMac, ip: "10.5.50.23" }]);
    const gw = new SimulatedGatewayProvider();
    const fake = fakeDaraja({ query: [querySays("0")] });
    const d = deps(tx, fake, { deviceVerifier: verifier, gatewayProvider: gw });

    const r = await guestBuy(tx, d, { mac: recipientMac, phone: "0711000111", payer: { mode: "OTHER", phoneNumber: "0722 000 222" } });
    assert.equal(fake.pushBodies[0].PhoneNumber, "254722000222", "STK Push goes to the payer");
    assert.equal(fake.pushBodies[0].PartyA, "254722000222");
    const pay = await paymentOf(tx, r.status.paymentId);
    assert.equal(pay.payerRelationship, "OTHER");
    assert.equal(pay.payerPhoneNumber, "+254722000222");
    const session = await sessionOf(tx, r.status.paymentId);
    assert.equal(session.phoneNumber, "+254711000111", "recipient's number stays on the session");
    assert.equal(session.clientMac, recipientMac);
    assert.equal((await attemptOf(tx, pay.id)).phoneNumber, "+254722000222");
    assert.equal(r.status.payer.message, "Someone else is paying for this connection.");
    assert.equal(r.status.payment.message, "We have sent the payment request to the payer's phone. Ask them to enter their M-Pesa PIN.");

    const res = await payAndVerify(tx, pay.id, d);
    assert.equal(res.outcome, "SUCCESS");
    assert.deepEqual(res.outcome === "SUCCESS" && res.handoff, { outcome: "ACTIVATED", simulated: true });
    const active = await sessionOf(tx, pay.id);
    assert.equal(active.status, "ACTIVE");
    assert.equal(active.clientMac, recipientMac, "the receiving device is the one activated");
    assert.equal(active.deviceIdentityStatus, "VERIFIED");
    assert.equal(active.deviceVerifiedBy, "simulated");
    // The payer's phone got nothing: no session exists for the payer's number.
    const payerSessions = await tx.select().from(wifiSessions).where(eq(wifiSessions.phoneNumber, "+254722000222"));
    assert.equal(payerSessions.length, 0);
    assert.equal((await gatewayAttempts(tx, active.id)).length, 1);
    assert.equal(gw.describe().activeAccessCount, 1, "exactly one device was given (simulated) access");

    // Payer's number invalid, while recipient's is fine.
    await assertFlowError(guestBuy(tx, d, { payer: { mode: "OTHER", phoneNumber: "999" } }), 400, "INVALID_PAYER_PHONE");
  });
});

test("6. Duplicates and conflicts: replay, open prompts, busy payer, paid/active devices, immutable device", async () => {
  await inRolledBackTx(async (tx) => {
    const fake = fakeDaraja();
    const d = deps(tx, fake);
    const mac = testMac();
    const clientRequestId = crypto.randomUUID();
    const first = await guestBuy(tx, d, { mac, clientRequestId });

    // Same browser repeats the request: same purchase, no second prompt, token rotated.
    const again = await guestBuy(tx, d, { mac, clientRequestId });
    assert.equal(again.created, false);
    assert.equal(again.status.paymentId, first.status.paymentId);
    assert.equal(fake.calls.push, 1);
    assert.equal(await loadGuestPurchase(first.guestToken, d), null, "old token no longer works after rotation");
    assert.equal((await loadGuestPurchase(again.guestToken, d))?.status.paymentId, first.status.paymentId);
    // Same request ID from another device: refused (can't move a purchase to another device).
    await assertFlowError(guestBuy(tx, d, { mac: testMac(), clientRequestId }), 409, "IDEMPOTENCY_CONFLICT");

    // Second purchase for the same device while the prompt is open.
    await assertFlowError(guestBuy(tx, d, { mac }), 409, "PURCHASE_IN_PROGRESS");
    // Same payer from another device while their prompt is open.
    await assertFlowError(guestBuy(tx, d, { mac: testMac() }), 409, "PAYER_BUSY");
    assert.equal(fake.calls.push, 1, "no duplicate prompts");

    // A device with a paid pass waiting, or an active pass, can't start another purchase.
    const paidMac = testMac();
    const paid = await guestBuy(tx, deps(tx, fakeDaraja({ query: [querySays("0")] })), { mac: paidMac, phone: "0733000333" });
    await payAndVerify(tx, paid.status.paymentId, deps(tx, fakeDaraja({ query: [querySays("0")] })));
    assert.equal((await sessionOf(tx, paid.status.paymentId)).status, "PENDING_AUTHORIZATION");
    await assertFlowError(guestBuy(tx, d, { mac: paidMac, phone: "0744000444" }), 409, "DEVICE_HAS_PAID_PASS");

    // The receiving device can't be changed once recorded, and one payment can't cover two sessions.
    const s = await sessionOf(tx, first.status.paymentId);
    await expectViolation(tx, "wifi_sessions_device_immutable", () => tx.update(wifiSessions).set({ clientMac: testMac() }).where(eq(wifiSessions.id, s.id)));
    await expectViolation(tx, "guest_checkouts_wifi_session_id_unique", () => tx.insert(guestCheckouts).values({ wifiSessionId: s.id, accessTokenHash: generateGuestToken().hash, expiresAt: new Date(Date.now() + 60_000) }));
    await expectViolation(tx, "payments_wifi_session_id_unique", () => tx.insert(payments).values({ reference: `DUP-${crypto.randomUUID().slice(0, 8)}`, wifiSessionId: s.id, amount: "30.00" }));
    // A claimed device can't be marked VERIFIED without who/when, and a MAC can't be dropped while claimed.
    await expectViolation(tx, "wifi_sessions_device_verified_chk", () => tx.update(wifiSessions).set({ deviceIdentityStatus: "VERIFIED" }).where(eq(wifiSessions.id, s.id)));
  });
});

/* ══ 7. Payment → device verification → activation ══════════════════════════════════════════ */

test("7. Payment success is independent of device verification; only verified devices are activated, once", async () => {
  await inRolledBackTx(async (tx) => {
    // (a) Default simulated gateway has no router visibility: paid, but waits honestly.
    const noVis = deps(tx, fakeDaraja({ query: [querySays("0")] }));
    const a = await guestBuy(tx, noVis, { phone: "0710000001" });
    const ra = await payAndVerify(tx, a.status.paymentId, noVis);
    assert.equal(ra.outcome, "SUCCESS");
    assert.deepEqual(ra.outcome === "SUCCESS" && ra.handoff, { outcome: "DEVICE_UNVERIFIED", code: "NO_ROUTER_VISIBILITY" });
    const sa = await sessionOf(tx, a.status.paymentId);
    assert.equal((await paymentOf(tx, a.status.paymentId)).status, "SUCCESS");
    assert.equal(sa.status, "PENDING_AUTHORIZATION");
    assert.equal(sa.deviceIdentityStatus, "CLAIMED", "never silently verified");
    assert.equal(sa.deviceCheckCode, "NO_ROUTER_VISIBILITY");
    assert.equal((await gatewayAttempts(tx, sa.id)).length, 0);
    const statusA = (await loadGuestPurchase(a.guestToken, noVis))!.status;
    assert.equal(statusA.payment.stage, "CONFIRMED");
    assert.equal(statusA.access.stage, "VERIFYING_DEVICE");
    assert.equal(statusA.device.message, "Waiting for the receiving device to be authorized.");
    assert.equal(statusA.access.realInternet, false);
    // The provisioning service itself refuses an unverified device.
    await assert.rejects(activatePaidWifiSession({ wifiSessionId: sa.id, paymentId: a.status.paymentId }, { executor: tx, provider: new SimulatedGatewayProvider() }), (e: unknown) => e instanceof ProvisioningError && e.code === "DEVICE_NOT_VERIFIED");

    // (b) Device not on the hotspot (claim was false): rejected, never activated, payment kept.
    const reject = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: new SimulatedDeviceVerifier([]) });
    const b = await guestBuy(tx, reject, { phone: "0710000002" });
    const rb = await payAndVerify(tx, b.status.paymentId, reject);
    assert.deepEqual(rb.outcome === "SUCCESS" && rb.handoff, { outcome: "DEVICE_REJECTED", code: "NOT_ON_HOTSPOT" });
    assert.equal((await sessionOf(tx, b.status.paymentId)).deviceIdentityStatus, "REJECTED");
    assert.equal((await sessionOf(tx, b.status.paymentId)).status, "PENDING_AUTHORIZATION");
    assert.equal((await paymentOf(tx, b.status.paymentId)).status, "SUCCESS");
    assert.equal((await loadGuestPurchase(b.guestToken, reject))!.status.access.stage, "DEVICE_REJECTED");

    // (c) Claimed IP doesn't match the router's record: rejected.
    const macC = testMac();
    const mismatch = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: new SimulatedDeviceVerifier([{ mac: macC, ip: "10.5.50.99" }]) });
    const c = await guestBuy(tx, mismatch, { mac: macC, phone: "0710000003" });
    const rc = await payAndVerify(tx, c.status.paymentId, mismatch);
    assert.deepEqual(rc.outcome === "SUCCESS" && rc.handoff, { outcome: "DEVICE_REJECTED", code: "IP_MISMATCH" });

    // (d) Verifier temporarily unavailable, then the sweep verifies and activates exactly once.
    const macD = testMac();
    const verifier = new SimulatedDeviceVerifier([{ mac: macD, ip: "10.5.50.23" }]);
    verifier.setAvailable(false);
    const gw = new SimulatedGatewayProvider();
    const later = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: verifier, gatewayProvider: gw });
    const dd = await guestBuy(tx, later, { mac: macD, phone: "0710000004" });
    const rd = await payAndVerify(tx, dd.status.paymentId, later);
    assert.deepEqual(rd.outcome === "SUCCESS" && rd.handoff, { outcome: "DEVICE_UNVERIFIED", code: "GATEWAY_UNAVAILABLE" });
    verifier.setAvailable(true);
    await runActivationSweep({ ...later, retryBackoffMs: [0], deviceRecheckMs: 0 });
    await runActivationSweep({ ...later, retryBackoffMs: [0], deviceRecheckMs: 0 });
    const sd = await sessionOf(tx, dd.status.paymentId);
    assert.equal(sd.status, "ACTIVE");
    assert.equal(sd.deviceVerifiedBy, "simulated");
    assert.equal((await gatewayAttempts(tx, sd.id)).filter((g) => g.status === "SUCCEEDED").length, 1, "provisioned once");
    const statusD = (await loadGuestPurchase(dd.guestToken, later))!;
    assert.equal(statusD.status.access.stage, "ACTIVE");
    assert.equal(statusD.status.access.simulated, true);
    assert.equal(statusD.status.access.realInternet, false, "simulated access is never real internet");
    assert.equal(statusD.status.device.simulated, true);
    assert.match(statusD.status.device.message, /SIMULATED/);
    assert.equal(statusD.originalUrl, null, "no 'continue browsing' link for simulated access");
    // Duplicate callback and repeated reconciliation change nothing.
    const attD = await attemptOf(tx, dd.status.paymentId);
    const dup = await recordStkCallback({ Body: { stkCallback: { MerchantRequestID: attD.merchantRequestId, CheckoutRequestID: attD.checkoutRequestId, ResultCode: 0, ResultDesc: "ok" } } }, { ipAddress: null }, later);
    assert.equal(dup.kind, "DUPLICATE");
    assert.equal((await reconcileAttempt(attD.id, later)).outcome, "SKIPPED");
    assert.equal((await gatewayAttempts(tx, sd.id)).length, 1);

    // (e) Verified device but the gateway is down: payment SUCCESS, session not ACTIVE.
    const macE = testMac();
    const gwDown = new SimulatedGatewayProvider();
    gwDown.setAvailable(false);
    const down = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: new SimulatedDeviceVerifier([{ mac: macE, ip: null }]), gatewayProvider: gwDown });
    const e = await guestBuy(tx, down, { mac: macE, phone: "0710000005" });
    const re = await payAndVerify(tx, e.status.paymentId, down);
    assert.equal(re.outcome === "SUCCESS" && re.handoff?.outcome, "ACTIVATION_FAILED");
    assert.equal((await sessionOf(tx, e.status.paymentId)).status, "PENDING_AUTHORIZATION");
    assert.equal((await sessionOf(tx, e.status.paymentId)).deviceIdentityStatus, "VERIFIED");
    assert.equal((await paymentOf(tx, e.status.paymentId)).status, "SUCCESS");

    // (f) Permanent provisioning failure: session FAILED, payment still SUCCESS, never ACTIVE.
    const macF = testMac();
    const gwFail = new SimulatedGatewayProvider();
    gwFail.failNext("provision", "GATEWAY_REJECTED", false);
    const fail = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: new SimulatedDeviceVerifier([{ mac: macF, ip: null }]), gatewayProvider: gwFail });
    const f = await guestBuy(tx, fail, { mac: macF, phone: "0710000006" });
    const rf = await payAndVerify(tx, f.status.paymentId, fail);
    assert.deepEqual(rf.outcome === "SUCCESS" && rf.handoff, { outcome: "ACTIVATION_FAILED", errorCode: "GATEWAY_REJECTED", retryable: false });
    assert.equal((await sessionOf(tx, f.status.paymentId)).status, "FAILED");
    assert.equal((await paymentOf(tx, f.status.paymentId)).status, "SUCCESS");

    // (g) Cancelled payment: no device check, no provisioning.
    const macG = testMac();
    const cancelled = deps(tx, fakeDaraja({ query: [querySays("1032")] }), { deviceVerifier: new SimulatedDeviceVerifier([{ mac: macG, ip: null }]) });
    const g = await guestBuy(tx, cancelled, { mac: macG, phone: "0710000007" });
    const rg = await payAndVerify(tx, g.status.paymentId, cancelled);
    assert.equal(rg.outcome, "CANCELLED");
    const sg = await sessionOf(tx, g.status.paymentId);
    assert.equal(sg.status, "FAILED");
    assert.equal(sg.deviceIdentityStatus, "CLAIMED");
    assert.equal((await gatewayAttempts(tx, sg.id)).length, 0);
    assert.equal((await loadGuestPurchase(g.guestToken, cancelled))!.status.payment.message, "Payment not completed: the M-Pesa request was cancelled.");

    // (h) The device already holds an active pass: the new paid pass waits instead of double-activating.
    const macH = testMac();
    const verH = new SimulatedDeviceVerifier([{ mac: macH, ip: null }]);
    const h1d = deps(tx, fakeDaraja({ query: [querySays("0")] }), { deviceVerifier: verH });
    const h1 = await guestBuy(tx, h1d, { mac: macH, phone: "0710000008" });
    await payAndVerify(tx, h1.status.paymentId, h1d);
    assert.equal((await sessionOf(tx, h1.status.paymentId)).status, "ACTIVE");
    // Insert a second paid session for the same device directly (purchase checks would refuse it).
    const pkg = await standardPackage(tx);
    const [s2] = await tx.insert(wifiSessions).values({ packageId: pkg.id, packageNameSnapshot: pkg.name, amountSnapshot: pkg.price, durationMinutesSnapshot: 60, phoneNumber: "+254710000009", clientMac: macH, deviceIdentityStatus: "CLAIMED", status: "PENDING_AUTHORIZATION" }).returning();
    const [p2] = await tx.insert(payments).values({ reference: `H2-${crypto.randomUUID().slice(0, 8)}`, wifiSessionId: s2.id, amount: pkg.price, status: "SUCCESS", paidAt: new Date() }).returning();
    await runActivationSweep({ ...h1d, retryBackoffMs: [0], deviceRecheckMs: 0 });
    const s2after = (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, s2.id)))[0];
    assert.equal(s2after.status, "PENDING_AUTHORIZATION");
    assert.equal(s2after.deviceCheckCode, "DEVICE_HAS_ACTIVE_SESSION");
    // And the database forbids two ACTIVE sessions for one device.
    await expectViolation(tx, "wifi_sessions_one_active_per_mac_unique", () => tx.update(wifiSessions).set({ status: "ACTIVE" }).where(eq(wifiSessions.id, s2.id)));
    void p2;
  });
});

/* ══ 8. HTTP ════════════════════════════════════════════════════════════════════════════════ */

async function withServer(tx: DbExecutor, paymentsOptions: Parameters<typeof createApp>[4], fn: (baseUrl: string) => Promise<void>) {
  const app = createApp(tx, undefined, { rateLimitStore: new MemoryRateLimitStore() }, undefined, { rateLimitStore: new MemoryRateLimitStore(), verifyAfterCallback: false, ...paymentsOptions });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** A browser without an account: anonymous CSRF context cookie + token. */
async function anonymousBrowser(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/v1/auth/csrf`);
  const ctx = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const token = ((await res.json()) as { data: { csrfToken: string } }).data.csrfToken;
  return { cookie: ctx, token };
}
const cookieFrom = (res: Response) => (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith(`${GUEST_COOKIE_NAME}=`));

test("8. HTTP: guests buy and check status without an account; cookie-only capability; CSRF and rate limits", async () => {
  await inRolledBackTx(async (tx) => {
    const fake = fakeDaraja();
    const client = new DarajaClient(mpesaConfig(), { fetchImpl: fake.fetchImpl });
    const pkg = await standardPackage(tx);
    const origin = "http://localhost:3000";
    await withServer(tx, { client, portalConfig: PORTAL, onPaymentSucceeded: async () => undefined, deviceVerifier: new NoVisibilityDeviceVerifier() }, async (baseUrl) => {
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/packages`)).status, 200, "packages are public");
      const body = (mac: string, extra: Record<string, unknown> = {}) => JSON.stringify({ packageId: pkg.id, clientRequestId: crypto.randomUUID(), phoneNumber: "0708374149", payer: { mode: "SELF" }, device: deviceCtx(mac), amount: 1, ...extra });

      // CSRF: refused without the anonymous token.
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: body(testMac()) })).status, 403);
      const guestA = await anonymousBrowser(baseUrl);
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example", Cookie: guestA.cookie, "X-CSRF-Token": guestA.token }, body: body(testMac()) })).status, 403, "foreign origin");

      const res = await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: guestA.cookie, "X-CSRF-Token": guestA.token }, body: body(testMac()) });
      assert.equal(res.status, 201);
      const setCookie = cookieFrom(res);
      assert.ok(setCookie, "guest cookie set");
      assert.match(setCookie!, /HttpOnly/i);
      assert.match(setCookie!, /Path=\/api\/v1\/wifi\/guest/);
      assert.match(setCookie!, /SameSite=Lax/i);
      const rawToken = setCookie!.split(";")[0].split("=")[1];
      const text = await res.text();
      for (const secret of [rawToken, "ws_CO_", "CheckoutRequestID", "guest-test-consumer", "dsh-standard", "accessTokenHash"]) assert.equal(text.includes(secret), false, `response must not contain ${secret}`);
      const purchase = (JSON.parse(text) as { data: { purchase: { paymentId: string; amount: string; device: { stage: string } } } }).data.purchase;
      assert.equal(purchase.amount, pkg.price);
      assert.equal(purchase.device.stage, "CLAIMED");

      // Status: only with this browser's cookie.
      const statusUrl = `${baseUrl}/api/v1/wifi/guest/purchase`;
      const mine = await fetch(statusUrl, { headers: { Cookie: `${GUEST_COOKIE_NAME}=${rawToken}` } });
      assert.equal(mine.status, 200);
      assert.equal(((await mine.json()) as { data: { purchase: { paymentId: string } } }).data.purchase.paymentId, purchase.paymentId);
      assert.equal((await fetch(statusUrl)).status, 404, "no cookie");
      assert.equal((await fetch(statusUrl, { headers: { Cookie: `${GUEST_COOKIE_NAME}=${generateGuestToken().raw}` } })).status, 404, "guessed token");
      assert.equal((await fetch(statusUrl, { headers: { Cookie: `${GUEST_COOKIE_NAME}=../../etc` } })).status, 404, "malformed token");
      // A payment ID alone gives nothing.
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/purchases/${purchase.paymentId}`)).status, 401);

      // Another guest sees only their own purchase.
      const guestB = await anonymousBrowser(baseUrl);
      const resB = await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: guestB.cookie, "X-CSRF-Token": guestB.token }, body: body(testMac(), { phoneNumber: "0799000111" }) });
      assert.equal(resB.status, 201);
      const tokenB = cookieFrom(resB)!.split(";")[0].split("=")[1];
      const seenByB = (await (await fetch(statusUrl, { headers: { Cookie: `${GUEST_COOKIE_NAME}=${tokenB}` } })).json()) as { data: { purchase: { paymentId: string } } };
      assert.notEqual(seenByB.data.purchase.paymentId, purchase.paymentId);

      // Guests can't reach account or admin resources.
      for (const path of ["/api/v1/wifi/sessions", "/api/v1/admin/payments/mpesa/status", "/api/v1/admin/gateway/status"]) {
        assert.equal((await fetch(`${baseUrl}${path}`, { headers: { Cookie: `${GUEST_COOKIE_NAME}=${rawToken}` } })).status, 401, path);
      }

      // Invalid device context is refused with a field name only.
      const bad = await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: guestA.cookie, "X-CSRF-Token": guestA.token }, body: body(testMac(), { device: deviceCtx(testMac(), "10.5.50.30", { loginUrl: "http://evil.example/login" }) }) });
      assert.equal(bad.status, 400);
      const badBody = (await bad.json()) as { code: string; details: { field: string } };
      assert.equal(badBody.code, "INVALID_DEVICE_CONTEXT");
      assert.equal(badBody.details.field, "loginUrl");

      // Rate limit: repeated attempts for one device are throttled.
      const spamMac = testMac();
      const statuses: number[] = [];
      for (let i = 0; i < 8; i++) {
        const r = await fetch(`${baseUrl}/api/v1/wifi/guest/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, Cookie: guestA.cookie, "X-CSRF-Token": guestA.token }, body: body(spamMac, { phoneNumber: `07120000${String(10 + i)}` }) });
        statuses.push(r.status);
      }
      assert.ok(statuses.includes(429), `device rate limit reached: ${statuses.join(",")}`);
      assert.equal(statuses.filter((s) => s === 201).length, 1, "only one prompt for that device");
    });
    assert.ok(fake.calls.push <= 3, "few prompts were actually sent");
    void and;
  });
});

test.after(async () => {
  await pool.end();
});
