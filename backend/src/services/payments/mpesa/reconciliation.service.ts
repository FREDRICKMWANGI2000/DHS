import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import {
  guestCheckouts,
  PaymentAttempt,
  paymentAttempts,
  paymentCallbackEvents,
  payments,
  wifiGatewayAttempts,
  wifiSessions,
} from "../../../db/schema";
import { DbExecutor, recordSecurityAudit } from "../../auth/audit.service";
import { runAtomicTransaction } from "../../auth/verification.service";
import { ProvisioningError } from "../../gateway/provisioning.service";
import { maskMac } from "../../portal/portal-context";
import { toMpesaError } from "./mpesa.errors";
import { StkQueryOutcome } from "./mpesa.types";
import { PaymentFlowDeps, ResolvedPaymentDeps, resolvePaymentDeps } from "./payment.deps";

/**
 * Durable payment verification.
 *
 * Every PENDING attempt carries `next_check_at`. The reconciler claims due attempts with
 * `FOR UPDATE SKIP LOCKED` and leases them (bumping `next_check_at`) so several workers or backend
 * instances never process the same attempt at once. State lives in PostgreSQL, so a restart only
 * delays processing. Callbacks never decide anything: they set `next_check_at = now` and the
 * decision comes from Safaricom's STK Query for the stored CheckoutRequestID.
 *
 * Outcomes:
 *  - Query SUCCESS (and no conflicting callback data)  -> attempt + payment SUCCESS, session PENDING_AUTHORIZATION
 *  - Query CANCELLED / FAILED                           -> attempt + payment CANCELLED/FAILED, session FAILED
 *  - Query pending / unreadable / unreachable           -> retried with backoff; after the max age, flagged for review
 *  - Lost STK Push answer (no CheckoutRequestID)        -> flagged for review after the uncertainty window
 * A timeout never turns into FAILED on its own, and a verified payment is never undone by a gateway problem.
 */

export type ReconcileResult =
  | { attemptId: string; outcome: "SUCCESS" | "CANCELLED" | "FAILED"; paymentId: string; handoff?: HandoffResult }
  | { attemptId: string; outcome: "RESCHEDULED"; reason: string }
  | { attemptId: string; outcome: "NEEDS_REVIEW"; reason: string }
  | { attemptId: string; outcome: "SKIPPED"; reason: string };

export type HandoffResult =
  | { outcome: "ACTIVATED" | "ALREADY_ACTIVE"; simulated: boolean }
  | { outcome: "AWAITING_DEVICE" }
  | { outcome: "DEVICE_UNVERIFIED"; code: string }
  | { outcome: "DEVICE_REJECTED"; code: string }
  | { outcome: "ACTIVATION_FAILED"; errorCode: string; retryable: boolean };

function backoff(d: ResolvedPaymentDeps, checkCount: number): number {
  const steps = d.timing.checkBackoffMs;
  return steps[Math.min(checkCount, steps.length - 1)];
}

/** Claims due attempts (optionally one specific attempt) and leases them. */
async function claimDueAttempts(d: ResolvedPaymentDeps, opts: { attemptId?: string; limit: number }): Promise<PaymentAttempt[]> {
  return runAtomicTransaction(d.executor, async (tx) => {
    const now = d.now();
    const due = await tx
      .select()
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.status, "PENDING"),
          eq(paymentAttempts.needsReview, false),
          isNotNull(paymentAttempts.nextCheckAt),
          lte(paymentAttempts.nextCheckAt, now),
          opts.attemptId ? eq(paymentAttempts.id, opts.attemptId) : undefined
        )
      )
      .orderBy(asc(paymentAttempts.nextCheckAt))
      .limit(opts.limit)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    await tx
      .update(paymentAttempts)
      .set({ nextCheckAt: new Date(now.getTime() + d.timing.leaseMs) })
      .where(inArray(paymentAttempts.id, due.map((a) => a.id)));
    return due;
  });
}

