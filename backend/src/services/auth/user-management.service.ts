import { and, desc, eq, ilike, ne, or, sql, SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { normalizeEmail, normalizePhoneNumber } from "../../db/normalize";
import { User, users } from "../../db/schema";
import { DbExecutor, recordSecurityAudit } from "./audit.service";
import { AuthDomainError } from "./auth.service";
import {
  authorizePermission,
  canActorAssignRole,
  canActorManageTargetRole,
  hasPermission,
} from "./permissions";
import {
  AccountStatus,
  invalidateSessionsOnAccountDisable,
  invalidateSessionsOnRoleChange,
  revokeAllSessions,
  SafeAuthenticatedUser,
  UserRole,
  withSuperAdminRoleGuardLock,
} from "./session.service";
import { runAtomicTransaction } from "./verification.service";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const SUPER_ADMIN_MIN_PASSWORD_LENGTH = 12;

export interface ManagedUserDto {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phoneNumber: string | null;
  role: UserRole;
  status: AccountStatus;
  emailVerifiedAt: string | null;
  phoneVerifiedAt: string | null;
  lastLoginAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toManagedUserDto(user: User): ManagedUserDto {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email ?? null,
    phoneNumber: user.phoneNumber ?? null,
    role: user.role,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt
      ? user.emailVerifiedAt.toISOString()
      : null,
    phoneVerifiedAt: user.phoneVerifiedAt
      ? user.phoneVerifiedAt.toISOString()
      : null,
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

function assertActiveActor(
  actor: SafeAuthenticatedUser | null | undefined
): SafeAuthenticatedUser {
  if (!actor) {
    throw new AuthDomainError(
      401,
      "UNAUTHENTICATED",
      "Authentication required."
    );
  }
  if (actor.status !== "ACTIVE") {
    throw new AuthDomainError(
      403,
      "ACCOUNT_DISABLED",
      "Account is disabled. Please contact support."
    );
  }
  return actor;
}

function assertValidUuid(id: unknown, notFoundMessage: string): string {
  if (typeof id !== "string" || !UUID_REGEX.test(id.trim())) {
    throw new AuthDomainError(404, "NOT_FOUND", notFoundMessage);
  }
  return id.trim();
}

const canonicalRoleSchema = z.enum([
  "CUSTOMER",
  "STAFF",
  "ADMIN",
  "SUPER_ADMIN",
]);

const canonicalStatusSchema = z.enum(["ACTIVE", "DISABLED"]);

const createManagedUserSchema = z.object({
  firstName: z
    .string()
    .trim()
    .min(1, "First name is required.")
    .max(100, "First name must be at most 100 characters."),
  lastName: z
    .string()
    .trim()
    .min(1, "Last name is required.")
    .max(100, "Last name must be at most 100 characters."),
  email: z.string().optional().nullable(),
  phoneNumber: z.string().optional().nullable(),
  password: z.string().optional().nullable(),
  role: canonicalRoleSchema,
  status: canonicalStatusSchema.optional().default("ACTIVE"),
});

export interface AdminOperationContext {
  ipAddress: string;
}

/**
 * Validates RBAC authorization for privileged account provisioning (`STAFF`, `ADMIN`, or `SUPER_ADMIN`),
 * then blocks direct account creation (`503 INVITATION_SCHEMA_REQUIRED`) until the `user_invitations`
 * schema migration and single-use invitation acceptance flow are applied.
 *
 * Security invariants enforced:
 * - `CUSTOMER` and `STAFF` are rejected with `403 FORBIDDEN`.
 * - `ADMIN` attempting to provision `SUPER_ADMIN` is rejected with `403 FORBIDDEN` and audited
 *   (`auth.rbac.super_admin_escalation_blocked`).
 * - No account may be created with an administrator-supplied or shared temporary password.
 */
export async function createManagedUser(
  actor: SafeAuthenticatedUser | null | undefined,
  rawInput: unknown,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<ManagedUserDto> {
  const validActor = assertActiveActor(actor);

  const parsed = createManagedUserSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Invalid user provisioning payload."
    );
  }

  const {
    email: rawEmail,
    phoneNumber: rawPhone,
    password: rawPassword,
    role: targetRole,
  } = parsed.data;

  // Enforce role creation permissions before any other checks
  if (!canActorAssignRole(validActor.role, targetRole)) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.super_admin_escalation_blocked",
        entityType: "user",
        entityId: null,
        ipAddress: context.ipAddress,
        metadata: {
          actorRole: validActor.role,
          attemptedTargetRole: targetRole,
          operation: "create_managed_user",
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      `Role ${validActor.role} is not permitted to create ${targetRole} accounts.`
    );
  }

  if (targetRole === "STAFF") {
    authorizePermission(validActor, "users:create_staff");
  } else if (targetRole === "ADMIN") {
    authorizePermission(validActor, "users:create_admin");
  } else if (targetRole === "SUPER_ADMIN") {
    authorizePermission(validActor, "users:create_super_admin");
  } else {
    authorizePermission(validActor, "users:manage");
  }

  let normalizedEmail: string | null = null;
  if (typeof rawEmail === "string" && rawEmail.trim().length > 0) {
    try {
      normalizedEmail = normalizeEmail(rawEmail);
    } catch (err: unknown) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "Invalid email address."
      );
    }
  }

  let normalizedPhone: string | null = null;
  if (typeof rawPhone === "string" && rawPhone.trim().length > 0) {
    try {
      normalizedPhone = normalizePhoneNumber(rawPhone);
    } catch (err: unknown) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "Invalid phone number."
      );
    }
  }

  if (!normalizedEmail && !normalizedPhone) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "At least one contact method (email or phoneNumber) is required."
    );
  }

  await recordSecurityAudit(
    {
      actorUserId: validActor.id,
      action: "auth.rbac.unsafe_provisioning_blocked",
      entityType: "user_invitation",
      entityId: null,
      ipAddress: context.ipAddress,
      metadata: {
        actorRole: validActor.role,
        targetRole,
        attemptedAdminSuppliedPassword: Boolean(
          typeof rawPassword === "string" && rawPassword.length > 0
        ),
        reason: "user_invitations_schema_required_no_shared_passwords",
      },
    },
    executor
  );

  throw new AuthDomainError(
    503,
    "INVITATION_SCHEMA_REQUIRED",
    "Direct account provisioning with an administrator-supplied password is disabled. Privileged account creation requires the user_invitations migration so the invitee sets their own first password via a single-use invitation token."
  );
}

