/**
 * M-Pesa (Daraja sandbox) payment tests: configuration, phone handling, the Daraja client (OAuth,
 * STK Push, STK Query), purchase initiation, callbacks, verification/reconciliation, the gateway
 * handoff and the HTTP routes.
 *
 * NO request leaves this machine: the real DarajaClient is used with a scripted fake `fetch`, so
 * request building and response parsing are exercised without contacting Safaricom. These are
 * mocked tests, not sandbox transactions.
 *
 * Needs a database with migrations up to 0005 and the catalog seeded. Every database test runs in a
 * transaction that is always rolled back.
 */
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";
import { eq, sql } from "drizzle-orm";
import { env } from "../src/config/env";
import { db, pool } from "../src/db/client";
import {
  auditLogs,
  paymentAttempts,
  paymentCallbackEvents,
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
import { activatePaidWifiSession, SimulatedGatewayProvider } from "../src/services/gateway";
import {
  comparePhone,
  DarajaClient,
  darajaTimestamp,
  FetchLike,
  initiateWifiPurchase,
  inspectMpesaConfig,
  maskMsisdn,
  MPESA_CALLBACK_PATH,
  MpesaConfig,
  MpesaError,
  normalizeKenyanMsisdn,
  parseMpesaConfig,
  PaymentFlowDeps,
  PaymentFlowError,
  reconcileAttempt,
  recordStkCallback,
  runActivationSweep,
  runReconciliationCycle,
  stkPassword,
} from "../src/services/payments/mpesa";
import { SESSION_COOKIE_NAME } from "../src/utils/auth-cookie";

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

const FAKE = {
  consumerKey: "unit-test-consumer-key-0001",
  consumerSecret: "unit-test-consumer-secret-0002",
  passkey: "unit-test-passkey-0003-abcdef",
};
const TEST_ENV = {
  MPESA_ENVIRONMENT: "sandbox",
  MPESA_CONSUMER_KEY: FAKE.consumerKey,
  MPESA_CONSUMER_SECRET: FAKE.consumerSecret,
  MPESA_PASSKEY: FAKE.passkey,
  MPESA_SHORTCODE: "174379",
  MPESA_CALLBACK_URL: `https://dsh-callbacks.sandbox-tunnel.dev${MPESA_CALLBACK_PATH}`,
  MPESA_CONNECT_TIMEOUT_MS: "1000",
  MPESA_REQUEST_TIMEOUT_MS: "1500",
};
const testConfig = (): MpesaConfig => parseMpesaConfig(TEST_ENV);
/** Fixture: a device the gateway has already verified (verification itself is tested in test-guest-checkout). */
const VERIFIED_DEVICE = { deviceIdentityStatus: "VERIFIED" as const, deviceVerifiedAt: new Date(), deviceVerifiedBy: "simulated" };

function makeClock(start = new Date("2026-12-23T07:00:00.000Z")) {
  let t = start.getTime();
  return { now: () => new Date(t), advanceMs: (ms: number) => { t += ms; } };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const NEVER_ANSWERS: (init: RequestInit) => Promise<Response> = (init) =>
  new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));

type Handler = (init: RequestInit, body: Record<string, unknown> | null) => Response | Promise<Response>;
/** Scripted stand-in for Safaricom. Each queue entry answers one call; the last entry repeats. */
function fakeDaraja(script: { token?: Handler[]; push?: Handler[]; query?: Handler[] } = {}) {
  const calls = { token: 0, push: 0, query: 0 };
  const pushBodies: Array<Record<string, unknown>> = [];
  const queryBodies: Array<Record<string, unknown>> = [];
  const authHeaders: string[] = [];
  const pick = (list: Handler[] | undefined, n: number) => (list && list.length ? list[Math.min(n, list.length - 1)] : null);
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://sandbox.safaricom.co.ke", "only the sandbox host may be used");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    authHeaders.push(String((init.headers as Record<string, string>)?.Authorization ?? ""));
    if (url.pathname === "/oauth/v1/generate") {
      const h = pick(script.token, calls.token++);
      return h ? h(init, body) : json(200, { access_token: `tok-${calls.token}-${"x".repeat(20)}`, expires_in: "3599" });
    }
    if (url.pathname === "/mpesa/stkpush/v1/processrequest") {
      pushBodies.push(body!);
      const h = pick(script.push, calls.push++);
      return h
        ? h(init, body)
        : json(200, { MerchantRequestID: `mr-${crypto.randomUUID()}`, CheckoutRequestID: `ws_CO_${crypto.randomUUID()}`, ResponseCode: "0", ResponseDescription: "Success. Request accepted for processing", CustomerMessage: "Success. Request accepted for processing" });
    }
    if (url.pathname === "/mpesa/stkpushquery/v1/query") {
      queryBodies.push(body!);
      const h = pick(script.query, calls.query++);
      return h ? h(init, body) : json(500, { requestId: "r", errorCode: "500.001.1001", errorMessage: "The transaction is being processed" });
    }
    throw new Error(`unexpected Daraja path ${url.pathname}`);
  };
  return { fetchImpl, calls, pushBodies, queryBodies, authHeaders };
}

const querySays = (resultCode: string, desc = "result"): Handler => (_i, body) =>
  json(200, { ResponseCode: "0", ResponseDescription: "The service request has been accepted successsfully", MerchantRequestID: undefined, CheckoutRequestID: body?.CheckoutRequestID, ResultCode: resultCode, ResultDesc: desc });

let pwHashPromise: Promise<string> | null = null;
const testPasswordHash = () => (pwHashPromise ??= hashPassword("MpesaTestPassword123!"));
async function createUser(tx: DbExecutor, role: UserRole, label: string) {
  const [user] = await tx
    .insert(users)
    .values({ firstName: "Mpesa", lastName: label, email: `mp.${label.toLowerCase()}.${crypto.randomUUID().slice(0, 8)}@example.com`, passwordHash: await testPasswordHash(), role, status: "ACTIVE", emailVerifiedAt: new Date() })
    .returning();
  return user;
}
const safeUser = (u: typeof users.$inferSelect) => toSafeAuthenticatedUser(u);

async function standardPackage(tx: DbExecutor) {
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard"));
  assert.ok(pkg?.gatewayProfileName, "Seeded 'standard' package with a gateway profile is required");
  return pkg;
}

function deps(tx: DbExecutor, fake: ReturnType<typeof fakeDaraja>, extra: Partial<PaymentFlowDeps> = {}): PaymentFlowDeps {
  const clock = extra.now ?? (() => new Date());
  return {
    executor: tx,
    client: new DarajaClient(testConfig(), { fetchImpl: fake.fetchImpl, now: clock }),
    onPaymentSucceeded: async () => undefined,
    gatewayProvider: new SimulatedGatewayProvider(),
    ...extra,
  };
}

async function purchase(tx: DbExecutor, user: typeof users.$inferSelect, d: PaymentFlowDeps, overrides: Record<string, unknown> = {}) {
  const pkg = await standardPackage(tx);
  return initiateWifiPurchase({ packageId: pkg.id, phoneNumber: "0708 374 149", clientRequestId: crypto.randomUUID(), ...overrides }, { user: safeUser(user), ipAddress: "127.0.0.1" }, d);
}

