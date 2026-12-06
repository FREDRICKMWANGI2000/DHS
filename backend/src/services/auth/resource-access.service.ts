import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import {
  businessSettings,
  payments,
  serviceOrderFiles,
  serviceOrderMessages,
  serviceOrders,
  serviceOrderStatusHistory,
  staffAssignments,
  users,
  wifiSessions,
} from "../../db/schema";
import { DbExecutor, recordSecurityAudit } from "./audit.service";
import {
  AuthDomainError,
  PublicUserDto,
  toPublicUserDto,
} from "./auth.service";
import { authorizePermission, hasPermission } from "./permissions";
import { SafeAuthenticatedUser } from "./session.service";
import { runAtomicTransaction } from "./verification.service";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertValidUuid(id: unknown, notFoundMessage: string): string {
  if (typeof id !== "string" || !UUID_REGEX.test(id.trim())) {
    throw new AuthDomainError(404, "NOT_FOUND", notFoundMessage);
  }
  return id.trim();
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

const FORBIDDEN_PROFILE_MUTATION_KEYS = [
  "role",
  "status",
  "passwordHash",
  "password_hash",
  "emailVerifiedAt",
  "email_verified_at",
  "phoneVerifiedAt",
  "phone_verified_at",
  "id",
] as const;

const updateSelfProfileSchema = z.object({
  firstName: z
    .string()
    .trim()
    .min(1, "First name cannot be empty.")
    .max(100, "First name must be at most 100 characters.")
    .optional(),
  lastName: z
    .string()
    .trim()
    .min(1, "Last name cannot be empty.")
    .max(100, "Last name must be at most 100 characters.")
    .optional(),
});

/**
 * Updates an authenticated user's own permitted profile fields (`firstName`, `lastName`).
 * Strictly blocks any attempt to self-modify `role`, `status`, or verification timestamps.
 */
export async function updateAuthenticatedUserProfile(
  actor: SafeAuthenticatedUser | null | undefined,
  rawBody: unknown,
  ipAddress: string,
  executor: DbExecutor = db
): Promise<PublicUserDto> {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "users:update_own");

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "Request body must be a valid JSON object."
    );
  }

  const bodyObj = rawBody as Record<string, unknown>;
  const attemptedForbiddenFields = FORBIDDEN_PROFILE_MUTATION_KEYS.filter(
    (key) => key in bodyObj && bodyObj[key] !== undefined
  );

  if (attemptedForbiddenFields.length > 0) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.self_privilege_mutation_blocked",
        entityType: "user",
        entityId: validActor.id,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          attemptedForbiddenFields,
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "You are not permitted to modify role, status, or privileged account fields."
    );
  }

  const parsed = updateSelfProfileSchema.safeParse(bodyObj);
  if (!parsed.success) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message ?? "Invalid profile update payload."
    );
  }

  if (
    parsed.data.firstName === undefined &&
    parsed.data.lastName === undefined
  ) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "At least one permitted profile field (firstName or lastName) must be provided."
    );
  }

  const nowDate = new Date();
  const [updated] = await executor
    .update(users)
    .set({
      ...(parsed.data.firstName !== undefined
        ? { firstName: parsed.data.firstName }
        : {}),
      ...(parsed.data.lastName !== undefined
        ? { lastName: parsed.data.lastName }
        : {}),
      updatedAt: nowDate,
    })
    .where(eq(users.id, validActor.id))
    .returning();

  if (!updated) {
    throw new AuthDomainError(404, "NOT_FOUND", "User account not found.");
  }

  await recordSecurityAudit(
    {
      actorUserId: validActor.id,
      action: "users.profile.updated_own",
      entityType: "user",
      entityId: validActor.id,
      ipAddress,
      metadata: {
        updatedFields: Object.keys(parsed.data),
      },
    },
    executor
  );

  return toPublicUserDto(updated);
}

/**
 * Lists service orders enforcing strict role & ownership/assignment predicates:
 * - `CUSTOMER`: Scoped strictly to `service_orders.customer_id = actor.id`.
 * - `STAFF`: Scoped strictly to active `staff_assignments` (`staff_user_id = actor.id AND unassigned_at IS NULL`).
 * - `ADMIN` / `SUPER_ADMIN`: All orders (`orders:read_all`).
 */
