import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { env } from "../src/config/env";
import { db, pool } from "../src/db/client";
import { normalizeEmail } from "../src/db/normalize";
import { paymentAttempts, payments, receipts, serviceCatalog, serviceOrders, users, wifiPackages, wifiSessions } from "../src/db/schema";
import { createApp } from "../src/app";
import { DbExecutor } from "../src/services/auth/audit.service";
import { hashPassword } from "../src/services/auth/password.service";
import { createSession } from "../src/services/auth/session.service";
import {
  buildReceiptSmsMessage,
  getPublicReceipt,
  handlePaymentSucceeded,
  issueReceiptForPayment,
  maskPhoneNumber,
  MAX_RECEIPT_SMS_ATTEMPTS,
  ReceiptError,
  resendReceiptSms,
} from "../src/services/receipts/receipt.service";
import { ConsoleSmsDeliveryProvider, getTransactionalSmsProvider, MockSmsDeliveryProvider } from "../src/services/sms";
import { SESSION_COOKIE_NAME } from "../src/utils/auth-cookie";

const ROLLBACK = Symbol("ROLLBACK");
async function inRollback(fn: (tx: DbExecutor) => Promise<void>): Promise<void> {
  try {
    await db.transaction(async (tx) => { await fn(tx as unknown as DbExecutor); throw ROLLBACK; });
  } catch (err) { if (err !== ROLLBACK) throw err; }
}

const APP = "https://dsh.example";
const tokenFrom = (message: string) => /\/r\/([A-Za-z0-9_-]{22})$/.exec(message)?.[1] ?? "";

async function seedWifiPayment(tx: DbExecutor, status: "SUCCESS" | "PENDING" = "SUCCESS") {
  const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.slug, "standard")).limit(1);
  assert.ok(pkg, "seeded 'standard' Wi-Fi package is required");
  const [session] = await tx.insert(wifiSessions).values({
    packageId: pkg.id, packageNameSnapshot: pkg.name, amountSnapshot: pkg.price, durationMinutesSnapshot: pkg.durationMinutes, phoneNumber: "+254794400999",
  }).returning();
  const [payment] = await tx.insert(payments).values({
    reference: `TEST-${crypto.randomUUID()}`, wifiSessionId: session.id, amount: pkg.price, status, paidAt: status === "SUCCESS" ? new Date("2026-12-04T09:30:00Z") : null,
  }).returning();
  if (status === "SUCCESS") {
    await tx.insert(paymentAttempts).values({ paymentId: payment.id, attemptNumber: 1, mpesaReceiptNumber: `TQ${Math.random().toString(36).slice(2, 10).toUpperCase()}`, status: "SUCCESS" });
  }
  return payment;
}

test("SMS text: one segment, carries amount, M-Pesa ref and link; masks phones", () => {
  const url = `${APP}/r/${"a".repeat(22)}`;
  const short = buildReceiptSmsMessage({ description: "Wi-Fi pass · Standard (2 hours)", amount: "30.00", currency: "KES", mpesaReceiptNumber: "TQ12AB34CD" }, url);
  assert.equal(short, `DSH: KES 30 received for Wi-Fi pass - Standard (2 hours). M-Pesa TQ12AB34CD. Receipt: ${url}`);
  assert.match(short, /^[\x20-\x7E]+$/, "GSM-7 safe (no UCS-2 fallback)");
  assert.ok(short.length <= 160, `length ${short.length}`);
  const long = buildReceiptSmsMessage({ description: "Graphic Design × 3 · Order ORD-2026-000123 with a much longer service name than usual", amount: "3000.00", currency: "KES", mpesaReceiptNumber: "TQ12AB34CD" }, url);
  assert.ok(long.length <= 160, `length ${long.length}`);
  assert.ok(long.endsWith(url) && long.includes("...") && /^[\x20-\x7E]+$/.test(long));
  assert.equal(maskPhoneNumber("+254794400999"), "+254 7•• ••• 999");
  assert.equal(maskPhoneNumber(null), null);
});

test("provider selection: console only outside production, never prints OTPs", async () => {
  assert.equal(getTransactionalSmsProvider(undefined, "development").providerName, "unconfigured-sms");
  assert.equal(getTransactionalSmsProvider("console", "production").providerName, "unconfigured-sms");
  const lines: string[] = [];
  const consoleSms = new ConsoleSmsDeliveryProvider("development", (line) => lines.push(line));
  assert.equal((await consoleSms.sendMessage("0794400999", "hello")).delivered, true);
  assert.equal((await consoleSms.sendVerificationOtp("0794400999", "123456")).delivered, false);
  assert.equal(lines.length, 1);
  assert.ok(!lines.join().includes("123456"));
});