const attemptOf = async (tx: DbExecutor, paymentId: string) => (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.paymentId, paymentId)))[0];
const paymentOf = async (tx: DbExecutor, paymentId: string) => (await tx.select().from(payments).where(eq(payments.id, paymentId)))[0];
const sessionOfPayment = async (tx: DbExecutor, paymentId: string) => {
  const p = await paymentOf(tx, paymentId);
  return (await tx.select().from(wifiSessions).where(eq(wifiSessions.id, p.wifiSessionId!)))[0];
};
const makeDue = (tx: DbExecutor, attemptId: string, at: Date) => tx.update(paymentAttempts).set({ nextCheckAt: at }).where(eq(paymentAttempts.id, attemptId));

function callbackBody(checkoutRequestId: string, merchantRequestId: string, resultCode: number, meta?: { amount?: number; phone?: number | string; receipt?: string }) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: merchantRequestId,
        CheckoutRequestID: checkoutRequestId,
        ResultCode: resultCode,
        ResultDesc: resultCode === 0 ? "The service request is processed successfully." : resultCode === 1032 ? "Request cancelled by user" : "Failed",
        ...(meta
          ? {
              CallbackMetadata: {
                Item: [
                  { Name: "Amount", Value: meta.amount ?? 30 },
                  { Name: "MpesaReceiptNumber", Value: meta.receipt ?? "TLM7RT61SV" },
                  { Name: "TransactionDate", Value: 20261223101500 },
                  { Name: "PhoneNumber", Value: meta.phone ?? 254708374149 },
                ],
              },
            }
          : {}),
      },
    },
  };
}

async function assertFlowError(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof PaymentFlowError, `expected PaymentFlowError, got ${String(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.status, status);
    return true;
  });
}
async function assertMpesaError(promise: Promise<unknown>, code: string, ambiguous?: boolean) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof MpesaError, `expected MpesaError, got ${String(err)}`);
    assert.equal(err.code, code);
    if (ambiguous !== undefined) assert.equal(err.ambiguous, ambiguous, `ambiguous flag for ${code}`);
    for (const secret of Object.values(FAKE)) assert.equal(err.message.includes(secret), false, "errors never contain secrets");
    return true;
  });
}

/* ══ 0. Preflight ═══════════════════════════════════════════════════════════════════════════ */

test("0. Test database has migration 0005 (refuses to run otherwise)", async () => {
  const result = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'payment_attempts' AND column_name IN ('request_state','next_check_at','needs_review','phone_number')`
  );
  assert.equal(result.rows[0]?.n, 4, "Migration 0005_mpesa_sandbox_reconciliation is not applied to this DATABASE_URL.");
});

/* ══ 1–2. Configuration and phone numbers ═══════════════════════════════════════════════════ */

test("1. Configuration: sandbox only, validated, problems reported by name without values", () => {
  const cfg = testConfig();
  assert.equal(cfg.environment, "sandbox");
  assert.equal(cfg.baseUrl, "https://sandbox.safaricom.co.ke");
  assert.equal(cfg.transactionType, "CustomerPayBillOnline");
  assert.equal(cfg.connectTimeoutMs, 1000);

  // Legacy alias accepted; conflicting values refused.
  const { MPESA_ENVIRONMENT: _omit, ...legacyEnv } = TEST_ENV;
  void _omit;
  assert.equal(parseMpesaConfig({ ...legacyEnv, MPESA_ENV: "sandbox" }).environment, "sandbox");
  assert.throws(() => parseMpesaConfig({ ...TEST_ENV, MPESA_ENV: "production" }), (e: unknown) => e instanceof MpesaError && /disagree/.test(e.message));

  // Production refused.
  assert.throws(() => parseMpesaConfig({ ...TEST_ENV, MPESA_ENVIRONMENT: "production" }), (e: unknown) => e instanceof MpesaError && e.code === "MPESA_CONFIG_INVALID" && /production/.test(e.message));

  // Missing variables are listed by name; values never appear.
  const missing = inspectMpesaConfig({ MPESA_ENVIRONMENT: "sandbox", MPESA_CONSUMER_KEY: FAKE.consumerKey });
  assert.equal(missing.status.configured, false);
  assert.deepEqual(missing.status.missing.sort(), ["MPESA_CALLBACK_URL", "MPESA_CONSUMER_SECRET", "MPESA_PASSKEY", "MPESA_SHORTCODE"]);
  assert.throws(() => parseMpesaConfig({ MPESA_ENVIRONMENT: "sandbox", MPESA_CONSUMER_KEY: FAKE.consumerKey }), (e: unknown) => {
    assert.ok(e instanceof MpesaError);
    assert.equal(e.code, "MPESA_NOT_CONFIGURED");
    assert.equal(e.message.includes(FAKE.consumerKey), false);
    return true;
  });

  // Placeholders, private / placeholder callback hosts, wrong path, http, unsupported type.
  const bad = (overrides: Record<string, string>) => inspectMpesaConfig({ ...TEST_ENV, ...overrides }).status;
  assert.equal(bad({ MPESA_CONSUMER_KEY: "daraja_sandbox_consumer_key_placeholder" }).configured, false);
  assert.equal(bad({ MPESA_CALLBACK_URL: "https://example.com/api/v1/payments/mpesa/callback" }).configured, false);
  assert.equal(bad({ MPESA_CALLBACK_URL: "https://192.168.100.150/api/v1/payments/mpesa/callback" }).configured, false);
  assert.equal(bad({ MPESA_CALLBACK_URL: "http://dsh.sandbox-tunnel.dev/api/v1/payments/mpesa/callback" }).configured, false);
  assert.equal(bad({ MPESA_CALLBACK_URL: "https://dsh.sandbox-tunnel.dev/api/payments/mpesa/callback" }).configured, false);
  assert.equal(bad({ MPESA_TRANSACTION_TYPE: "CustomerBuyGoodsOnline" }).configured, false);
  assert.equal(bad({ MPESA_REQUEST_TIMEOUT_MS: "50" }).configured, false);
  const problems = JSON.stringify(bad({ MPESA_CONSUMER_KEY: "daraja_sandbox_consumer_key_placeholder" }));
  assert.equal(problems.includes(FAKE.consumerSecret) || problems.includes(FAKE.passkey), false);
});

test("2. Kenyan phone numbers: normalized for Daraja, masked for display, compared safely", () => {
  for (const raw of ["0708374149", "0708 374 149", "708374149", "254708374149", "+254708374149", "+254-708-374-149"]) {
    assert.deepEqual(normalizeKenyanMsisdn(raw), { e164: "+254708374149", msisdn: "254708374149" }, raw);
  }
  assert.deepEqual(normalizeKenyanMsisdn("0110123456"), { e164: "+254110123456", msisdn: "254110123456" });
  for (const raw of ["", "12345", "0808374149", "+255708374149", "07083741499", "abc0708374149", null, 7]) {
    assert.equal(normalizeKenyanMsisdn(raw as string), null, String(raw));
  }
  assert.equal(maskMsisdn("+254708374149"), "+2547••••149");
  assert.equal(comparePhone(254708374149, "+254708374149"), "match");
  assert.equal(comparePhone("254711111111", "+254708374149"), "mismatch");
  assert.equal(comparePhone("2547*****149", "+254708374149"), "unknown");
  assert.equal(comparePhone("2547*****150", "+254708374149"), "mismatch");
  assert.equal(comparePhone(undefined, "+254708374149"), "unknown");
});