const changeUserRoleSchema = z.object({
  role: canonicalRoleSchema,
});

/**
 * Changes a target user's role atomically inside a PostgreSQL transaction:
 * - Enforces `users:change_role`.
 * - Prevents `ADMIN` from promoting any account to `SUPER_ADMIN` or modifying an existing `SUPER_ADMIN`.
 * - Prevents self-privilege escalation.
 * - Uses `withSuperAdminRoleGuardLock` (64-bit advisory lock + deterministic `FOR UPDATE` on all active `SUPER_ADMIN` rows)
 *   whenever the target user is or becomes `SUPER_ADMIN`, rejecting demotion of the final active `SUPER_ADMIN`
 *   with `409 LAST_SUPER_ADMIN_PROTECTED`.
 * - Revokes all active sessions for the target user and records an immutable audit event.
 */
export async function changeUserRole(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserIdInput: unknown,
  rawInput: unknown,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<{ user: ManagedUserDto; revokedSessionsCount: number }> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:change_role");

  const targetUserId = assertValidUuid(targetUserIdInput, "User not found.");

  const parsed = changeUserRoleSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "A valid role (CUSTOMER, STAFF, ADMIN, or SUPER_ADMIN) is required."
    );
  }

  const newRole = parsed.data.role;

  if (!canActorAssignRole(validActor.role, newRole)) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.super_admin_escalation_blocked",
        entityType: "user",
        entityId: targetUserId,
        ipAddress: context.ipAddress,
        metadata: {
          actorRole: validActor.role,
          attemptedNewRole: newRole,
          operation: "change_user_role",
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      `Role ${validActor.role} is not permitted to assign ${newRole}.`
    );
  }

  // Prevent non-SUPER_ADMIN from mutating their own role
  if (validActor.id === targetUserId && validActor.role !== "SUPER_ADMIN") {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.self_privilege_mutation_blocked",
        entityType: "user",
        entityId: targetUserId,
        ipAddress: context.ipAddress,
        metadata: {
          actorRole: validActor.role,
          attemptedNewRole: newRole,
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "You cannot change your own role."
    );
  }

  // Always serialize role changes through withSuperAdminRoleGuardLock so any transition
  // involving SUPER_ADMIN (either current role in DB or requested newRole) is 100% race-free.
  const outcome = await withSuperAdminRoleGuardLock(
    async (tx, activeSuperAdminIds) => {
      const lockedTargets = await tx.execute<{
        id: string;
        role: UserRole;
        status: AccountStatus;
      }>(
        sql`SELECT id, role, status
            FROM users
            WHERE id = ${targetUserId}
            FOR UPDATE`
      );

      const targetRow = lockedTargets.rows[0];
      if (!targetRow) {
        return { status: "not_found" as const };
      }

      if (!canActorManageTargetRole(validActor.role, targetRow.role)) {
        await recordSecurityAudit(
          {
            actorUserId: validActor.id,
            action: "auth.rbac.super_admin_modification_blocked",
            entityType: "user",
            entityId: targetRow.id,
            ipAddress: context.ipAddress,
            metadata: {
              actorRole: validActor.role,
              targetCurrentRole: targetRow.role,
              attemptedNewRole: newRole,
              operation: "change_user_role",
            },
          },
          tx
        );
        return { status: "forbidden_target" as const };
      }

      const isDemotingActiveSuperAdmin =
        targetRow.role === "SUPER_ADMIN" &&
        targetRow.status === "ACTIVE" &&
        newRole !== "SUPER_ADMIN" &&
        activeSuperAdminIds.includes(targetRow.id);

      if (isDemotingActiveSuperAdmin && activeSuperAdminIds.length <= 1) {
        await recordSecurityAudit(
          {
            actorUserId: validActor.id,
            action: "auth.super_admin.last_admin_blocked",
            entityType: "user",
            entityId: targetRow.id,
            ipAddress: context.ipAddress,
            metadata: {
              operation: "demote_super_admin",
              previousRole: targetRow.role,
              attemptedNewRole: newRole,
              activeSuperAdminCount: activeSuperAdminIds.length,
            },
          },
          tx
        );

        return { status: "last_super_admin_blocked" as const };
      }

      const nowDate = new Date();
      const [updatedUser] = await tx
        .update(users)
        .set({
          role: newRole,
          updatedAt: nowDate,
        })
        .where(eq(users.id, targetRow.id))
        .returning();

      const revokedCount = await invalidateSessionsOnRoleChange(
        {
          targetUserId: targetRow.id,
          actorUserId: validActor.id,
          previousRole: targetRow.role,
          newRole,
          ipAddress: context.ipAddress,
        },
        tx
      );

      const involvesSuperAdmin =
        targetRow.role === "SUPER_ADMIN" || newRole === "SUPER_ADMIN";

      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: involvesSuperAdmin
            ? "users.privileged_role.changed"
            : "users.role.changed",
          entityType: "user",
          entityId: targetRow.id,
          ipAddress: context.ipAddress,
          metadata: {
            actorRole: validActor.role,
            previousRole: targetRow.role,
            newRole,
            revokedSessionsCount: revokedCount,
          },
        },
        tx
      );

      return {
        status: "updated" as const,
        user: updatedUser,
        revokedSessionsCount: revokedCount,
      };
    },
    executor
  );

  if (outcome.status === "not_found") {
    throw new AuthDomainError(404, "NOT_FOUND", "User account not found.");
  }

  if (outcome.status === "forbidden_target") {
    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Administrators are not permitted to modify SUPER_ADMIN accounts."
    );
  }

  if (outcome.status === "last_super_admin_blocked") {
    throw new AuthDomainError(
      409,
      "LAST_SUPER_ADMIN_PROTECTED",
      "Cannot demote or remove the last active SUPER_ADMIN account."
    );
  }

  return {
    user: toManagedUserDto(outcome.user),
    revokedSessionsCount: outcome.revokedSessionsCount,
  };
}

