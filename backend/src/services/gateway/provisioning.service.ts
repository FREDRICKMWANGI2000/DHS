import { and, asc, desc, eq, inArray, lte, max, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import {
  payments,
  wifiGatewayAttempts,
  wifiPackages,
  wifiSessions,
  WifiGatewayAttempt,
} from "../../db/schema";
import { DbExecutor, recordSecurityAudit } from "../auth/audit.service";
import { hasPermission } from "../auth/permissions";
import { SafeAuthenticatedUser } from "../auth/session.service";
import { runAtomicTransaction } from "../auth/verification.service";
import { GatewayError, toGatewayError } from "./gateway.errors";
import { getDefaultGatewayProvider } from "./gateway.factory";
import { GatewayProvider, MIN_RECONNECT_SECONDS, RevokeReason } from "./gateway.types";
import { forgetConnectivity, recordConnectivity } from "./connectivity";

/**
 * Moves paid Wi-Fi sessions through network activation:
 *
 *   PENDING_PAYMENT ──(verified, successful payment)──▶ PENDING_AUTHORIZATION ──(gateway ok)──▶ ACTIVE
 *                                                              │
 *                                         gateway failure ─────┤ stays PENDING_AUTHORIZATION (retryable)
 *                                                              └▶ FAILED (permanent, or attempts exhausted)
 *
 * Rules:
 * - Payment state (`payments.status`) and access state (`wifi_sessions.status`) stay separate. This
 *   service only reads payments; it never marks a payment successful.
 * - A session becomes ACTIVE only after the gateway confirms provisioning. A failed or interrupted
 *   gateway call never produces ACTIVE.
 * - Every gateway call is recorded in `wifi_gateway_attempts` before it is made, so an interruption
 *   (crash, restart) is visible afterwards and can be retried safely; providers are idempotent per session.
 * - These are internal, trusted functions. No HTTP route lets a customer call them. The future M-Pesa
 *   callback handler calls `activatePaidWifiSession` after it has verified the payment.
 */

export type ProvisioningErrorCode =
  | "INVALID_REQUEST"
  | "SESSION_NOT_FOUND"
  | "PAYMENT_NOT_FOUND"
  | "PAYMENT_SESSION_MISMATCH"
  | "PAYMENT_NOT_SUCCESSFUL"
  | "PAYMENT_AMOUNT_MISMATCH"
  | "INVALID_SESSION_STATE"
  | "PACKAGE_NOT_FOUND"
  | "PACKAGE_INACTIVE"
  | "PACKAGE_NOT_PROVISIONABLE"
  | "DEVICE_MAC_MISSING"
  | "DEVICE_NOT_VERIFIED"
  | "OPERATION_IN_PROGRESS"
  | "PROVISIONING_DISABLED"
  | "PASS_EXPIRED"
  | "RECONNECT_NOT_SUPPORTED"
  | "FORBIDDEN";

export class ProvisioningError extends Error {
  constructor(public readonly code: ProvisioningErrorCode, message: string) {
    super(message);
    this.name = "ProvisioningError";
  }
}

export const DEFAULT_MAX_PROVISION_ATTEMPTS = 5;
/** A PENDING attempt older than this is treated as interrupted (process crashed mid-call). */
export const DEFAULT_STALE_ATTEMPT_MS = 2 * 60_000;

export interface GatewayServiceDeps {
  executor?: DbExecutor;
  provider?: GatewayProvider;
  now?: () => Date;
  maxAttempts?: number;
  staleAttemptMs?: number;
  ipAddress?: string | null;
}

interface ResolvedDeps {
  executor: DbExecutor;
  provider: GatewayProvider;
  now: () => Date;
  maxAttempts: number;
  staleAttemptMs: number;
  ipAddress: string | null;
}

function resolveDeps(deps: GatewayServiceDeps): ResolvedDeps {
  return {
    executor: deps.executor ?? db,
    // Throws GatewayError for invalid / not-implemented configuration before anything is changed.
    provider: deps.provider ?? getDefaultGatewayProvider(),
    now: deps.now ?? (() => new Date()),
    maxAttempts: deps.maxAttempts ?? DEFAULT_MAX_PROVISION_ATTEMPTS,
    staleAttemptMs: deps.staleAttemptMs ?? DEFAULT_STALE_ATTEMPT_MS,
    ipAddress: deps.ipAddress ?? null,
  };
}

const activationInputSchema = z.object({ wifiSessionId: z.uuid(), paymentId: z.uuid() });

export type ActivationOutcome =
  | {
      outcome: "ACTIVATED" | "ALREADY_ACTIVE";
      sessionStatus: "ACTIVE";
      gatewayReference: string | null;
      expiresAt: Date | null;
      attemptNumber: number | null;
      gatewayMode: string;
      simulated: boolean;
    }
  | {
      outcome: "FAILED_RETRYABLE" | "FAILED_PERMANENT";
      sessionStatus: "PENDING_AUTHORIZATION" | "FAILED";
      errorCode: string;
      attemptNumber: number;
      gatewayMode: string;
      simulated: boolean;
    };

const safeMessage = (message: string) => message.slice(0, 500);

/** Marks PENDING attempts older than the stale window as interrupted; refuses if a fresh one exists. */
async function settleInFlightAttempts(
  tx: DbExecutor,
  wifiSessionId: string,
  operation: WifiGatewayAttempt["operation"],
  d: ResolvedDeps
): Promise<void> {
  const pending = await tx
    .select()
    .from(wifiGatewayAttempts)
    .where(
      and(
        eq(wifiGatewayAttempts.wifiSessionId, wifiSessionId),
        eq(wifiGatewayAttempts.operation, operation),
        eq(wifiGatewayAttempts.status, "PENDING")
      )
    );
  for (const attempt of pending) {
    if (d.now().getTime() - attempt.requestedAt.getTime() < d.staleAttemptMs) {
      throw new ProvisioningError("OPERATION_IN_PROGRESS", "A gateway operation for this session is already in progress.");
    }
    await tx
      .update(wifiGatewayAttempts)
      .set({
        status: "FAILED",
        errorCode: "INTERRUPTED",
        errorMessage: "The gateway operation was interrupted before its result was recorded.",
        retryable: true,
        completedAt: d.now(),
      })
      .where(eq(wifiGatewayAttempts.id, attempt.id));
  }
}

async function nextAttemptNumber(
  tx: DbExecutor,
  wifiSessionId: string,
  operation: WifiGatewayAttempt["operation"]
): Promise<number> {
  const [row] = await tx
    .select({ n: max(wifiGatewayAttempts.attemptNumber) })
    .from(wifiGatewayAttempts)
    .where(and(eq(wifiGatewayAttempts.wifiSessionId, wifiSessionId), eq(wifiGatewayAttempts.operation, operation)));
  return (row?.n ?? 0) + 1;
}

async function countFailedAttempts(tx: DbExecutor, wifiSessionId: string): Promise<number> {
  const rows = await tx
    .select({ id: wifiGatewayAttempts.id })
    .from(wifiGatewayAttempts)
    .where(
      and(
        eq(wifiGatewayAttempts.wifiSessionId, wifiSessionId),
        eq(wifiGatewayAttempts.operation, "PROVISION"),
        eq(wifiGatewayAttempts.status, "FAILED")
      )
    );
  return rows.length;
}

/**
 * Activates internet access for a Wi-Fi session whose payment has already been verified.
 * Idempotent: calling it again for an ACTIVE session returns ALREADY_ACTIVE without touching the gateway.
 * Throws ProvisioningError when preconditions fail (nothing is changed in that case).
 */
export async function activatePaidWifiSession(
  input: { wifiSessionId: string; paymentId: string },
  deps: GatewayServiceDeps = {}
): Promise<ActivationOutcome> {
  const parsed = activationInputSchema.safeParse(input);
  if (!parsed.success) throw new ProvisioningError("INVALID_REQUEST", "A valid Wi-Fi session ID and payment ID are required.");
  const { wifiSessionId, paymentId } = parsed.data;
  const d = resolveDeps(deps);
  const { provider } = d;

  // ── Phase A: verify everything and record the attempt, under a row lock on the session ──────
  const prepared = await runAtomicTransaction(d.executor, async (tx) => {
    const [session] = await tx.select().from(wifiSessions).where(eq(wifiSessions.id, wifiSessionId)).for("update");
    if (!session) throw new ProvisioningError("SESSION_NOT_FOUND", "Wi-Fi session not found.");

    const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId));
    if (!payment) throw new ProvisioningError("PAYMENT_NOT_FOUND", "Payment not found.");
    if (payment.wifiSessionId !== session.id) {
      throw new ProvisioningError("PAYMENT_SESSION_MISMATCH", "This payment does not belong to this Wi-Fi session.");
    }
    if (payment.status !== "SUCCESS") {
      throw new ProvisioningError("PAYMENT_NOT_SUCCESSFUL", "The payment has not been verified as successful.");
    }
    if (Number(payment.amount) !== Number(session.amountSnapshot) || payment.currency !== session.currency) {
      throw new ProvisioningError("PAYMENT_AMOUNT_MISMATCH", "The payment amount does not match the Wi-Fi package price.");
    }

    if (session.status === "ACTIVE") {
      const [succeeded] = await tx
        .select()
        .from(wifiGatewayAttempts)
        .where(
          and(
            eq(wifiGatewayAttempts.wifiSessionId, session.id),
            eq(wifiGatewayAttempts.operation, "PROVISION"),
            eq(wifiGatewayAttempts.status, "SUCCEEDED")
          )
        );
      if (succeeded) {
        return { kind: "already" as const, session, succeeded };
      }
      throw new ProvisioningError("INVALID_SESSION_STATE", "The session is active but has no recorded gateway activation.");
    }
    if (session.status !== "PENDING_PAYMENT" && session.status !== "PENDING_AUTHORIZATION") {
      throw new ProvisioningError("INVALID_SESSION_STATE", `A ${session.status} session cannot be activated.`);
    }

    // A provider with provisioning switched off (e.g. RouterOS flags off) is never asked; no attempt is recorded.
    if (provider.provisioningEnabled === false) {
      throw new ProvisioningError("PROVISIONING_DISABLED", "Gateway provisioning is disabled; the paid session keeps waiting.");
    }

    const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.id, session.packageId));
    if (!pkg) throw new ProvisioningError("PACKAGE_NOT_FOUND", "The Wi-Fi package no longer exists.");
    if (!pkg.isActive) throw new ProvisioningError("PACKAGE_INACTIVE", "The Wi-Fi package is not active.");
    if (!pkg.gatewayProfileName) {
      throw new ProvisioningError("PACKAGE_NOT_PROVISIONABLE", "The Wi-Fi package has no gateway profile configured.");
    }
    if (!session.clientMac) throw new ProvisioningError("DEVICE_MAC_MISSING", "The session has no device MAC address.");
    // A MAC from the captive portal is only a claim: access is granted only to a gateway-verified device.
    if (session.deviceIdentityStatus !== "VERIFIED") {
      throw new ProvisioningError("DEVICE_NOT_VERIFIED", "The session's device has not been verified by the gateway.");
    }
    // A real gateway only accepts a verification it made itself, never a simulated one.
    if (!provider.simulated && session.deviceVerifiedBy !== provider.mode) {
      throw new ProvisioningError("DEVICE_NOT_VERIFIED", "The session's device was not verified by this gateway.");
    }

    await settleInFlightAttempts(tx, session.id, "PROVISION", d);
    if ((await countFailedAttempts(tx, session.id)) >= d.maxAttempts) {
      throw new ProvisioningError("INVALID_SESSION_STATE", "Gateway activation attempts for this session are exhausted.");
    }

    // Verified, successful payment: the session is now paid and waiting for network authorization.
    if (session.status === "PENDING_PAYMENT") {
      await tx
        .update(wifiSessions)
        .set({ status: "PENDING_AUTHORIZATION", updatedAt: d.now() })
        .where(eq(wifiSessions.id, session.id));
    }

    const attemptNumber = await nextAttemptNumber(tx, session.id, "PROVISION");
    const [attempt] = await tx
      .insert(wifiGatewayAttempts)
      .values({
        wifiSessionId: session.id,
        paymentId: payment.id,
        operation: "PROVISION",
        attemptNumber,
        status: "PENDING",
        gatewayMode: provider.mode,
        simulated: provider.simulated,
        requestedAt: d.now(),
      })
      .returning();

    return { kind: "provision" as const, session, pkg, attempt };
  });

  if (prepared.kind === "already") {
    return {
      outcome: "ALREADY_ACTIVE",
      sessionStatus: "ACTIVE",
      gatewayReference: prepared.session.gatewayReference,
      expiresAt: prepared.session.expiresAt,
      attemptNumber: prepared.succeeded.attemptNumber,
      gatewayMode: prepared.succeeded.gatewayMode,
      simulated: prepared.succeeded.simulated,
    };
  }

  const { session, pkg, attempt } = prepared;

  // ── Phase B: talk to the gateway, outside any database transaction ──────────────────────────
  let result: Awaited<ReturnType<GatewayProvider["provisionAccess"]>> | null = null;
  let failure: GatewayError | null = null;
  try {
    result = await provider.provisionAccess({
      wifiSessionId: session.id,
      customerId: session.customerId,
      macAddress: session.clientMac!,
      clientIp: session.clientIp,
      packageId: pkg.id,
      packageSlug: pkg.slug,
      gatewayProfileName: pkg.gatewayProfileName!,
      // The customer paid for the duration snapshotted at purchase time.
      durationMinutes: session.durationMinutesSnapshot,
      downloadLimitKbps: pkg.downloadLimitKbps,
      uploadLimitKbps: pkg.uploadLimitKbps,
    });
    if (result.mode !== provider.mode || result.simulated !== provider.simulated || result.expiresAt <= result.activatedAt) {
      throw new GatewayError("GATEWAY_INTERNAL_ERROR", "The gateway returned an inconsistent activation result.", true);
    }
  } catch (err) {
    failure = toGatewayError(err);
    result = null;
  }

  // ── Phase C: record the outcome ────────────────────────────────────────────────────────────────
  if (result) {
    const activated = result;
    const stillPending = await runAtomicTransaction(d.executor, async (tx) => {
      const updated = await tx
        .update(wifiSessions)
        .set({
          status: "ACTIVE",
          authorizedAt: d.now(),
          startedAt: activated.activatedAt,
          expiresAt: activated.expiresAt,
          gatewayReference: activated.gatewayReference,
          updatedAt: d.now(),
        })
        .where(and(eq(wifiSessions.id, session.id), eq(wifiSessions.status, "PENDING_AUTHORIZATION")))
        .returning({ id: wifiSessions.id });

      if (updated.length === 0) {
        await tx
          .update(wifiGatewayAttempts)
          .set({
            status: "FAILED",
            errorCode: "SESSION_STATE_CHANGED",
            errorMessage: "The session changed while the gateway was being provisioned; access was withdrawn.",
            retryable: false,
            gatewayReference: activated.gatewayReference,
            completedAt: d.now(),
          })
          .where(eq(wifiGatewayAttempts.id, attempt.id));
        return false;
      }

      await tx
        .update(wifiGatewayAttempts)
        .set({ status: "SUCCEEDED", gatewayReference: activated.gatewayReference, completedAt: d.now() })
        .where(eq(wifiGatewayAttempts.id, attempt.id));
      await recordSecurityAudit(
        {
          actorUserId: null,
          action: "wifi.gateway.provision.succeeded",
          entityType: "wifi_session",
          entityId: session.id,
          ipAddress: d.ipAddress,
          metadata: {
            paymentId: attempt.paymentId,
            attemptNumber: attempt.attemptNumber,
            gatewayMode: provider.mode,
            simulated: provider.simulated,
            gatewayReference: activated.gatewayReference,
            created: activated.created,
          },
        },
        tx
      );
      return true;
    });

    if (stillPending) {
      if (!provider.simulated) recordConnectivity(session.id, "CONNECTED", "PROVISIONED", d.now());
      return {
        outcome: "ACTIVATED",
        sessionStatus: "ACTIVE",
        gatewayReference: activated.gatewayReference,
        expiresAt: activated.expiresAt,
        attemptNumber: attempt.attemptNumber,
        gatewayMode: provider.mode,
        simulated: provider.simulated,
      };
    }
    // The session was revoked/changed meanwhile: do not leave access behind on the gateway.
    await provider.revokeAccess({ wifiSessionId: session.id, reason: "OTHER" }).catch(() => undefined);
    throw new ProvisioningError("INVALID_SESSION_STATE", "The session changed during activation; access was not granted.");
  }

  const error = failure!;
  const permanent = await runAtomicTransaction(d.executor, async (tx) => {
    await tx
      .update(wifiGatewayAttempts)
      .set({
        status: "FAILED",
        errorCode: error.code,
        errorMessage: safeMessage(error.message),
        retryable: error.retryable,
        completedAt: d.now(),
      })
      .where(eq(wifiGatewayAttempts.id, attempt.id));

    const failedCount = await countFailedAttempts(tx, session.id);
    const isPermanent = !error.retryable || failedCount >= d.maxAttempts;
    if (isPermanent) {
      await tx
        .update(wifiSessions)
        .set({ status: "FAILED", updatedAt: d.now() })
        .where(and(eq(wifiSessions.id, session.id), eq(wifiSessions.status, "PENDING_AUTHORIZATION")));
    }
    await recordSecurityAudit(
      {
        actorUserId: null,
        action: "wifi.gateway.provision.failed",
        entityType: "wifi_session",
        entityId: session.id,
        ipAddress: d.ipAddress,
        metadata: {
          paymentId: attempt.paymentId,
          attemptNumber: attempt.attemptNumber,
          gatewayMode: provider.mode,
          simulated: provider.simulated,
          errorCode: error.code,
          retryable: error.retryable,
          sessionMarkedFailed: isPermanent,
        },
      },
      tx
    );
    return isPermanent;
  });

  return {
    outcome: permanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE",
    sessionStatus: permanent ? "FAILED" : "PENDING_AUTHORIZATION",
    errorCode: error.code,
    attemptNumber: attempt.attemptNumber,
    gatewayMode: provider.mode,
    simulated: provider.simulated,
  };
}

