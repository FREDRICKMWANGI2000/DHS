import { and, desc, eq } from "drizzle-orm";
import { paymentAttempts, payments, wifiGatewayAttempts, wifiSessions } from "../../../db/schema";
import { DbExecutor } from "../../auth/audit.service";
import { hasPermission } from "../../auth/permissions";
import { SafeAuthenticatedUser } from "../../auth/session.service";
import { PAYMENT_TIMING } from "./payment.deps";
import { readConnectivity } from "../../gateway/connectivity";
import { maskMsisdn } from "./phone";

/**
 * Customer-facing view of one Wi-Fi purchase. Payment and internet access are reported separately:
 * a confirmed payment does not mean access is active, and simulated access is never real internet.
 */
export type PaymentStage =
  | "SENDING" // prompt being sent, or Safaricom's answer was lost
  | "AWAITING_CUSTOMER" // prompt accepted by Safaricom, waiting for the customer's PIN
  | "VERIFYING" // checking the result with Safaricom
  | "NEEDS_RECONCILIATION" // outcome unclear; held for a person to check, never auto-failed
  | "CONFIRMED"
  | "FAILED"
  | "CANCELLED";

export type AccessStage =
  | "NOT_STARTED" // payment not confirmed
  | "WAITING_FOR_DEVICE" // paid, but no device was identified (purchase made outside the hotspot)
  | "VERIFYING_DEVICE" // paid, device claimed by the captive portal, waiting for the gateway to verify it
  | "DEVICE_REJECTED" // the gateway found the claimed device is not on the hotspot
  | "ACTIVATING" // paid, device verified, gateway authorization in progress or being retried
  | "ACTIVE"
  | "FAILED"
  | "ENDED";

export type DeviceStage = "NOT_PROVIDED" | "CLAIMED" | "VERIFIED" | "REJECTED";

/** Is the paid pass still valid? Independent of whether the device is online right now. */
export type PassState = "NOT_STARTED" | "PENDING" | "VALID" | "EXPIRED" | "REVOKED" | "FAILED";

/**
 * Current connectivity of a VALID pass, as last observed on the router (never inferred from the
 * database status alone). UNKNOWN = no recent router observation. null when the pass is not valid.
 */
export type ConnectivityStage = "CONNECTED" | "TEMPORARILY_DISCONNECTED" | "RECONNECTING" | "UNKNOWN" | "SIMULATED";

export interface WifiPurchaseStatus {
  paymentId: string;
  reference: string;
  environment: "sandbox";
  /** Sandbox: no real money moves. */
  testMode: true;
  package: { name: string; durationMinutes: number };
  amount: string;
  currency: string;
  phoneMasked: string | null;
  createdAt: string;
  payment: { status: string; stage: PaymentStage; message: string };
  /** Who pays: the recipient, or someone else (whose number received the prompt). */
  payer: { relationship: "SELF" | "OTHER"; phoneMasked: string | null; message: string };
  /** Device identity: a captive-portal claim is never shown as verified until the gateway confirms it. */
  device: { stage: DeviceStage; simulated: boolean | null; message: string };
  access: {
    status: string;
    stage: AccessStage;
    /** True when the gateway is a simulation: no router was contacted. */
    simulated: boolean | null;
    /** Only true for a non-simulated, valid pass whose device the router currently shows as logged in. */
    realInternet: boolean;
    expiresAt: string | null;
    /** Paid-pass validity (wall clock), separate from current connectivity. */
    pass: PassState;
    connectivity: ConnectivityStage | null;
    message: string;
  };
}

const PAYMENT_MESSAGES: Record<PaymentStage, string> = {
  SENDING: "Sending the M-Pesa payment request…",
  AWAITING_CUSTOMER: "Waiting for M-Pesa payment. Enter the M-Pesa PIN on the phone that received the prompt.",
  VERIFYING: "Payment verification pending. We're confirming it with M-Pesa…",
  NEEDS_RECONCILIATION:
    "We couldn't confirm this payment automatically. Don't pay again: our team will check it with M-Pesa.",
  CONFIRMED: "Payment confirmed by M-Pesa.",
  FAILED: "Payment not completed. No money was taken by DSH.",
  CANCELLED: "Payment not completed: the M-Pesa request was cancelled.",
};

const OTHER_PAYER_AWAITING = "We have sent the payment request to the payer's phone. Ask them to enter their M-Pesa PIN.";