/* ══ 3–5. Daraja client ═════════════════════════════════════════════════════════════════════ */

test("3. OAuth: token cached, refreshed on expiry, one refresh for concurrent callers, failures normalized", async () => {
  const clock = makeClock();
  const fake = fakeDaraja();
  const client = new DarajaClient(testConfig(), { fetchImpl: fake.fetchImpl, now: clock.now });

  const t1 = await client.getAccessToken();
  const t2 = await client.getAccessToken();
  assert.equal(t1, t2);
  assert.equal(fake.calls.token, 1, "cached token reused");
  assert.equal(fake.authHeaders[0], `Basic ${Buffer.from(`${FAKE.consumerKey}:${FAKE.consumerSecret}`).toString("base64")}`);

  clock.advanceMs(3599_000);
  const t3 = await client.getAccessToken();
  assert.notEqual(t3, t1, "expired token refreshed");
  assert.equal(fake.calls.token, 2);

  // Concurrent callers share one refresh.
  const slow = fakeDaraja({ token: [async () => { await new Promise((r) => setTimeout(r, 50)); return json(200, { access_token: "shared-token-abcdefghij", expires_in: 3599 }); }] });
  const c2 = new DarajaClient(testConfig(), { fetchImpl: slow.fetchImpl });
  const tokens = await Promise.all(Array.from({ length: 6 }, () => c2.getAccessToken()));
  assert.equal(new Set(tokens).size, 1);
  assert.equal(slow.calls.token, 1, "one token request for six concurrent callers");

  await assertMpesaError(new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ token: [() => json(400, { errorCode: "400.008.01", errorMessage: "Invalid Authentication passed" })] }).fetchImpl }).getAccessToken(), "MPESA_AUTH_FAILED", false);
  await assertMpesaError(new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ token: [() => json(503, {})] }).fetchImpl }).getAccessToken(), "MPESA_UNAVAILABLE");
  await assertMpesaError(new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ token: [() => json(200, { nope: true })] }).fetchImpl }).getAccessToken(), "MPESA_INVALID_RESPONSE");
  await assertMpesaError(new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ token: [(init) => NEVER_ANSWERS(init)] }).fetchImpl }).getAccessToken(), "MPESA_TIMEOUT", true);
  // A failed refresh is not cached: the next call tries again.
  const flaky = fakeDaraja({ token: [() => json(503, {}), () => json(200, { access_token: "recovered-token-abcdef", expires_in: "3599" })] });
  const c3 = new DarajaClient(testConfig(), { fetchImpl: flaky.fetchImpl });
  await assert.rejects(c3.getAccessToken());
  assert.equal(await c3.getAccessToken(), "recovered-token-abcdef");
});