/** Who is asking for a revocation: the system itself (expiry, payment reversal) or a signed-in user. */
export type GatewayActor = { type: "system" } | { type: "user"; user: SafeAuthenticatedUser };

export type RevocationOutcome =
  | { outcome: "REVOKED" | "ALREADY_INACTIVE"; sessionStatus: "REVOKED" | "EXPIRED"; gatewayMode: string; simulated: boolean }
  /** DSH has ended the session; removing it from the router failed and is retried by the lifecycle worker. */
  | { outcome: "CLEANUP_PENDING"; sessionStatus: "REVOKED" | "EXPIRED"; errorCode: string; gatewayMode: string; simulated: boolean };

/** Cleanup retry backoff after failed router cleanups (ms), by number of failures so far. */
export const CLEANUP_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];

/** Resolves the provider without throwing (lifecycle work must never stop because the gateway is misconfigured). */
function tryProvider(deps: GatewayServiceDeps): { provider: GatewayProvider | null; error: GatewayError | null } {
  if (deps.provider) return { provider: deps.provider, error: null };
  try {
    return { provider: getDefaultGatewayProvider(), error: null };
  } catch (err) {
    return { provider: null, error: toGatewayError(err) };
  }
}

function resolveLifecycleDeps(deps: GatewayServiceDeps) {
  return {
    executor: deps.executor ?? db,
    now: deps.now ?? (() => new Date()),
    staleAttemptMs: deps.staleAttemptMs ?? DEFAULT_STALE_ATTEMPT_MS,
    ipAddress: deps.ipAddress ?? null,
    ...tryProvider(deps),
  };
}
type LifecycleDeps = ReturnType<typeof resolveLifecycleDeps>;