export async function listAuthorizedOrders(
  actor: SafeAuthenticatedUser | null | undefined,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);

  if (hasPermission(validActor, "orders:read_all")) {
    return executor
      .select()
      .from(serviceOrders)
      .orderBy(desc(serviceOrders.createdAt));
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "orders:read_assigned");

    const rows = await executor
      .select({
        order: serviceOrders,
      })
      .from(serviceOrders)
      .innerJoin(
        staffAssignments,
        and(
          eq(staffAssignments.orderId, serviceOrders.id),
          eq(staffAssignments.staffUserId, validActor.id),
          isNull(staffAssignments.unassignedAt)
        )
      )
      .orderBy(desc(serviceOrders.createdAt));

    return rows.map((r) => r.order);
  }

  authorizePermission(validActor, "orders:read_own");

  return executor
    .select()
    .from(serviceOrders)
    .where(eq(serviceOrders.customerId, validActor.id))
    .orderBy(desc(serviceOrders.createdAt));
}

/**
 * Fetches a single service order enforcing strict role & ownership/assignment predicates:
 * - `CUSTOMER`: Requires `service_orders.customer_id = actor.id`.
 * - `STAFF`: Requires an active row in `staff_assignments` (`staff_user_id = actor.id AND unassigned_at IS NULL`).
 * - `ADMIN` / `SUPER_ADMIN`: Permitted (`orders:read_all`).
 */
export async function getAuthorizedOrderById(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const orderId = assertValidUuid(orderIdInput, "Order not found.");

  if (hasPermission(validActor, "orders:read_all")) {
    const [order] = await executor
      .select()
      .from(serviceOrders)
      .where(eq(serviceOrders.id, orderId))
      .limit(1);

    if (!order) {
      throw new AuthDomainError(404, "NOT_FOUND", "Order not found.");
    }
    return order;
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "orders:read_assigned");

    const rows = await executor
      .select({
        order: serviceOrders,
      })
      .from(serviceOrders)
      .innerJoin(
        staffAssignments,
        and(
          eq(staffAssignments.orderId, serviceOrders.id),
          eq(staffAssignments.staffUserId, validActor.id),
          isNull(staffAssignments.unassignedAt)
        )
      )
      .where(eq(serviceOrders.id, orderId))
      .limit(1);

    const match = rows[0]?.order;
    if (!match) {
      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: "auth.idor.order_access_denied",
          entityType: "service_order",
          entityId: orderId,
          ipAddress,
          metadata: {
            actorRole: validActor.role,
            reason: "staff_not_assigned_to_order",
          },
        },
        executor
      );
      throw new AuthDomainError(404, "NOT_FOUND", "Order not found.");
    }

    return match;
  }

  authorizePermission(validActor, "orders:read_own");

  const [ownedOrder] = await executor
    .select()
    .from(serviceOrders)
    .where(
      and(
        eq(serviceOrders.id, orderId),
        eq(serviceOrders.customerId, validActor.id)
      )
    )
    .limit(1);

  if (!ownedOrder) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.idor.order_access_denied",
        entityType: "service_order",
        entityId: orderId,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          reason: "customer_does_not_own_order",
        },
      },
      executor
    );
    throw new AuthDomainError(404, "NOT_FOUND", "Order not found.");
  }

  return ownedOrder;
}

const STAFF_PERMITTED_ORDER_STATUSES = new Set([
  "IN_PROGRESS",
  "WAITING_FOR_CUSTOMER",
  "READY",
  "COMPLETED",
]);

/**
 * Updates a service order's operational status:
 * - `STAFF`: Must hold `orders:update_status`, have an active `staff_assignments` record on the order,
 *   and may only transition to operational workflow statuses (`IN_PROGRESS`, `WAITING_FOR_CUSTOMER`, `READY`, `COMPLETED`).
 * - `ADMIN` / `SUPER_ADMIN`: May update any order status (`orders:manage`).
 * - `CUSTOMER`: Denied (`403 FORBIDDEN`).
 */