async function flagForReview(tx: DbExecutor, attempt: PaymentAttempt, reason: string, d: ResolvedPaymentDeps, errorCode?: string | null) {
  await tx
    .update(paymentAttempts)
    .set({ needsReview: true, reviewReason: reason.slice(0, 200), nextCheckAt: null, lastCheckedAt: d.now(), ...(errorCode ? { lastErrorCode: errorCode } : {}) })
    .where(eq(paymentAttempts.id, attempt.id));
  await recordSecurityAudit(
    {
      actorUserId: null,
      action: "payments.mpesa.reconciliation.needs_review",
      entityType: "payment",
      entityId: attempt.paymentId,
      ipAddress: null,
      metadata: { attemptNumber: attempt.attemptNumber, reason: reason.slice(0, 200) },
    },
    tx
  );
}

/** Attempts with no CheckoutRequestID (lost or interrupted STK Push) can't be queried. */
async function settleUnqueryable(attempt: PaymentAttempt, d: ResolvedPaymentDeps): Promise<ReconcileResult> {
  return runAtomicTransaction(d.executor, async (tx) => {
    const [current] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).for("update");
    if (!current || current.status !== "PENDING") return { attemptId: attempt.id, outcome: "SKIPPED" as const, reason: "already settled" };
    const readyAt = current.initiatedAt.getTime() + d.timing.uncertainWindowMs;
    if (d.now().getTime() < readyAt) {
      await tx.update(paymentAttempts).set({ nextCheckAt: new Date(readyAt) }).where(eq(paymentAttempts.id, current.id));
      return { attemptId: attempt.id, outcome: "RESCHEDULED" as const, reason: "waiting for the uncertainty window" };
    }
    const reason =
      current.requestState === "SUBMITTING"
        ? "The STK Push was interrupted before Safaricom's answer was recorded. Check the M-Pesa portal before refunding or activating."
        : "Safaricom's answer to the STK Push was lost (timeout or network error). Check the M-Pesa portal before refunding or activating.";
    await flagForReview(tx, current, reason, d, current.lastErrorCode);
    return { attemptId: attempt.id, outcome: "NEEDS_REVIEW" as const, reason };
  });
}