/** True when the session was provisioned by this provider and its router entries were not yet removed. */
async function needsRouterCleanup(executor: DbExecutor, wifiSessionId: string, mode: string): Promise<boolean> {
  const rows = await executor
    .select({ operation: wifiGatewayAttempts.operation, status: wifiGatewayAttempts.status, gatewayMode: wifiGatewayAttempts.gatewayMode })
    .from(wifiGatewayAttempts)
    .where(and(eq(wifiGatewayAttempts.wifiSessionId, wifiSessionId), eq(wifiGatewayAttempts.status, "SUCCEEDED")));
  return rows.some((r) => r.operation === "PROVISION" && r.gatewayMode === mode) && !rows.some((r) => r.operation === "REVOKE");
}

/**
 * Ends a session in DSH (the authority) in one locked transaction. Idempotent: an ended session is
 * reported as such. With `onlyIfDue`, nothing happens unless the paid time is over.
 */
async function endSessionInDsh(
  wifiSessionId: string,
  finalStatus: "EXPIRED" | "REVOKED",
  reason: RevokeReason,
  actorUserId: string | null,
  d: LifecycleDeps,
  opts: { onlyIfDue: boolean }
): Promise<{ kind: "ended" | "inactive"; status: "EXPIRED" | "REVOKED" } | { kind: "skipped" }> {
  return runAtomicTransaction(d.executor, async (tx) => {
    const [session] = await tx.select().from(wifiSessions).where(eq(wifiSessions.id, wifiSessionId)).for("update");
    if (!session) throw new ProvisioningError("SESSION_NOT_FOUND", "Wi-Fi session not found.");
    if (session.status === "REVOKED" || session.status === "EXPIRED") return { kind: "inactive" as const, status: session.status };
    if (session.status !== "ACTIVE") {
      if (opts.onlyIfDue) return { kind: "skipped" as const };
      throw new ProvisioningError("INVALID_SESSION_STATE", `A ${session.status} session has no access to revoke.`);
    }
    if (opts.onlyIfDue && (!session.expiresAt || session.expiresAt.getTime() > d.now().getTime())) return { kind: "skipped" as const };
    await tx.update(wifiSessions).set({ status: finalStatus, updatedAt: d.now() }).where(and(eq(wifiSessions.id, session.id), eq(wifiSessions.status, "ACTIVE")));
    await recordSecurityAudit(
      {
        actorUserId,
        action: finalStatus === "EXPIRED" ? "wifi.session.expired" : "wifi.session.revoked",
        entityType: "wifi_session",
        entityId: session.id,
        ipAddress: d.ipAddress,
        metadata: {
          reason,
          expiresAt: session.expiresAt?.toISOString() ?? null,
          // How late the expiry was processed (backend or worker downtime); the pass was never extended.
          ...(finalStatus === "EXPIRED" && session.expiresAt ? { processedLateMs: Math.max(0, d.now().getTime() - session.expiresAt.getTime()) } : {}),
        },
      },
      tx
    );
    return { kind: "ended" as const, status: finalStatus };
  });
}

