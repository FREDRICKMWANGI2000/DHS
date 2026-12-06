import { Request, Response, Router } from "express";
import { db } from "../db/client";
import { requirePermission } from "../middleware/authorize";
import { createIpRateLimiter, getSafeClientIp, RateLimitStore } from "../middleware/rate-limit";
import { DbExecutor } from "../services/auth/audit.service";
import { getPublicReceipt, ReceiptError, resendReceiptSms } from "../services/receipts/receipt.service";
import { SmsDeliveryProvider } from "../services/sms";
import { sendError, sendSuccess } from "../utils/api-response";

export const RECEIPT_VIEW_IP_MAX = 60;
export const RECEIPT_VIEW_WINDOW_MS = 15 * 60 * 1000;

export interface ReceiptsRouterOptions {
  executor?: DbExecutor;
  smsProvider?: SmsDeliveryProvider;
  rateLimitStore?: RateLimitStore;
  viewIpMax?: number;
}

export function createReceiptsRouter(options: ReceiptsRouterOptions = {}): Router {
  const executor = options.executor ?? db;
  const router = Router();
  const viewLimiter = createIpRateLimiter({
    scope: "receipts:view:ip",
    maxRequests: options.viewIpMax ?? RECEIPT_VIEW_IP_MAX,
    windowMs: RECEIPT_VIEW_WINDOW_MS,
    store: options.rateLimitStore,
    executor,
  });

  /**
   * GET /api/v1/receipts/:token
   * Public e-receipt lookup for the link sent by SMS. The token is the only credential, so the
   * response is never cached or indexed, and unknown and malformed tokens get the same 404.
   */
  router.get("/receipts/:token", viewLimiter, async (req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    try {
      const receipt = await getPublicReceipt(req.params.token, { executor });
      if (!receipt) {
        sendError(res, 404, "RECEIPT_NOT_FOUND", "This receipt link is invalid or has been replaced.");
        return;
      }
      sendSuccess(res, 200, { receipt });
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Could not load the receipt.");
    }
  });

  /**
   * POST /api/v1/payments/:id/receipt/resend
   * Staff re-sends a receipt SMS (`payments:manage`). Rotates the link; capped per receipt.
   */
  router.post(
    "/payments/:id/receipt/resend",
    requirePermission("payments:manage", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await resendReceiptSms(
          String(req.params.id),
          { userId: req.auth!.user.id, ipAddress: getSafeClientIp(req) },
          { executor, smsProvider: options.smsProvider }
        );
        sendSuccess(res, 200, result);
      } catch (err: unknown) {
        if (err instanceof ReceiptError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  return router;
}
