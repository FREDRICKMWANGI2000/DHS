import { pgEnum } from "drizzle-orm/pg-core";

export const userRoleEnum = pgEnum("user_role", [
  "CUSTOMER",
  "STAFF",
  "ADMIN",
  "SUPER_ADMIN",
]);

export const accountStatusEnum = pgEnum("account_status", [
  "ACTIVE",
  "DISABLED",
]);

export const verificationTypeEnum = pgEnum("verification_type", [
  "EMAIL",
  "PHONE",
]);

export const wifiSessionStatusEnum = pgEnum("wifi_session_status", [
  "PENDING_PAYMENT",
  "PENDING_AUTHORIZATION",
  "ACTIVE",
  "EXPIRED",
  "REVOKED",
  "FAILED",
]);

export const paymentStatusEnum = pgEnum("payment_status", [
  "PENDING",
  "SUCCESS",
  "FAILED",
  "CANCELLED",
  "REVERSED",
]);

export const paymentProviderEnum = pgEnum("payment_provider", ["MPESA"]);

export const servicePricingUnitEnum = pgEnum("service_pricing_unit", [
  "FIXED",
  "PER_PAGE",
  "PER_HOUR",
  "PER_SESSION",
  "PER_SET",
]);

export const serviceOrderStatusEnum = pgEnum("service_order_status", [
  "DRAFT",
  "PAYMENT_PENDING",
  "PAID",
  "QUEUED",
  "IN_PROGRESS",
  "WAITING_FOR_CUSTOMER",
  "READY",
  "COMPLETED",
  "CANCELLED",
  "REFUNDED",
]);

export const messageVisibilityEnum = pgEnum("message_visibility", [
  "CUSTOMER",
  "INTERNAL",
]);

export const receiptSmsStatusEnum = pgEnum("receipt_sms_status", [
  "PENDING",
  "SENT",
  "FAILED",
  "NO_PHONE",
]);

/** Gateway operation recorded in `wifi_gateway_attempts`. */
export const gatewayOperationEnum = pgEnum("gateway_operation", [
  "PROVISION",
  "REVOKE",
  "UPDATE",
]);

/** Outcome of one gateway operation attempt. PENDING means the request is in flight (or was interrupted). */
export const gatewayAttemptStatusEnum = pgEnum("gateway_attempt_status", [
  "PENDING",
  "SUCCEEDED",
  "FAILED",
]);

/**
 * Where an M-Pesa STK Push request stands with Safaricom (separate from the attempt's payment result):
 * - SUBMITTING: recorded before the request is sent. If it stays here the process stopped mid-request.
 * - ACCEPTED: Safaricom acknowledged the prompt and returned a CheckoutRequestID (not proof of payment).
 * - SUBMIT_UNCERTAIN: the request timed out or failed in transit; Safaricom may or may not have it.
 * - REJECTED: Safaricom definitively refused the request; no prompt was sent.
 */
export const mpesaRequestStateEnum = pgEnum("mpesa_request_state", [
  "SUBMITTING",
  "ACCEPTED",
  "SUBMIT_UNCERTAIN",
  "REJECTED",
]);

/**
 * How far a Wi-Fi session's device identity has been established:
 * - NOT_PROVIDED: no device MAC is known (e.g. an account purchase made outside the hotspot).
 * - CLAIMED: the captive portal redirect supplied a MAC/IP. Browser-supplied, so only a claim.
 * - VERIFIED: the network gateway confirmed the device (simulated or RouterOS; see device_verified_by).
 * - REJECTED: the gateway confirmed the claim is false (not on the hotspot, address mismatch...).
 */
export const deviceIdentityStatusEnum = pgEnum("device_identity_status", [
  "NOT_PROVIDED",
  "CLAIMED",
  "VERIFIED",
  "REJECTED",
]);

/** Who pays relative to who receives the Wi-Fi: the recipient themself, or someone else. */
export const payerRelationshipEnum = pgEnum("payer_relationship", ["SELF", "OTHER"]);