const ACCESS_MESSAGES: Record<AccessStage, string> = {
  NOT_STARTED: "Internet access starts once the payment is confirmed.",
  WAITING_FOR_DEVICE:
    "Your payment is confirmed, but internet access can't be activated yet: this device hasn't been identified by the DSH Wi-Fi hotspot. Our team can activate it for you.",
  VERIFYING_DEVICE: "Waiting for device verification. Your payment is safe; we're confirming this device with the DSH Wi-Fi hotspot.",
  DEVICE_REJECTED: "Device verification failed: the DSH Wi-Fi hotspot couldn't confirm this device. Your payment is safe; our team will help.",
  ACTIVATING: "Authorizing Wi-Fi access…",
  ACTIVE: "Wi-Fi access activated.",
  FAILED: "We couldn't activate your Wi-Fi access. Your payment is safe; our team will sort it out.",
  ENDED: "This Wi-Fi pass has ended.",
};

export async function loadPurchaseStatus(
  paymentId: string,
  viewer: SafeAuthenticatedUser | null,
  executor: DbExecutor,
  now: Date = new Date(),
  timing: Pick<typeof PAYMENT_TIMING, "awaitingCustomerMs" | "uncertainWindowMs"> = PAYMENT_TIMING
): Promise<WifiPurchaseStatus | null> {
  const [row] = await executor
    .select({ payment: payments, session: wifiSessions })
    .from(payments)
    .innerJoin(wifiSessions, eq(wifiSessions.id, payments.wifiSessionId))
    .where(eq(payments.id, paymentId))
    .limit(1);
  if (!row) return null;
  // Customers see only their own purchases; admins with payments:read_all can see any.
  if (viewer && row.session.customerId !== viewer.id && !hasPermission(viewer, "payments:read_all")) return null;

  const [attempt] = await executor
    .select()
    .from(paymentAttempts)
    .where(eq(paymentAttempts.paymentId, paymentId))
    .orderBy(desc(paymentAttempts.attemptNumber))
    .limit(1);

  const { payment, session } = row;
  let paymentStage: PaymentStage;
  if (payment.status === "SUCCESS") paymentStage = "CONFIRMED";
  else if (payment.status === "CANCELLED") paymentStage = "CANCELLED";
  else if (payment.status === "FAILED" || payment.status === "REVERSED") paymentStage = "FAILED";
  else if (!attempt || attempt.needsReview) paymentStage = "NEEDS_RECONCILIATION";
  else if (attempt.requestState === "ACCEPTED") {
    paymentStage = now.getTime() - attempt.initiatedAt.getTime() < timing.awaitingCustomerMs ? "AWAITING_CUSTOMER" : "VERIFYING";
  } else if (attempt.requestState === "REJECTED") paymentStage = "FAILED";
  else {
    paymentStage = now.getTime() - attempt.initiatedAt.getTime() < timing.uncertainWindowMs ? "SENDING" : "NEEDS_RECONCILIATION";
  }

  const [provisioned] = await executor
    .select({ simulated: wifiGatewayAttempts.simulated })
    .from(wifiGatewayAttempts)
    .where(
      and(
        eq(wifiGatewayAttempts.wifiSessionId, session.id),
        eq(wifiGatewayAttempts.operation, "PROVISION"),
        eq(wifiGatewayAttempts.status, "SUCCEEDED")
      )
    )
    .limit(1);

  let accessStage: AccessStage;
  if (payment.status !== "SUCCESS") accessStage = "NOT_STARTED";
  else if (session.status === "ACTIVE") accessStage = "ACTIVE";
  else if (session.status === "FAILED") accessStage = "FAILED";
  else if (session.status === "EXPIRED" || session.status === "REVOKED") accessStage = "ENDED";
  else if (!session.clientMac || session.deviceIdentityStatus === "NOT_PROVIDED") accessStage = "WAITING_FOR_DEVICE";
  else if (session.deviceIdentityStatus === "REJECTED") accessStage = "DEVICE_REJECTED";
  else if (session.deviceIdentityStatus === "CLAIMED") accessStage = "VERIFYING_DEVICE";
  else accessStage = "ACTIVATING";

  const simulated = provisioned ? provisioned.simulated : null;
  let accessMessage = ACCESS_MESSAGES[accessStage];

  let pass: PassState;
  if (payment.status !== "SUCCESS") pass = "NOT_STARTED";
  else if (session.status === "ACTIVE") pass = session.expiresAt && session.expiresAt.getTime() > now.getTime() ? "VALID" : "EXPIRED";
  else if (session.status === "EXPIRED") pass = "EXPIRED";
  else if (session.status === "REVOKED") pass = "REVOKED";
  else if (session.status === "FAILED") pass = "FAILED";
  else pass = "PENDING";

  let connectivity: ConnectivityStage | null = null;
  if (pass === "VALID") {
    if (simulated) connectivity = "SIMULATED";
    else {
      const [reconnecting] = await executor
        .select({ id: wifiGatewayAttempts.id })
        .from(wifiGatewayAttempts)
        .where(and(eq(wifiGatewayAttempts.wifiSessionId, session.id), eq(wifiGatewayAttempts.operation, "UPDATE"), eq(wifiGatewayAttempts.status, "PENDING")))
        .limit(1);
      connectivity = reconnecting ? "RECONNECTING" : readConnectivity(session.id, now).state;
    }
  }

  const until = session.expiresAt ? ` until ${session.expiresAt.toISOString()}` : "";
  if (accessStage === "ACTIVE" && simulated) {
    accessMessage = "Simulated activation only (test mode): no router was contacted and this device has not been given internet access.";
  } else if (accessStage === "ACTIVE" && pass === "EXPIRED") {
    accessMessage = "This Wi-Fi pass has expired.";
  } else if (accessStage === "ACTIVE") {
    accessMessage =
      connectivity === "CONNECTED"
        ? `Connected. Your pass is valid${until}.`
        : connectivity === "RECONNECTING"
          ? `Reconnecting this device… Your pass is valid${until}.`
          : connectivity === "TEMPORARILY_DISCONNECTED"
            ? `Your pass is valid${until}, but this device isn't connected right now. It reconnects automatically when it's back on DSH Wi-Fi; you don't need to pay again.`
            : `Your pass is valid${until}. Checking the connection…`;
  } else if (pass === "EXPIRED") {
    accessMessage = "This Wi-Fi pass has expired.";
  } else if (pass === "REVOKED") {
    accessMessage = "This Wi-Fi pass was ended by DSH support.";
  }

  return {
    paymentId: payment.id,
    reference: payment.reference,
    environment: "sandbox",
    testMode: true,
    package: { name: session.packageNameSnapshot, durationMinutes: session.durationMinutesSnapshot },
    amount: payment.amount,
    currency: payment.currency,
    phoneMasked: maskMsisdn(session.phoneNumber),
    createdAt: payment.createdAt.toISOString(),
    payment: {
      status: payment.status,
      stage: paymentStage,
      message:
        paymentStage === "AWAITING_CUSTOMER" && payment.payerRelationship === "OTHER" ? OTHER_PAYER_AWAITING : PAYMENT_MESSAGES[paymentStage],
    },
    payer: {
      relationship: payment.payerRelationship,
      phoneMasked: maskMsisdn(payment.payerPhoneNumber ?? session.phoneNumber),
      message: payment.payerRelationship === "OTHER" ? "Someone else is paying for this connection." : "You are paying for your own connection.",
    },
    device: {
      stage: session.deviceIdentityStatus,
      simulated: session.deviceIdentityStatus === "VERIFIED" ? session.deviceVerifiedBy === "simulated" : null,
      message:
        session.deviceIdentityStatus === "VERIFIED"
          ? session.deviceVerifiedBy === "simulated"
            ? "Device verified by the SIMULATED gateway (test mode): no real router checked this device."
            : "Device verified by the DSH Wi-Fi hotspot."
          : session.deviceIdentityStatus === "CLAIMED"
            ? payment.status === "SUCCESS"
              ? "Waiting for the receiving device to be authorized."
              : "Device detected from the Wi-Fi login page (not yet verified)."
            : session.deviceIdentityStatus === "REJECTED"
              ? "Device verification failed."
              : "No device detected.",
    },
    access: {
      status: session.status,
      stage: accessStage,
      simulated,
      realInternet: accessStage === "ACTIVE" && simulated === false && pass === "VALID" && connectivity === "CONNECTED",
      expiresAt: session.status === "ACTIVE" && session.expiresAt ? session.expiresAt.toISOString() : null,
      pass,
      connectivity,
      message: accessMessage,
    },
  };
}