test("4. STK Push: correct request, acknowledgement parsed, rejections vs ambiguous failures", async () => {
  const clock = makeClock(new Date("2026-12-23T07:05:09.000Z"));
  const fake = fakeDaraja();
  const client = new DarajaClient(testConfig(), { fetchImpl: fake.fetchImpl, now: clock.now });
  const ack = await client.stkPush({ amount: 30, msisdn: "254708374149", accountReference: "DSHABCDEFGHJK", transactionDesc: "DSH Wi-Fi purchase" });
  assert.match(ack.checkoutRequestId, /^ws_CO_/);
  assert.equal(ack.responseCode, "0");
  const body = fake.pushBodies[0];
  assert.equal(body.Timestamp, "20261223100509", "EAT timestamp");
  assert.equal(darajaTimestamp(clock.now()), "20261223100509");
  assert.equal(body.Password, stkPassword("174379", FAKE.passkey, "20261223100509"));
  assert.equal(body.Password, Buffer.from(`174379${FAKE.passkey}20261223100509`).toString("base64"));
  assert.equal(body.BusinessShortCode, "174379");
  assert.equal(body.PartyB, "174379");
  assert.equal(body.TransactionType, "CustomerPayBillOnline");
  assert.equal(body.Amount, 30);
  assert.equal(body.PartyA, "254708374149");
  assert.equal(body.PhoneNumber, "254708374149");
  assert.equal(body.CallBackURL, TEST_ENV.MPESA_CALLBACK_URL);
  assert.equal(String(body.AccountReference).length <= 12, true);
  assert.equal(String(body.TransactionDesc).length <= 13, true);
  assert.match(fake.authHeaders[1], /^Bearer tok-1-/);

  await assertMpesaError(client.stkPush({ amount: 30.5, msisdn: "254708374149", accountReference: "X", transactionDesc: "X" }), "MPESA_REJECTED", false);

  const reject = (h: Handler) => new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ push: [h] }).fetchImpl });
  await assertMpesaError(reject(() => json(400, { requestId: "r", errorCode: "400.002.02", errorMessage: "Bad Request - Invalid PhoneNumber" })).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_REJECTED", false);
  await assertMpesaError(reject(() => json(200, { MerchantRequestID: "m", CheckoutRequestID: "c", ResponseCode: "1", ResponseDescription: "no" })).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_REJECTED", false);
  await assertMpesaError(reject(() => json(429, { errorCode: "429.001.01" })).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_RATE_LIMITED", false);
  // Ambiguous: the prompt may have been sent.
  await assertMpesaError(reject((init) => NEVER_ANSWERS(init)).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_TIMEOUT", true);
  await assertMpesaError(reject(() => new Response("<html>bad gateway</html>", { status: 502 })).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_UNAVAILABLE", true);
  await assertMpesaError(reject(() => json(200, { ResponseCode: "0" })).stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" }), "MPESA_INVALID_RESPONSE", true);

  // An expired token (401) is refreshed once and the request repeated (it was never processed).
  const expired = fakeDaraja({ push: [() => json(401, { errorCode: "404.001.03", errorMessage: "Invalid Access Token" }), () => json(200, { MerchantRequestID: "m2", CheckoutRequestID: "ws_CO_retry", ResponseCode: "0" })] });
  const c2 = new DarajaClient(testConfig(), { fetchImpl: expired.fetchImpl });
  assert.equal((await c2.stkPush({ amount: 30, msisdn: "254708374149", accountReference: "A", transactionDesc: "B" })).checkoutRequestId, "ws_CO_retry");
  assert.equal(expired.calls.token, 2);
  assert.equal(expired.calls.push, 2);
});

test("5. STK Query: success, pending, failed, cancelled, unknown, timeout and unavailable", async () => {
  const q = (h: Handler) => new DarajaClient(testConfig(), { fetchImpl: fakeDaraja({ query: [h] }).fetchImpl }).stkQuery("ws_CO_1");
  assert.equal((await q(querySays("0"))).kind, "SUCCESS");
  assert.equal((await q(() => json(500, { requestId: "r", errorCode: "500.001.1001", errorMessage: "The transaction is being processed" }))).kind, "PENDING");
  assert.equal((await q(querySays("4999"))).kind, "PENDING");
  const failed = await q(querySays("1", "The balance is insufficient for the transaction"));
  assert.equal(failed.kind, "FAILED");
  assert.equal((await q(querySays("1037", "DS timeout user cannot be reached"))).kind, "FAILED");
  assert.equal((await q(querySays("1032", "Request cancelled by user"))).kind, "CANCELLED");
  assert.equal((await q(querySays("weird"))).kind, "UNKNOWN");
  assert.equal((await q(() => json(200, { ResponseCode: "1", ResponseDescription: "?" }))).kind, "UNKNOWN");
  assert.equal((await q(() => json(200, { garbage: true }))).kind, "UNKNOWN");
  await assertMpesaError(q((init) => NEVER_ANSWERS(init)), "MPESA_TIMEOUT", true);
  await assertMpesaError(q(() => new Response("down", { status: 503 })), "MPESA_UNAVAILABLE");
  await assertMpesaError(q(() => json(429, { errorCode: "429" })), "MPESA_RATE_LIMITED");
});

/* ══ 6. Purchase initiation ═════════════════════════════════════════════════════════════════ */

test("6. STK Push initiation: DB price, validation, idempotency, rejections and lost answers", async () => {
  await inRolledBackTx(async (tx) => {
    const customer = await createUser(tx, "CUSTOMER", "Buyer");
    const pkg = await standardPackage(tx);
    const fake = fakeDaraja();
    const d = deps(tx, fake);

    // Success: records created, amount from the database even if the client sends one.
    const result = await purchase(tx, customer, d, { amount: 1, price: "1.00" });
    assert.equal(result.created, true);
    assert.equal(fake.pushBodies[0].Amount, Number(pkg.price), "amount comes from wifi_packages.price");
    const pay = await paymentOf(tx, result.status.paymentId);
    assert.equal(pay.status, "PENDING", "an accepted prompt is not a payment");
    assert.equal(pay.amount, pkg.price);
    const att = await attemptOf(tx, pay.id);
    assert.equal(att.requestState, "ACCEPTED");
    assert.match(att.checkoutRequestId ?? "", /^ws_CO_/);
    assert.equal(att.phoneNumber, "+254708374149");
    assert.ok(att.nextCheckAt && att.nextCheckAt.getTime() > Date.now(), "first query scheduled later");
    const sess = await sessionOfPayment(tx, pay.id);
    assert.equal(sess.status, "PENDING_PAYMENT");
    assert.equal(sess.customerId, customer.id);
    assert.equal(sess.clientMac, null, "no device MAC is invented");
    assert.equal(result.status.payment.stage, "AWAITING_CUSTOMER");
    assert.equal(result.status.access.stage, "NOT_STARTED");

    // Same clientRequestId: same purchase, no second prompt.
    const again = await initiateWifiPurchase({ packageId: pkg.id, phoneNumber: "0708374149", clientRequestId: pay.clientRequestId }, { user: safeUser(customer), ipAddress: null }, d);
    assert.equal(again.created, false);
    assert.equal(again.status.paymentId, pay.id);
    assert.equal(fake.calls.push, 1);

    // A new checkout while a prompt is open is refused.
    await assertFlowError(purchase(tx, customer, d), 409, "PURCHASE_IN_PROGRESS");
    assert.equal(fake.calls.push, 1);

    // Another customer can't reuse someone else's clientRequestId.
    const other = await createUser(tx, "CUSTOMER", "Other");
    await assertFlowError(initiateWifiPurchase({ packageId: pkg.id, phoneNumber: "0708374149", clientRequestId: pay.clientRequestId }, { user: safeUser(other), ipAddress: null }, d), 409, "IDEMPOTENCY_CONFLICT");

    // Validation: nothing is written.
    const before = (await tx.select().from(payments)).length;
    const fresh = await createUser(tx, "CUSTOMER", "Fresh");
    await assertFlowError(purchase(tx, fresh, d, { phoneNumber: "12345" }), 400, "INVALID_PHONE");
    await assertFlowError(purchase(tx, fresh, d, { packageId: crypto.randomUUID() }), 404, "PACKAGE_NOT_FOUND");
    await assertFlowError(purchase(tx, fresh, d, { packageId: "not-a-uuid" }), 400, "VALIDATION_ERROR");
    const [inactive] = await tx.insert(wifiPackages).values({ name: "Old", slug: `old-${crypto.randomUUID().slice(0, 8)}`, price: "20.00", durationMinutes: 30, isActive: false, gatewayProfileName: "dsh-old" }).returning();
    await assertFlowError(purchase(tx, fresh, d, { packageId: inactive.id }), 404, "PACKAGE_NOT_FOUND");
    const [fractional] = await tx.insert(wifiPackages).values({ name: "Odd", slug: `odd-${crypto.randomUUID().slice(0, 8)}`, price: "25.50", durationMinutes: 30, isActive: true, gatewayProfileName: "dsh-odd" }).returning();
    await assertFlowError(purchase(tx, fresh, d, { packageId: fractional.id }), 409, "PACKAGE_PRICE_UNSUPPORTED");
    const [noProfile] = await tx.insert(wifiPackages).values({ name: "NoProfile", slug: `np-${crypto.randomUUID().slice(0, 8)}`, price: "20.00", durationMinutes: 30, isActive: true }).returning();
    await assertFlowError(purchase(tx, fresh, d, { packageId: noProfile.id }), 409, "PACKAGE_UNAVAILABLE");

    // Missing configuration / bad credentials: refused before anything is written or sent.
    const noAuth = fakeDaraja({ token: [() => json(400, { errorCode: "400.008.01" })] });
    await assertFlowError(purchase(tx, fresh, deps(tx, noAuth)), 503, "PAYMENTS_UNAVAILABLE");
    assert.equal(noAuth.calls.push, 0);
    const unconfigured: PaymentFlowDeps = { executor: tx, client: { environment: "sandbox", getAccessToken: () => Promise.reject(new MpesaError("MPESA_NOT_CONFIGURED", "Missing: MPESA_PASSKEY.")), stkPush: () => Promise.reject(new Error("must not be called")), stkQuery: () => Promise.reject(new Error("must not be called")) } };
    await assertFlowError(purchase(tx, fresh, unconfigured), 503, "PAYMENTS_UNAVAILABLE");
    assert.equal((await tx.select().from(payments)).length, before, "no records for refused requests");

    // Safaricom definitively rejects: payment and session FAILED, nothing pending.
    const rejecting = fakeDaraja({ push: [() => json(400, { requestId: "r", errorCode: "400.002.02", errorMessage: "Invalid PhoneNumber" })] });
    await assert.rejects(purchase(tx, fresh, deps(tx, rejecting)), (err: unknown) => {
      assert.ok(err instanceof PaymentFlowError);
      assert.equal(err.code, "PAYMENT_REQUEST_REJECTED");
      const pid = err.details.paymentId as string;
      return Boolean(pid);
    });
    const [rejected] = await tx.select().from(payments).innerJoin(wifiSessions, eq(wifiSessions.id, payments.wifiSessionId)).where(eq(wifiSessions.customerId, fresh.id));
    assert.equal(rejected.payments.status, "FAILED");
    assert.equal(rejected.wifi_sessions.status, "FAILED");
    const rejAttempt = await attemptOf(tx, rejected.payments.id);
    assert.equal(rejAttempt.requestState, "REJECTED");
    assert.equal(rejAttempt.resultCode, "400.002.02");
    assert.equal(rejAttempt.nextCheckAt, null);
  });
});

test("6b. Timeout after submission: payment stays PENDING, no second prompt, then held for review (never FAILED)", async () => {
  await inRolledBackTx(async (tx) => {
    const clock = makeClock(new Date());
    const customer = await createUser(tx, "CUSTOMER", "Timeout");
    const fake = fakeDaraja({ push: [(init) => NEVER_ANSWERS(init)] });
    const d = deps(tx, fake, { now: clock.now });

    const result = await purchase(tx, customer, d);
    assert.equal(result.created, true);
    const att = await attemptOf(tx, result.status.paymentId);
    assert.equal(att.requestState, "SUBMIT_UNCERTAIN");
    assert.equal(att.lastErrorCode, "MPESA_TIMEOUT");
    assert.equal((await paymentOf(tx, result.status.paymentId)).status, "PENDING");
    assert.equal(result.status.payment.stage, "SENDING");

    // Within the window the customer can't trigger another prompt.
    await assertFlowError(purchase(tx, customer, d), 409, "PURCHASE_IN_PROGRESS");
    assert.equal(fake.calls.push, 1, "the lost request is never repeated automatically");

    // The reconciler can't query without a CheckoutRequestID; after the window it flags for review.
    assert.equal((await runReconciliationCycle(d)).length, 0, "not due yet");
    clock.advanceMs(5 * 60_000 + 1000);
    const [res] = await runReconciliationCycle(d);
    assert.equal(res.outcome, "NEEDS_REVIEW");
    const after = await attemptOf(tx, result.status.paymentId);
    assert.equal(after.needsReview, true);
    assert.equal(after.status, "PENDING", "a timeout is not a failure");
    assert.equal(after.nextCheckAt, null);
    assert.equal((await paymentOf(tx, result.status.paymentId)).status, "PENDING");
    assert.equal(fake.calls.query, 0);
  });
});

/* ══ 7–8. Callbacks ═════════════════════════════════════════════════════════════════════════ */

test("7. Callbacks: stored once, never confirm a payment by themselves, unknown and invalid ones ignored", async () => {
  await inRolledBackTx(async (tx) => {
    const customer = await createUser(tx, "CUSTOMER", "Callback");
    const fake = fakeDaraja();
    const d = deps(tx, fake);
    const p = await purchase(tx, customer, d);
    const att = await attemptOf(tx, p.status.paymentId);
    const body = callbackBody(att.checkoutRequestId!, att.merchantRequestId!, 0, { amount: 30 });

    const first = await recordStkCallback(body, { ipAddress: "196.201.214.200" }, d);
    assert.equal(first.kind, "RECORDED");
    assert.equal(first.kind === "RECORDED" && first.verifyNow, true);
    assert.equal((await paymentOf(tx, p.status.paymentId)).status, "PENDING", "a success callback alone does not confirm the payment");
    const scheduled = await attemptOf(tx, p.status.paymentId);
    assert.ok(scheduled.nextCheckAt && scheduled.nextCheckAt.getTime() <= Date.now(), "verification scheduled immediately");

    const dup = await recordStkCallback(body, { ipAddress: null }, d);
    assert.equal(dup.kind, "DUPLICATE");
    assert.equal((await tx.select().from(paymentCallbackEvents).where(eq(paymentCallbackEvents.paymentAttemptId, att.id))).length, 1);

    assert.equal((await recordStkCallback({ Body: { nope: 1 } }, { ipAddress: null }, d)).kind, "INVALID");
    assert.equal((await recordStkCallback("not json", { ipAddress: null }, d)).kind, "INVALID");
    assert.equal((await recordStkCallback(callbackBody("ws_CO_unknown", "mr-unknown", 0, { amount: 30 }), { ipAddress: null }, d)).kind, "UNKNOWN_REQUEST");
    const [unmatchedAudit] = await tx.select().from(auditLogs).where(eq(auditLogs.action, "payments.mpesa.callback.unmatched"));
    assert.ok(unmatchedAudit);
    assert.equal(JSON.stringify(unmatchedAudit.metadata).includes("254708374149"), false, "phone numbers are masked in audit logs");

    // Database failure while storing: the error propagates (route answers 500 so Safaricom may retry).
    const broken = { transaction: () => Promise.reject(new Error("database unavailable")) } as unknown as DbExecutor;
    await assert.rejects(recordStkCallback(body, { ipAddress: null }, { ...d, executor: broken }), /database unavailable/);
  });
});

test("8. Spoofed or conflicting callbacks never confirm a payment or provision access", async () => {
  await inRolledBackTx(async (tx) => {
    const activations: string[] = [];
    const spyActivate: typeof activatePaidWifiSession = async (input, gdeps) => { activations.push(input.wifiSessionId); return activatePaidWifiSession(input, gdeps); };

    // Spoofed success: callback says paid, Safaricom's query says the payment failed.
    const c1 = await createUser(tx, "CUSTOMER", "Spoof");
    const fake1 = fakeDaraja({ query: [querySays("1", "The balance is insufficient")] });
    const d1 = deps(tx, fake1, { activate: spyActivate });
    const p1 = await purchase(tx, c1, d1);
    const a1 = await attemptOf(tx, p1.status.paymentId);
    await recordStkCallback(callbackBody(a1.checkoutRequestId!, a1.merchantRequestId!, 0, { amount: 30 }), { ipAddress: null }, d1);
    const r1 = await reconcileAttempt(a1.id, d1);
    assert.equal(r1.outcome, "FAILED");
    assert.equal((await paymentOf(tx, p1.status.paymentId)).status, "FAILED");
    assert.equal((await sessionOfPayment(tx, p1.status.paymentId)).status, "FAILED");

    // Spoofed success while Safaricom still says "processing": stays PENDING.
    const c2 = await createUser(tx, "CUSTOMER", "Spoof2");
    const fake2 = fakeDaraja();
    const d2 = deps(tx, fake2, { activate: spyActivate });
    const p2 = await purchase(tx, c2, d2);
    const a2 = await attemptOf(tx, p2.status.paymentId);
    await recordStkCallback(callbackBody(a2.checkoutRequestId!, a2.merchantRequestId!, 0, { amount: 30 }), { ipAddress: null }, d2);
    assert.equal((await reconcileAttempt(a2.id, d2)).outcome, "RESCHEDULED");
    assert.equal((await paymentOf(tx, p2.status.paymentId)).status, "PENDING");

    // Mismatching amount: held for review even though Safaricom would confirm.
    const c3 = await createUser(tx, "CUSTOMER", "Amount");
    const fake3 = fakeDaraja({ query: [querySays("0")] });
    const d3 = deps(tx, fake3, { activate: spyActivate });
    const p3 = await purchase(tx, c3, d3);
    const a3 = await attemptOf(tx, p3.status.paymentId);
    const r3cb = await recordStkCallback(callbackBody(a3.checkoutRequestId!, a3.merchantRequestId!, 0, { amount: 1 }), { ipAddress: null }, d3);
    assert.equal(r3cb.kind === "RECORDED" && r3cb.conflict, true);
    assert.equal((await reconcileAttempt(a3.id, d3)).outcome, "SKIPPED");
    assert.equal((await attemptOf(tx, p3.status.paymentId)).needsReview, true);
    assert.equal((await paymentOf(tx, p3.status.paymentId)).status, "PENDING");

    // Mismatching phone: same.
    const c4 = await createUser(tx, "CUSTOMER", "Phone");
    const fake4 = fakeDaraja({ query: [querySays("0")] });
    const d4 = deps(tx, fake4, { activate: spyActivate });
    const p4 = await purchase(tx, c4, d4);
    const a4 = await attemptOf(tx, p4.status.paymentId);
    await recordStkCallback(callbackBody(a4.checkoutRequestId!, a4.merchantRequestId!, 0, { amount: 30, phone: 254711000111 }), { ipAddress: null }, d4);
    assert.equal((await reconcileAttempt(a4.id, d4)).outcome, "SKIPPED");
    assert.equal((await attemptOf(tx, p4.status.paymentId)).needsReview, true);
    assert.equal((await paymentOf(tx, p4.status.paymentId)).status, "PENDING");
    assert.equal(fake3.calls.query + fake4.calls.query, 0, "conflicting payments are not auto-processed");

    // A callback that arrives after the payment already failed changes nothing.
    const late = await recordStkCallback(callbackBody(a1.checkoutRequestId!, a1.merchantRequestId!, 0, { amount: 30, receipt: "TLMLATE001" }), { ipAddress: null }, d1);
    assert.equal(late.kind, "DUPLICATE", "same CheckoutRequestID + ResultCode was already stored");
    const late2 = await recordStkCallback(callbackBody(a1.checkoutRequestId!, a1.merchantRequestId!, 1037), { ipAddress: null }, d1);
    assert.equal(late2.kind === "RECORDED" && late2.verifyNow, false);
    assert.equal((await paymentOf(tx, p1.status.paymentId)).status, "FAILED");

    assert.deepEqual(activations, [], "no access was provisioned for any unverified payment");
  });
});

/* ══ 9. Verification / reconciliation ═══════════════════════════════════════════════════════ */

test("9. Reconciliation: query result decides; pending and errors back off; old attempts go to review", async () => {
  await inRolledBackTx(async (tx) => {
    // Verified success without a device MAC: payment SUCCESS, session waits for the device, not ACTIVE.
    const c1 = await createUser(tx, "CUSTOMER", "Verified");
    const receipts: string[] = [];
    const fake1 = fakeDaraja({ query: [querySays("0", "The service request is processed successfully.")] });
    const d1 = deps(tx, fake1, { onPaymentSucceeded: async (id) => { receipts.push(id); } });
    const p1 = await purchase(tx, c1, d1);
    const a1 = await attemptOf(tx, p1.status.paymentId);
    await recordStkCallback(callbackBody(a1.checkoutRequestId!, a1.merchantRequestId!, 0, { amount: 30, receipt: "TLM7RT61SV" }), { ipAddress: null }, d1);
    const r1 = await reconcileAttempt(a1.id, d1);
    assert.equal(r1.outcome, "SUCCESS");
    assert.deepEqual(r1.outcome === "SUCCESS" && r1.handoff, { outcome: "AWAITING_DEVICE" });
    const pay1 = await paymentOf(tx, p1.status.paymentId);
    assert.equal(pay1.status, "SUCCESS");
    assert.ok(pay1.paidAt);
    const att1 = await attemptOf(tx, pay1.id);
    assert.equal(att1.status, "SUCCESS");
    assert.equal(att1.mpesaReceiptNumber, "TLM7RT61SV");
    assert.equal(fake1.queryBodies[0].CheckoutRequestID, a1.checkoutRequestId);
    const s1 = await sessionOfPayment(tx, pay1.id);
    assert.equal(s1.status, "PENDING_AUTHORIZATION", "paid, waiting for network authorization");
    assert.equal((await tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, s1.id))).length, 0, "no gateway call without a device");
    assert.deepEqual(receipts, [pay1.id], "receipt hook runs once after verification");
    const [verifiedAudit] = await tx.select().from(auditLogs).where(eq(auditLogs.action, "payments.mpesa.payment.verified"));
    assert.equal((verifiedAudit.metadata as Record<string, unknown>).verifiedBy, "stk_query");

    // Cancelled on the phone.
    const c2 = await createUser(tx, "CUSTOMER", "Cancel");
    const d2 = deps(tx, fakeDaraja({ query: [querySays("1032", "Request cancelled by user")] }));
    const p2 = await purchase(tx, c2, d2);
    const a2 = await attemptOf(tx, p2.status.paymentId);
    await makeDue(tx, a2.id, new Date(Date.now() - 1000));
    assert.equal((await reconcileAttempt(a2.id, d2)).outcome, "CANCELLED");
    assert.equal((await paymentOf(tx, p2.status.paymentId)).status, "CANCELLED");
    assert.equal((await sessionOfPayment(tx, p2.status.paymentId)).status, "FAILED");

    // Pending, unknown, timeout and unavailable all reschedule with growing delays; nothing is decided.
    const clock = makeClock(new Date());
    const c3 = await createUser(tx, "CUSTOMER", "Pending");
    const fake3 = fakeDaraja({
      query: [
        () => json(500, { errorCode: "500.001.1001", errorMessage: "The transaction is being processed" }),
        querySays("weird"),
        (init) => NEVER_ANSWERS(init),
        () => new Response("down", { status: 503 }),
      ],
    });
    const d3 = deps(tx, fake3, { now: clock.now });
    const p3 = await purchase(tx, c3, d3);
    const a3 = await attemptOf(tx, p3.status.paymentId);
    const seen: Array<string | null> = [];
    let lastDelay = 0;
    for (let i = 0; i < 4; i++) {
      clock.advanceMs(11 * 60_000);
      const r = await reconcileAttempt(a3.id, d3);
      assert.equal(r.outcome, "RESCHEDULED", `check ${i + 1}`);
      const cur = await attemptOf(tx, p3.status.paymentId);
      seen.push(cur.lastErrorCode);
      const delay = cur.nextCheckAt!.getTime() - clock.now().getTime();
      assert.ok(delay >= lastDelay, "backoff does not shrink");
      lastDelay = delay;
      assert.equal(cur.checkCount, i + 1);
    }
    assert.deepEqual(seen, [null, "QUERY_UNREADABLE", "MPESA_TIMEOUT", "MPESA_UNAVAILABLE"]);
    assert.equal((await paymentOf(tx, p3.status.paymentId)).status, "PENDING");

    // After 24 hours without a final answer: held for review, still not FAILED.
    clock.advanceMs(25 * 60 * 60_000);
    assert.equal((await reconcileAttempt(a3.id, d3)).outcome, "NEEDS_REVIEW");
    const reviewed = await attemptOf(tx, p3.status.paymentId);
    assert.equal(reviewed.status, "PENDING");
    assert.equal(reviewed.needsReview, true);
    assert.equal((await paymentOf(tx, p3.status.paymentId)).status, "PENDING");

    // A lease stops a second worker from processing the same attempt at the same time.
    const c4 = await createUser(tx, "CUSTOMER", "Lease");
    const fake4 = fakeDaraja({ query: [querySays("0")] });
    const d4 = deps(tx, fake4);
    const p4 = await purchase(tx, c4, d4);
    const a4 = await attemptOf(tx, p4.status.paymentId);
    await makeDue(tx, a4.id, new Date(Date.now() - 1000));
    const [x, y] = await Promise.all([reconcileAttempt(a4.id, d4), reconcileAttempt(a4.id, d4)]);
    assert.deepEqual([x.outcome, y.outcome].sort(), ["SKIPPED", "SUCCESS"]);
    assert.equal(fake4.calls.query, 1, "Safaricom queried once");
  });
});

/* ══ 10. Gateway handoff ════════════════════════════════════════════════════════════════════ */

test("10. Verified payment provisions access exactly once; gateway failure never activates or undoes payment", async () => {
  await inRolledBackTx(async (tx) => {
    const gw = new SimulatedGatewayProvider();
    const activations: string[] = [];
    const spyActivate: typeof activatePaidWifiSession = async (input, gdeps) => { activations.push(input.wifiSessionId); return activatePaidWifiSession(input, gdeps); };

    // A session whose device was identified (as the future captive portal will do) gets activated.
    const c1 = await createUser(tx, "CUSTOMER", "Device");
    const fake1 = fakeDaraja({ query: [querySays("0")] });
    const d1 = deps(tx, fake1, { gatewayProvider: gw, activate: spyActivate });
    const p1 = await purchase(tx, c1, d1);
    const s1 = await sessionOfPayment(tx, p1.status.paymentId);
    await tx.update(wifiSessions).set({ clientMac: "AA:BB:CC:00:11:22", clientIp: "10.20.0.31", ...VERIFIED_DEVICE }).where(eq(wifiSessions.id, s1.id));
    const a1 = await attemptOf(tx, p1.status.paymentId);
    const cb = callbackBody(a1.checkoutRequestId!, a1.merchantRequestId!, 0, { amount: 30 });
    await recordStkCallback(cb, { ipAddress: null }, d1);
    const r1 = await reconcileAttempt(a1.id, d1);
    assert.equal(r1.outcome, "SUCCESS");
    assert.deepEqual(r1.outcome === "SUCCESS" && r1.handoff, { outcome: "ACTIVATED", simulated: true });
    const active = await sessionOfPayment(tx, p1.status.paymentId);
    assert.equal(active.status, "ACTIVE");
    assert.match(active.gatewayReference ?? "", /^sim-/);

    // Duplicate callbacks, repeated reconciliation and the sweep never provision twice.
    assert.equal((await recordStkCallback(cb, { ipAddress: null }, d1)).kind, "DUPLICATE");
    assert.equal((await reconcileAttempt(a1.id, d1)).outcome, "SKIPPED");
    await runActivationSweep({ ...d1, retryBackoffMs: [0] });
    assert.deepEqual(activations, [s1.id], "provisioning service called exactly once");
    const provisions = await tx.select().from(wifiGatewayAttempts).where(eq(wifiGatewayAttempts.wifiSessionId, s1.id));
    assert.equal(provisions.length, 1);
    assert.equal(provisions[0].simulated, true);

    // Customer-facing status separates payment from access and says the access is simulated.
    const status = (await initiateWifiPurchase({ packageId: (await standardPackage(tx)).id, phoneNumber: "0708374149", clientRequestId: (await paymentOf(tx, p1.status.paymentId)).clientRequestId }, { user: safeUser(c1), ipAddress: null }, d1)).status;
    assert.equal(status.payment.stage, "CONFIRMED");
    assert.equal(status.access.stage, "ACTIVE");
    assert.equal(status.access.simulated, true);
    assert.equal(status.access.realInternet, false);
    assert.match(status.access.message, /simulated/i);

    // Gateway unavailable: payment stays SUCCESS, session is NOT active, retried later by the sweep.
    const gwDown = new SimulatedGatewayProvider();
    gwDown.setAvailable(false);
    const c2 = await createUser(tx, "CUSTOMER", "GwDown");
    const d2 = deps(tx, fakeDaraja({ query: [querySays("0")] }), { gatewayProvider: gwDown });
    const p2 = await purchase(tx, c2, d2);
    const s2 = await sessionOfPayment(tx, p2.status.paymentId);
    await tx.update(wifiSessions).set({ clientMac: "AA:BB:CC:00:11:33", ...VERIFIED_DEVICE }).where(eq(wifiSessions.id, s2.id));
    const a2 = await attemptOf(tx, p2.status.paymentId);
    await makeDue(tx, a2.id, new Date(Date.now() - 1000));
    const r2 = await reconcileAttempt(a2.id, d2);
    assert.equal(r2.outcome, "SUCCESS");
    assert.equal(r2.outcome === "SUCCESS" && r2.handoff?.outcome, "ACTIVATION_FAILED");
    assert.equal((await paymentOf(tx, p2.status.paymentId)).status, "SUCCESS", "gateway failure never undoes a verified payment");
    assert.equal((await sessionOfPayment(tx, p2.status.paymentId)).status, "PENDING_AUTHORIZATION", "never ACTIVE without gateway confirmation");
    gwDown.setAvailable(true);
    const swept = await runActivationSweep({ ...d2, retryBackoffMs: [0] });
    assert.equal(swept.find((s) => s.paymentId === p2.status.paymentId)?.handoff.outcome, "ACTIVATED");
    assert.equal((await sessionOfPayment(tx, p2.status.paymentId)).status, "ACTIVE");

    // Failed payment never provisions.
    const c3 = await createUser(tx, "CUSTOMER", "NoPay");
    const d3 = deps(tx, fakeDaraja({ query: [querySays("2001", "The initiator information is invalid.")] }), { gatewayProvider: gw, activate: spyActivate });
    const p3 = await purchase(tx, c3, d3);
    const s3 = await sessionOfPayment(tx, p3.status.paymentId);
    await tx.update(wifiSessions).set({ clientMac: "AA:BB:CC:00:11:44", ...VERIFIED_DEVICE }).where(eq(wifiSessions.id, s3.id));
    const a3 = await attemptOf(tx, p3.status.paymentId);
    await makeDue(tx, a3.id, new Date(Date.now() - 1000));
    assert.equal((await reconcileAttempt(a3.id, d3)).outcome, "FAILED");
    await runActivationSweep({ ...d3, retryBackoffMs: [0] });
    assert.equal(activations.includes(s3.id), false);
    assert.equal((await sessionOfPayment(tx, p3.status.paymentId)).status, "FAILED");
  });
});

/* ══ 11. HTTP routes ════════════════════════════════════════════════════════════════════════ */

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
const cookieFor = async (tx: DbExecutor, userId: string) => `${SESSION_COOKIE_NAME}=${(await createSession({ userId }, tx)).rawToken}`;
async function csrfFor(baseUrl: string, cookie: string) {
  const res = await fetch(`${baseUrl}/api/v1/auth/csrf`, { headers: { Cookie: cookie } });
  return ((await res.json()) as { data: { csrfToken: string } }).data.csrfToken;
}

test("11. HTTP: callback bypasses CSRF on its exact path only; purchases are authenticated, owned and secret-free", async () => {
  await inRolledBackTx(async (tx) => {
    const fake = fakeDaraja();
    const client = new DarajaClient(testConfig(), { fetchImpl: fake.fetchImpl });
    const customer = await createUser(tx, "CUSTOMER", "Http");
    const other = await createUser(tx, "CUSTOMER", "HttpOther");
    const admin = await createUser(tx, "ADMIN", "HttpAdmin");
    const pkg = await standardPackage(tx);
    const configStatus = inspectMpesaConfig({ MPESA_ENVIRONMENT: "sandbox" }).status;

    await withServer(tx, { client, onPaymentSucceeded: async () => undefined, configStatus }, async (baseUrl) => {
      const cb = `${baseUrl}${MPESA_CALLBACK_PATH}`;
      // Unknown request: acknowledged with Safaricom's expected shape, no CSRF token needed.
      const unknown = await fetch(cb, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(callbackBody("ws_CO_nope", "mr", 0, { amount: 30 })) });
      assert.equal(unknown.status, 200);
      assert.deepEqual(await unknown.json(), { ResultCode: 0, ResultDesc: "Accepted" });
      assert.equal((await fetch(cb, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hello: 1 }) })).status, 400);
      assert.equal((await fetch(cb, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" })).status, 400);
      assert.equal((await fetch(cb, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" })).status, 415);
      assert.equal((await fetch(cb, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(40_000) }) })).status, 413);
      assert.equal((await fetch(cb)).status, 404, "GET is not handled");
      // A neighbouring path is still CSRF-protected.
      assert.equal((await fetch(`${baseUrl}/api/v1/payments/mpesa/callback-other`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 403);

      // Purchases: authentication and CSRF required.
      const purchaseBody = JSON.stringify({ packageId: pkg.id, phoneNumber: "0708374149", clientRequestId: crypto.randomUUID(), amount: 1 });
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: env.frontendUrl }, body: purchaseBody })).status, 403, "no CSRF token");
      const cookie = await cookieFor(tx, customer.id);
      const noToken = await fetch(`${baseUrl}/api/v1/wifi/purchases`, { method: "POST", headers: { "Content-Type": "application/json", Origin: env.frontendUrl, Cookie: cookie }, body: purchaseBody });
      assert.equal(noToken.status, 403);
      const headers = { "Content-Type": "application/json", Origin: env.frontendUrl, Cookie: cookie, "X-CSRF-Token": await csrfFor(baseUrl, cookie) };
      const created = await fetch(`${baseUrl}/api/v1/wifi/purchases`, { method: "POST", headers, body: purchaseBody });
      assert.equal(created.status, 201);
      const createdText = await created.text();
      for (const secret of [...Object.values(FAKE), "tok-1-", "CheckoutRequestID", "ws_CO_", "gatewayProfileName", "dsh-standard"]) {
        assert.equal(createdText.includes(secret), false, `response must not include ${secret}`);
      }
      const purchase1 = (JSON.parse(createdText) as { data: { purchase: { paymentId: string; amount: string; testMode: boolean; phoneMasked: string } } }).data.purchase;
      assert.equal(purchase1.amount, pkg.price);
      assert.equal(purchase1.testMode, true);
      assert.equal(purchase1.phoneMasked, "+2547••••149");

      const replay = await fetch(`${baseUrl}/api/v1/wifi/purchases`, { method: "POST", headers, body: purchaseBody });
      assert.equal(replay.status, 200, "same clientRequestId returns the same purchase");
      assert.equal(fake.calls.push, 1);

      // Status: owner only.
      const statusUrl = `${baseUrl}/api/v1/wifi/purchases/${purchase1.paymentId}`;
      assert.equal((await fetch(statusUrl)).status, 401);
      assert.equal((await fetch(statusUrl, { headers: { Cookie: cookie } })).status, 200);
      assert.equal((await fetch(statusUrl, { headers: { Cookie: await cookieFor(tx, other.id) } })).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/v1/wifi/purchases/not-a-uuid`, { headers: { Cookie: cookie } })).status, 404);

      // Valid callback for this purchase via HTTP: stored, payment still PENDING (query decides).
      const att = await attemptOf(tx, purchase1.paymentId);
      const ok = await fetch(cb, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(callbackBody(att.checkoutRequestId!, att.merchantRequestId!, 0, { amount: 30 })) });
      assert.equal(ok.status, 200);
      assert.equal((await paymentOf(tx, purchase1.paymentId)).status, "PENDING");

      // No route lets a customer mark a payment paid or confirm it.
      for (const path of [`/api/v1/wifi/purchases/${purchase1.paymentId}/confirm`, `/api/v1/payments/${purchase1.paymentId}/success`, "/api/v1/payments/mpesa/confirm"]) {
        const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers, body: "{}" });
        assert.equal(res.status, 404, `${path} must not exist`);
      }

      // Availability is public and secret-free; diagnostics are admin-only.
      const avail = await (await fetch(`${baseUrl}/api/v1/payments/mpesa/availability`)).text();
      assert.equal(avail.includes(FAKE.consumerKey), false);
      assert.match(avail, /"testMode":true/);
      assert.equal((await fetch(`${baseUrl}/api/v1/admin/payments/mpesa/status`, { headers: { Cookie: cookie } })).status, 403);
      const diag = await fetch(`${baseUrl}/api/v1/admin/payments/mpesa/status`, { headers: { Cookie: await cookieFor(tx, admin.id) } });
      assert.equal(diag.status, 200);
      const diagBody = (await diag.json()) as { data: { mpesa: { productionEnabled: boolean; missing: string[] } } };
      assert.equal(diagBody.data.mpesa.productionEnabled, false);
      assert.ok(diagBody.data.mpesa.missing.includes("MPESA_PASSKEY"), "missing variables listed by name");
    });

    // Database failure while storing a callback: 500 so Safaricom may retry.
    const broken = { transaction: () => Promise.reject(new Error("database unavailable")) } as unknown as DbExecutor;
    const app = createApp(broken, undefined, undefined, undefined, { client, rateLimitStore: new MemoryRateLimitStore(), verifyAfterCallback: false });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}${MPESA_CALLBACK_PATH}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(callbackBody("ws_CO_x", "mr", 0, { amount: 30 })) });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { ResultCode: 1, ResultDesc: "Rejected" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test.after(async () => {
  await pool.end();
});