export async function updateAuthorizedOrderStatus(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  newStatusInput: unknown,
  noteInput: string | null | undefined,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "orders:update_status");

  const order = await getAuthorizedOrderById(
    validActor,
    orderIdInput,
    ipAddress,
    executor
  );

  if (typeof newStatusInput !== "string") {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "A valid order status is required."
    );
  }

  if (
    validActor.role === "STAFF" &&
    !STAFF_PERMITTED_ORDER_STATUSES.has(newStatusInput)
  ) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.denied",
        entityType: "service_order",
        entityId: order.id,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          attemptedStatus: newStatusInput,
          reason: "status_not_permitted_for_staff",
        },
      },
      executor
    );
    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Staff may only transition assigned orders to operational processing statuses."
    );
  }

  const typedStatus = newStatusInput as typeof serviceOrders.$inferSelect.status;
  const nowDate = new Date();

  return runAtomicTransaction(executor, async (tx) => {
    const [updatedOrder] = await tx
      .update(serviceOrders)
      .set({
        status: typedStatus,
        updatedAt: nowDate,
        ...(typedStatus === "COMPLETED" ? { completedAt: nowDate } : {}),
      })
      .where(eq(serviceOrders.id, order.id))
      .returning();

    await tx.insert(serviceOrderStatusHistory).values({
      orderId: order.id,
      previousStatus: order.status,
      newStatus: typedStatus,
      changedBy: validActor.id,
      note: noteInput ?? null,
      createdAt: nowDate,
    });

    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "orders.status.updated",
        entityType: "service_order",
        entityId: order.id,
        ipAddress,
        metadata: {
          previousStatus: order.status,
          newStatus: typedStatus,
        },
      },
      tx
    );

    return updatedOrder;
  });
}

/**
 * Assigns an active STAFF (or ADMIN) user to a service order (`orders:assign`).
 * Records an immutable `orders.staff.assigned` audit log entry.
 */
export async function assignStaffToOrder(
  actor: SafeAuthenticatedUser | null | undefined,
  params: {
    orderId: unknown;
    staffUserId: unknown;
    notes?: string | null;
  },
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  authorizePermission(validActor, "orders:assign");

  const orderId = assertValidUuid(params.orderId, "Order not found.");
  const staffUserId = assertValidUuid(
    params.staffUserId,
    "Target staff member not found."
  );

  return runAtomicTransaction(executor, async (tx) => {
    const [order] = await tx
      .select({ id: serviceOrders.id })
      .from(serviceOrders)
      .where(eq(serviceOrders.id, orderId))
      .limit(1);

    if (!order) {
      throw new AuthDomainError(404, "NOT_FOUND", "Order not found.");
    }

    const [targetStaff] = await tx
      .select()
      .from(users)
      .where(eq(users.id, staffUserId))
      .limit(1);

    if (
      !targetStaff ||
      targetStaff.status !== "ACTIVE" ||
      (targetStaff.role !== "STAFF" &&
        targetStaff.role !== "ADMIN" &&
        targetStaff.role !== "SUPER_ADMIN")
    ) {
      throw new AuthDomainError(
        400,
        "INVALID_ASSIGNMENT_TARGET",
        "Target user must be an active STAFF or ADMIN account."
      );
    }

    const [assignment] = await tx
      .insert(staffAssignments)
      .values({
        orderId,
        staffUserId,
        assignedBy: validActor.id,
        notes: params.notes ?? null,
      })
      .returning();

    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "orders.staff.assigned",
        entityType: "service_order",
        entityId: orderId,
        ipAddress,
        metadata: {
          assignmentId: assignment.id,
          staffUserId,
          assignedByUserId: validActor.id,
        },
      },
      tx
    );

    return assignment;
  });
}

/**
 * Lists Wi-Fi sessions enforcing ownership (`wifi_sessions.customer_id = actor.id`) for CUSTOMER,
 * operational fields only for STAFF, and full records for ADMIN/SUPER_ADMIN.
 */
export async function listAuthorizedWifiSessions(
  actor: SafeAuthenticatedUser | null | undefined,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);

  if (hasPermission(validActor, "wifi:manage_sessions")) {
    return executor
      .select()
      .from(wifiSessions)
      .orderBy(desc(wifiSessions.createdAt));
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "wifi:read_operational_sessions");

    return executor
      .select({
        id: wifiSessions.id,
        packageId: wifiSessions.packageId,
        packageNameSnapshot: wifiSessions.packageNameSnapshot,
        durationMinutesSnapshot: wifiSessions.durationMinutesSnapshot,
        status: wifiSessions.status,
        startedAt: wifiSessions.startedAt,
        expiresAt: wifiSessions.expiresAt,
        authorizedAt: wifiSessions.authorizedAt,
        clientMac: wifiSessions.clientMac,
        clientIp: wifiSessions.clientIp,
      })
      .from(wifiSessions)
      .orderBy(desc(wifiSessions.createdAt));
  }

  authorizePermission(validActor, "wifi:read_own_sessions");

  return executor
    .select()
    .from(wifiSessions)
    .where(eq(wifiSessions.customerId, validActor.id))
    .orderBy(desc(wifiSessions.createdAt));
}