/**
 * Removes an ended session's router entries (login, user, cookies), recorded as a REVOKE attempt.
 * Never changes the session's status. Safe to repeat and to run from several workers.
 */
export async function cleanupEndedSessionAccess(
  wifiSessionId: string,
  reason: RevokeReason,
  deps: GatewayServiceDeps & { actorUserId?: string | null } = {}
): Promise<{ outcome: "CLEANED" | "NOT_NEEDED" | "PENDING"; errorCode?: string }> {
  const d = resolveLifecycleDeps(deps);
  forgetConnectivity(wifiSessionId);
  if (!d.provider) return { outcome: "PENDING", errorCode: d.error?.code ?? "GATEWAY_CONFIG_INVALID" };
  const provider = d.provider;
  let attempt: WifiGatewayAttempt;
  try {
    const prepared = await runAtomicTransaction(d.executor, async (tx) => {
      const [session] = await tx.select({ status: wifiSessions.status }).from(wifiSessions).where(eq(wifiSessions.id, wifiSessionId)).for("update");
      if (!session) throw new ProvisioningError("SESSION_NOT_FOUND", "Wi-Fi session not found.");
      // Cleanup is only for sessions DSH has already ended: it can never end an active one by mistake.
      if (session.status !== "EXPIRED" && session.status !== "REVOKED") return null;
      if (!(await needsRouterCleanup(tx, wifiSessionId, provider.mode))) return null;
      await settleInFlightAttempts(tx, wifiSessionId, "REVOKE", { ...d, provider, maxAttempts: 0 });
      const [row] = await tx
        .insert(wifiGatewayAttempts)
        .values({ wifiSessionId, operation: "REVOKE", attemptNumber: await nextAttemptNumber(tx, wifiSessionId, "REVOKE"), status: "PENDING", gatewayMode: provider.mode, simulated: provider.simulated, requestedAt: d.now() })
        .returning();
      return row;
    });
    if (!prepared) return { outcome: "NOT_NEEDED" };
    attempt = prepared;
  } catch (err) {
    if (err instanceof ProvisioningError && err.code === "OPERATION_IN_PROGRESS") return { outcome: "PENDING", errorCode: "OPERATION_IN_PROGRESS" };
    throw err;
  }

  let failure: GatewayError | null = null;
  try {
    await provider.revokeAccess({ wifiSessionId, reason });
  } catch (err) {
    failure = toGatewayError(err);
  }
  await runAtomicTransaction(d.executor, async (tx) => {
    await tx
      .update(wifiGatewayAttempts)
      .set(failure ? { status: "FAILED", errorCode: failure.code, errorMessage: safeMessage(failure.message), retryable: true, completedAt: d.now() } : { status: "SUCCEEDED", completedAt: d.now() })
      .where(eq(wifiGatewayAttempts.id, attempt.id));
    await recordSecurityAudit(
      {
        actorUserId: deps.actorUserId ?? null,
        action: failure ? "wifi.gateway.revoke.failed" : "wifi.gateway.revoke.succeeded",
        entityType: "wifi_session",
        entityId: wifiSessionId,
        ipAddress: d.ipAddress,
        metadata: { reason, attemptNumber: attempt.attemptNumber, gatewayMode: provider.mode, simulated: provider.simulated, ...(failure ? { errorCode: failure.code, retryable: failure.retryable } : {}) },
      },
      tx
    );
  });
  return failure ? { outcome: "PENDING", errorCode: failure.code } : { outcome: "CLEANED" };
}