const changeAccountStatusSchema = z.object({
  status: canonicalStatusSchema,
  reason: z.string().trim().max(250).optional(),
});

/**
 * Changes a user's account status (`ACTIVE` or `DISABLED`) atomically inside a PostgreSQL transaction:
 * - Only `ACTIVE` and `DISABLED` statuses exist.
 * - `ADMIN` can never disable or modify a `SUPER_ADMIN` account (`403 FORBIDDEN`).
 * - Disabling the final active `SUPER_ADMIN` is blocked under `withSuperAdminRoleGuardLock`
 *   with `409 LAST_SUPER_ADMIN_PROTECTED`.
 * - Disabling an account immediately revokes all of its active sessions.
 */
export async function changeAccountStatus(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserIdInput: unknown,
  rawInput: unknown,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<{ user: ManagedUserDto; revokedSessionsCount: number }> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:disable");

  const targetUserId = assertValidUuid(targetUserIdInput, "User not found.");

  const parsed = changeAccountStatusSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "A valid account status (ACTIVE or DISABLED) is required."
    );
  }

  const newStatus = parsed.data.status;
  const reason = parsed.data.reason ?? null;

  const outcome = await withSuperAdminRoleGuardLock(
    async (tx, activeSuperAdminIds) => {
      const lockedTargets = await tx.execute<{
        id: string;
        role: UserRole;
        status: AccountStatus;
      }>(
        sql`SELECT id, role, status
            FROM users
            WHERE id = ${targetUserId}
            FOR UPDATE`
      );

      const targetRow = lockedTargets.rows[0];
      if (!targetRow) {
        return { status: "not_found" as const };
      }

      if (!canActorManageTargetRole(validActor.role, targetRow.role)) {
        await recordSecurityAudit(
          {
            actorUserId: validActor.id,
            action: "auth.rbac.super_admin_modification_blocked",
            entityType: "user",
            entityId: targetRow.id,
            ipAddress: context.ipAddress,
            metadata: {
              actorRole: validActor.role,
              targetCurrentRole: targetRow.role,
              attemptedNewStatus: newStatus,
              operation: "change_account_status",
            },
          },
          tx
        );
        return { status: "forbidden_target" as const };
      }

      const isDisablingActiveSuperAdmin =
        targetRow.role === "SUPER_ADMIN" &&
        targetRow.status === "ACTIVE" &&
        newStatus === "DISABLED" &&
        activeSuperAdminIds.includes(targetRow.id);

      if (isDisablingActiveSuperAdmin && activeSuperAdminIds.length <= 1) {
        await recordSecurityAudit(
          {
            actorUserId: validActor.id,
            action: "auth.super_admin.last_admin_blocked",
            entityType: "user",
            entityId: targetRow.id,
            ipAddress: context.ipAddress,
            metadata: {
              operation: "disable_super_admin",
              previousStatus: targetRow.status,
              attemptedNewStatus: newStatus,
              activeSuperAdminCount: activeSuperAdminIds.length,
            },
          },
          tx
        );

        return { status: "last_super_admin_blocked" as const };
      }

      if (validActor.id === targetRow.id && newStatus === "DISABLED") {
        return { status: "self_disable_blocked" as const };
      }

      const nowDate = new Date();
      const [updatedUser] = await tx
        .update(users)
        .set({
          status: newStatus,
          updatedAt: nowDate,
        })
        .where(eq(users.id, targetRow.id))
        .returning();

      let revokedCount = 0;
      if (newStatus === "DISABLED") {
        revokedCount = await invalidateSessionsOnAccountDisable(
          {
            targetUserId: targetRow.id,
            actorUserId: validActor.id,
            ipAddress: context.ipAddress,
          },
          tx
        );
      }

      const involvesSuperAdmin = targetRow.role === "SUPER_ADMIN";

      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: involvesSuperAdmin
            ? "users.privileged_status.changed"
            : newStatus === "DISABLED"
              ? "users.account.disabled"
              : "users.account.enabled",
          entityType: "user",
          entityId: targetRow.id,
          ipAddress: context.ipAddress,
          metadata: {
            actorRole: validActor.role,
            targetRole: targetRow.role,
            previousStatus: targetRow.status,
            newStatus,
            reason,
            revokedSessionsCount: revokedCount,
          },
        },
        tx
      );

      return {
        status: "updated" as const,
        user: updatedUser,
        revokedSessionsCount: revokedCount,
      };
    },
    executor
  );

  if (outcome.status === "not_found") {
    throw new AuthDomainError(404, "NOT_FOUND", "User account not found.");
  }

  if (outcome.status === "forbidden_target") {
    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Administrators are not permitted to modify SUPER_ADMIN accounts."
    );
  }

  if (outcome.status === "last_super_admin_blocked") {
    throw new AuthDomainError(
      409,
      "LAST_SUPER_ADMIN_PROTECTED",
      "Cannot disable the last active SUPER_ADMIN account."
    );
  }

  if (outcome.status === "self_disable_blocked") {
    throw new AuthDomainError(
      400,
      "SELF_DISABLE_FORBIDDEN",
      "You cannot disable your own active account."
    );
  }

  return {
    user: toManagedUserDto(outcome.user),
    revokedSessionsCount: outcome.revokedSessionsCount,
  };
}