/**
 * Fetches a Wi-Fi session by ID enforcing ownership (`customer_id = actor.id`) for CUSTOMER,
 * operational fields only for STAFF, and full record for ADMIN/SUPER_ADMIN.
 */
export async function getAuthorizedWifiSessionById(
  actor: SafeAuthenticatedUser | null | undefined,
  sessionIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const wifiSessionId = assertValidUuid(
    sessionIdInput,
    "Wi-Fi session not found."
  );

  if (hasPermission(validActor, "wifi:manage_sessions")) {
    const [sessionRow] = await executor
      .select()
      .from(wifiSessions)
      .where(eq(wifiSessions.id, wifiSessionId))
      .limit(1);

    if (!sessionRow) {
      throw new AuthDomainError(404, "NOT_FOUND", "Wi-Fi session not found.");
    }
    return sessionRow;
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "wifi:read_operational_sessions");

    const [sessionRow] = await executor
      .select({
        id: wifiSessions.id,
        packageId: wifiSessions.packageId,
        packageNameSnapshot: wifiSessions.packageNameSnapshot,
        durationMinutesSnapshot: wifiSessions.durationMinutesSnapshot,
        status: wifiSessions.status,
        startedAt: wifiSessions.startedAt,
        expiresAt: wifiSessions.expiresAt,
        authorizedAt: wifiSessions.authorizedAt,
        clientMac: wifiSessions.clientMac,
        clientIp: wifiSessions.clientIp,
      })
      .from(wifiSessions)
      .where(eq(wifiSessions.id, wifiSessionId))
      .limit(1);

    if (!sessionRow) {
      throw new AuthDomainError(404, "NOT_FOUND", "Wi-Fi session not found.");
    }
    return sessionRow;
  }

  authorizePermission(validActor, "wifi:read_own_sessions");

  const [ownedSession] = await executor
    .select()
    .from(wifiSessions)
    .where(
      and(
        eq(wifiSessions.id, wifiSessionId),
        eq(wifiSessions.customerId, validActor.id)
      )
    )
    .limit(1);

  if (!ownedSession) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.idor.wifi_session_access_denied",
        entityType: "wifi_session",
        entityId: wifiSessionId,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          reason: "customer_does_not_own_wifi_session",
        },
      },
      executor
    );
    throw new AuthDomainError(404, "NOT_FOUND", "Wi-Fi session not found.");
  }

  return ownedSession;
}

/**
 * Lists payment records enforcing strict ownership / operational assignment rules:
 * - `CUSTOMER`: Joins `payments.service_order_id -> service_orders.id` (`service_orders.customer_id = actor.id`)
 *   and `payments.wifi_session_id -> wifi_sessions.id` (`wifi_sessions.customer_id = actor.id`).
 * - `STAFF`: Joins `payments.service_order_id -> service_orders.id -> staff_assignments.order_id`
 *   where `staff_assignments.staff_user_id = actor.id AND staff_assignments.unassigned_at IS NULL`.
 *   Returns only operational payment fields for actively assigned orders; never returns unassigned order payments,
 *   Wi-Fi payments, or business-wide financial aggregates.
 * - `ADMIN` / `SUPER_ADMIN`: Full access (`payments:read_all`).
 */
