import { NextFunction, Request, RequestHandler, Response } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { serviceOrders, staffAssignments } from "../db/schema";
import { DbExecutor, recordSecurityAudit } from "../services/auth/audit.service";
import {
  hasAllPermissions,
  hasAnyPermission,
  hasPermission,
  Permission,
} from "../services/auth/permissions";
import {
  AuthenticatedSessionContext,
  validateSession,
} from "../services/auth/session.service";
import { clearSessionCookie, getSessionCookie } from "../utils/auth-cookie";
import { sendError } from "../utils/api-response";
import {
  createRequireRoleMiddleware,
  requireRole,
} from "./authenticate";
import { getSafeClientIp } from "./rate-limit";

export { createRequireRoleMiddleware, requireRole };

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

/**
 * Ensures `req.auth` is populated from the database-backed session and that the user is ACTIVE.
 * If unauthenticated or disabled, sends the appropriate 401/403 response and returns `null`.
 */
async function ensureAuthenticatedActiveUser(
  req: Request,
  res: Response,
  executor: DbExecutor
): Promise<AuthenticatedSessionContext | null> {
  if (req.auth) {
    if (req.auth.user.status !== "ACTIVE") {
      clearSessionCookie(res);
      sendError(
        res,
        403,
        "ACCOUNT_DISABLED",
        "Account is disabled. Please contact support."
      );
      return null;
    }
    return req.auth;
  }

  const rawToken = getSessionCookie(req);
  if (!rawToken) {
    sendError(res, 401, "UNAUTHENTICATED", "Authentication required.");
    return null;
  }

  const result = await validateSession(
    rawToken,
    {
      ipAddress: getSafeClientIp(req),
      auditFailures: true,
    },
    executor
  );

  if (!result.valid) {
    clearSessionCookie(res);

    if (result.reason === "ACCOUNT_DISABLED") {
      sendError(
        res,
        403,
        "ACCOUNT_DISABLED",
        "Account is disabled. Please contact support."
      );
      return null;
    }

    sendError(res, 401, "UNAUTHENTICATED", "Invalid or expired session.");
    return null;
  }

  req.auth = result.context;
  return result.context;
}

/**
 * Middleware enforcing a single required permission (`resource:action`) against `req.auth.user`.
 */