/**
 * Withdraws network access for a session. DSH is the authority: the session is marked REVOKED/EXPIRED
 * first (so nothing can treat it as valid any more), then its router entries are removed. If the
 * router is unreachable the outcome is CLEANUP_PENDING and the lifecycle worker retries the cleanup;
 * the session is never left looking ACTIVE.
 *
 * Users need `wifi:manage_sessions` (ADMIN / SUPER_ADMIN). Customers and staff cannot revoke access,
 * including on their own sessions.
 */
export async function revokeWifiSessionAccess(
  input: { wifiSessionId: string; reason: RevokeReason; actor: GatewayActor },
  deps: GatewayServiceDeps = {}
): Promise<RevocationOutcome> {
  const id = z.uuid().safeParse(input.wifiSessionId);
  if (!id.success) throw new ProvisioningError("INVALID_REQUEST", "A valid Wi-Fi session ID is required.");
  if (input.actor.type === "user" && !hasPermission(input.actor.user, "wifi:manage_sessions")) {
    throw new ProvisioningError("FORBIDDEN", "You do not have permission to change Wi-Fi access.");
  }
  const d = resolveLifecycleDeps(deps);
  const actorUserId = input.actor.type === "user" ? input.actor.user.id : null;
  const finalStatus = input.reason === "EXPIRED" ? ("EXPIRED" as const) : ("REVOKED" as const);
  const ended = await endSessionInDsh(id.data, finalStatus, input.reason, actorUserId, d, { onlyIfDue: false });
  if (ended.kind === "skipped") throw new ProvisioningError("INVALID_SESSION_STATE", "The session has no access to revoke.");
  const mode = d.provider?.mode ?? "unknown";
  const simulated = d.provider?.simulated ?? false;
  const cleanup = await cleanupEndedSessionAccess(id.data, input.reason, { ...deps, actorUserId });
  if (cleanup.outcome === "PENDING") return { outcome: "CLEANUP_PENDING", sessionStatus: ended.status, errorCode: cleanup.errorCode ?? "CLEANUP_PENDING", gatewayMode: mode, simulated };
  if (ended.kind === "inactive") return { outcome: "ALREADY_INACTIVE", sessionStatus: ended.status, gatewayMode: mode, simulated };
  return { outcome: "REVOKED", sessionStatus: ended.status, gatewayMode: mode, simulated };
}

