import { Request, Response, Router } from "express";
import { and, asc, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { payments, wifiGatewayAttempts, wifiPackages, wifiSessions } from "../db/schema";
import { createAuthenticateMiddleware } from "../middleware/authenticate";
import { requirePermission } from "../middleware/authorize";
import { DbExecutor, recordSecurityAudit } from "../services/auth/audit.service";
import {
  GatewayConfig,
  GatewayError,
  GatewayProvider,
  parseGatewayConfig,
  createGatewayProvider,
  getDefaultGatewayProvider,
  SimulatedGatewayProvider,
  checkRouterOsHealth,
  RouterOsHealth,
  RouterOsGatewayProvider,
  activatePaidWifiSession,
  revokeWifiSessionAccess,
  reconnectWifiSession,
  readConnectivity,
  ProvisioningError,
  provisioningLifecycleState,
  ProvisionAccessRequest,
} from "../services/gateway";
import { resolvePaymentDeps, PaymentFlowDeps } from "../services/payments/mpesa/payment.deps";
import { verifyClaimedDevice } from "../services/payments/mpesa/reconciliation.service";
import { maskMac } from "../services/portal/portal-context";
import { sendError, sendSuccess } from "../utils/api-response";

export interface WifiRouterOptions {
  executor?: DbExecutor;
  /** For tests: a specific provider (and the configuration it represents). */
  gatewayProvider?: GatewayProvider;
  gatewayConfig?: GatewayConfig;
  /** For tests: replaces the live RouterOS read-only health check. */
  routerOsHealth?: () => Promise<RouterOsHealth>;
  /** How long a RouterOS health result is reused (ms). Default 10 s. */
  routerOsHealthCacheMs?: number;
  /** For tests: device verifier and other payment-flow dependencies used by the admin verify endpoint. */
  paymentDeps?: PaymentFlowDeps;
}

const sessionIdParam = z.object({ id: z.uuid() });

/** Masks MAC addresses inside a provisioning plan before it leaves the server. */
function redactPlan<T extends { macAddress: string; commands: Array<{ command: string; attributes: Record<string, string> }> }>(plan: T): T {
  return {
    ...plan,
    macAddress: maskMac(plan.macAddress) ?? "masked",
    commands: plan.commands.map((c) => ({ ...c, attributes: Object.fromEntries(Object.entries(c.attributes).map(([k, v]) => [k, k === "mac-address" ? maskMac(v) ?? "masked" : v])) })),
  };
}

export function createWifiRouter(options: WifiRouterOptions = {}): Router {
  const executor = options.executor ?? db;
  const router = Router();
  const requireAuth = createAuthenticateMiddleware(executor);
  const runRouterOsHealth = options.routerOsHealth ?? (() => checkRouterOsHealth());
  const routerOsCacheMs = options.routerOsHealthCacheMs ?? 10_000;
  let routerOsCached: { at: number; health: RouterOsHealth } | null = null;
  let routerOsInFlight: Promise<RouterOsHealth> | null = null;

  /**
   * GET /api/v1/wifi/packages (public)
   * Active Wi-Fi packages for the website and captive portal. Returns only customer-facing fields:
   * the internal gateway profile name and any router details are never included.
   * Speeds are kilobits per second; null means no DSH-set limit.
   */
  router.get("/wifi/packages", async (_req: Request, res: Response): Promise<void> => {
    try {
      const packages = await executor
        .select({
          id: wifiPackages.id,
          slug: wifiPackages.slug,
          name: wifiPackages.name,
          description: wifiPackages.description,
          price: wifiPackages.price,
          currency: wifiPackages.currency,
          durationMinutes: wifiPackages.durationMinutes,
          downloadLimitKbps: wifiPackages.downloadLimitKbps,
          uploadLimitKbps: wifiPackages.uploadLimitKbps,
        })
        .from(wifiPackages)
        .where(eq(wifiPackages.isActive, true))
        .orderBy(asc(wifiPackages.displayOrder), asc(wifiPackages.name));
      sendSuccess(res, 200, { packages });
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Could not load Wi-Fi packages.");
    }
  });

  /**
   * GET /api/v1/admin/gateway/status (ADMIN / SUPER_ADMIN via `wifi:manage_sessions`)
   * Shows which gateway is in use, whether it is a simulation, whether it answers, and recent
   * provisioning outcomes. Read-only; contains no credentials, MAC or IP addresses.
   */
  router.get(
    "/admin/gateway/status",
    requireAuth,
    requirePermission("wifi:manage_sessions", executor),
    async (_req: Request, res: Response): Promise<void> => {
      let config: GatewayConfig;
      try {
        config = options.gatewayConfig ?? parseGatewayConfig();
      } catch (err) {
        const e = err instanceof GatewayError ? err : null;
        sendSuccess(res, 200, {
          gateway: { configured: false, errorCode: e?.code ?? "GATEWAY_CONFIG_INVALID", error: e?.message ?? "Gateway configuration is invalid." },
        });
        return;
      }

      let provider: GatewayProvider | null = null;
      let providerError: GatewayError | null = null;
      try {
        provider = options.gatewayProvider ?? (options.gatewayConfig ? createGatewayProvider(config) : getDefaultGatewayProvider());
      } catch (err) {
        providerError = err instanceof GatewayError ? err : new GatewayError("GATEWAY_INTERNAL_ERROR", "Gateway could not be created.", false);
      }

      try {
        const attemptCounts = await executor
          .select({ operation: wifiGatewayAttempts.operation, status: wifiGatewayAttempts.status, total: count() })
          .from(wifiGatewayAttempts)
          .groupBy(wifiGatewayAttempts.operation, wifiGatewayAttempts.status);

        const availability = provider ? await provider.checkAvailability().catch(() => null) : null;
        sendSuccess(res, 200, {
          gateway: {
            configured: true,
            mode: config.mode,
            configSource: config.source,
            // Simulated means no router is contacted; a simulated activation is not real internet access.
            simulated: provider ? provider.simulated : config.mode === "simulated",
            providerReady: provider !== null,
            ...(providerError ? { errorCode: providerError.code, error: providerError.message } : {}),
            available: availability?.available ?? false,
            checkedAt: availability?.checkedAt ?? null,
            detail: availability?.detail ?? null,
            ...(provider instanceof SimulatedGatewayProvider ? { simulation: provider.describe() } : {}),
            ...(config.routeros ? { routeros: config.routeros } : {}),
          },
          attempts: attemptCounts,
        });
      } catch {
        sendError(res, 500, "INTERNAL_ERROR", "Could not load gateway diagnostics.");
      }
    }
  );

  /**
   * GET /api/v1/admin/gateway/routeros/health (ADMIN / SUPER_ADMIN via `wifi:manage_sessions`)
   * Live read-only check of the RouterOS CHR over verified API-SSL: connection and TLS status,
   * identity, version, licence, interfaces and management addresses. Reports DISABLED unless
   * ROUTEROS_ENABLED=true. Never returns the password, certificates, keys or raw error text.
   * Results are reused for a few seconds and concurrent requests share one router connection.
   */
  router.get(
    "/admin/gateway/routeros/health",
    requireAuth,
    requirePermission("wifi:manage_sessions", executor),
    async (_req: Request, res: Response): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      try {
        if (routerOsCached && Date.now() - routerOsCached.at < routerOsCacheMs) {
          sendSuccess(res, 200, { routeros: routerOsCached.health, cached: true });
          return;
        }
        if (!routerOsInFlight) {
          routerOsInFlight = runRouterOsHealth().finally(() => { routerOsInFlight = null; });
        }
        const health = await routerOsInFlight;
        routerOsCached = { at: Date.now(), health };
        if (health.error) console.warn(`[routeros] health check: ${health.status} (${health.error.code})`);
        sendSuccess(res, 200, { routeros: health, cached: false });
      } catch {
        sendError(res, 500, "INTERNAL_ERROR", "Could not check the router.");
      }
    }
  );

  /* ── RouterOS provisioning administration (ADMIN / SUPER_ADMIN via `wifi:manage_sessions`) ─────
   * No endpoint accepts a MAC, IP, profile or RouterOS command from the request: everything comes from
   * the stored session and package, and the router is driven only through typed, allow-listed calls.
   * Customers cannot reach these (no `wifi:manage_sessions`), so nobody can authorize an arbitrary device.
   */
  const manage = [requireAuth, requirePermission("wifi:manage_sessions", executor)];

  const providerOrError = (res: Response): GatewayProvider | null => {
    try {
      return options.gatewayProvider ?? getDefaultGatewayProvider();
    } catch (err) {
      const e = err instanceof GatewayError ? err : null;
      sendError(res, 503, e?.code ?? "GATEWAY_CONFIG_INVALID", e?.message ?? "Gateway is not configured.");
      return null;
    }
  };
  const routerOsOrError = (res: Response): RouterOsGatewayProvider | null => {
    const provider = providerOrError(res);
    if (!provider) return null;
    if (!(provider instanceof RouterOsGatewayProvider)) {
      sendError(res, 409, "GATEWAY_NOT_ROUTEROS", "This action needs GATEWAY_MODE=routeros.");
      return null;
    }
    return provider;
  };

  async function loadSessionContext(id: string) {
    const [row] = await executor
      .select({ session: wifiSessions, pkg: wifiPackages })
      .from(wifiSessions)
      .innerJoin(wifiPackages, eq(wifiPackages.id, wifiSessions.packageId))
      .where(eq(wifiSessions.id, id))
      .limit(1);
    if (!row) return null;
    const [payment] = await executor
      .select({ id: payments.id, status: payments.status })
      .from(payments)
      .where(and(eq(payments.wifiSessionId, id), eq(payments.status, "SUCCESS")))
      .orderBy(desc(payments.createdAt))
      .limit(1);
    const [pending] = await executor
      .select({ id: wifiGatewayAttempts.id })
      .from(wifiGatewayAttempts)
      .where(and(eq(wifiGatewayAttempts.wifiSessionId, id), eq(wifiGatewayAttempts.status, "PENDING")))
      .limit(1);
    return { ...row, payment: payment ?? null, hasPendingAttempt: Boolean(pending) };
  }

  const lifecycleOf = (ctx: NonNullable<Awaited<ReturnType<typeof loadSessionContext>>>, mode: string) =>
    provisioningLifecycleState({
      sessionStatus: ctx.session.status,
      paymentSucceeded: ctx.payment !== null,
      deviceIdentityStatus: ctx.session.deviceIdentityStatus,
      deviceVerifiedBy: ctx.session.deviceVerifiedBy,
      gatewayMode: mode,
      hasPendingAttempt: ctx.hasPendingAttempt,
    });

  const audit = (req: Request, action: string, entityId: string, metadata: Record<string, unknown>) =>
    recordSecurityAudit({ actorUserId: req.auth!.user.id, action, entityType: "wifi_session", entityId, ipAddress: req.ip ?? null, metadata }, executor);

  /** GET /admin/wifi/sessions/:id/routeros/provisioning-preview: read-only dry run. Sends no writes. */
  router.get("/admin/wifi/sessions/:id/routeros/provisioning-preview", ...manage, async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    const provider = routerOsOrError(res);
    if (!provider) return;
    try {
      const ctx = await loadSessionContext(params.data.id);
      if (!ctx) return void sendError(res, 404, "SESSION_NOT_FOUND", "Wi-Fi session not found.");
      if (!ctx.session.clientMac) return void sendError(res, 409, "DEVICE_MAC_MISSING", "The session has no device yet.");
      if (!ctx.pkg.gatewayProfileName) return void sendError(res, 409, "PACKAGE_NOT_PROVISIONABLE", "The package has no gateway profile.");
      const request: ProvisionAccessRequest = {
        wifiSessionId: ctx.session.id,
        customerId: ctx.session.customerId,
        macAddress: ctx.session.clientMac,
        clientIp: ctx.session.clientIp,
        packageId: ctx.pkg.id,
        packageSlug: ctx.pkg.slug,
        gatewayProfileName: ctx.pkg.gatewayProfileName,
        durationMinutes: ctx.session.durationMinutesSnapshot,
        downloadLimitKbps: ctx.pkg.downloadLimitKbps,
        uploadLimitKbps: ctx.pkg.uploadLimitKbps,
      };
      const preview = await provider.previewProvisioning(request);
      sendSuccess(res, 200, { lifecycle: lifecycleOf(ctx, provider.mode), preview: { ...preview, plan: redactPlan(preview.plan) } });
    } catch (err) {
      const e = err instanceof GatewayError ? err : null;
      sendError(res, e ? 502 : 500, e?.code ?? "INTERNAL_ERROR", e?.message ?? "Could not build the provisioning preview.");
    }
  });

  /** POST /admin/wifi/sessions/:id/routeros/verify-device: asks the router to confirm the claimed device. Read-only on the router. */
  router.post("/admin/wifi/sessions/:id/routeros/verify-device", ...manage, async (req: Request, res: Response): Promise<void> => {
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    if (!routerOsOrError(res)) return;
    try {
      const ctx = await loadSessionContext(params.data.id);
      if (!ctx) return void sendError(res, 404, "SESSION_NOT_FOUND", "Wi-Fi session not found.");
      const result = await verifyClaimedDevice(ctx.session.id, resolvePaymentDeps({ ...options.paymentDeps, executor }));
      await audit(req, "wifi.admin.device_verification_requested", ctx.session.id, { outcome: result.outcome, code: result.code });
      sendSuccess(res, 200, { verification: result });
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Could not verify the device.");
    }
  });

  /** POST /admin/wifi/sessions/:id/routeros/provision: provisions a paid, router-verified session. Refused while provisioning is disabled. */
  router.post("/admin/wifi/sessions/:id/routeros/provision", ...manage, async (req: Request, res: Response): Promise<void> => {
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    const provider = routerOsOrError(res);
    if (!provider) return;
    if (!provider.provisioningEnabled) {
      return void sendError(res, 409, "PROVISIONING_DISABLED", provider.dryRun ? "RouterOS provisioning is in dry-run mode; use the preview." : "RouterOS provisioning is disabled.");
    }
    try {
      const ctx = await loadSessionContext(params.data.id);
      if (!ctx) return void sendError(res, 404, "SESSION_NOT_FOUND", "Wi-Fi session not found.");
      if (!ctx.payment) return void sendError(res, 409, "PAYMENT_NOT_SUCCESSFUL", "The session has no verified payment.");
      await audit(req, "wifi.admin.provision_requested", ctx.session.id, { paymentId: ctx.payment.id });
      const result = await activatePaidWifiSession({ wifiSessionId: ctx.session.id, paymentId: ctx.payment.id }, { executor, provider, ipAddress: req.ip ?? null });
      sendSuccess(res, 200, { activation: result });
    } catch (err) {
      if (err instanceof ProvisioningError) return void sendError(res, err.code === "SESSION_NOT_FOUND" ? 404 : 409, err.code, err.message);
      sendError(res, 500, "INTERNAL_ERROR", "Could not provision the session.");
    }
  });

  /**
   * POST /admin/wifi/sessions/:id/routeros/reconcile: compares DSH with the router. Read-only, except that
   * a session DSH has already ended (EXPIRED/REVOKED) but the router still holds is cleaned up when
   * provisioning (mutations) is enabled. A router-side drift never changes DSH state automatically.
   */
  router.post("/admin/wifi/sessions/:id/routeros/reconcile", ...manage, async (req: Request, res: Response): Promise<void> => {
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    const provider = routerOsOrError(res);
    if (!provider) return;
    try {
      const ctx = await loadSessionContext(params.data.id);
      if (!ctx) return void sendError(res, 404, "SESSION_NOT_FOUND", "Wi-Fi session not found.");
      const routerStatus = await provider.getAccessStatus(ctx.session.id);
      const dshStatus = ctx.session.status;
      const routerHas = routerStatus.state !== "NOT_FOUND";
      let finding: string;
      let action: "NONE" | "ROUTER_CLEANED" | "CLEANUP_NEEDS_PROVISIONING_ENABLED" = "NONE";
      if (dshStatus === "ACTIVE" && routerStatus.state === "ACTIVE") finding = "IN_SYNC_ACTIVE";
      else if (dshStatus === "ACTIVE") finding = "ACTIVE_IN_DSH_NOT_LOGGED_IN_ON_ROUTER";
      else if ((dshStatus === "EXPIRED" || dshStatus === "REVOKED") && routerHas) {
        finding = "ENDED_IN_DSH_PRESENT_ON_ROUTER";
        if (provider.provisioningEnabled) {
          await provider.revokeAccess({ wifiSessionId: ctx.session.id, reason: dshStatus === "EXPIRED" ? "EXPIRED" : "ADMIN_REVOKED" });
          action = "ROUTER_CLEANED";
        } else action = "CLEANUP_NEEDS_PROVISIONING_ENABLED";
      } else if (routerHas) finding = "NOT_ACTIVE_IN_DSH_PRESENT_ON_ROUTER";
      else finding = "IN_SYNC_NO_ROUTER_ENTRY";
      await audit(req, "wifi.admin.routeros_reconciled", ctx.session.id, { finding, action, dshStatus, routerState: routerStatus.state });
      sendSuccess(res, 200, {
        reconciliation: { lifecycle: lifecycleOf(ctx, provider.mode), dshStatus, routerState: routerStatus.state, routerDetail: routerStatus.detail ?? null, finding, action },
      });
    } catch (err) {
      const e = err instanceof GatewayError ? err : null;
      sendError(res, e ? 502 : 500, e?.code ?? "INTERNAL_ERROR", e?.message ?? "Could not reconcile the session.");
    }
  });

  /** POST /admin/wifi/sessions/:id/routeros/revoke: ends an ACTIVE session's access (router first, then DSH). */
  router.post("/admin/wifi/sessions/:id/routeros/revoke", ...manage, async (req: Request, res: Response): Promise<void> => {
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    const provider = routerOsOrError(res);
    if (!provider) return;
    try {
      const result = await revokeWifiSessionAccess(
        { wifiSessionId: params.data.id, reason: "ADMIN_REVOKED", actor: { type: "user", user: req.auth!.user } },
        { executor, provider, ipAddress: req.ip ?? null }
      );
      // CLEANUP_PENDING: the session is ended in DSH; router cleanup is retried by the lifecycle worker.
      sendSuccess(res, result.outcome === "CLEANUP_PENDING" ? 202 : 200, { revocation: result });
    } catch (err) {
      if (err instanceof ProvisioningError) return void sendError(res, err.code === "SESSION_NOT_FOUND" ? 404 : err.code === "FORBIDDEN" ? 403 : 409, err.code, err.message);
      sendError(res, 500, "INTERNAL_ERROR", "Could not revoke the session.");
    }
  });

  /** POST /admin/wifi/sessions/:id/routeros/reconnect: logs a still-valid ACTIVE session's device back in. Never extends the pass. */
  router.post("/admin/wifi/sessions/:id/routeros/reconnect", ...manage, async (req: Request, res: Response): Promise<void> => {
    const params = sessionIdParam.safeParse(req.params);
    if (!params.success) return void sendError(res, 400, "VALIDATION_ERROR", "A valid Wi-Fi session ID is required.");
    const provider = routerOsOrError(res);
    if (!provider) return;
    try {
      const result = await reconnectWifiSession({ wifiSessionId: params.data.id, trigger: "admin", actorUserId: req.auth!.user.id }, { executor, provider, ipAddress: req.ip ?? null });
      sendSuccess(res, result.outcome === "FAILED" ? 502 : 200, { reconnect: { ...result, connectivity: readConnectivity(params.data.id).state } });
    } catch (err) {
      if (err instanceof ProvisioningError) return void sendError(res, err.code === "SESSION_NOT_FOUND" ? 404 : 409, err.code, err.message);
      sendError(res, 500, "INTERNAL_ERROR", "Could not reconnect the session.");
    }
  });

  /** GET /admin/gateway/routeros/active-sessions: DSH-owned HotSpot logins only, MACs masked. Read-only. */
  router.get("/admin/gateway/routeros/active-sessions", ...manage, async (_req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const provider = routerOsOrError(res);
    if (!provider) return;
    try {
      const active = await provider.listDshActiveSessions();
      sendSuccess(res, 200, {
        sessions: active.map((a) => ({ user: a.user, device: maskMac(a.macAddress), server: a.server, uptimeSeconds: a.uptimeSeconds })),
      });
    } catch (err) {
      const e = err instanceof GatewayError ? err : null;
      sendError(res, e ? 502 : 500, e?.code ?? "INTERNAL_ERROR", e?.message ?? "Could not list router sessions.");
    }
  });

  return router;
}