/**
 * Convenience helper to disable a user account (`status = 'DISABLED'`) and revoke its sessions.
 */
export async function disableUserAccount(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserId: unknown,
  context: AdminOperationContext,
  reason?: string,
  executor: DbExecutor = db
): Promise<{ user: ManagedUserDto; revokedSessionsCount: number }> {
  return changeAccountStatus(
    actor,
    targetUserId,
    { status: "DISABLED", reason },
    context,
    executor
  );
}

/**
 * Convenience helper to re-enable a disabled user account (`status = 'ACTIVE'`).
 */
export async function enableUserAccount(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserId: unknown,
  context: AdminOperationContext,
  reason?: string,
  executor: DbExecutor = db
): Promise<{ user: ManagedUserDto; revokedSessionsCount: number }> {
  return changeAccountStatus(
    actor,
    targetUserId,
    { status: "ACTIVE", reason },
    context,
    executor
  );
}

/**
 * Revokes all active sessions for a target user (`POST /api/v1/admin/users/:id/revoke-sessions`).
 * Enforces that `ADMIN` cannot target a `SUPER_ADMIN` account.
 */
export async function revokeUserSessionsByAdmin(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserIdInput: unknown,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<{ userId: string; revokedSessionsCount: number }> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:manage");

  const targetUserId = assertValidUuid(targetUserIdInput, "User not found.");

  return runAtomicTransaction(executor, async (tx) => {
    const [targetUser] = await tx
      .select()
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1);

    if (!targetUser) {
      throw new AuthDomainError(404, "NOT_FOUND", "User account not found.");
    }

    if (!canActorManageTargetRole(validActor.role, targetUser.role)) {
      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: "auth.rbac.super_admin_modification_blocked",
          entityType: "user",
          entityId: targetUser.id,
          ipAddress: context.ipAddress,
          metadata: {
            actorRole: validActor.role,
            targetRole: targetUser.role,
            operation: "admin_revoke_sessions",
          },
        },
        tx
      );
      throw new AuthDomainError(
        403,
        "FORBIDDEN",
        "Administrators are not permitted to revoke sessions for SUPER_ADMIN accounts."
      );
    }

    const revokedCount = await revokeAllSessions(
      {
        userId: targetUser.id,
        actorUserId: validActor.id,
        reason: "admin_forced_session_revocation",
        ipAddress: context.ipAddress,
      },
      tx
    );

    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "users.sessions.admin_revoked",
        entityType: "user",
        entityId: targetUser.id,
        ipAddress: context.ipAddress,
        metadata: {
          actorRole: validActor.role,
          targetRole: targetUser.role,
          revokedSessionsCount: revokedCount,
        },
      },
      tx
    );

    return {
      userId: targetUser.id,
      revokedSessionsCount: revokedCount,
    };
  });
}