/**
 * Ends every ACTIVE session whose paid wall-clock time is over (expires_at <= now), then removes its
 * router access. Idempotent and safe to run concurrently: each session is ended under a row lock and
 * only while still ACTIVE and due. Late processing (after downtime) never extends anything.
 */
export async function expireDueWifiSessions(
  deps: GatewayServiceDeps & { limit?: number } = {}
): Promise<Array<{ wifiSessionId: string; result: RevocationOutcome | { outcome: "SKIPPED"; reason: string } }>> {
  const d = resolveLifecycleDeps(deps);
  const due = await d.executor
    .select({ id: wifiSessions.id })
    .from(wifiSessions)
    .where(and(eq(wifiSessions.status, "ACTIVE"), lte(wifiSessions.expiresAt, d.now())))
    .orderBy(asc(wifiSessions.expiresAt))
    .limit(deps.limit ?? 200);

  const results = [];
  for (const row of due) {
    try {
      const ended = await endSessionInDsh(row.id, "EXPIRED", "EXPIRED", null, d, { onlyIfDue: true });
      if (ended.kind === "skipped") {
        results.push({ wifiSessionId: row.id, result: { outcome: "SKIPPED" as const, reason: "no longer due or active" } });
        continue;
      }
      const cleanup = await cleanupEndedSessionAccess(row.id, "EXPIRED", deps);
      const mode = d.provider?.mode ?? "unknown";
      const simulated = d.provider?.simulated ?? false;
      results.push({
        wifiSessionId: row.id,
        result:
          cleanup.outcome === "PENDING"
            ? { outcome: "CLEANUP_PENDING" as const, sessionStatus: "EXPIRED" as const, errorCode: cleanup.errorCode ?? "CLEANUP_PENDING", gatewayMode: mode, simulated }
            : { outcome: ended.kind === "ended" ? ("REVOKED" as const) : ("ALREADY_INACTIVE" as const), sessionStatus: "EXPIRED" as const, gatewayMode: mode, simulated },
      });
    } catch (err) {
      results.push({ wifiSessionId: row.id, result: { outcome: "SKIPPED" as const, reason: err instanceof Error ? err.message.slice(0, 200) : "unknown" } });
    }
  }
  return results;
}

/**
 * Retries router cleanup for ended sessions whose entries could not be removed earlier (router down,
 * process crash). Backoff comes from the REVOKE attempt history, so it survives restarts.
 */
export async function runRouterCleanupSweep(deps: GatewayServiceDeps & { limit?: number; backoffMs?: number[] } = {}): Promise<Array<{ wifiSessionId: string; outcome: string; errorCode?: string }>> {
  const d = resolveLifecycleDeps(deps);
  if (!d.provider) return [];
  const mode = d.provider.mode;
  const backoff = deps.backoffMs ?? CLEANUP_BACKOFF_MS;
  const candidates = await d.executor
    .select({ id: wifiSessions.id, status: wifiSessions.status })
    .from(wifiSessions)
    .where(
      and(
        inArray(wifiSessions.status, ["EXPIRED", "REVOKED"]),
        sql`exists (select 1 from wifi_gateway_attempts a where a.wifi_session_id = ${wifiSessions.id} and a.operation = 'PROVISION' and a.status = 'SUCCEEDED' and a.gateway_mode = ${mode})`,
        sql`not exists (select 1 from wifi_gateway_attempts a where a.wifi_session_id = ${wifiSessions.id} and a.operation = 'REVOKE' and a.status = 'SUCCEEDED')`
      )
    )
    .orderBy(asc(wifiSessions.updatedAt))
    .limit(deps.limit ?? 50);
  const out = [];
  for (const c of candidates) {
    const history = await d.executor
      .select({ status: wifiGatewayAttempts.status, completedAt: wifiGatewayAttempts.completedAt })
      .from(wifiGatewayAttempts)
      .where(and(eq(wifiGatewayAttempts.wifiSessionId, c.id), eq(wifiGatewayAttempts.operation, "REVOKE")))
      .orderBy(desc(wifiGatewayAttempts.attemptNumber));
    const failures = history.filter((h) => h.status === "FAILED").length;
    const last = history[0];
    if (last?.completedAt && failures > 0) {
      const wait = backoff[Math.min(failures - 1, backoff.length - 1)];
      if (d.now().getTime() - last.completedAt.getTime() < wait) continue;
    }
    try {
      const r = await cleanupEndedSessionAccess(c.id, c.status === "EXPIRED" ? "EXPIRED" : "ADMIN_REVOKED", deps);
      out.push({ wifiSessionId: c.id, outcome: r.outcome, ...(r.errorCode ? { errorCode: r.errorCode } : {}) });
    } catch (err) {
      out.push({ wifiSessionId: c.id, outcome: "ERROR", errorCode: String((err as { code?: string })?.code ?? "ERROR").slice(0, 64) });
    }
  }
  return out;
}

