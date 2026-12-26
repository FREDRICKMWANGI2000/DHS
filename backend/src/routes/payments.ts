import express, { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { z } from "zod";
import { db } from "../db/client";
import { createAuthenticateMiddleware } from "../middleware/authenticate";
import { requirePermission } from "../middleware/authorize";
import {
  checkIdentifierRateLimit,
  createIpRateLimiter,
  defaultRateLimitStore,
  getSafeClientIp,
  localOnlyRateLimitStore,
  RateLimitStore,
} from "../middleware/rate-limit";
import { DbExecutor } from "../services/auth/audit.service";
import { parseCookieHeader } from "../utils/auth-cookie";
import { PortalConfig } from "../services/portal/portal-context";
import {
  CALLBACK_ACCEPTED,
  CALLBACK_REJECTED,
  getPaymentWorkerStatus,
  initiateGuestWifiPurchase,
  initiateWifiPurchase,
  loadGuestPurchase,
  normalizeKenyanMsisdn,
  inspectMpesaConfig,
  loadPurchaseStatus,
  MpesaConfigStatus,
  PaymentFlowDeps,
  PaymentFlowError,
  paymentReconciliationSummary,
  reconcileAttempt,
  recordStkCallback,
} from "../services/payments/mpesa";
import { PAYMENT_TIMING as PAYMENT_DEFAULTS } from "../services/payments/mpesa/payment.deps";
import { sendError, sendSuccess } from "../utils/api-response";
import { ProvisioningError, reconnectWifiSession } from "../services/gateway/provisioning.service";
import { guestCheckouts, payments as paymentsTable, wifiSessions as wifiSessionsTable } from "../db/schema";
import { hashGuestToken, isWellFormedGuestToken } from "../services/payments/mpesa/purchase.service";
import { and as andOp, eq as eqOp } from "drizzle-orm";

export interface PaymentsRouterOptions extends PaymentFlowDeps {
  executor?: DbExecutor;
  rateLimitStore?: RateLimitStore;
  /**
   * Store for the high-frequency status polls (`wifi_guest_status`, `wifi_purchase_status`). These stay
   * per-process in every mode (decision S6-D6): with N API instances a client can poll up to N x the
   * limit. Defaults to `rateLimitStore` when a test injects one, otherwise the local memory store.
   */
  statusRateLimitStore?: RateLimitStore;
  /** For tests: the configuration status to report instead of reading the environment. */
  configStatus?: MpesaConfigStatus;
  /** Verify right after a callback is stored (default true). Tests turn this off to control timing. */
  verifyAfterCallback?: boolean;
  /** For tests: captive portal configuration instead of reading the environment. */
  portalConfig?: PortalConfig;
}

/**
 * Guest capability cookie: HttpOnly (scripts can't read it), SameSite=Lax, limited to the guest API path,
 * Secure whenever the request arrived over HTTPS. The captive portal on a hotspot LAN may be plain HTTP;
 * the cookie then travels unencrypted on that local network, which only exposes read access to one
 * purchase's status (masked numbers, no payment powers). See docs/CAPTIVE_PORTAL.md.
 */
export const GUEST_COOKIE_NAME = "dsh_guest_checkout";
export const GUEST_COOKIE_PATH = "/api/v1/wifi/guest";

function setGuestCookie(req: Request, res: Response, token: string, expiresAt: Date): void {
  res.cookie(GUEST_COOKIE_NAME, token, { httpOnly: true, sameSite: "lax", path: GUEST_COOKIE_PATH, secure: req.secure, expires: expiresAt });
}
function clearGuestCookie(req: Request, res: Response): void {
  res.clearCookie(GUEST_COOKIE_NAME, { httpOnly: true, sameSite: "lax", path: GUEST_COOKIE_PATH, secure: req.secure });
}

/** Callback bodies are tiny; anything larger is not from Safaricom. */
const CALLBACK_BODY_LIMIT = "32kb";

/**
 * POST /api/v1/payments/mpesa/callback (Safaricom -> DSH)
 *
 * Mounted on this exact path BEFORE the global JSON parser and the CSRF middleware: Safaricom can't
 * send a CSRF token, and nothing here acts on the caller's identity. Protections: POST only, JSON
 * content type, 32 KB limit, schema validation, per-IP rate limit, idempotent storage, and no
 * decision from callback data (STK Query confirms the result).
 */
export function createMpesaCallbackHandlers(options: PaymentsRouterOptions = {}): RequestHandler[] {
  const executor = options.executor ?? db;
  const deps: PaymentFlowDeps = { ...options, executor };
  const limiter = createIpRateLimiter({
    scope: "mpesa_callback",
    windowMs: 60_000,
    maxRequests: 120,
    store: options.rateLimitStore ?? defaultRateLimitStore,
    executor,
  });
  const parser = express.json({ limit: CALLBACK_BODY_LIMIT, type: "application/json", strict: true });

  const requireJson: RequestHandler = (req, res, next) => {
    if (!req.is("application/json")) {
      res.status(415).json(CALLBACK_REJECTED);
      return;
    }
    next();
  };

  const handler: RequestHandler = async (req: Request, res: Response) => {
    try {
      const outcome = await recordStkCallback(req.body, { ipAddress: getSafeClientIp(req) }, deps);
      if (outcome.kind === "INVALID") {
        res.status(400).json(CALLBACK_REJECTED);
        return;
      }
      // Unknown and duplicate callbacks are acknowledged so Safaricom stops resending; nothing is acted on.
      res.status(200).json(CALLBACK_ACCEPTED);
      if (outcome.kind === "RECORDED" && outcome.verifyNow && options.verifyAfterCallback !== false) {
        setImmediate(() => {
          reconcileAttempt(outcome.attemptId, deps).catch((err) =>
            console.error(`[mpesa] post-callback verification failed: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`)
          );
        });
      }
    } catch (err) {
      // Not stored: answer with an error so Safaricom may retry. The reconciler polls regardless.
      console.error(`[mpesa] callback could not be stored: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
      res.status(500).json(CALLBACK_REJECTED);
    }
  };

  const parseErrors = (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === "object" && "type" in err) {
      const type = (err as { type?: string }).type;
      res.status(type === "entity.too.large" ? 413 : 400).json(CALLBACK_REJECTED);
      return;
    }
    next(err);
  };

  return [limiter, requireJson, parser, handler, parseErrors as unknown as RequestHandler];
}

function sendFlowError(res: Response, err: unknown, fallback: string): void {
  if (err instanceof PaymentFlowError) {
    res.status(err.status).json({ status: "error", code: err.code, message: err.message, ...(Object.keys(err.details).length ? { details: err.details } : {}) });
    return;
  }
  const cause = (err as { cause?: { code?: string; constraint?: string } })?.cause;
  if (cause?.code === "23505" && cause.constraint === "payments_client_request_id_unique") {
    sendError(res, 409, "IDEMPOTENCY_CONFLICT", "This checkout request can't be reused. Please start again.");
    return;
  }
  console.error(`[payments] ${fallback}: ${err instanceof Error ? err.message.slice(0, 200) : "unknown"}`);
  sendError(res, 500, "INTERNAL_ERROR", fallback);
}

export function createPaymentsRouter(options: PaymentsRouterOptions = {}): Router {
  const executor = options.executor ?? db;
  const deps: PaymentFlowDeps = { ...options, executor };
  const store = options.rateLimitStore ?? defaultRateLimitStore;
  const statusStore = options.statusRateLimitStore ?? options.rateLimitStore ?? localOnlyRateLimitStore;
  const router = Router();
  const requireAuth = createAuthenticateMiddleware(executor);
  const configStatus = () => options.configStatus ?? inspectMpesaConfig().status;

  /** GET /api/v1/payments/mpesa/availability (public): can customers check out right now? No secrets. */
  router.get("/payments/mpesa/availability", (_req, res) => {
    const status = configStatus();
    const available = status.configured || Boolean(options.client);
    sendSuccess(res, 200, { available, environment: available ? "sandbox" : null, testMode: true });
  });

  /**
   * POST /api/v1/wifi/purchases (signed in, CSRF-protected)
   * Body: { packageId, phoneNumber, clientRequestId }. The price is read from the database.
   */
  router.post(
    "/wifi/purchases",
    createIpRateLimiter({ scope: "wifi_purchase", maxRequests: 20, store, executor }),
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      const user = req.auth!.user;
      const ip = getSafeClientIp(req);
      const limit = await checkIdentifierRateLimit({ scope: "wifi_purchase_user", normalizedIdentifier: user.id, clientIp: ip, maxRequests: 8, store, executor });
      if (!limit.allowed) {
        res.setHeader("Retry-After", String(limit.retryAfterSeconds));
        sendError(res, 429, "RATE_LIMITED", "Too many payment attempts. Please wait a few minutes.");
        return;
      }
      try {
        const result = await initiateWifiPurchase(req.body, { user, ipAddress: ip }, deps);
        sendSuccess(res, result.created ? 201 : 200, { purchase: result.status, created: result.created });
      } catch (err) {
        sendFlowError(res, err, "Could not start the payment.");
      }
    }
  );

  /**
   * POST /api/v1/wifi/guest/purchases (no account; CSRF-protected with the anonymous CSRF context)
   * Body: { packageId, clientRequestId, phoneNumber, payer: { mode: "SELF" } | { mode: "OTHER", phoneNumber },
   *         device: { mac, ip?, loginUrl?, originalUrl?, identity? } }
   * Sets the guest capability cookie; the response body never contains the token.
   */
  router.post(
    "/wifi/guest/purchases",
    createIpRateLimiter({ scope: "wifi_guest_purchase", maxRequests: 15, store, executor }),
    async (req: Request, res: Response): Promise<void> => {
      const ip = getSafeClientIp(req);
      // Per-device and per-payer limits stop prompt spamming from many browsers or networks.
      const body = (req.body ?? {}) as { device?: { mac?: unknown }; payer?: { mode?: unknown; phoneNumber?: unknown }; phoneNumber?: unknown };
      const macKey = typeof body.device?.mac === "string" ? body.device.mac.replace(/[^0-9a-f]/gi, "").toUpperCase().slice(0, 12) : "";
      const payerRaw = body.payer?.mode === "OTHER" ? body.payer.phoneNumber : body.phoneNumber;
      const payerKey = normalizeKenyanMsisdn(payerRaw as string)?.e164 ?? "";
      for (const [scope, key] of [["wifi_guest_device", macKey], ["wifi_guest_payer", payerKey]] as const) {
        if (!key) continue;
        const limit = await checkIdentifierRateLimit({ scope, normalizedIdentifier: key, clientIp: ip, maxRequests: 6, store, executor });
        if (!limit.allowed) {
          res.setHeader("Retry-After", String(limit.retryAfterSeconds));
          sendError(res, 429, "RATE_LIMITED", "Too many payment attempts. Please wait a few minutes.");
          return;
        }
      }
      try {
        const result = await initiateGuestWifiPurchase(req.body, { ipAddress: ip }, { ...deps, portalConfig: options.portalConfig });
        setGuestCookie(req, res, result.guestToken, result.guestTokenExpiresAt);
        sendSuccess(res, result.created ? 201 : 200, { purchase: result.status, created: result.created });
      } catch (err) {
        if (err instanceof PaymentFlowError && typeof err.details.guestToken === "string") {
          // Rejected by Safaricom: keep the guest able to see the failed purchase, but never echo the token.
          setGuestCookie(req, res, err.details.guestToken, new Date(String(err.details.guestTokenExpiresAt)));
          delete err.details.guestToken;
          delete err.details.guestTokenExpiresAt;
        }
        sendFlowError(res, err, "Could not start the payment.");
      }
    }
  );

  /** GET /api/v1/wifi/guest/purchase: the purchase belonging to this browser's guest cookie. */
  router.get(
    "/wifi/guest/purchase",
    createIpRateLimiter({ scope: "wifi_guest_status", maxRequests: 900, store: statusStore, executor }),
    async (req: Request, res: Response): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      const token = parseCookieHeader(req.headers.cookie)[GUEST_COOKIE_NAME];
      try {
        const found = token ? await loadGuestPurchase(token, deps) : null;
        if (!found) {
          if (token) clearGuestCookie(req, res);
          sendError(res, 404, "NO_GUEST_PURCHASE", "There's no Wi-Fi purchase on this device.");
          return;
        }
        sendSuccess(res, 200, { purchase: found.status, continueUrl: found.originalUrl });
      } catch (err) {
        sendFlowError(res, err, "Could not load the purchase.");
      }
    }
  );

  /** GET /api/v1/wifi/purchases/:paymentId (owner, or admin with payments:read_all) */
  router.get(
    "/wifi/purchases/:paymentId",
    createIpRateLimiter({ scope: "wifi_purchase_status", maxRequests: 900, store: statusStore, executor }),
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = z.uuid().safeParse(req.params.paymentId);
      if (!id.success) {
        sendError(res, 404, "NOT_FOUND", "Purchase not found.");
        return;
      }
      try {
        const status = await loadPurchaseStatus(id.data, req.auth!.user, executor, (options.now ?? (() => new Date()))(), { ...PAYMENT_DEFAULTS, ...options.timing });
        if (!status) {
          sendError(res, 404, "NOT_FOUND", "Purchase not found.");
          return;
        }
        sendSuccess(res, 200, { purchase: status });
      } catch (err) {
        sendFlowError(res, err, "Could not load the purchase.");
      }
    }
  );

  /**
   * Reconnect (customer side). A device that dropped off the hotspot (sleep, roaming, keepalive-timeout,
   * new IP) can ask to be logged back in on its existing paid pass. Nothing from the request identifies
   * the device: the session's own router-verified MAC is used and the router must currently see it.
   * The original expiry is never extended, and expired or revoked passes are refused.
   */
  const reconnectFor = async (req: Request, res: Response, wifiSessionId: string): Promise<void> => {
    try {
      const result = await reconnectWifiSession(
        { wifiSessionId, trigger: "customer", actorUserId: req.auth?.user.id ?? null },
        { executor, ...(options.gatewayProvider ? { provider: options.gatewayProvider } : {}), ipAddress: req.ip ?? null, ...(options.now ? { now: options.now } : {}) }
      );
      const ok = result.outcome === "RECONNECTED" || result.outcome === "ALREADY_CONNECTED";
      sendSuccess(res, 200, { reconnect: { outcome: result.outcome, connected: ok, expiresAt: result.expiresAt?.toISOString() ?? null, ...(result.outcome === "FAILED" ? { retryable: result.retryable } : {}) } });
    } catch (err) {
      if (err instanceof ProvisioningError) {
        const known: Record<string, string> = {
          PASS_EXPIRED: "This Wi-Fi pass has expired.",
          INVALID_SESSION_STATE: "This Wi-Fi pass is not active.",
          OPERATION_IN_PROGRESS: "Already reconnecting this device…",
          PROVISIONING_DISABLED: "Automatic Wi-Fi access isn't available yet.",
          RECONNECT_NOT_SUPPORTED: "Automatic Wi-Fi access isn't available yet.",
        };
        sendError(res, 409, err.code, known[err.code] ?? "This pass can't be reconnected right now.");
        return;
      }
      sendFlowError(res, err, "Could not reconnect this device.");
    }
  };

  /** POST /api/v1/wifi/guest/purchase/reconnect: guest-cookie owner's pass. */
  router.post(
    "/wifi/guest/purchase/reconnect",
    createIpRateLimiter({ scope: "wifi_guest_reconnect", maxRequests: 30, store, executor }),
    async (req: Request, res: Response): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      const token = parseCookieHeader(req.headers.cookie)[GUEST_COOKIE_NAME];
      if (!isWellFormedGuestToken(token)) return void sendError(res, 404, "NO_GUEST_PURCHASE", "There's no Wi-Fi purchase on this device.");
      const now = (options.now ?? (() => new Date()))();
      const [row] = await executor.select({ wifiSessionId: guestCheckouts.wifiSessionId, expiresAt: guestCheckouts.expiresAt }).from(guestCheckouts).where(eqOp(guestCheckouts.accessTokenHash, hashGuestToken(token))).limit(1);
      if (!row || !row.wifiSessionId || row.expiresAt.getTime() <= now.getTime()) return void sendError(res, 404, "NO_GUEST_PURCHASE", "There's no Wi-Fi purchase on this device.");
      await reconnectFor(req, res, row.wifiSessionId);
    }
  );

  /** POST /api/v1/wifi/purchases/:paymentId/reconnect: the signed-in owner's pass. */
  router.post(
    "/wifi/purchases/:paymentId/reconnect",
    createIpRateLimiter({ scope: "wifi_purchase_reconnect", maxRequests: 30, store, executor }),
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      const id = z.uuid().safeParse(req.params.paymentId);
      if (!id.success) return void sendError(res, 404, "NOT_FOUND", "Purchase not found.");
      const [row] = await executor
        .select({ wifiSessionId: paymentsTable.wifiSessionId, customerId: wifiSessionsTable.customerId })
        .from(paymentsTable)
        .innerJoin(wifiSessionsTable, eqOp(wifiSessionsTable.id, paymentsTable.wifiSessionId))
        .where(andOp(eqOp(paymentsTable.id, id.data)))
        .limit(1);
      // Owners only: nobody can reconnect someone else's pass (admins use the admin endpoint).
      if (!row || !row.wifiSessionId || row.customerId !== req.auth!.user.id) return void sendError(res, 404, "NOT_FOUND", "Purchase not found.");
      await reconnectFor(req, res, row.wifiSessionId);
    }
  );

  /** GET /api/v1/admin/payments/mpesa/status (ADMIN / SUPER_ADMIN): configuration health and queue counts. */
  router.get(
    "/admin/payments/mpesa/status",
    requireAuth,
    requirePermission("payments:manage", executor),
    async (_req: Request, res: Response): Promise<void> => {
      try {
        const status = configStatus();
        sendSuccess(res, 200, {
          mpesa: {
            configured: status.configured,
            environment: status.environment,
            productionEnabled: false,
            missing: status.missing,
            problems: status.problems,
            callbackHost: status.callbackHost,
            usesPublicSandboxShortcode: status.usesPublicSandboxShortcode,
          },
          reconciliation: { ...(await paymentReconciliationSummary(executor)), worker: getPaymentWorkerStatus() },
        });
      } catch (err) {
        sendFlowError(res, err, "Could not load M-Pesa diagnostics.");
      }
    }
  );

  return router;
}