/** Applies one STK Query outcome to a claimed attempt. */
async function applyQueryOutcome(
  attempt: PaymentAttempt,
  query: StkQueryOutcome | { kind: "ERROR"; code: string },
  d: ResolvedPaymentDeps
): Promise<ReconcileResult> {
  return runAtomicTransaction(d.executor, async (tx): Promise<ReconcileResult> => {
    const now = d.now();
    const [current] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).for("update");
    if (!current || current.status !== "PENDING") return { attemptId: attempt.id, outcome: "SKIPPED", reason: "already settled" };
    if (current.needsReview) return { attemptId: attempt.id, outcome: "SKIPPED", reason: "held for review" };

    const [payment] = await tx.select().from(payments).where(eq(payments.id, current.paymentId)).for("update");
    if (!payment || !payment.wifiSessionId) {
      await flagForReview(tx, current, "The payment record for this attempt is missing or not linked to a Wi-Fi session.", d);
      return { attemptId: attempt.id, outcome: "NEEDS_REVIEW", reason: "payment record inconsistent" };
    }

    if (query.kind === "PENDING" || query.kind === "UNKNOWN" || query.kind === "ERROR") {
      const errorCode = query.kind === "ERROR" ? query.code : query.kind === "UNKNOWN" ? "QUERY_UNREADABLE" : null;
      if (now.getTime() - current.initiatedAt.getTime() > d.timing.maxReconcileAgeMs) {
        const reason = "Safaricom has not reported a final result within 24 hours. Check the M-Pesa portal.";
        await flagForReview(tx, current, reason, d, errorCode);
        return { attemptId: attempt.id, outcome: "NEEDS_REVIEW", reason };
      }
      await tx
        .update(paymentAttempts)
        .set({
          nextCheckAt: new Date(now.getTime() + backoff(d, current.checkCount)),
          checkCount: current.checkCount + 1,
          lastCheckedAt: now,
          lastErrorCode: errorCode,
        })
        .where(eq(paymentAttempts.id, current.id));
      return { attemptId: attempt.id, outcome: "RESCHEDULED", reason: query.kind === "ERROR" ? query.code : query.detail };
    }

    // A final answer. Make sure it is about this exact request.
    if (
      (query.checkoutRequestId && query.checkoutRequestId !== current.checkoutRequestId) ||
      (query.merchantRequestId && current.merchantRequestId && query.merchantRequestId !== current.merchantRequestId)
    ) {
      const reason = "Safaricom's status answer refers to a different request than the one stored.";
      await flagForReview(tx, current, reason, d, "QUERY_ID_MISMATCH");
      return { attemptId: attempt.id, outcome: "NEEDS_REVIEW", reason };
    }

    const events = await tx
      .select()
      .from(paymentCallbackEvents)
      .where(eq(paymentCallbackEvents.paymentAttemptId, current.id))
      .orderBy(desc(paymentCallbackEvents.receivedAt));

    if (query.kind === "SUCCESS") {
      const conflicting = events.find((e) => e.safeMetadata?.conflict === true);
      if (conflicting) {
        const reason = "M-Pesa confirmed the payment, but a callback for it carried a different amount, phone number or request ID.";
        await flagForReview(tx, current, reason, d, "CALLBACK_CONFLICT");
        return { attemptId: attempt.id, outcome: "NEEDS_REVIEW", reason };
      }
      const claim = events.find((e) => e.outcome === "CLAIMED_SUCCESS");
      const receipt = typeof claim?.safeMetadata?.receiptNumber === "string" ? (claim.safeMetadata.receiptNumber as string) : null;

      await tx
        .update(paymentAttempts)
        .set({
          status: "SUCCESS",
          resultCode: "0",
          resultDescription: query.resultDesc,
          mpesaReceiptNumber: receipt,
          nextCheckAt: null,
          lastCheckedAt: now,
          lastErrorCode: null,
          checkCount: current.checkCount + 1,
          completedAt: now,
        })
        .where(eq(paymentAttempts.id, current.id));
      await tx.update(payments).set({ status: "SUCCESS", paidAt: now, updatedAt: now }).where(and(eq(payments.id, payment.id), eq(payments.status, "PENDING")));
      // Paid: the session now waits for network authorization (activatePaidWifiSession takes it from here).
      await tx
        .update(wifiSessions)
        .set({ status: "PENDING_AUTHORIZATION", updatedAt: now })
        .where(and(eq(wifiSessions.id, payment.wifiSessionId), eq(wifiSessions.status, "PENDING_PAYMENT")));
      await tx
        .update(paymentCallbackEvents)
        .set({ processedAt: now })
        .where(and(eq(paymentCallbackEvents.paymentAttemptId, current.id), isNull(paymentCallbackEvents.processedAt)));
      await recordSecurityAudit(
        {
          actorUserId: null,
          action: "payments.mpesa.payment.verified",
          entityType: "payment",
          entityId: payment.id,
          ipAddress: null,
          metadata: { attemptNumber: current.attemptNumber, verifiedBy: "stk_query", callbackReceived: Boolean(claim), receiptRecorded: Boolean(receipt), environment: "sandbox" },
        },
        tx
      );
      return { attemptId: attempt.id, outcome: "SUCCESS", paymentId: payment.id };
    }

    const finalStatus = query.kind === "CANCELLED" ? "CANCELLED" : "FAILED";
    await tx
      .update(paymentAttempts)
      .set({
        status: finalStatus,
        resultCode: query.resultCode.slice(0, 32),
        resultDescription: query.resultDesc,
        nextCheckAt: null,
        lastCheckedAt: now,
        checkCount: current.checkCount + 1,
        completedAt: now,
      })
      .where(eq(paymentAttempts.id, current.id));
    await tx.update(payments).set({ status: finalStatus, updatedAt: now }).where(and(eq(payments.id, payment.id), eq(payments.status, "PENDING")));
    await tx
      .update(wifiSessions)
      .set({ status: "FAILED", updatedAt: now })
      .where(and(eq(wifiSessions.id, payment.wifiSessionId), eq(wifiSessions.status, "PENDING_PAYMENT")));
    await tx
      .update(paymentCallbackEvents)
      .set({ processedAt: now })
      .where(and(eq(paymentCallbackEvents.paymentAttemptId, current.id), isNull(paymentCallbackEvents.processedAt)));
    await recordSecurityAudit(
      {
        actorUserId: null,
        action: finalStatus === "CANCELLED" ? "payments.mpesa.payment.cancelled" : "payments.mpesa.payment.failed",
        entityType: "payment",
        entityId: payment.id,
        ipAddress: null,
        metadata: { attemptNumber: current.attemptNumber, resultCode: query.resultCode.slice(0, 32), verifiedBy: "stk_query" },
      },
      tx
    );
    return { attemptId: attempt.id, outcome: finalStatus, paymentId: payment.id };
  });
}

