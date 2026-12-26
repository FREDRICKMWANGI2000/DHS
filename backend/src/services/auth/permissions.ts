import { AuthDomainError } from "./auth.service";
import { SafeAuthenticatedUser, UserRole } from "./session.service";

/**
 * Strongly typed resource:action permission identifiers for Digital Services Hub (DSH).
 * Enforced strictly on the backend against the authenticated PostgreSQL user record.
 */
export const ALL_PERMISSIONS = [
  // USERS
  "users:read",
  "users:read_own",
  "users:read_assigned_customer",
  "users:create_staff",
  "users:create_admin",
  "users:create_super_admin",
  "users:update",
  "users:update_own",
  "users:change_role",
  "users:change_super_admin_role",
  "users:disable",
  "users:manage",
  "users:manage_super_admin",

  // ORDERS
  "orders:read_all",
  "orders:read_own",
  "orders:read_assigned",
  "orders:create",
  "orders:assign",
  "orders:update_status",
  "orders:manage",

  // SERVICES
  "services:read",
  "services:manage",
  "services:update_prices",

  // WIFI
  "wifi:read_packages",
  "wifi:manage_packages",
  "wifi:read_own_sessions",
  "wifi:read_operational_sessions",
  "wifi:manage_sessions",
  "wifi:manage_own_devices",
  "wifi:manage_devices",

  // PAYMENTS
  "payments:read_own",
  "payments:read_operational",
  "payments:read_all",
  "payments:manage",
  "payments:refund",

  // REPORTS
  "reports:read_financial",
  "reports:read_operational",

  // FILES
  "files:read_own",
  "files:read_assigned",
  "files:upload",
  "files:manage",

  // MESSAGES
  "messages:read_own",
  "messages:read_assigned",
  "messages:send_own",
  "messages:send_assigned",
  "messages:read_internal",
  "messages:manage",

  // SETTINGS
  "settings:read",
  "settings:update",
  "settings:manage_system",

  // AUDIT
  "audit:read",
  "audit:read_all",
  "audit:read_own_events",

  // JOBS (Stage 5 background job queue)
  "jobs:read",
  "jobs:manage",
] as const;

export type Permission = (typeof ALL_PERMISSIONS)[number];

const CUSTOMER_PERMISSIONS: ReadonlyArray<Permission> = [
  "users:read_own",
  "users:update_own",
  "orders:read_own",
  "orders:create",
  "services:read",
  "wifi:read_packages",
  "wifi:read_own_sessions",
  "wifi:manage_own_devices",
  "payments:read_own",
  "files:read_own",
  "files:upload",
  "messages:read_own",
  "messages:send_own",
  "audit:read_own_events",
];

const STAFF_PERMISSIONS: ReadonlyArray<Permission> = [
  ...CUSTOMER_PERMISSIONS,
  "users:read_assigned_customer",
  "orders:read_assigned",
  "orders:update_status",
  "wifi:read_operational_sessions",
  "payments:read_operational",
  "reports:read_operational",
  "files:read_assigned",
  "messages:read_assigned",
  "messages:send_assigned",
  "messages:read_internal",
];

const ADMIN_PERMISSIONS: ReadonlyArray<Permission> = [
  ...STAFF_PERMISSIONS,
  "users:read",
  "users:create_staff",
  "users:create_admin",
  "users:update",
  "users:change_role",
  "users:disable",
  "users:manage",
  "orders:read_all",
  "orders:assign",
  "orders:manage",
  "services:manage",
  "services:update_prices",
  "wifi:manage_packages",
  "wifi:manage_sessions",
  "wifi:manage_devices",
  "payments:read_all",
  "payments:manage",
  "payments:refund",
  "reports:read_financial",
  "files:manage",
  "messages:manage",
  "settings:read",
  "settings:update",
  "audit:read",
  "jobs:read",
  "jobs:manage",
];

const SUPER_ADMIN_PERMISSIONS: ReadonlyArray<Permission> = [
  ...ALL_PERMISSIONS,
];