/* ── Reconnection ────────────────────────────────────────────────────────────────────────────── */

export type ReconnectOutcome =
  | { outcome: "RECONNECTED" | "ALREADY_CONNECTED"; expiresAt: Date; ipAddress: string | null; gatewayMode: string }
  | { outcome: "FAILED"; errorCode: string; retryable: boolean; expiresAt: Date | null; gatewayMode: string }
  /** The session ended while the reconnect was running; the new login was removed again. */
  | { outcome: "WITHDRAWN"; expiresAt: Date | null; gatewayMode: string };

/**
 * Logs a paid session's verified device back in after it dropped off the hotspot (sleep, roaming,
 * keepalive-timeout, new IP). Allowed only while the session is ACTIVE in DSH and its ORIGINAL
 * expiresAt is still ahead: the expiry is read, never written. Payment must still be SUCCESS, the device
 * must have been verified by this gateway, and the router must currently see that same MAC on the
 * hotspot. Concurrent requests for one session are refused (one pending UPDATE attempt at a time).
 * Throws ProvisioningError for precondition failures (nothing changed).
 */
export async function reconnectWifiSession(
  input: { wifiSessionId: string; claimedIp?: string | null; trigger: "worker" | "customer" | "admin"; actorUserId?: string | null },
  deps: GatewayServiceDeps = {}
): Promise<ReconnectOutcome> {
  const id = z.uuid().safeParse(input.wifiSessionId);
  if (!id.success) throw new ProvisioningError("INVALID_REQUEST", "A valid Wi-Fi session ID is required.");
  const d = resolveDeps(deps);
  const { provider } = d;
  if (!provider.reconnectAccess) throw new ProvisioningError("RECONNECT_NOT_SUPPORTED", "This gateway cannot reconnect devices.");
  if (provider.provisioningEnabled === false) throw new ProvisioningError("PROVISIONING_DISABLED", "Gateway provisioning is disabled.");

  const prepared = await runAtomicTransaction(d.executor, async (tx) => {
    const [session] = await tx.select().from(wifiSessions).where(eq(wifiSessions.id, id.data)).for("update");
    if (!session) throw new ProvisioningError("SESSION_NOT_FOUND", "Wi-Fi session not found.");
    if (session.status !== "ACTIVE") throw new ProvisioningError("INVALID_SESSION_STATE", `A ${session.status} session cannot be reconnected.`);
    if (!session.expiresAt || session.expiresAt.getTime() - d.now().getTime() < MIN_RECONNECT_SECONDS * 1000) {
      throw new ProvisioningError("PASS_EXPIRED", "The paid time for this session is over.");
    }
    const [paid] = await tx.select({ id: payments.id }).from(payments).where(and(eq(payments.wifiSessionId, session.id), eq(payments.status, "SUCCESS"))).limit(1);
    if (!paid) throw new ProvisioningError("PAYMENT_NOT_SUCCESSFUL", "The session has no successful payment.");
    if (!session.clientMac) throw new ProvisioningError("DEVICE_MAC_MISSING", "The session has no device MAC address.");
    if (session.deviceIdentityStatus !== "VERIFIED" || (!provider.simulated && session.deviceVerifiedBy !== provider.mode)) {
      throw new ProvisioningError("DEVICE_NOT_VERIFIED", "The session's device was not verified by this gateway.");
    }
    const [provisioned] = await tx
      .select({ id: wifiGatewayAttempts.id })
      .from(wifiGatewayAttempts)
      .where(and(eq(wifiGatewayAttempts.wifiSessionId, session.id), eq(wifiGatewayAttempts.operation, "PROVISION"), eq(wifiGatewayAttempts.status, "SUCCEEDED"), eq(wifiGatewayAttempts.gatewayMode, provider.mode)))
      .limit(1);
    if (!provisioned) throw new ProvisioningError("INVALID_SESSION_STATE", "The session was not provisioned by this gateway.");
    const [pkg] = await tx.select().from(wifiPackages).where(eq(wifiPackages.id, session.packageId));
    if (!pkg?.gatewayProfileName) throw new ProvisioningError("PACKAGE_NOT_PROVISIONABLE", "The Wi-Fi package has no gateway profile configured.");
    await settleInFlightAttempts(tx, session.id, "UPDATE", d);
    const [attempt] = await tx
      .insert(wifiGatewayAttempts)
      .values({ wifiSessionId: session.id, paymentId: paid.id, operation: "UPDATE", attemptNumber: await nextAttemptNumber(tx, session.id, "UPDATE"), status: "PENDING", gatewayMode: provider.mode, simulated: provider.simulated, requestedAt: d.now() })
      .returning();
    return { session, pkg, attempt };
  });

  const { session, pkg, attempt } = prepared;
  const expiresAt = session.expiresAt!;
  recordConnectivity(session.id, "RECONNECTING", "RECONNECTING", d.now());
  let result: Awaited<ReturnType<NonNullable<GatewayProvider["reconnectAccess"]>>> | null = null;
  let failure: GatewayError | null = null;
  try {
    result = await provider.reconnectAccess({
      wifiSessionId: session.id,
      macAddress: session.clientMac!,
      claimedIp: input.claimedIp ?? null,
      gatewayProfileName: pkg.gatewayProfileName!,
      durationMinutes: session.durationMinutesSnapshot,
      expiresAt,
    });
  } catch (err) {
    failure = toGatewayError(err);
  }

  const stillValid = await runAtomicTransaction(d.executor, async (tx) => {
    await tx
      .update(wifiGatewayAttempts)
      .set(failure ? { status: "FAILED", errorCode: failure.code, errorMessage: safeMessage(failure.message), retryable: failure.retryable, completedAt: d.now() } : { status: "SUCCEEDED", gatewayReference: result!.gatewayReference, completedAt: d.now() })
      .where(eq(wifiGatewayAttempts.id, attempt.id));
    const [current] = await tx.select().from(wifiSessions).where(eq(wifiSessions.id, session.id)).for("update");
    const valid = current?.status === "ACTIVE" && current.expiresAt !== null && current.expiresAt.getTime() > d.now().getTime();
    if (!failure && valid && result!.ipAddress && result!.ipAddress !== current!.clientIp) {
      // The device kept its MAC but got a new address: record what the router saw. expiresAt is untouched.
      await tx.update(wifiSessions).set({ clientIp: result!.ipAddress, deviceCheckedAt: d.now(), updatedAt: d.now() }).where(eq(wifiSessions.id, session.id));
    }
    await recordSecurityAudit(
      {
        actorUserId: input.actorUserId ?? null,
        action: failure ? "wifi.gateway.reconnect.failed" : valid ? "wifi.gateway.reconnect.succeeded" : "wifi.gateway.reconnect.withdrawn",
        entityType: "wifi_session",
        entityId: session.id,
        ipAddress: d.ipAddress,
        metadata: {
          trigger: input.trigger,
          attemptNumber: attempt.attemptNumber,
          gatewayMode: provider.mode,
          expiresAt: expiresAt.toISOString(),
          ...(failure ? { errorCode: failure.code, retryable: failure.retryable } : { reconnected: result!.reconnected, ipChanged: Boolean(result!.ipAddress && result!.ipAddress !== session.clientIp) }),
        },
      },
      tx
    );
    return valid;
  });

  if (failure) {
    recordConnectivity(session.id, "TEMPORARILY_DISCONNECTED", failure.code, d.now());
    return { outcome: "FAILED", errorCode: failure.code, retryable: failure.retryable, expiresAt, gatewayMode: provider.mode };
  }
  if (!stillValid) {
    // Ended (expired/revoked) while the login was being made: take it away again.
    forgetConnectivity(session.id);
    await cleanupEndedSessionAccess(session.id, "OTHER", deps).catch(() => undefined);
    return { outcome: "WITHDRAWN", expiresAt, gatewayMode: provider.mode };
  }
  recordConnectivity(session.id, "CONNECTED", result!.reconnected ? "RECONNECTED" : "LOGGED_IN", d.now());
  return { outcome: result!.reconnected ? "RECONNECTED" : "ALREADY_CONNECTED", expiresAt, ipAddress: result!.ipAddress, gatewayMode: provider.mode };
}