/**
 * Hands a verified payment to the existing gateway provisioning service. Never changes the payment.
 * Without a device MAC (captive portal not built) the session stays PENDING_AUTHORIZATION.
 */
export async function handoffVerifiedPayment(paymentId: string, deps: PaymentFlowDeps = {}): Promise<HandoffResult> {
  const d = resolvePaymentDeps(deps);
  const [row] = await d.executor
    .select({ session: wifiSessions, paymentStatus: payments.status })
    .from(payments)
    .innerJoin(wifiSessions, eq(wifiSessions.id, payments.wifiSessionId))
    .where(eq(payments.id, paymentId))
    .limit(1);
  if (!row || row.paymentStatus !== "SUCCESS") return { outcome: "ACTIVATION_FAILED", errorCode: "PAYMENT_NOT_SUCCESSFUL", retryable: false };
  if (!row.session.clientMac || row.session.deviceIdentityStatus === "NOT_PROVIDED") {
    await recordSecurityAudit(
      {
        actorUserId: null,
        action: "wifi.activation.awaiting_device",
        entityType: "wifi_session",
        entityId: row.session.id,
        ipAddress: null,
        metadata: { paymentId, reason: "no_device_identified" },
      },
      d.executor
    );
    return { outcome: "AWAITING_DEVICE" };
  }
  if (row.session.deviceIdentityStatus === "REJECTED") return { outcome: "DEVICE_REJECTED", code: row.session.deviceCheckCode ?? "REJECTED" };

  if (row.session.deviceIdentityStatus === "CLAIMED") {
    const verified = await verifyClaimedDevice(row.session.id, d);
    if (verified.outcome !== "VERIFIED") return verified.outcome === "REJECTED" ? { outcome: "DEVICE_REJECTED", code: verified.code } : { outcome: "DEVICE_UNVERIFIED", code: verified.code };
  }

  try {
    const result = await d.activate(
      { wifiSessionId: row.session.id, paymentId },
      { executor: d.executor, ...(d.gatewayProvider ? { provider: d.gatewayProvider } : {}), now: d.now }
    );
    if (!("errorCode" in result)) return { outcome: result.outcome, simulated: result.simulated };
    // Payment stays SUCCESS; the session stays PENDING_AUTHORIZATION (retryable) or FAILED.
    return { outcome: "ACTIVATION_FAILED", errorCode: result.errorCode, retryable: result.outcome === "FAILED_RETRYABLE" };
  } catch (err) {
    const code = err instanceof ProvisioningError ? err.code : (err as { code?: string })?.code ?? "ACTIVATION_ERROR";
    return { outcome: "ACTIVATION_FAILED", errorCode: String(code).slice(0, 64), retryable: code === "OPERATION_IN_PROGRESS" };
  }
}

/**
 * Asks the gateway to confirm a captive-portal device claim. Updates the session's device status:
 * VERIFIED (labelled with who verified it), REJECTED, or left CLAIMED when verification is not possible
 * yet (e.g. the simulated gateway has no router visibility). Never verifies on DSH's own authority.
 */