const ROLE_PERMISSION_SETS: Readonly<Record<UserRole, ReadonlySet<Permission>>> =
  {
    CUSTOMER: new Set<Permission>(CUSTOMER_PERMISSIONS),
    STAFF: new Set<Permission>(STAFF_PERMISSIONS),
    ADMIN: new Set<Permission>(ADMIN_PERMISSIONS),
    SUPER_ADMIN: new Set<Permission>(SUPER_ADMIN_PERMISSIONS),
  };

export type PermissionSubject =
  | Pick<SafeAuthenticatedUser, "role" | "status">
  | UserRole
  | null
  | undefined;

/**
 * Returns the immutable set of permissions granted to a canonical database role.
 */
export function getRolePermissions(role: UserRole): ReadonlySet<Permission> {
  return ROLE_PERMISSION_SETS[role] ?? new Set<Permission>();
}

/**
 * Checks whether a database user record or role holds a specific permission.
 * When passed a user object (`{ role, status }`), strictly requires `status === 'ACTIVE'`.
 */
export function hasPermission(
  subject: PermissionSubject,
  permission: Permission
): boolean {
  if (!subject) {
    return false;
  }

  if (typeof subject === "string") {
    return getRolePermissions(subject).has(permission);
  }

  if (subject.status !== "ACTIVE") {
    return false;
  }

  return getRolePermissions(subject.role).has(permission);
}

/**
 * Checks whether the subject holds at least one of the specified permissions.
 */
export function hasAnyPermission(
  subject: PermissionSubject,
  permissions: ReadonlyArray<Permission>
): boolean {
  if (permissions.length === 0) {
    return false;
  }
  return permissions.some((perm) => hasPermission(subject, perm));
}

/**
 * Checks whether the subject holds every one of the specified permissions.
 */
export function hasAllPermissions(
  subject: PermissionSubject,
  permissions: ReadonlyArray<Permission>
): boolean {
  if (permissions.length === 0) {
    return false;
  }
  return permissions.every((perm) => hasPermission(subject, perm));
}

/**
 * Enforces that an authenticated, ACTIVE user holds `permission`.
 * Throws `AuthDomainError` (401 UNAUTHENTICATED or 403 FORBIDDEN / ACCOUNT_DISABLED) otherwise.
 */
export function authorizePermission(
  user: SafeAuthenticatedUser | null | undefined,
  permission: Permission
): void {
  if (!user) {
    throw new AuthDomainError(
      401,
      "UNAUTHENTICATED",
      "Authentication required."
    );
  }

  if (user.status !== "ACTIVE") {
    throw new AuthDomainError(
      403,
      "ACCOUNT_DISABLED",
      "Account is disabled. Please contact support."
    );
  }

  if (!hasPermission(user, permission)) {
    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Insufficient permissions for this operation."
    );
  }
}

/**
 * Determines whether an actor role is permitted to assign or provision `targetRole`.
 * - CUSTOMER and STAFF cannot assign any role.
 * - ADMIN can assign CUSTOMER, STAFF, or ADMIN, and can NEVER create or promote to SUPER_ADMIN.
 * - SUPER_ADMIN can assign any canonical role.
 */
export function canActorAssignRole(
  actorRole: UserRole,
  targetRole: UserRole
): boolean {
  if (actorRole === "SUPER_ADMIN") {
    return true;
  }
  if (actorRole === "ADMIN") {
    return (
      targetRole === "CUSTOMER" ||
      targetRole === "STAFF" ||
      targetRole === "ADMIN"
    );
  }
  return false;
}

/**
 * Determines whether an actor role is permitted to view, modify, disable, or revoke sessions
 * for an account that currently holds `existingTargetRole`.
 * - ADMIN can never access, modify, demote, or disable a SUPER_ADMIN account.
 */
export function canActorManageTargetRole(
  actorRole: UserRole,
  existingTargetRole: UserRole
): boolean {
  if (actorRole === "SUPER_ADMIN") {
    return true;
  }
  if (actorRole === "ADMIN") {
    return existingTargetRole !== "SUPER_ADMIN";
  }
  return false;
}
