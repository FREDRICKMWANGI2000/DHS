import { and, eq, isNull } from "drizzle-orm";
import { paymentAttempts, paymentCallbackEvents, payments } from "../../../db/schema";
import { recordSecurityAudit } from "../../auth/audit.service";
import { runAtomicTransaction } from "../../auth/verification.service";
import { stkCallbackBodySchema } from "./mpesa.types";
import { PaymentFlowDeps, resolvePaymentDeps } from "./payment.deps";
import { comparePhone, maskMsisdn } from "./phone";

/**
 * Records an STK Push callback from Safaricom.
 *
 * A callback is a claim, not proof: anyone who can reach the URL can POST to it. It is stored once
 * (idempotent per CheckoutRequestID + ResultCode), cross-checked against the original request, and
 * then only schedules verification. The payment decision is made by the reconciler using STK Query.
 * Callback data that contradicts the stored request (amount, phone, MerchantRequestID) holds the
 * payment for manual review instead of confirming it.
 */
export type CallbackOutcome =
  | { kind: "INVALID" }
  | { kind: "UNKNOWN_REQUEST" }
  | { kind: "DUPLICATE"; attemptId: string }
  | { kind: "RECORDED"; attemptId: string; verifyNow: boolean; conflict: boolean };

/** What Safaricom expects back. Anything else may be retried by Safaricom. */
export const CALLBACK_ACCEPTED = { ResultCode: 0, ResultDesc: "Accepted" } as const;
export const CALLBACK_REJECTED = { ResultCode: 1, ResultDesc: "Rejected" } as const;

function metadataValue(items: Array<{ Name: string; Value?: string | number }> | undefined, name: string) {
  return items?.find((i) => i.Name === name)?.Value;
}

export async function recordStkCallback(rawBody: unknown, context: { ipAddress: string | null }, deps: PaymentFlowDeps = {}): Promise<CallbackOutcome> {
  const d = resolvePaymentDeps(deps);
  const parsed = stkCallbackBodySchema.safeParse(rawBody);
  if (!parsed.success) return { kind: "INVALID" };
  const cb = parsed.data.Body.stkCallback;
  const items = cb.CallbackMetadata?.Item;

  return runAtomicTransaction(d.executor, async (tx): Promise<CallbackOutcome> => {
    const now = d.now();
    const [attempt] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutRequestId, cb.CheckoutRequestID)).for("update");
    if (!attempt) {
      // Not a request DSH made (or one whose answer was lost). Recorded for staff; never acted on.
      const amount = metadataValue(items, "Amount");
      await recordSecurityAudit(
        {
          actorUserId: null,
          action: "payments.mpesa.callback.unmatched",
          entityType: "payment_callback",
          entityId: null,
          ipAddress: context.ipAddress,
          metadata: {
            resultCode: cb.ResultCode,
            amount: typeof amount === "number" ? amount : null,
            phone: maskMsisdn(String(metadataValue(items, "PhoneNumber") ?? "")),
            receiptPresent: metadataValue(items, "MpesaReceiptNumber") !== undefined,
          },
        },
        tx
      );
      return { kind: "UNKNOWN_REQUEST" };
    }

    const [payment] = await tx.select().from(payments).where(eq(payments.id, attempt.paymentId));
    const claimedAmount = metadataValue(items, "Amount");
    const receiptRaw = metadataValue(items, "MpesaReceiptNumber");
    const receiptNumber = typeof receiptRaw === "string" && /^[A-Z0-9]{6,20}$/.test(receiptRaw) ? receiptRaw : null;
    const phoneCheck = comparePhone(metadataValue(items, "PhoneNumber"), attempt.phoneNumber);
    const amountMatches = claimedAmount === undefined ? null : Number(claimedAmount) === Number(payment?.amount);
    const merchantMatches = attempt.merchantRequestId ? attempt.merchantRequestId === cb.MerchantRequestID : null;

    const claimsSuccess = cb.ResultCode === 0;
    const conflict =
      merchantMatches === false || (claimsSuccess && (amountMatches === false || phoneCheck === "mismatch"));
    const outcome = claimsSuccess ? "CLAIMED_SUCCESS" : cb.ResultCode === 1032 ? "CLAIMED_CANCELLED" : "CLAIMED_FAILED";

    const inserted = await tx
      .insert(paymentCallbackEvents)
      .values({
        paymentAttemptId: attempt.id,
        idempotencyKey: `mpesa:stk:${cb.CheckoutRequestID}:${cb.ResultCode}`.slice(0, 160),
        providerEventId: null,
        outcome,
        receivedAt: now,
        safeMetadata: {
          resultCode: cb.ResultCode,
          resultDesc: cb.ResultDesc.slice(0, 200),
          amountMatches,
          phoneCheck,
          merchantMatches,
          receiptNumber,
          conflict,
          lateArrival: attempt.status !== "PENDING",
        },
      })
      .onConflictDoNothing({ target: paymentCallbackEvents.idempotencyKey })
      .returning({ id: paymentCallbackEvents.id });
    if (inserted.length === 0) return { kind: "DUPLICATE", attemptId: attempt.id };

    if (attempt.status === "PENDING") {
      if (conflict) {
        await tx
          .update(paymentAttempts)
          .set({
            needsReview: true,
            reviewReason: "A callback for this payment carried a different amount, phone number or request ID than DSH sent.",
            nextCheckAt: null,
            lastErrorCode: "CALLBACK_CONFLICT",
          })
          .where(eq(paymentAttempts.id, attempt.id));
      } else if (attempt.requestState === "ACCEPTED" && !attempt.needsReview) {
        // Verify with Safaricom as soon as possible (STK Query decides, not this callback).
        await tx.update(paymentAttempts).set({ nextCheckAt: now }).where(eq(paymentAttempts.id, attempt.id));
      }
    } else if (attempt.status === "SUCCESS" && claimsSuccess && !conflict && receiptNumber && !attempt.mpesaReceiptNumber) {
      // Callback arrived after the query confirmed the payment: keep the M-Pesa receipt number.
      await tx
        .update(paymentAttempts)
        .set({ mpesaReceiptNumber: receiptNumber })
        .where(and(eq(paymentAttempts.id, attempt.id), isNull(paymentAttempts.mpesaReceiptNumber)));
    }

    await recordSecurityAudit(
      {
        actorUserId: null,
        action: conflict ? "payments.mpesa.callback.conflict" : "payments.mpesa.callback.received",
        entityType: "payment",
        entityId: attempt.paymentId,
        ipAddress: context.ipAddress,
        metadata: { resultCode: cb.ResultCode, attemptStatus: attempt.status, amountMatches, phoneCheck, merchantMatches },
      },
      tx
    );
    return { kind: "RECORDED", attemptId: attempt.id, verifyNow: attempt.status === "PENDING" && !conflict && attempt.requestState === "ACCEPTED", conflict };
  });
}