export interface ListManagedUsersQuery {
  page?: unknown;
  pageSize?: unknown;
  role?: unknown;
  status?: unknown;
  search?: unknown;
}

export interface ListManagedUsersResult {
  users: ManagedUserDto[];
  pagination: {
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
  };
}

/**
 * Lists user accounts according to caller permission scope (`GET /api/v1/admin/users`):
 * - Requires `users:read` (`ADMIN` or `SUPER_ADMIN`). `CUSTOMER` and `STAFF` are rejected.
 * - `ADMIN` is strictly prohibited from listing or filtering `SUPER_ADMIN` accounts.
 * - `SUPER_ADMIN` access is audited.
 */
export async function listManagedUsers(
  actor: SafeAuthenticatedUser | null | undefined,
  query: ListManagedUsersQuery,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<ListManagedUsersResult> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:read");

  const rawPage = Number(query.page ?? 1);
  const rawPageSize = Number(query.pageSize ?? 20);
  const page =
    Number.isInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 10_000) : 1;
  const pageSize =
    Number.isInteger(rawPageSize) && rawPageSize >= 1
      ? Math.min(rawPageSize, 100)
      : 20;

  const conditions: SQL[] = [];

  if (query.role !== undefined && query.role !== "") {
    const parsedRole = canonicalRoleSchema.safeParse(query.role);
    if (!parsedRole.success) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        "Invalid role filter."
      );
    }

    if (
      parsedRole.data === "SUPER_ADMIN" &&
      !hasPermission(validActor, "users:manage_super_admin")
    ) {
      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: "auth.rbac.denied",
          entityType: "user",
          entityId: "list_super_admin",
          ipAddress: context.ipAddress,
          metadata: {
            actorRole: validActor.role,
            reason: "admin_cannot_list_super_admins",
          },
        },
        executor
      );
      throw new AuthDomainError(
        403,
        "FORBIDDEN",
        "Administrators are not permitted to access SUPER_ADMIN records."
      );
    }

    conditions.push(eq(users.role, parsedRole.data));
  } else if (!hasPermission(validActor, "users:manage_super_admin")) {
    // ADMIN callers never receive SUPER_ADMIN records in user listings
    conditions.push(ne(users.role, "SUPER_ADMIN"));
  }

  if (query.status !== undefined && query.status !== "") {
    const parsedStatus = canonicalStatusSchema.safeParse(query.status);
    if (!parsedStatus.success) {
      throw new AuthDomainError(
        400,
        "VALIDATION_ERROR",
        "Invalid status filter."
      );
    }
    conditions.push(eq(users.status, parsedStatus.data));
  }

  if (typeof query.search === "string" && query.search.trim().length > 0) {
    const term = `%${query.search.trim()}%`;
    conditions.push(
      or(
        ilike(users.firstName, term),
        ilike(users.lastName, term),
        ilike(users.email, term),
        ilike(users.phoneNumber, term)
      )!
    );
  }

  const whereClause =
    conditions.length === 0
      ? undefined
      : conditions.length === 1
        ? conditions[0]
        : and(...conditions);

  const countRows = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(whereClause);

  const totalCount = Number(countRows[0]?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const offset = (page - 1) * pageSize;

  const rows = await executor
    .select()
    .from(users)
    .where(whereClause)
    .orderBy(desc(users.createdAt))
    .limit(pageSize)
    .offset(offset);

  if (validActor.role === "SUPER_ADMIN") {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "admin.users.listed",
        entityType: "user",
        entityId: null,
        ipAddress: context.ipAddress,
        metadata: {
          page,
          pageSize,
          returnedCount: rows.length,
        },
      },
      executor
    );
  }

  return {
    users: rows.map(toManagedUserDto),
    pagination: {
      page,
      pageSize,
      totalCount,
      totalPages,
    },
  };
}

