/**
 * Development helper: creates a clearly-labelled DEMO Wi-Fi payment in the LOCAL database and runs
 * the real receipt flow on it (receipt record + SMS printed to this console + receipt link).
 *
 *   npm run receipts:demo -- --phone 0794400999 [--plan standard]
 *   npm run receipts:demo -- --remove      # deletes every DEMO record this script created
 *
 * Refuses to run in production or against a non-local database.
 */
import * as path from "path";
import * as dotenv from "dotenv";
dotenv.config({ path: path.resolve(__dirname, "../../.env.local") });

import { eq, inArray, like } from "drizzle-orm";
import { db, closePool } from "../src/db/client";
import { normalizePhoneNumber } from "../src/db/normalize";
import { paymentAttempts, payments, receipts, wifiPackages, wifiSessions } from "../src/db/schema";
import { handlePaymentSucceeded } from "../src/services/receipts/receipt.service";
import { ConsoleSmsDeliveryProvider } from "../src/services/sms";

const DEMO_PREFIX = "DEMO-";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function assertLocalDevelopment(): void {
  if ((process.env.NODE_ENV || "development") === "production") throw new Error("Refusing to create demo receipts in production.");
  const host = new URL(process.env.DATABASE_URL ?? "").hostname;
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) throw new Error(`Refusing to run against a non-local database (${host}).`);
}

async function remove(): Promise<void> {
  const demo = await db.select({ id: payments.id, sessionId: payments.wifiSessionId }).from(payments).where(like(payments.reference, `${DEMO_PREFIX}%`));
  if (!demo.length) { console.log("No demo receipts to remove."); return; }
  const ids = demo.map((p) => p.id);
  const sessionIds = demo.map((p) => p.sessionId).filter((id): id is string => Boolean(id));
  await db.transaction(async (tx) => {
    await tx.delete(receipts).where(inArray(receipts.paymentId, ids));
    await tx.delete(paymentAttempts).where(inArray(paymentAttempts.paymentId, ids));
    await tx.delete(payments).where(inArray(payments.id, ids));
    if (sessionIds.length) await tx.delete(wifiSessions).where(inArray(wifiSessions.id, sessionIds));
  });
  console.log(`Removed ${ids.length} demo payment(s) and their receipts.`);
}

async function create(): Promise<void> {
  const rawPhone = argument("phone");
  if (!rawPhone) throw new Error("Pass the phone to text: --phone 07XXXXXXXX");
  const phone = normalizePhoneNumber(rawPhone);
  const planSlug = argument("plan") ?? "standard";
  const [plan] = await db.select().from(wifiPackages).where(eq(wifiPackages.slug, planSlug)).limit(1);
  if (!plan) throw new Error(`Unknown Wi-Fi plan '${planSlug}'. Run npm run db:seed first.`);

  const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
  const payment = await db.transaction(async (tx) => {
    const [session] = await tx.insert(wifiSessions).values({ packageId: plan.id, packageNameSnapshot: plan.name, amountSnapshot: plan.price, durationMinutesSnapshot: plan.durationMinutes, phoneNumber: phone }).returning();
    const [created] = await tx.insert(payments).values({ reference: `${DEMO_PREFIX}${suffix}`, wifiSessionId: session.id, amount: plan.price, status: "SUCCESS", paidAt: new Date() }).returning();
    await tx.insert(paymentAttempts).values({ paymentId: created.id, attemptNumber: 1, mpesaReceiptNumber: `DEMO${suffix}`, status: "SUCCESS", completedAt: new Date() });
    return created;
  });

  // Always the console provider here, so the demo never texts a real phone.
  const result = await handlePaymentSucceeded(payment.id, { smsProvider: new ConsoleSmsDeliveryProvider() });
  console.log(`\nReceipt ${result.receipt.receiptNumber} issued (SMS status: ${result.sms?.status}).`);
  console.log(`Open it: ${result.receiptUrl}\n`);
}

async function main(): Promise<void> {
  try {
    assertLocalDevelopment();
    if (process.argv.includes("--remove")) await remove();
    else await create();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}

void main();
