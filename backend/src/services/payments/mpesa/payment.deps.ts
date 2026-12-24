import { db } from "../../../db/client";
import { DbExecutor } from "../../auth/audit.service";
import { activatePaidWifiSession } from "../../gateway/provisioning.service";
import { GatewayProvider } from "../../gateway/gateway.types";
import { DeviceVerifier, getDefaultDeviceVerifier } from "../../gateway/device-verification";
import { handlePaymentSucceeded } from "../../receipts/receipt.service";
import { getDefaultMpesaClient } from "./daraja.client";
import { parseMpesaConfig } from "./mpesa.config";
import { MpesaClient } from "./mpesa.types";

/** Timing rules for the payment flow (overridable in tests). */
export const PAYMENT_TIMING = {
  /** First STK Query after the prompt is accepted (Daraja rate-limits queries sent too early). */
  firstCheckDelayMs: 25_000,
  /** Backoff between later checks, by number of checks already made. */
  checkBackoffMs: [20_000, 30_000, 60_000, 120_000, 300_000, 600_000],
  /** A claimed attempt is leased for this long so other workers/instances leave it alone. */
  leaseMs: 90_000,
  /** How long a request with no Safaricom answer blocks a new prompt, and when it goes to review. */
  uncertainWindowMs: 5 * 60_000,
  /** While an accepted prompt is younger than this, a second purchase is refused (no duplicate prompts). */
  openPurchaseWindowMs: 3 * 60_000,
  /** Shown as "waiting for you to approve" for this long after acceptance, then "verifying". */
  awaitingCustomerMs: 2 * 60_000,
  /** After this, an unresolved attempt stops being polled and is flagged for review. Never auto-failed. */
  maxReconcileAgeMs: 24 * 60 * 60_000,
} as const;

export interface PaymentFlowDeps {
  executor?: DbExecutor;
  /** Daraja client. Defaults to the real sandbox client built from validated configuration. */
  client?: MpesaClient;
  now?: () => Date;
  /** Gateway used for the post-payment handoff (defaults to the configured provider). */
  gatewayProvider?: GatewayProvider;
  /** Confirms captive-portal device claims (defaults to the configured gateway's verifier). */
  deviceVerifier?: DeviceVerifier;
  /** Override for tests: the provisioning entry point. */
  activate?: typeof activatePaidWifiSession;
  /** Called after a payment is verified (receipt + SMS). Failures never affect the payment. */
  onPaymentSucceeded?: (paymentId: string) => Promise<unknown>;
  timing?: Partial<typeof PAYMENT_TIMING>;
}

export interface ResolvedPaymentDeps {
  executor: DbExecutor;
  getClient: () => MpesaClient;
  now: () => Date;
  gatewayProvider?: GatewayProvider;
  getDeviceVerifier: () => DeviceVerifier;
  activate: typeof activatePaidWifiSession;
  onPaymentSucceeded: (paymentId: string) => Promise<unknown>;
  timing: typeof PAYMENT_TIMING;
}

export function resolvePaymentDeps(deps: PaymentFlowDeps = {}): ResolvedPaymentDeps {
  const executor = deps.executor ?? db;
  return {
    executor,
    // Throws MpesaError (MPESA_NOT_CONFIGURED / MPESA_CONFIG_INVALID) when configuration is unusable.
    getClient: () => deps.client ?? getDefaultMpesaClient(parseMpesaConfig()),
    now: deps.now ?? (() => new Date()),
    gatewayProvider: deps.gatewayProvider,
    getDeviceVerifier: () => deps.deviceVerifier ?? getDefaultDeviceVerifier(),
    activate: deps.activate ?? activatePaidWifiSession,
    onPaymentSucceeded: deps.onPaymentSucceeded ?? ((paymentId) => handlePaymentSucceeded(paymentId, { executor })),
    timing: { ...PAYMENT_TIMING, ...deps.timing },
  };
}

export class PaymentFlowError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "PaymentFlowError";
  }
}