/**
 * Fetches a single user account by ID (`GET /api/v1/admin/users/:id`):
 * - Requires `users:read`.
 * - `ADMIN` is blocked (`403 FORBIDDEN`) from accessing a `SUPER_ADMIN` record.
 * - `SUPER_ADMIN` access is audited.
 */
export async function getManagedUserById(
  actor: SafeAuthenticatedUser | null | undefined,
  targetUserIdInput: unknown,
  context: AdminOperationContext,
  executor: DbExecutor = db
): Promise<ManagedUserDto> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:read");

  const targetUserId = assertValidUuid(targetUserIdInput, "User not found.");

  const [targetUser] = await executor
    .select()
    .from(users)
    .where(eq(users.id, targetUserId))
    .limit(1);

  if (!targetUser) {
    throw new AuthDomainError(404, "NOT_FOUND", "User account not found.");
  }

  if (!canActorManageTargetRole(validActor.role, targetUser.role)) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.denied",
        entityType: "user",
        entityId: targetUser.id,
        ipAddress: context.ipAddress,
        metadata: {
          actorRole: validActor.role,
          targetRole: targetUser.role,
          reason: "admin_cannot_access_super_admin_record",
        },
      },
      executor
    );
    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Administrators are not permitted to access SUPER_ADMIN records."
    );
  }

  if (validActor.role === "SUPER_ADMIN") {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "admin.users.viewed",
        entityType: "user",
        entityId: targetUser.id,
        ipAddress: context.ipAddress,
        metadata: {
          targetRole: targetUser.role,
        },
      },
      executor
    );
  }

  return toManagedUserDto(targetUser);
}