/**
 * One pass over valid ACTIVE sessions provisioned by a reconnect-capable gateway: reads the router
 * (read-only account) to record current connectivity, and logs devices that are back on the hotspot
 * in again. Devices that are away are only recorded as temporarily disconnected.
 */
export async function runReconnectSweep(deps: GatewayServiceDeps & { limit?: number } = {}): Promise<Array<{ wifiSessionId: string; observed: string; outcome?: string }>> {
  const d = resolveLifecycleDeps(deps);
  const provider = d.provider;
  if (!provider || provider.simulated || !provider.reconnectPrecheck) return [];
  const sessions = await d.executor
    .select({ session: wifiSessions, profile: wifiPackages.gatewayProfileName })
    .from(wifiSessions)
    .innerJoin(wifiPackages, eq(wifiPackages.id, wifiSessions.packageId))
    .where(
      and(
        eq(wifiSessions.status, "ACTIVE"),
        sql`${wifiSessions.expiresAt} > ${new Date(d.now().getTime() + MIN_RECONNECT_SECONDS * 1000)}`,
        sql`exists (select 1 from wifi_gateway_attempts a where a.wifi_session_id = ${wifiSessions.id} and a.operation = 'PROVISION' and a.status = 'SUCCEEDED' and a.gateway_mode = ${provider.mode})`
      )
    )
    .orderBy(asc(wifiSessions.expiresAt))
    .limit(deps.limit ?? 50);
  const out = [];
  for (const { session, profile } of sessions) {
    if (!session.clientMac || !session.expiresAt || !profile) continue;
    try {
      const check = await provider.reconnectPrecheck({ wifiSessionId: session.id, macAddress: session.clientMac, gatewayProfileName: profile, durationMinutes: session.durationMinutesSnapshot, expiresAt: session.expiresAt });
      if (check.state === "CONNECTED") {
        recordConnectivity(session.id, "CONNECTED", check.code, d.now());
        out.push({ wifiSessionId: session.id, observed: check.state });
        continue;
      }
      if (check.state !== "READY" || provider.provisioningEnabled === false || !provider.reconnectAccess) {
        recordConnectivity(session.id, "TEMPORARILY_DISCONNECTED", check.code, d.now());
        out.push({ wifiSessionId: session.id, observed: check.state });
        continue;
      }
      const r = await reconnectWifiSession({ wifiSessionId: session.id, trigger: "worker" }, { ...deps, provider });
      out.push({ wifiSessionId: session.id, observed: check.state, outcome: r.outcome });
    } catch (err) {
      out.push({ wifiSessionId: session.id, observed: "ERROR", outcome: String((err as { code?: string })?.code ?? "ERROR").slice(0, 64) });
    }
  }
  return out;
}
