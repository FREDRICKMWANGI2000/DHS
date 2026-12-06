import crypto from "node:crypto";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { env } from "../../config/env";
import { db } from "../../db/client";
import {
  paymentAttempts,
  payments,
  Receipt,
  receipts,
  serviceOrders,
  users,
  wifiSessions,
} from "../../db/schema";
import { DbExecutor, recordSecurityAudit } from "../auth/audit.service";
import { hashToken } from "../auth/token.service";
import {
  MAX_TRANSACTIONAL_SMS_LENGTH,
  SmsDeliveryProvider,
  getTransactionalSmsProvider,
} from "../sms";

/** 16 random bytes = 128 bits: unguessable, and short enough to keep the SMS to one or two parts. */
export const RECEIPT_TOKEN_BYTES = 16;
const RECEIPT_TOKEN_REGEX = /^[A-Za-z0-9_-]{22}$/;
/** Caps automatic + manual SMS sends per receipt, so a receipt can't be used to spam a phone. */
export const MAX_RECEIPT_SMS_ATTEMPTS = 5;
/** Unambiguous characters (no 0/O, 1/I) for the readable part of receipt numbers. */
const RECEIPT_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export class ReceiptError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ReceiptError";
  }
}

export interface ReceiptDeps {
  executor?: DbExecutor;
  smsProvider?: SmsDeliveryProvider;
  /** Base URL of the customer-facing site, used to build receipt links. */
  appUrl?: string;
  now?: () => Date;
}

export interface PublicReceipt {
  receiptNumber: string;
  kind: "WIFI" | "SERVICE";
  description: string;
  amount: string;
  currency: string;
  mpesaReceiptNumber: string | null;
  paidAt: string;
  issuedAt: string;
  recipientPhoneMasked: string | null;
  paymentStatus: "PAID" | "REVERSED";
}

export interface ReceiptSmsOutcome {
  status: Receipt["smsStatus"];
  errorCode?: string;
}

function generateReceiptToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(RECEIPT_TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashToken(raw) };
}

export function isWellFormedReceiptToken(token: unknown): token is string {
  return typeof token === "string" && RECEIPT_TOKEN_REGEX.test(token);
}

export function generateReceiptNumber(now: Date): string {
  const yymmdd = now.toISOString().slice(2, 10).replace(/-/g, "");
  let code = "";
  for (let i = 0; i < 6; i += 1) code += RECEIPT_CODE_ALPHABET[crypto.randomInt(RECEIPT_CODE_ALPHABET.length)];
  return `DSH-${yymmdd}-${code}`;
}

export function buildReceiptUrl(rawToken: string, appUrl: string = env.frontendUrl): string {
  return `${appUrl.replace(/\/+$/, "")}/r/${rawToken}`;
}

