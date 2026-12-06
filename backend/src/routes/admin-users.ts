import { Request, Response, Router } from "express";
import { db } from "../db/client";
import {
  createRequireAnyPermissionMiddleware,
  requirePermission,
} from "../middleware/authorize";
import { getSafeClientIp } from "../middleware/rate-limit";
import { DbExecutor } from "../services/auth/audit.service";
import { AuthDomainError } from "../services/auth/auth.service";
import {
  changeAccountStatus,
  changeUserRole,
  createManagedUser,
  getManagedUserById,
  listManagedUsers,
  revokeUserSessionsByAdmin,
} from "../services/auth/user-management.service";
import { sendError, sendSuccess } from "../utils/api-response";

export function createAdminUsersRouter(executor: DbExecutor = db): Router {
  const router = Router();

  /**
   * GET /api/v1/admin/users
   * Lists user accounts with server-side pagination and filtering.
   * - Requires `users:read` (`ADMIN` or `SUPER_ADMIN`).
   * - `ADMIN` never receives `SUPER_ADMIN` rows and is blocked from `role=SUPER_ADMIN`.
   * - `SUPER_ADMIN` access is audited.
   */
  router.get(
    "/",
    requirePermission("users:read", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await listManagedUsers(
          req.auth!.user,
          {
            page: req.query.page,
            pageSize: req.query.pageSize ?? req.query.limit,
            role: req.query.role,
            status: req.query.status,
            search: req.query.search,
          },
          { ipAddress: getSafeClientIp(req) },
          executor
        );

        sendSuccess(res, 200, result);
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
   * GET /api/v1/admin/users/:id
   * Returns a single managed user's safe profile representation.
   * - Requires `users:read`.
   * - `ADMIN` is blocked from viewing `SUPER_ADMIN` records (`403 FORBIDDEN`).
   */
  router.get(
    "/:id",
    requirePermission("users:read", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const user = await getManagedUserById(
          req.auth!.user,
          req.params.id,
          { ipAddress: getSafeClientIp(req) },
          executor
        );

        sendSuccess(res, 200, { user });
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
   * POST /api/v1/admin/users
   * POST /api/v1/admin/users/invitations
   * Enforces RBAC role-creation boundaries first (`403 FORBIDDEN` for `CUSTOMER`, `STAFF`, or
   * `ADMIN` attempting to target `SUPER_ADMIN`), and blocks direct account creation with
   * `503 INVITATION_SCHEMA_REQUIRED` until the `user_invitations` migration and single-use
   * invitation acceptance flow are applied.
   */
  const handleProvisioningRequest = async (
    req: Request,
    res: Response
  ): Promise<void> => {
    try {
      const createdUser = await createManagedUser(
        req.auth!.user,
        req.body,
        { ipAddress: getSafeClientIp(req) },
        executor
      );

      sendSuccess(res, 201, { user: createdUser });
    } catch (err: unknown) {
      if (err instanceof AuthDomainError) {
        sendError(res, err.statusCode, err.code, err.message);
        return;
      }
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };

  router.post(
    "/",
    createRequireAnyPermissionMiddleware(
      [
        "users:create_staff",
        "users:create_admin",
        "users:create_super_admin",
        "users:manage",
      ],
      executor
    ),
    handleProvisioningRequest
  );

  router.post(
    "/invitations",
    createRequireAnyPermissionMiddleware(
      [
        "users:create_staff",
        "users:create_admin",
        "users:create_super_admin",
        "users:manage",
      ],
      executor
    ),
    handleProvisioningRequest
  );

  /**
   * PATCH /api/v1/admin/users/:id/role
   * Updates a user's role atomically, revoking all active sessions for that user.
   * - `ADMIN` cannot promote to `SUPER_ADMIN` or modify a `SUPER_ADMIN` account.
   * - Demoting the final active `SUPER_ADMIN` is rejected with `409 LAST_SUPER_ADMIN_PROTECTED`.
   */
  router.patch(
    "/:id/role",
    requirePermission("users:change_role", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await changeUserRole(
          req.auth!.user,
          req.params.id,
          req.body,
          { ipAddress: getSafeClientIp(req) },
          executor
        );

        sendSuccess(res, 200, result);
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
   * PATCH /api/v1/admin/users/:id/status
   * Updates a user's account status (`ACTIVE` or `DISABLED`) atomically.
   * - Disabling an account immediately revokes all active sessions for that user.
   * - `ADMIN` cannot modify a `SUPER_ADMIN` account.
   * - Disabling the final active `SUPER_ADMIN` is rejected with `409 LAST_SUPER_ADMIN_PROTECTED`.
   */
  router.patch(
    "/:id/status",
    requirePermission("users:disable", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await changeAccountStatus(
          req.auth!.user,
          req.params.id,
          req.body,
          { ipAddress: getSafeClientIp(req) },
          executor
        );

        sendSuccess(res, 200, result);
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
   * POST /api/v1/admin/users/:id/revoke-sessions
   * Revokes all active sessions for the specified user account.
   */
  router.post(
    "/:id/revoke-sessions",
    requirePermission("users:manage", executor),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const result = await revokeUserSessionsByAdmin(
          req.auth!.user,
          req.params.id,
          { ipAddress: getSafeClientIp(req) },
          executor
        );

        sendSuccess(res, 200, result);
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

export const adminUsersRouter = createAdminUsersRouter(db);