export async function listAuthorizedPayments(
  actor: SafeAuthenticatedUser | null | undefined,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);

  if (hasPermission(validActor, "payments:read_all")) {
    return executor
      .select()
      .from(payments)
      .orderBy(desc(payments.createdAt));
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "payments:read_operational");

    return executor
      .select({
        id: payments.id,
        reference: payments.reference,
        serviceOrderId: payments.serviceOrderId,
        amount: payments.amount,
        currency: payments.currency,
        status: payments.status,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .innerJoin(
        serviceOrders,
        eq(serviceOrders.id, payments.serviceOrderId)
      )
      .innerJoin(
        staffAssignments,
        and(
          eq(staffAssignments.orderId, serviceOrders.id),
          eq(staffAssignments.staffUserId, validActor.id),
          isNull(staffAssignments.unassignedAt)
        )
      )
      .orderBy(desc(payments.createdAt));
  }

  authorizePermission(validActor, "payments:read_own");

  const ownedRows = await executor
    .select({
      payment: payments,
    })
    .from(payments)
    .leftJoin(serviceOrders, eq(serviceOrders.id, payments.serviceOrderId))
    .leftJoin(wifiSessions, eq(wifiSessions.id, payments.wifiSessionId))
    .where(
      or(
        eq(serviceOrders.customerId, validActor.id),
        eq(wifiSessions.customerId, validActor.id)
      )
    )
    .orderBy(desc(payments.createdAt));

  return ownedRows.map((row) => row.payment);
}

/**
 * Fetches a payment record by ID enforcing strict ownership / operational assignment rules:
 * - `CUSTOMER`: Payment must belong to a `service_order` (`service_orders.customer_id = actor.id`)
 *   or a `wifi_session` (`wifi_sessions.customer_id = actor.id`).
 * - `STAFF`: Payment must belong to a `service_order` actively assigned to `actor.id` in `staff_assignments`.
 *   Returns only operational payment status/reference/amount fields needed to process the assigned order.
 * - `ADMIN` / `SUPER_ADMIN`: Full access (`payments:read_all`).
 */
export async function getAuthorizedPaymentById(
  actor: SafeAuthenticatedUser | null | undefined,
  paymentIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const paymentId = assertValidUuid(paymentIdInput, "Payment not found.");

  if (hasPermission(validActor, "payments:read_all")) {
    const [payment] = await executor
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId))
      .limit(1);

    if (!payment) {
      throw new AuthDomainError(404, "NOT_FOUND", "Payment not found.");
    }
    return payment;
  }

  if (validActor.role === "STAFF") {
    authorizePermission(validActor, "payments:read_operational");

    const rows = await executor
      .select({
        id: payments.id,
        reference: payments.reference,
        serviceOrderId: payments.serviceOrderId,
        amount: payments.amount,
        currency: payments.currency,
        status: payments.status,
        paidAt: payments.paidAt,
      })
      .from(payments)
      .innerJoin(
        serviceOrders,
        eq(serviceOrders.id, payments.serviceOrderId)
      )
      .innerJoin(
        staffAssignments,
        and(
          eq(staffAssignments.orderId, serviceOrders.id),
          eq(staffAssignments.staffUserId, validActor.id),
          isNull(staffAssignments.unassignedAt)
        )
      )
      .where(eq(payments.id, paymentId))
      .limit(1);

    const operationalPayment = rows[0];
    if (!operationalPayment) {
      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: "auth.idor.payment_access_denied",
          entityType: "payment",
          entityId: paymentId,
          ipAddress,
          metadata: {
            actorRole: validActor.role,
            reason: "staff_not_assigned_to_payment_order",
          },
        },
        executor
      );
      throw new AuthDomainError(404, "NOT_FOUND", "Payment not found.");
    }

    return operationalPayment;
  }

  authorizePermission(validActor, "payments:read_own");

  const ownedRows = await executor
    .select({
      payment: payments,
    })
    .from(payments)
    .leftJoin(serviceOrders, eq(serviceOrders.id, payments.serviceOrderId))
    .leftJoin(wifiSessions, eq(wifiSessions.id, payments.wifiSessionId))
    .where(
      and(
        eq(payments.id, paymentId),
        or(
          eq(serviceOrders.customerId, validActor.id),
          eq(wifiSessions.customerId, validActor.id)
        )
      )
    )
    .limit(1);

  const owned = ownedRows[0]?.payment;
  if (!owned) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.idor.payment_access_denied",
        entityType: "payment",
        entityId: paymentId,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          reason: "customer_does_not_own_payment",
        },
      },
      executor
    );
    throw new AuthDomainError(404, "NOT_FOUND", "Payment not found.");
  }

  return owned;
}

/**
 * Lists all files for an authorized order after verifying order ownership (`CUSTOMER`)
 * or active staff assignment (`STAFF`) or admin permission (`orders:read_all`).
 */