export function formatDurationMinutes(minutes: number): string {
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** "+254712345678" -> "+254 7•• ••• 678"; other numbers keep their first 4 and last 3 digits. */
export function maskPhoneNumber(phone: string | null): string | null {
  if (!phone) return null;
  if (/^\+254[0-9]{9}$/.test(phone)) return `+254 ${phone[4]}•• ••• ${phone.slice(-3)}`;
  return `${phone.slice(0, 4)}•••${phone.slice(-3)}`;
}

function formatAmount(amount: string, currency: string): string {
  const value = Number(amount);
  return `${currency} ${Number.isInteger(value) ? value.toLocaleString("en-KE") : value.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Replaces characters outside the GSM-7 alphabet (e.g. "·", "×", "…", curly quotes). A single
 * such character switches the whole SMS to UCS-2, cutting a segment from 160 to 70 characters.
 */
export function toGsm7(text: string): string {
  return text
    .replace(/[·•]/g, "-")
    .replace(/×/g, "x")
    .replace(/…/g, "...")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\n\r\x20-\x7E£¥èéùìòÇØøÅåÆæßÉÄÖÑÜ§¿äöñüà¡]/g, "?");
}

/**
 * The SMS text. Kept to one 160-character segment where possible: the description is shortened
 * first, and the M-Pesa reference is dropped only if the message would still be too long.
 */
export function buildReceiptSmsMessage(receipt: Pick<Receipt, "description" | "amount" | "currency" | "mpesaReceiptNumber">, url: string): string {
  const amount = formatAmount(receipt.amount, receipt.currency);
  const compose = (description: string, withRef: boolean) =>
    `DSH: ${amount} received for ${description}.${withRef && receipt.mpesaReceiptNumber ? ` M-Pesa ${receipt.mpesaReceiptNumber}.` : ""} Receipt: ${url}`;
  let description = toGsm7(receipt.description);
  let message = compose(description, true);
  while (message.length > 160 && description.length > 24) {
    description = `${description.slice(0, Math.max(24, description.length - (message.length - 160) - 3)).trimEnd()}...`;
    message = compose(description, true);
  }
  if (message.length > 160) message = compose(description, false);
  message = toGsm7(message);
  if (message.length > MAX_TRANSACTIONAL_SMS_LENGTH) throw new ReceiptError(500, "RECEIPT_SMS_TOO_LONG", "Receipt SMS is too long.");
  return message;
}

/** Builds the receipt snapshot (what was paid for, and where to send it) from the payment's target. */
async function describePayment(executor: DbExecutor, payment: typeof payments.$inferSelect) {
  if (payment.wifiSessionId) {
    const [session] = await executor.select().from(wifiSessions).where(eq(wifiSessions.id, payment.wifiSessionId)).limit(1);
    if (!session) throw new ReceiptError(409, "RECEIPT_TARGET_MISSING", "The Wi-Fi session for this payment no longer exists.");
    return {
      kind: "WIFI" as const,
      description: `Wi-Fi pass · ${session.packageNameSnapshot} (${formatDurationMinutes(session.durationMinutesSnapshot)})`,
      phone: session.phoneNumber,
    };
  }
  if (payment.serviceOrderId) {
    const [row] = await executor
      .select({ order: serviceOrders, phone: users.phoneNumber })
      .from(serviceOrders)
      .innerJoin(users, eq(users.id, serviceOrders.customerId))
      .where(eq(serviceOrders.id, payment.serviceOrderId))
      .limit(1);
    if (!row) throw new ReceiptError(409, "RECEIPT_TARGET_MISSING", "The service order for this payment no longer exists.");
    const quantity = row.order.quantity > 1 ? ` × ${row.order.quantity}` : "";
    return {
      kind: "SERVICE" as const,
      description: `${row.order.serviceNameSnapshot}${quantity} · Order ${row.order.orderNumber}`.slice(0, 200),
      phone: row.phone,
    };
  }
  throw new ReceiptError(409, "RECEIPT_TARGET_MISSING", "This payment is not linked to a Wi-Fi session or order.");
}

/**
 * Creates the receipt for a successful payment. Idempotent: a second call for the same payment
 * returns the existing receipt with `created: false` (and no raw token, since only its hash is kept).
 */
export async function issueReceiptForPayment(
  paymentId: string,
  deps: ReceiptDeps = {}
): Promise<{ receipt: Receipt; created: boolean; rawToken: string | null }> {
  const executor = deps.executor ?? db;
  const now = deps.now?.() ?? new Date();

  const [payment] = await executor.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!payment) throw new ReceiptError(404, "PAYMENT_NOT_FOUND", "Payment not found.");

  const [existing] = await executor.select().from(receipts).where(eq(receipts.paymentId, paymentId)).limit(1);
  if (existing) return { receipt: existing, created: false, rawToken: null };

  if (payment.status !== "SUCCESS") {
    throw new ReceiptError(409, "PAYMENT_NOT_SUCCESSFUL", "Receipts are only issued for successful payments.");
  }

  const target = await describePayment(executor, payment);
  const [attempt] = await executor
    .select({ mpesaReceiptNumber: paymentAttempts.mpesaReceiptNumber })
    .from(paymentAttempts)
    .where(and(eq(paymentAttempts.paymentId, paymentId), eq(paymentAttempts.status, "SUCCESS"), isNotNull(paymentAttempts.mpesaReceiptNumber)))
    .orderBy(desc(paymentAttempts.attemptNumber))
    .limit(1);

  for (let tries = 0; tries < 3; tries += 1) {
    const token = generateReceiptToken();
    const inserted = await executor
      .insert(receipts)
      .values({
        paymentId,
        receiptNumber: generateReceiptNumber(now),
        accessTokenHash: token.hash,
        description: target.description,
        amount: payment.amount,
        currency: payment.currency,
        mpesaReceiptNumber: attempt?.mpesaReceiptNumber ?? null,
        paidAt: payment.paidAt ?? now,
        recipientPhone: target.phone ?? null,
        smsStatus: target.phone ? "PENDING" : "NO_PHONE",
      })
      .onConflictDoNothing()
      .returning();
    if (inserted.length) {
      await recordSecurityAudit({ action: "receipt.issued", entityType: "receipt", entityId: inserted[0].id, metadata: { paymentId, kind: target.kind } }, executor);
      return { receipt: inserted[0], created: true, rawToken: token.raw };
    }
    // Either another request issued this payment's receipt first, or (very rarely) the receipt
    // number collided. Return the winner, otherwise retry with a fresh number.
    const [winner] = await executor.select().from(receipts).where(eq(receipts.paymentId, paymentId)).limit(1);
    if (winner) return { receipt: winner, created: false, rawToken: null };
  }
  throw new ReceiptError(500, "RECEIPT_NUMBER_EXHAUSTED", "Could not allocate a receipt number.");
}

/** Sends (or re-sends) the receipt link by SMS and records the outcome. Never throws for delivery failures. */
export async function deliverReceiptSms(
  receipt: Receipt,
  rawToken: string,
  deps: ReceiptDeps = {}
): Promise<ReceiptSmsOutcome> {
  const executor = deps.executor ?? db;
  const provider = deps.smsProvider ?? getTransactionalSmsProvider();
  const now = deps.now?.() ?? new Date();

  if (!receipt.recipientPhone) {
    await executor.update(receipts).set({ smsStatus: "NO_PHONE", updatedAt: now }).where(eq(receipts.id, receipt.id));
    return { status: "NO_PHONE" };
  }

  const message = buildReceiptSmsMessage(receipt, buildReceiptUrl(rawToken, deps.appUrl));
  const result = await provider.sendMessage(receipt.recipientPhone, message);
  const status = result.delivered ? "SENT" : "FAILED";
  await executor
    .update(receipts)
    .set({
      smsStatus: status,
      smsAttempts: sql`${receipts.smsAttempts} + 1`,
      smsProvider: result.provider,
      smsProviderMessageId: result.providerMessageId ?? null,
      smsErrorCode: result.delivered ? null : result.errorCode ?? "SMS_PROVIDER_REJECTED",
      smsSentAt: result.delivered ? now : receipt.smsSentAt,
      updatedAt: now,
    })
    .where(eq(receipts.id, receipt.id));
  return result.delivered ? { status } : { status, errorCode: result.errorCode };
}

/**
 * Hook for the payment flow: call this AFTER the transaction that marks a payment SUCCESS has
 * committed (e.g. from the M-Pesa STK callback handler). Issues the receipt and texts the link.
 * Safe to call more than once; the SMS only goes out when the receipt is first created.
 */
export async function handlePaymentSucceeded(paymentId: string, deps: ReceiptDeps = {}) {
  const issued = await issueReceiptForPayment(paymentId, deps);
  if (!issued.created || !issued.rawToken) return { receipt: issued.receipt, sms: null, receiptUrl: null };
  const sms = await deliverReceiptSms(issued.receipt, issued.rawToken, deps);
  return { receipt: issued.receipt, sms, receiptUrl: buildReceiptUrl(issued.rawToken, deps.appUrl) };
}

/**
 * Staff action: texts the receipt again. The link is rotated first (only the hash is stored, so
 * the old link can't be re-sent), which also retires any link that was forwarded or leaked.
 */
export async function resendReceiptSms(
  paymentId: string,
  actor: { userId: string; ipAddress?: string | null },
  deps: ReceiptDeps = {}
): Promise<{ receiptNumber: string; sms: ReceiptSmsOutcome }> {
  const executor = deps.executor ?? db;
  const now = deps.now?.() ?? new Date();
  const [receipt] = await executor.select().from(receipts).where(eq(receipts.paymentId, paymentId)).limit(1);
  if (!receipt) throw new ReceiptError(404, "RECEIPT_NOT_FOUND", "No receipt has been issued for this payment.");
  if (!receipt.recipientPhone) throw new ReceiptError(409, "RECEIPT_NO_PHONE", "There is no phone number to send this receipt to.");
  if (receipt.smsAttempts >= MAX_RECEIPT_SMS_ATTEMPTS) {
    throw new ReceiptError(429, "RECEIPT_SMS_LIMIT", "This receipt has reached its SMS limit.");
  }

  const token = generateReceiptToken();
  const [rotated] = await executor
    .update(receipts)
    .set({ accessTokenHash: token.hash, updatedAt: now })
    .where(eq(receipts.id, receipt.id))
    .returning();
  const sms = await deliverReceiptSms(rotated, token.raw, deps);
  await recordSecurityAudit(
    { actorUserId: actor.userId, action: "receipt.sms_resent", entityType: "receipt", entityId: receipt.id, ipAddress: actor.ipAddress ?? null, metadata: { paymentId, smsStatus: sms.status } },
    executor
  );
  return { receiptNumber: receipt.receiptNumber, sms };
}

/** Public lookup for the receipt page. Unknown and malformed tokens look identical (null). */
export async function getPublicReceipt(rawToken: unknown, deps: ReceiptDeps = {}): Promise<PublicReceipt | null> {
  if (!isWellFormedReceiptToken(rawToken)) return null;
  const executor = deps.executor ?? db;
  const [row] = await executor
    .select({ receipt: receipts, paymentStatus: payments.status, wifiSessionId: payments.wifiSessionId })
    .from(receipts)
    .innerJoin(payments, eq(payments.id, receipts.paymentId))
    .where(eq(receipts.accessTokenHash, hashToken(rawToken)))
    .limit(1);
  if (!row) return null;
  const { receipt } = row;
  return {
    receiptNumber: receipt.receiptNumber,
    kind: row.wifiSessionId ? "WIFI" : "SERVICE",
    description: receipt.description,
    amount: receipt.amount,
    currency: receipt.currency,
    mpesaReceiptNumber: receipt.mpesaReceiptNumber,
    paidAt: receipt.paidAt.toISOString(),
    issuedAt: receipt.createdAt.toISOString(),
    recipientPhoneMasked: maskPhoneNumber(receipt.recipientPhone),
    paymentStatus: row.paymentStatus === "REVERSED" ? "REVERSED" : "PAID",
  };
}