export async function verifyClaimedDevice(
  wifiSessionId: string,
  d: ResolvedPaymentDeps
): Promise<{ outcome: "VERIFIED" | "REJECTED" | "UNAVAILABLE"; code: string }> {
  const [session] = await d.executor.select().from(wifiSessions).where(eq(wifiSessions.id, wifiSessionId)).limit(1);
  if (!session || !session.clientMac) return { outcome: "UNAVAILABLE", code: "NO_DEVICE" };
  if (session.deviceIdentityStatus === "VERIFIED") return { outcome: "VERIFIED", code: "VERIFIED" };
  if (session.deviceIdentityStatus === "REJECTED") return { outcome: "REJECTED", code: session.deviceCheckCode ?? "REJECTED" };

  // A device can hold only one active pass: wait (don't reject) until its current pass ends.
  const [busy] = await d.executor
    .select({ id: wifiSessions.id })
    .from(wifiSessions)
    .where(and(eq(wifiSessions.clientMac, session.clientMac), eq(wifiSessions.status, "ACTIVE")))
    .limit(1);
  let outcome: "VERIFIED" | "REJECTED" | "UNAVAILABLE";
  let code: string;
  let verifiedBy: string | null = null;
  if (busy) {
    outcome = "UNAVAILABLE";
    code = "DEVICE_HAS_ACTIVE_SESSION";
  } else {
    try {
      const verifier = d.getDeviceVerifier();
      const guest = (await d.executor.select({ identity: guestCheckouts.hotspotIdentity }).from(guestCheckouts).where(eq(guestCheckouts.wifiSessionId, session.id)).limit(1))[0];
      const result = await verifier.verifyDevice({ wifiSessionId: session.id, macAddress: session.clientMac, ipAddress: session.clientIp, hotspotIdentity: guest?.identity ?? null });
      outcome = result.outcome;
      code = result.code.slice(0, 64);
      verifiedBy = result.simulated ? "simulated" : result.mode;
    } catch (err) {
      outcome = "UNAVAILABLE";
      code = String((err as { code?: string })?.code ?? "VERIFIER_ERROR").slice(0, 64);
    }
  }

  const now = d.now();
  await d.executor
    .update(wifiSessions)
    .set(
      outcome === "VERIFIED"
        ? { deviceIdentityStatus: "VERIFIED", deviceVerifiedAt: now, deviceVerifiedBy: verifiedBy, deviceCheckedAt: now, deviceCheckCode: code, updatedAt: now }
        : outcome === "REJECTED"
          ? { deviceIdentityStatus: "REJECTED", deviceCheckedAt: now, deviceCheckCode: code, updatedAt: now }
          : { deviceCheckedAt: now, deviceCheckCode: code }
    )
    .where(and(eq(wifiSessions.id, session.id), eq(wifiSessions.deviceIdentityStatus, "CLAIMED")));
  if (outcome !== "UNAVAILABLE" || session.deviceCheckCode !== code) {
    await recordSecurityAudit(
      {
        actorUserId: null,
        action: outcome === "VERIFIED" ? "wifi.device.verified" : outcome === "REJECTED" ? "wifi.device.rejected" : "wifi.device.unverified",
        entityType: "wifi_session",
        entityId: session.id,
        ipAddress: null,
        metadata: { code, verifiedBy, device: maskMac(session.clientMac) },
      },
      d.executor
    );
  }
  return { outcome, code };
}

async function afterVerified(paymentId: string, d: ResolvedPaymentDeps, deps: PaymentFlowDeps): Promise<HandoffResult> {
  try {
    await d.onPaymentSucceeded(paymentId);
  } catch (err) {
    // A receipt or SMS problem must never affect the confirmed payment or the activation.
    console.warn(`[mpesa] receipt hook failed for a verified payment: ${err instanceof Error ? err.name : "error"}`);
  }
  return handoffVerifiedPayment(paymentId, deps);
}

async function processClaimed(attempt: PaymentAttempt, d: ResolvedPaymentDeps, deps: PaymentFlowDeps): Promise<ReconcileResult> {
  if (attempt.requestState !== "ACCEPTED" || !attempt.checkoutRequestId) return settleUnqueryable(attempt, d);

  let query: StkQueryOutcome | { kind: "ERROR"; code: string };
  try {
    query = await d.getClient().stkQuery(attempt.checkoutRequestId);
  } catch (err) {
    query = { kind: "ERROR", code: toMpesaError(err).code };
  }
  const result = await applyQueryOutcome(attempt, query, d);
  if (result.outcome === "SUCCESS") return { ...result, handoff: await afterVerified(result.paymentId, d, deps) };
  return result;
}

/** Verifies one attempt now if it is due and not being processed elsewhere (used after a callback). */
export async function reconcileAttempt(attemptId: string, deps: PaymentFlowDeps = {}): Promise<ReconcileResult> {
  const d = resolvePaymentDeps(deps);
  const [claimed] = await claimDueAttempts(d, { attemptId, limit: 1 });
  if (!claimed) return { attemptId, outcome: "SKIPPED", reason: "not due, already settled or being processed" };
  return processClaimed(claimed, d, deps);
}