test("successful Wi-Fi payment -> receipt issued once, SMS link opens it, other tokens don't", async () => {
  await inRollback(async (tx) => {
    const sms = new MockSmsDeliveryProvider();
    const payment = await seedWifiPayment(tx);
    const first = await handlePaymentSucceeded(payment.id, { executor: tx, smsProvider: sms, appUrl: APP });
    assert.equal(first.sms?.status, "SENT");
    // Receipt numbers carry the issue date (UTC); compare against today rather than a fixed date.
    const issuedOn = new Date().toISOString().slice(2, 10).replace(/-/g, "");
    assert.match(first.receipt.receiptNumber, new RegExp(`^DSH-${issuedOn}-[2-9A-HJ-NP-Z]{6}$`));
    assert.equal(sms.sentMessages.length, 1);
    const message = sms.sentMessages[0].message;
    assert.equal(sms.sentMessages[0].phoneNumber, "+254794400999");
    assert.ok(message.startsWith("DSH: KES 30 received for Wi-Fi pass - Standard (2 hours). M-Pesa TQ"), message);
    assert.ok(message.length <= 160);
    assert.equal(first.receiptUrl, `${APP}/r/${tokenFrom(message)}`);

    const view = await getPublicReceipt(tokenFrom(message), { executor: tx });
    assert.deepEqual(
      { ...view, mpesaReceiptNumber: view?.mpesaReceiptNumber?.slice(0, 2), issuedAt: undefined },
      { receiptNumber: first.receipt.receiptNumber, kind: "WIFI", description: "Wi-Fi pass · Standard (2 hours)", amount: "30.00", currency: "KES", mpesaReceiptNumber: "TQ", paidAt: "2026-12-04T09:30:00.000Z", issuedAt: undefined, recipientPhoneMasked: "+254 7•• ••• 999", paymentStatus: "PAID" }
    );
    const [stored] = await tx.select().from(receipts).where(eq(receipts.id, first.receipt.id));
    assert.equal(stored.smsStatus, "SENT");
    assert.equal(stored.smsAttempts, 1);
    assert.ok(!JSON.stringify(stored).includes(tokenFrom(message)), "raw token must not be stored");

    assert.equal(await getPublicReceipt("A".repeat(22), { executor: tx }), null);
    assert.equal(await getPublicReceipt("../../etc/passwd", { executor: tx }), null);

    const again = await handlePaymentSucceeded(payment.id, { executor: tx, smsProvider: sms, appUrl: APP });
    assert.equal(again.sms, null);
    assert.equal(again.receipt.id, first.receipt.id);
    assert.equal(sms.sentMessages.length, 1, "no duplicate SMS");

    await tx.update(payments).set({ status: "REVERSED", reversedAt: new Date() }).where(eq(payments.id, payment.id));
    assert.equal((await getPublicReceipt(tokenFrom(message), { executor: tx }))?.paymentStatus, "REVERSED");
  });
});

test("receipts are refused for unpaid payments; failed delivery is recorded, not thrown", async () => {
  await inRollback(async (tx) => {
    const pending = await seedWifiPayment(tx, "PENDING");
    await assert.rejects(issueReceiptForPayment(pending.id, { executor: tx }), (err: unknown) => err instanceof ReceiptError && err.code === "PAYMENT_NOT_SUCCESSFUL");

    const sms = new MockSmsDeliveryProvider({ configured: false });
    const paid = await seedWifiPayment(tx);
    const result = await handlePaymentSucceeded(paid.id, { executor: tx, smsProvider: sms, appUrl: APP });
    assert.deepEqual(result.sms, { status: "FAILED", errorCode: "SMS_UNAVAILABLE" });
    const [stored] = await tx.select().from(receipts).where(eq(receipts.paymentId, paid.id));
    assert.equal(stored.smsErrorCode, "SMS_UNAVAILABLE");
  });
});

test("service order paid by a customer without a phone -> receipt with NO_PHONE", async () => {
  await inRollback(async (tx) => {
    const [customer] = await tx.insert(users).values({ firstName: "Amina", lastName: "Test", email: normalizeEmail(`receipt-${crypto.randomUUID()}@example.com`), passwordHash: await hashPassword("a-long-test-password"), role: "CUSTOMER", status: "ACTIVE" }).returning();
    const [service] = await tx.select().from(serviceCatalog).where(eq(serviceCatalog.slug, "graphic-design")).limit(1);
    assert.ok(service, "seeded 'graphic-design' service is required");
    const [order] = await tx.insert(serviceOrders).values({ orderNumber: `ORD-T-${Date.now()}`, customerId: customer.id, serviceId: service.id, serviceNameSnapshot: service.name, quantity: 2, unitPriceSnapshot: service.price, totalAmount: "2000.00", pricingUnitSnapshot: service.pricingUnit, status: "PAID" }).returning();
    const [payment] = await tx.insert(payments).values({ reference: `TEST-${crypto.randomUUID()}`, serviceOrderId: order.id, amount: "2000.00", status: "SUCCESS", paidAt: new Date() }).returning();
    const sms = new MockSmsDeliveryProvider();
    const result = await handlePaymentSucceeded(payment.id, { executor: tx, smsProvider: sms, appUrl: APP });
    assert.equal(result.sms?.status, "NO_PHONE");
    assert.equal(result.receipt.description, `Graphic Design × 2 · Order ${order.orderNumber}`);
    assert.equal(sms.sentMessages.length, 0);
  });
});

