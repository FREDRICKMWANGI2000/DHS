import express, { Express, Request, Response, NextFunction, Router } from "express";
import cors from "cors";
import { env } from "./config/env";
import { db } from "./db/client";
import { healthRouter } from "./routes/health";
import { AuthRouterOptions, createAuthRouter } from "./routes/auth";
import { createAdminUsersRouter } from "./routes/admin-users";
import { createAdminJobsRouter } from "./routes/admin-jobs";
import { createRbacResourcesRouter } from "./routes/rbac-resources";
import { createServiceCatalogRouter } from "./routes/service-catalog";
import { createReceiptsRouter } from "./routes/receipts";
import { createWifiRouter, WifiRouterOptions } from "./routes/wifi";
import { createMpesaCallbackHandlers, createPaymentsRouter, PaymentsRouterOptions } from "./routes/payments";
import { MPESA_CALLBACK_PATH } from "./services/payments/mpesa/mpesa.config";
import { createCsrfProtectionMiddleware } from "./middleware/csrf";
import { DbExecutor } from "./services/auth/audit.service";

export function createApp(
  executor: DbExecutor = db,
  extraApiV1Router?: Router,
  authOptions?: Omit<AuthRouterOptions, "executor">,
  wifiOptions?: Omit<WifiRouterOptions, "executor">,
  paymentsOptions?: Omit<PaymentsRouterOptions, "executor">
): Express {
  const app = express();

  app.disable("x-powered-by");
  // Do not trust arbitrary X-Forwarded-For headers unless behind explicitly configured trusted proxies.
  // TRUST_PROXY_HOPS is the number of proxies in front of the API (e.g. 2 for Vercel rewrite -> Render);
  // without it every visitor would share one IP and one rate-limit bucket.
  app.set("trust proxy", env.trustProxyHops > 0 ? env.trustProxyHops : false);

  app.use(
    cors({
      // The website and (when PORTAL_URL is set) the captive portal address used on the hotspot network.
      origin: env.allowedOrigins,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Requested-With",
        "X-CSRF-Token",
      ],
    })
  );

  // Safaricom's STK callback: this exact path only, with its own 32 KB JSON parser, registered before
  // the global body parser and the CSRF middleware (Safaricom cannot send a CSRF token). The rest of
  // /api/v1 keeps full CSRF protection. Callback data is only a claim; STK Query confirms payments.
  app.post(MPESA_CALLBACK_PATH, ...createMpesaCallbackHandlers({ ...paymentsOptions, executor }));

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true }));

  // CSRF protection for browser state-changing requests (GET/HEAD/OPTIONS pass through)
  app.use("/api/v1", createCsrfProtectionMiddleware(executor));

  // API v1 Routes
  app.use("/api/v1/health", healthRouter);
  app.use("/api/v1/auth", createAuthRouter({ ...authOptions, executor }));
  app.use("/api/v1/services", createServiceCatalogRouter(executor));
  app.use("/api/v1/admin/users", createAdminUsersRouter(executor));
  app.use("/api/v1/admin/jobs", createAdminJobsRouter({ executor }));
  app.use("/api/v1", createReceiptsRouter({ executor }));
  app.use("/api/v1", createWifiRouter({ ...wifiOptions, executor }));
  app.use("/api/v1", createPaymentsRouter({ ...paymentsOptions, executor }));
  app.use("/api/v1", createRbacResourcesRouter(executor));
  if (extraApiV1Router) {
    app.use("/api/v1", extraApiV1Router);
  }

  // 404 Fallback
  app.use((_req: Request, res: Response) => {
    res.status(404).json({
      status: "error",
      message: "Endpoint not found",
    });
  });

  // Global Error Handler
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error("Unhandled Express error:", err.message);
    res.status(500).json({
      status: "error",
      message: "Internal server error",
    });
  });

  return app;
}

export const app = createApp(db);