export function requirePermission(
  permission: Permission,
  executor: DbExecutor = db
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const auth = await ensureAuthenticatedActiveUser(req, res, executor);
      if (!auth) {
        return;
      }

      if (!hasPermission(auth.user, permission)) {
        await recordSecurityAudit(
          {
            actorUserId: auth.user.id,
            action: "auth.rbac.denied",
            entityType: "route",
            entityId: `${req.method} ${req.originalUrl}`,
            ipAddress: getSafeClientIp(req),
            metadata: {
              userRole: auth.user.role,
              requiredPermission: permission,
            },
          },
          executor
        );

        sendError(
          res,
          403,
          "FORBIDDEN",
          "Insufficient permissions for this operation."
        );
        return;
      }

      next();
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

/**
 * Factory creating a middleware that requires at least one of the specified permissions.
 */
export function createRequireAnyPermissionMiddleware(
  permissions: ReadonlyArray<Permission>,
  executor: DbExecutor = db
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const auth = await ensureAuthenticatedActiveUser(req, res, executor);
      if (!auth) {
        return;
      }

      if (!hasAnyPermission(auth.user, permissions)) {
        await recordSecurityAudit(
          {
            actorUserId: auth.user.id,
            action: "auth.rbac.denied",
            entityType: "route",
            entityId: `${req.method} ${req.originalUrl}`,
            ipAddress: getSafeClientIp(req),
            metadata: {
              userRole: auth.user.role,
              requiredAnyPermissions: permissions,
            },
          },
          executor
        );

        sendError(
          res,
          403,
          "FORBIDDEN",
          "Insufficient permissions for this operation."
        );
        return;
      }

      next();
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

/**
 * Middleware requiring at least one of the provided permissions (`requireAnyPermission(...permissions)`).
 */
export function requireAnyPermission(
  ...permissions: Permission[]
): RequestHandler {
  return createRequireAnyPermissionMiddleware(permissions, db);
}

/**
 * Factory creating a middleware that requires all of the specified permissions.
 */
export function createRequireAllPermissionsMiddleware(
  permissions: ReadonlyArray<Permission>,
  executor: DbExecutor = db
): RequestHandler {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const auth = await ensureAuthenticatedActiveUser(req, res, executor);
      if (!auth) {
        return;
      }

      if (!hasAllPermissions(auth.user, permissions)) {
        await recordSecurityAudit(
          {
            actorUserId: auth.user.id,
            action: "auth.rbac.denied",
            entityType: "route",
            entityId: `${req.method} ${req.originalUrl}`,
            ipAddress: getSafeClientIp(req),
            metadata: {
              userRole: auth.user.role,
              requiredAllPermissions: permissions,
            },
          },
          executor
        );

        sendError(
          res,
          403,
          "FORBIDDEN",
          "Insufficient permissions for this operation."
        );
        return;
      }

      next();
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

/**
 * Middleware requiring all of the provided permissions (`requireAllPermissions(...permissions)`).
 */
export function requireAllPermissions(
  ...permissions: Permission[]
): RequestHandler {
  return createRequireAllPermissionsMiddleware(permissions, db);
}

export type ResourceOwnerResolver = (
  req: Request,
  executor: DbExecutor
) => string | null | undefined | Promise<string | null | undefined>;

export interface RequireSelfOrPermissionOptions {
  executor?: DbExecutor;
  /**
   * When true, returns 404 NOT_FOUND instead of 403 FORBIDDEN when a non-privileged
   * caller attempts to access a resource owned by another user (prevents UUID/IDOR probing).
   */
  hideResourceExistence?: boolean;
}

/**
 * Allows access if `getResourceOwner(req)` matches `req.auth.user.id` OR if `req.auth.user`
 * holds the override `permission` (e.g. `users:read`, `orders:read_all`).
 */
export function requireSelfOrPermission(
  permission: Permission,
  getResourceOwner: ResourceOwnerResolver,
  options: RequireSelfOrPermissionOptions = {}
): RequestHandler {
  const executor = options.executor ?? db;
  const hideResourceExistence = options.hideResourceExistence ?? false;

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const auth = await ensureAuthenticatedActiveUser(req, res, executor);
      if (!auth) {
        return;
      }

      // If caller holds the elevated override permission, allow immediately
      if (hasPermission(auth.user, permission)) {
        next();
        return;
      }

      const ownerUserId = await getResourceOwner(req, executor);
      if (ownerUserId && ownerUserId === auth.user.id) {
        next();
        return;
      }

      await recordSecurityAudit(
        {
          actorUserId: auth.user.id,
          action: "auth.rbac.denied",
          entityType: "route",
          entityId: `${req.method} ${req.originalUrl}`,
          ipAddress: getSafeClientIp(req),
          metadata: {
            userRole: auth.user.role,
            requiredPermissionOrSelf: permission,
            reason: ownerUserId ? "not_resource_owner" : "resource_not_found",
          },
        },
        executor
      );

      if (hideResourceExistence || !ownerUserId) {
        sendError(res, 404, "NOT_FOUND", "Requested resource was not found.");
        return;
      }

      sendError(
        res,
        403,
        "FORBIDDEN",
        "Insufficient permissions for this operation."
      );
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

export interface RequireAssignedOrderAccessOptions {
  orderIdParam?: string;
  allowCustomerOwner?: boolean;
  executor?: DbExecutor;
}

/**
 * Enforces order-level access control on routes parameterized by `:id` / `:orderId`:
 * - `ADMIN` and `SUPER_ADMIN` (`orders:read_all`): Allowed if the order exists.
 * - `STAFF` (`orders:read_assigned`): Allowed ONLY if an active `staff_assignments` record
 *   (`staff_user_id = req.auth.user.id AND unassigned_at IS NULL`) exists for this order.
 * - `CUSTOMER` (when `allowCustomerOwner` is true, default true): Allowed ONLY if
 *   `service_orders.customer_id = req.auth.user.id`.
 * Returns `404 NOT_FOUND` when unauthorized or missing to prevent IDOR enumeration.
 */
export function requireAssignedOrderAccess(
  options: RequireAssignedOrderAccessOptions = {}
): RequestHandler {
  const orderIdParam = options.orderIdParam ?? "id";
  const allowCustomerOwner = options.allowCustomerOwner ?? true;
  const executor = options.executor ?? db;

  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const auth = await ensureAuthenticatedActiveUser(req, res, executor);
      if (!auth) {
        return;
      }

      const rawParam = req.params[orderIdParam] ?? req.params.orderId;
      const orderId = Array.isArray(rawParam) ? rawParam[0] : rawParam;

      if (!isValidUuid(orderId)) {
        sendError(res, 404, "NOT_FOUND", "Order not found.");
        return;
      }

      if (hasPermission(auth.user, "orders:read_all")) {
        const [order] = await executor
          .select({ id: serviceOrders.id })
          .from(serviceOrders)
          .where(eq(serviceOrders.id, orderId))
          .limit(1);

        if (!order) {
          sendError(res, 404, "NOT_FOUND", "Order not found.");
          return;
        }

        next();
        return;
      }

      if (auth.user.role === "STAFF") {
        const [assigned] = await executor
          .select({ id: staffAssignments.id })
          .from(staffAssignments)
          .where(
            and(
              eq(staffAssignments.orderId, orderId),
              eq(staffAssignments.staffUserId, auth.user.id),
              isNull(staffAssignments.unassignedAt)
            )
          )
          .limit(1);

        if (assigned) {
          next();
          return;
        }

        await recordSecurityAudit(
          {
            actorUserId: auth.user.id,
            action: "auth.idor.order_access_denied",
            entityType: "service_order",
            entityId: orderId,
            ipAddress: getSafeClientIp(req),
            metadata: {
              actorRole: auth.user.role,
              reason: "staff_not_assigned_to_order",
            },
          },
          executor
        );

        sendError(res, 404, "NOT_FOUND", "Order not found.");
        return;
      }

      if (allowCustomerOwner && auth.user.role === "CUSTOMER") {
        const [ownedOrder] = await executor
          .select({ id: serviceOrders.id })
          .from(serviceOrders)
          .where(
            and(
              eq(serviceOrders.id, orderId),
              eq(serviceOrders.customerId, auth.user.id)
            )
          )
          .limit(1);

        if (ownedOrder) {
          next();
          return;
        }

        await recordSecurityAudit(
          {
            actorUserId: auth.user.id,
            action: "auth.idor.order_access_denied",
            entityType: "service_order",
            entityId: orderId,
            ipAddress: getSafeClientIp(req),
            metadata: {
              actorRole: auth.user.role,
              reason: "customer_does_not_own_order",
            },
          },
          executor
        );

        sendError(res, 404, "NOT_FOUND", "Order not found.");
        return;
      }

      await recordSecurityAudit(
        {
          actorUserId: auth.user.id,
          action: "auth.rbac.denied",
          entityType: "service_order",
          entityId: orderId,
          ipAddress: getSafeClientIp(req),
          metadata: {
            actorRole: auth.user.role,
            reason: "role_not_permitted_for_order_access",
          },
        },
        executor
      );

      sendError(
        res,
        403,
        "FORBIDDEN",
        "Insufficient permissions for this operation."
      );
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}