test("resend rotates the link (old one stops working) and is capped", async () => {
  await inRollback(async (tx) => {
    const sms = new MockSmsDeliveryProvider();
    const payment = await seedWifiPayment(tx);
    await handlePaymentSucceeded(payment.id, { executor: tx, smsProvider: sms, appUrl: APP });
    const [staff] = await tx.insert(users).values({ firstName: "Admin", lastName: "Test", email: normalizeEmail(`admin-${crypto.randomUUID()}@example.com`), passwordHash: await hashPassword("a-long-test-password"), role: "ADMIN", status: "ACTIVE" }).returning();
    const oldToken = tokenFrom(sms.sentMessages[0].message);

    const resent = await resendReceiptSms(payment.id, { userId: staff.id }, { executor: tx, smsProvider: sms, appUrl: APP });
    assert.equal(resent.sms.status, "SENT");
    const newToken = tokenFrom(sms.sentMessages[1].message);
    assert.notEqual(newToken, oldToken);
    assert.equal(await getPublicReceipt(oldToken, { executor: tx }), null);
    assert.ok(await getPublicReceipt(newToken, { executor: tx }));

    for (let i = 2; i < MAX_RECEIPT_SMS_ATTEMPTS; i += 1) await resendReceiptSms(payment.id, { userId: staff.id }, { executor: tx, smsProvider: sms, appUrl: APP });
    await assert.rejects(resendReceiptSms(payment.id, { userId: staff.id }, { executor: tx, smsProvider: sms, appUrl: APP }), (err: unknown) => err instanceof ReceiptError && err.code === "RECEIPT_SMS_LIMIT");
  });
});

test("HTTP: public receipt endpoint and permission-guarded resend", async () => {
  await inRollback(async (tx) => {
    const sms = new MockSmsDeliveryProvider();
    const payment = await seedWifiPayment(tx);
    await handlePaymentSucceeded(payment.id, { executor: tx, smsProvider: sms, appUrl: APP });
    const token = tokenFrom(sms.sentMessages[0].message);

    const server = http.createServer(createApp(tx));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    try {
      const ok = await fetch(`${base}/receipts/${token}`);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("cache-control"), "no-store");
      assert.equal(ok.headers.get("x-robots-tag"), "noindex, nofollow");
      const body = (await ok.json()) as { data: { receipt: { description: string; recipientPhoneMasked: string } } };
      assert.equal(body.data.receipt.description, "Wi-Fi pass · Standard (2 hours)");
      assert.ok(!JSON.stringify(body).includes("+254794400999"), "full phone number must not be exposed");

      for (const bad of ["A".repeat(22), "short", "%2E%2E%2Fadmin"]) {
        const res = await fetch(`${base}/receipts/${bad}`);
        assert.equal(res.status, 404, bad);
      }

      const anonymous = await fetch(`${base}/payments/${payment.id}/receipt/resend`, { method: "POST", headers: { Origin: env.frontendUrl } });
      assert.ok([401, 403].includes(anonymous.status), `anonymous resend got ${anonymous.status}`);

      const [customer] = await tx.insert(users).values({ firstName: "Cust", lastName: "Omer", email: normalizeEmail(`c-${crypto.randomUUID()}@example.com`), passwordHash: await hashPassword("a-long-test-password"), role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: new Date() }).returning();
      const session = await createSession({ userId: customer.id, ipAddress: "127.0.0.1" }, tx);
      const csrf = (await (await fetch(`${base}/auth/csrf`, { headers: { Cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` } })).json()) as { data: { csrfToken: string } };
      const forbidden = await fetch(`${base}/payments/${payment.id}/receipt/resend`, { method: "POST", headers: { Origin: env.frontendUrl, Cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}`, "X-CSRF-Token": csrf.data.csrfToken } });
      assert.equal(forbidden.status, 403, "customers must not resend receipts");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test.after(async () => { await pool.end(); });
