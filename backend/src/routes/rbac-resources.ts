import { Request, Response, Router } from "express";
import { db } from "../db/client";
import { createAuthenticateMiddleware } from "../middleware/authenticate";
import {
  requireAssignedOrderAccess,
  requirePermission,
} from "../middleware/authorize";
import { getSafeClientIp } from "../middleware/rate-limit";
import { DbExecutor } from "../services/auth/audit.service";
import { AuthDomainError } from "../services/auth/auth.service";
import {
  assignStaffToOrder,
  getAuthorizedFinancialSummary,
  getAuthorizedOrderById,
  getAuthorizedOrderFileById,
  getAuthorizedOrderMessageById,
  getAuthorizedPaymentById,
  getAuthorizedWifiSessionById,
  listAuthorizedOrderFiles,
  listAuthorizedOrderMessages,
  listAuthorizedOrders,
  listAuthorizedPayments,
  listAuthorizedWifiSessions,
  updateAuthorizedBusinessSetting,
  updateAuthorizedOrderStatus,
} from "../services/auth/resource-access.service";
import { sendError, sendSuccess } from "../utils/api-response";

export function createRbacResourcesRouter(executor: DbExecutor = db): Router {
  const router = Router();
  const requireAuth = createAuthenticateMiddleware(executor);

  /**
   * GET /api/v1/orders
   * Lists orders scoped to `service_orders.customer_id = req.auth.user.id` for `CUSTOMER`,
   * active `staff_assignments` for `STAFF`, or all orders for `ADMIN`/`SUPER_ADMIN`.
   */
  router.get(
    "/orders",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const orders = await listAuthorizedOrders(req.auth!.user, executor);
        sendSuccess(res, 200, { orders });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/orders/:id
   * Enforces customer ownership (`customer_id = req.auth.user.id`), active staff assignment
   * (`staff_assignments.unassigned_at IS NULL`), or `orders:read_all` (`ADMIN` / `SUPER_ADMIN`).
   */
  router.get(
    "/orders/:id",
    requireAssignedOrderAccess({ orderIdParam: "id", executor }),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const order = await getAuthorizedOrderById(
          req.auth!.user,
          req.params.id,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { order });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * PATCH /api/v1/orders/:id/status
   * Updates an order's workflow status (`STAFF` on assigned orders or `ADMIN` / `SUPER_ADMIN`).
   */
  router.patch(
    "/orders/:id/status",
    requirePermission("orders:update_status", executor),
    requireAssignedOrderAccess({
      orderIdParam: "id",
      allowCustomerOwner: false,
      executor,
    }),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const body =
          req.body && typeof req.body === "object"
            ? (req.body as { status?: unknown; note?: string })
            : {};
        const order = await updateAuthorizedOrderStatus(
          req.auth!.user,
          req.params.id,
          body.status,
          body.note,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { order });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * POST /api/v1/orders/:id/assign
   * Assigns an active STAFF member to an order (`orders:assign` -> `ADMIN` / `SUPER_ADMIN`).
   */
  router.post(
    "/orders/:id/assign",
    requirePermission("orders:assign", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const body =
          req.body && typeof req.body === "object"
            ? (req.body as { staffUserId?: unknown; notes?: string })
            : {};
        const assignment = await assignStaffToOrder(
          req.auth!.user,
          {
            orderId: req.params.id,
            staffUserId: body.staffUserId,
            notes: body.notes ?? null,
          },
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 201, { assignment });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/orders/:id/files
   * Lists files for an order after verifying order ownership (`CUSTOMER`) or active staff assignment (`STAFF`).
   */
  router.get(
    "/orders/:id/files",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const files = await listAuthorizedOrderFiles(
          req.auth!.user,
          req.params.id,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { files });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/orders/:id/files/:fileId
   * Verifies order ownership (`CUSTOMER`) or active staff assignment (`STAFF`) before returning file access.
   */
  router.get(
    "/orders/:id/files/:fileId",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const file = await getAuthorizedOrderFileById(
          req.auth!.user,
          req.params.id,
          req.params.fileId,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { file });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/orders/:id/messages
   * Lists order messages. Customers only receive `CUSTOMER`-visibility messages; `INTERNAL` staff notes are stripped.
   */
  router.get(
    "/orders/:id/messages",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const messages = await listAuthorizedOrderMessages(
          req.auth!.user,
          req.params.id,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { messages });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/orders/:id/messages/:messageId
   * Fetches a specific order message, blocking `CUSTOMER` from accessing `INTERNAL` messages.
   */
  router.get(
    "/orders/:id/messages/:messageId",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const message = await getAuthorizedOrderMessageById(
          req.auth!.user,
          req.params.id,
          req.params.messageId,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { message });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/wifi/sessions
   * Lists Wi-Fi sessions scoped to `wifi_sessions.customer_id = req.auth.user.id` for `CUSTOMER`,
   * operational status fields for `STAFF`, or full records for `ADMIN`/`SUPER_ADMIN`.
   */
  router.get(
    "/wifi/sessions",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const wifiSessions = await listAuthorizedWifiSessions(
          req.auth!.user,
          executor
        );
        sendSuccess(res, 200, { wifiSessions });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/wifi/sessions/:id
   * Enforces `customer_id = req.auth.user.id` for `CUSTOMER`, operational status for `STAFF`, and full view for `ADMIN`/`SUPER_ADMIN`.
   */
  router.get(
    "/wifi/sessions/:id",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const wifiSession = await getAuthorizedWifiSessionById(
          req.auth!.user,
          req.params.id,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { wifiSession });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/payments
   * Lists payments scoped via `service_orders.customer_id` or `wifi_sessions.customer_id` for `CUSTOMER`,
   * active `staff_assignments` operational payment fields for `STAFF`, or all payments for `ADMIN`/`SUPER_ADMIN`.
   */
  router.get(
    "/payments",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const payments = await listAuthorizedPayments(req.auth!.user, executor);
        sendSuccess(res, 200, { payments });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/payments/:id
   * Enforces purchase ownership for `CUSTOMER`, assigned-order operational payment details for `STAFF`,
   * and full payment details for `ADMIN`/`SUPER_ADMIN`.
   */
  router.get(
    "/payments/:id",
    requireAuth,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const payment = await getAuthorizedPaymentById(
          req.auth!.user,
          req.params.id,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { payment });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * GET /api/v1/reports/financial
   * Strictly restricted to `ADMIN` and `SUPER_ADMIN` (`reports:read_financial`).
   * `STAFF` and `CUSTOMER` are denied (`403 FORBIDDEN`) at both middleware and service layers.
   */
  router.get(
    "/reports/financial",
    requirePermission("reports:read_financial", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const report = await getAuthorizedFinancialSummary(
          req.auth!.user,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { report });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  /**
   * PATCH /api/v1/settings/:key
   * Updates a business setting (`settings:update` for operational keys, `settings:manage_system` for system security keys).
   */
  router.patch(
    "/settings/:key",
    requirePermission("settings:update", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const rawKey = req.params.key;
        const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
        const body =
          req.body && typeof req.body === "object"
            ? (req.body as { value?: unknown; description?: string })
            : {};
        const setting = await updateAuthorizedBusinessSetting(
          req.auth!.user,
          key ?? "",
          body.value,
          body.description ?? null,
          getSafeClientIp(req),
          executor
        );
        sendSuccess(res, 200, { setting });
      } catch (err: unknown) {
        if (err instanceof AuthDomainError) {
          sendError(res, err.statusCode, err.code, err.message);
          return;
        }
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    }
  );

  return router;
}