/** One reconciliation pass over every due attempt. Safe to run from several instances at once. */
export async function runReconciliationCycle(deps: PaymentFlowDeps & { limit?: number } = {}): Promise<ReconcileResult[]> {
  const d = resolvePaymentDeps(deps);
  const claimed = await claimDueAttempts(d, { limit: deps.limit ?? 20 });
  const results: ReconcileResult[] = [];
  for (const attempt of claimed) {
    try {
      results.push(await processClaimed(attempt, d, deps));
    } catch (err) {
      // The lease expires and the attempt is retried; nothing was decided.
      console.error(`[mpesa] reconciliation error: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
      results.push({ attemptId: attempt.id, outcome: "SKIPPED", reason: "processing error" });
    }
  }
  return results;
}

/**
 * Retries gateway activation for paid sessions that have a device but are not active yet (e.g. the
 * process stopped right after the payment was verified, or the gateway was briefly unavailable).
 * Uses the attempt history in `wifi_gateway_attempts` for backoff, so it is restart-safe.
 */
export async function runActivationSweep(deps: PaymentFlowDeps & { limit?: number; retryBackoffMs?: number[]; deviceRecheckMs?: number } = {}): Promise<Array<{ paymentId: string; handoff: HandoffResult }>> {
  const d = resolvePaymentDeps(deps);
  const backoffMs = deps.retryBackoffMs ?? [30_000, 60_000, 120_000, 300_000];
  const candidates = await d.executor
    .select({ paymentId: payments.id, sessionId: wifiSessions.id, deviceStatus: wifiSessions.deviceIdentityStatus, deviceCheckedAt: wifiSessions.deviceCheckedAt })
    .from(wifiSessions)
    .innerJoin(payments, eq(payments.wifiSessionId, wifiSessions.id))
    .where(
      and(
        eq(wifiSessions.status, "PENDING_AUTHORIZATION"),
        eq(payments.status, "SUCCESS"),
        isNotNull(wifiSessions.clientMac),
        inArray(wifiSessions.deviceIdentityStatus, ["CLAIMED", "VERIFIED"])
      )
    )
    .orderBy(asc(wifiSessions.updatedAt))
    .limit(deps.limit ?? 20);

  const out: Array<{ paymentId: string; handoff: HandoffResult }> = [];
  const deviceRecheckMs = deps.deviceRecheckMs ?? 60_000;
  for (const c of candidates) {
    // Unverified devices are re-checked at most once a minute.
    if (c.deviceStatus === "CLAIMED" && c.deviceCheckedAt && d.now().getTime() - c.deviceCheckedAt.getTime() < deviceRecheckMs) continue;
    const history = await d.executor
      .select({ status: wifiGatewayAttempts.status, completedAt: wifiGatewayAttempts.completedAt })
      .from(wifiGatewayAttempts)
      .where(and(eq(wifiGatewayAttempts.wifiSessionId, c.sessionId), eq(wifiGatewayAttempts.operation, "PROVISION")))
      .orderBy(desc(wifiGatewayAttempts.attemptNumber));
    if (history.some((h) => h.status === "PENDING")) continue;
    const last = history[0];
    if (last?.completedAt) {
      const wait = backoffMs[Math.min(history.length - 1, backoffMs.length - 1)];
      if (d.now().getTime() - last.completedAt.getTime() < wait) continue;
    }
    out.push({ paymentId: c.paymentId, handoff: await handoffVerifiedPayment(c.paymentId, deps) });
  }
  return out;
}

/** Counts for admin diagnostics. */
export async function paymentReconciliationSummary(executor: DbExecutor) {
  const rows = await executor
    .select({
      pending: sql<number>`count(*) filter (where ${paymentAttempts.status} = 'PENDING' and not ${paymentAttempts.needsReview})`.mapWith(Number),
      needsReview: sql<number>`count(*) filter (where ${paymentAttempts.status} = 'PENDING' and ${paymentAttempts.needsReview})`.mapWith(Number),
      uncertain: sql<number>`count(*) filter (where ${paymentAttempts.status} = 'PENDING' and ${paymentAttempts.requestState} in ('SUBMITTING','SUBMIT_UNCERTAIN'))`.mapWith(Number),
      succeeded: sql<number>`count(*) filter (where ${paymentAttempts.status} = 'SUCCESS')`.mapWith(Number),
    })
    .from(paymentAttempts);
  return rows[0];
}