export async function listAuthorizedOrderFiles(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const order = await getAuthorizedOrderById(
    validActor,
    orderIdInput,
    ipAddress,
    executor
  );

  return executor
    .select()
    .from(serviceOrderFiles)
    .where(eq(serviceOrderFiles.orderId, order.id))
    .orderBy(asc(serviceOrderFiles.createdAt));
}

/**
 * Verifies order ownership (`CUSTOMER`) or active staff assignment (`STAFF`) before returning
 * a `service_order_files` record (including deliverable downloads).
 */
export async function getAuthorizedOrderFileById(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  fileIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const orderId = assertValidUuid(orderIdInput, "File not found.");
  const fileId = assertValidUuid(fileIdInput, "File not found.");

  // First verify access to the parent order
  try {
    await getAuthorizedOrderById(validActor, orderId, ipAddress, executor);
  } catch (err: unknown) {
    if (err instanceof AuthDomainError && err.statusCode === 404) {
      await recordSecurityAudit(
        {
          actorUserId: validActor.id,
          action: "auth.idor.file_access_denied",
          entityType: "service_order_file",
          entityId: fileId,
          ipAddress,
          metadata: {
            actorRole: validActor.role,
            orderId,
          },
        },
        executor
      );
      throw new AuthDomainError(404, "NOT_FOUND", "File not found.");
    }
    throw err;
  }

  const [fileRow] = await executor
    .select()
    .from(serviceOrderFiles)
    .where(
      and(
        eq(serviceOrderFiles.id, fileId),
        eq(serviceOrderFiles.orderId, orderId)
      )
    )
    .limit(1);

  if (!fileRow) {
    throw new AuthDomainError(404, "NOT_FOUND", "File not found.");
  }

  return fileRow;
}

/**
 * Lists messages for an authorized order:
 * - Verifies order ownership (`CUSTOMER`) or active assignment (`STAFF`) or admin permission.
 * - Strictly excludes `visibility = 'INTERNAL'` messages when the caller does not hold `messages:read_internal`
 *   (customers never see internal staff notes).
 */
export async function listAuthorizedOrderMessages(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const order = await getAuthorizedOrderById(
    validActor,
    orderIdInput,
    ipAddress,
    executor
  );

  const canReadInternal = hasPermission(validActor, "messages:read_internal");

  const whereCondition = canReadInternal
    ? eq(serviceOrderMessages.orderId, order.id)
    : and(
        eq(serviceOrderMessages.orderId, order.id),
        eq(serviceOrderMessages.visibility, "CUSTOMER")
      );

  return executor
    .select()
    .from(serviceOrderMessages)
    .where(whereCondition)
    .orderBy(asc(serviceOrderMessages.createdAt));
}

/**
 * Fetches a single order message by ID, enforcing order access AND blocking `CUSTOMER`
 * from accessing `INTERNAL` staff messages even on their own order.
 */
export async function getAuthorizedOrderMessageById(
  actor: SafeAuthenticatedUser | null | undefined,
  orderIdInput: unknown,
  messageIdInput: unknown,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const messageId = assertValidUuid(messageIdInput, "Message not found.");

  const order = await getAuthorizedOrderById(
    validActor,
    orderIdInput,
    ipAddress,
    executor
  );

  const [msg] = await executor
    .select()
    .from(serviceOrderMessages)
    .where(
      and(
        eq(serviceOrderMessages.id, messageId),
        eq(serviceOrderMessages.orderId, order.id)
      )
    )
    .limit(1);

  if (!msg) {
    throw new AuthDomainError(404, "NOT_FOUND", "Message not found.");
  }

  if (
    msg.visibility === "INTERNAL" &&
    !hasPermission(validActor, "messages:read_internal")
  ) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.idor.internal_message_blocked",
        entityType: "service_order_message",
        entityId: messageId,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          orderId: order.id,
        },
      },
      executor
    );
    throw new AuthDomainError(404, "NOT_FOUND", "Message not found.");
  }

  return msg;
}

export interface FinancialSummaryReport {
  currency: "KES";
  successfulPaymentsCount: number;
  pendingPaymentsCount: number;
  failedPaymentsCount: number;
  totalConfirmedRevenueKes: string;
}

/**
 * Computes real PostgreSQL aggregate financial totals from `payments`.
 * Strictly restricted to `ADMIN` and `SUPER_ADMIN` (`reports:read_financial`).
 * `STAFF` and `CUSTOMER` are blocked at the service layer and audited.
 */
export async function getAuthorizedFinancialSummary(
  actor: SafeAuthenticatedUser | null | undefined,
  ipAddress: string,
  executor: DbExecutor = db
): Promise<FinancialSummaryReport> {
  const validActor = assertActiveActor(actor);

  if (!hasPermission(validActor, "reports:read_financial")) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.financial_access_denied",
        entityType: "financial_report",
        entityId: "summary",
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          requiredPermission: "reports:read_financial",
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Access to aggregate revenue and financial reports is restricted to administrators."
    );
  }

  const aggResult = await executor.execute<{
    successful_count: string | number;
    pending_count: string | number;
    failed_count: string | number;
    total_revenue: string;
  }>(
    sql`SELECT
          COUNT(*) FILTER (WHERE status = 'SUCCESS')::int AS successful_count,
          COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending_count,
          COUNT(*) FILTER (WHERE status IN ('FAILED', 'CANCELLED', 'REVERSED'))::int AS failed_count,
          COALESCE(SUM(amount) FILTER (WHERE status = 'SUCCESS'), 0)::numeric(12,2)::text AS total_revenue
        FROM payments`
  );

  const row = aggResult.rows[0];

  await recordSecurityAudit(
    {
      actorUserId: validActor.id,
      action: "reports.financial.viewed",
      entityType: "financial_report",
      entityId: "summary",
      ipAddress,
      metadata: {
        actorRole: validActor.role,
      },
    },
    executor
  );

  return {
    currency: "KES",
    successfulPaymentsCount: Number(row?.successful_count ?? 0),
    pendingPaymentsCount: Number(row?.pending_count ?? 0),
    failedPaymentsCount: Number(row?.failed_count ?? 0),
    totalConfirmedRevenueKes: row?.total_revenue ?? "0.00",
  };
}

/**
 * Updates a `business_settings` entry:
 * - Operational settings require `settings:update` (`ADMIN` or `SUPER_ADMIN`).
 * - System-level security settings (`system.*` or `security.*`) require `settings:manage_system` (`SUPER_ADMIN` only).
 * - `STAFF` and `CUSTOMER` are strictly denied (`403 FORBIDDEN`).
 */
export async function updateAuthorizedBusinessSetting(
  actor: SafeAuthenticatedUser | null | undefined,
  keyInput: string,
  valueInput: unknown,
  descriptionInput: string | null | undefined,
  ipAddress: string,
  executor: DbExecutor = db
) {
  const validActor = assertActiveActor(actor);
  const key = keyInput.trim();

  if (!key || key.length > 120) {
    throw new AuthDomainError(
      400,
      "VALIDATION_ERROR",
      "Setting key must be between 1 and 120 characters."
    );
  }

  const isSystemSecurityKey =
    key.startsWith("system.") || key.startsWith("security.");
  const requiredPerm = isSystemSecurityKey
    ? "settings:manage_system"
    : "settings:update";

  if (!hasPermission(validActor, requiredPerm)) {
    await recordSecurityAudit(
      {
        actorUserId: validActor.id,
        action: "auth.rbac.denied",
        entityType: "business_setting",
        entityId: key,
        ipAddress,
        metadata: {
          actorRole: validActor.role,
          requiredPermission: requiredPerm,
        },
      },
      executor
    );

    throw new AuthDomainError(
      403,
      "FORBIDDEN",
      "Insufficient permissions to modify this setting."
    );
  }

  const nowDate = new Date();
  const [upserted] = await executor
    .insert(businessSettings)
    .values({
      key,
      value: valueInput ?? {},
      description: descriptionInput ?? null,
      updatedBy: validActor.id,
      createdAt: nowDate,
      updatedAt: nowDate,
    })
    .onConflictDoUpdate({
      target: businessSettings.key,
      set: {
        value: valueInput ?? {},
        description: descriptionInput ?? null,
        updatedBy: validActor.id,
        updatedAt: nowDate,
      },
    })
    .returning();

  await recordSecurityAudit(
    {
      actorUserId: validActor.id,
      action: "settings.business.updated",
      entityType: "business_setting",
      entityId: key,
      ipAddress,
      metadata: {
        actorRole: validActor.role,
        isSystemSecurityKey,
      },
    },
    executor
  );

  return upserted;
}
