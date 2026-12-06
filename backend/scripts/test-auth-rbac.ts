import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { and, eq, isNull } from "drizzle-orm";
import { env } from "../src/config/env";
import { db, pool } from "../src/db/client";
import { normalizeEmail, normalizePhoneNumber } from "../src/db/normalize";
import {
  auditLogs,
  payments,
  serviceCatalog,
  serviceOrderFiles,
  serviceOrderMessages,
  serviceOrders,
  sessions,
  users,
  wifiPackages,
  wifiSessions,
} from "../src/db/schema";
import { createApp } from "../src/app";
import { MemoryRateLimitStore } from "../src/middleware/rate-limit";
import { DbExecutor } from "../src/services/auth/audit.service";
import { AuthDomainError } from "../src/services/auth/auth.service";
import { hashPassword } from "../src/services/auth/password.service";
import {
  ALL_PERMISSIONS,
  authorizePermission,
  canActorAssignRole,
  canActorManageTargetRole,
  getRolePermissions,
  hasAllPermissions,
  hasAnyPermission,
  hasPermission,
} from "../src/services/auth/permissions";
import { getAuthorizedFinancialSummary } from "../src/services/auth/resource-access.service";
import {
  createSession,
  toSafeAuthenticatedUser,
  UserRole,
} from "../src/services/auth/session.service";
import {
  changeUserRole,
  createManagedUser,
  toManagedUserDto,
} from "../src/services/auth/user-management.service";
import {
  CSRF_CONTEXT_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from "../src/utils/auth-cookie";
import {
  assertNoCliPasswordArguments,
  bootstrapInitialSuperAdmin,
  promptHiddenInput,
} from "./bootstrap-super-admin";

const ROLLBACK_SENTINEL = Symbol("ROLLBACK_SENTINEL");

async function withRolledBackTransaction(
  fn: (tx: DbExecutor) => Promise<void>
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await fn(tx as unknown as DbExecutor);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) {
      throw err;
    }
  }
}

async function fetchCsrfToken(
  baseUrl: string,
  sessionCookieValue: string
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/v1/auth/csrf`, {
    headers: {
      Cookie: `${SESSION_COOKIE_NAME}=${sessionCookieValue}`,
    },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    data: { csrfToken: string };
  };
  return body.data.csrfToken;
}

function buildAuthHeaders(
  sessionCookieValue: string,
  csrfToken: string
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Origin: env.frontendUrl,
    Cookie: `${SESSION_COOKIE_NAME}=${sessionCookieValue}`,
    "X-CSRF-Token": csrfToken,
  };
}

/**
 * Seeds a test user fixture directly inside the rolled-back transaction `tx`
 * with a real Argon2id password hash so RBAC tests can authenticate each role
 * while `POST /api/v1/admin/users` remains disabled pending `user_invitations`.
 */
async function seedTestUserFixtureInTx(
  tx: DbExecutor,
  params: {
    firstName: string;
    lastName: string;
    email: string;
    phoneNumber: string;
    password: string;
    role: UserRole;
  }
) {
  const passwordHash = await hashPassword(params.password);
  const [created] = await tx
    .insert(users)
    .values({
      firstName: params.firstName,
      lastName: params.lastName,
      email: normalizeEmail(params.email),
      phoneNumber: normalizePhoneNumber(params.phoneNumber),
      passwordHash,
      role: params.role,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    })
    .returning();
  return {
    row: created,
    safeUser: toSafeAuthenticatedUser(created),
    dto: toManagedUserDto(created),
  };
}

test("1. Centralized Permission Engine & Role-Permission Matrix Invariants", () => {
  // 1.1 CUSTOMER permissions & restrictions
  assert.equal(hasPermission("CUSTOMER", "users:read_own"), true);
  assert.equal(hasPermission("CUSTOMER", "orders:read_own"), true);
  assert.equal(hasPermission("CUSTOMER", "wifi:read_own_sessions"), true);
  assert.equal(hasPermission("CUSTOMER", "payments:read_own"), true);
  assert.equal(hasPermission("CUSTOMER", "users:read"), false);
  assert.equal(hasPermission("CUSTOMER", "orders:read_assigned"), false);
  assert.equal(hasPermission("CUSTOMER", "messages:read_internal"), false);
  assert.equal(hasPermission("CUSTOMER", "reports:read_financial"), false);
  assert.equal(hasPermission("CUSTOMER", "users:manage"), false);

  // 1.2 STAFF permissions & mandatory financial/management restrictions
  assert.equal(hasPermission("STAFF", "orders:read_assigned"), true);
  assert.equal(hasPermission("STAFF", "orders:update_status"), true);
  assert.equal(hasPermission("STAFF", "payments:read_operational"), true);
  assert.equal(hasPermission("STAFF", "messages:read_internal"), true);
  assert.equal(hasPermission("STAFF", "reports:read_operational"), true);
  assert.equal(
    hasPermission("STAFF", "reports:read_financial"),
    false,
    "STAFF must NEVER hold reports:read_financial"
  );
  assert.equal(hasPermission("STAFF", "payments:read_all"), false);
  assert.equal(hasPermission("STAFF", "payments:manage"), false);
  assert.equal(hasPermission("STAFF", "users:read"), false);
  assert.equal(hasPermission("STAFF", "users:create_staff"), false);
  assert.equal(hasPermission("STAFF", "users:change_role"), false);
  assert.equal(hasPermission("STAFF", "settings:update"), false);

  // 1.3 ADMIN permissions & SUPER_ADMIN boundaries
  assert.equal(hasPermission("ADMIN", "users:read"), true);
  assert.equal(hasPermission("ADMIN", "users:create_staff"), true);
  assert.equal(hasPermission("ADMIN", "users:create_admin"), true);
  assert.equal(hasPermission("ADMIN", "reports:read_financial"), true);
  assert.equal(hasPermission("ADMIN", "settings:update"), true);
  assert.equal(
    hasPermission("ADMIN", "users:create_super_admin"),
    false,
    "ADMIN must NEVER hold users:create_super_admin"
  );
  assert.equal(
    hasPermission("ADMIN", "users:manage_super_admin"),
    false,
    "ADMIN must NEVER hold users:manage_super_admin"
  );
  assert.equal(hasPermission("ADMIN", "settings:manage_system"), false);

  // 1.4 SUPER_ADMIN holds all permissions when ACTIVE, but 0 when DISABLED
  assert.equal(
    getRolePermissions("SUPER_ADMIN").size,
    ALL_PERMISSIONS.length
  );
  assert.equal(
    hasAllPermissions(
      { role: "SUPER_ADMIN", status: "ACTIVE" },
      ALL_PERMISSIONS
    ),
    true
  );
  assert.equal(
    hasPermission(
      { role: "SUPER_ADMIN", status: "DISABLED" },
      "users:read_own"
    ),
    false,
    "DISABLED accounts must be denied all permissions regardless of role"
  );
  assert.equal(
    hasAnyPermission("STAFF", ["reports:read_financial", "orders:read_assigned"]),
    true
  );

  // 1.5 Role assignment & management hierarchy helpers
  assert.equal(canActorAssignRole("CUSTOMER", "CUSTOMER"), false);
  assert.equal(canActorAssignRole("STAFF", "CUSTOMER"), false);
  assert.equal(canActorAssignRole("ADMIN", "STAFF"), true);
  assert.equal(canActorAssignRole("ADMIN", "ADMIN"), true);
  assert.equal(canActorAssignRole("ADMIN", "SUPER_ADMIN"), false);
  assert.equal(canActorAssignRole("SUPER_ADMIN", "SUPER_ADMIN"), true);

  assert.equal(canActorManageTargetRole("ADMIN", "STAFF"), true);
  assert.equal(canActorManageTargetRole("ADMIN", "ADMIN"), true);
  assert.equal(canActorManageTargetRole("ADMIN", "SUPER_ADMIN"), false);
  assert.equal(canActorManageTargetRole("SUPER_ADMIN", "SUPER_ADMIN"), true);

  assert.throws(
    () => authorizePermission(null, "users:read_own"),
    (err: unknown) =>
      err instanceof AuthDomainError && err.statusCode === 401
  );
});

test("2. SUPER_ADMIN Bootstrap CLI — Masked Prompt, CLI Flag Rejection, Advisory Lock & Duplicate Refusal", async () => {
  // 2.1 CLI password arguments are strictly rejected
  assert.throws(
    () => assertNoCliPasswordArguments(["--password=Secret123!"]),
    (err: unknown) =>
      err instanceof AuthDomainError &&
      err.code === "CLI_PASSWORD_ARGUMENT_FORBIDDEN"
  );
  assert.throws(
    () => assertNoCliPasswordArguments(["-p", "Secret123!"]),
    (err: unknown) =>
      err instanceof AuthDomainError &&
      err.code === "CLI_PASSWORD_ARGUMENT_FORBIDDEN"
  );
  assert.doesNotThrow(() => assertNoCliPasswordArguments([]));

  // 2.2 Masked password prompt does not echo secret characters to the output stream
  const mockInput = new PassThrough();
  const mockOutput = new PassThrough();
  let capturedTerminalOutput = "";
  mockOutput.on("data", (chunk: Buffer) => {
    capturedTerminalOutput += chunk.toString("utf8");
  });

  const secretPassword = "SuperSecretBootstrapPassword#2026";
  const promptPromise = promptHiddenInput(
    "Enter Bootstrap Password: ",
    mockInput,
    mockOutput
  );
  mockInput.write(`${secretPassword}\n`);
  const readValue = await promptPromise;
  assert.equal(readValue, secretPassword);
  assert.equal(
    capturedTerminalOutput.includes(secretPassword),
    false,
    "Masked prompt must never echo the typed password to the output stream"
  );

  // 2.3 First bootstrap succeeds inside isolated rolled-back transaction; second bootstrap is refused
  await withRolledBackTransaction(async (tx) => {
    // Reject <12 char password for SUPER_ADMIN
    await assert.rejects(
      async () =>
        bootstrapInitialSuperAdmin(
          {
            firstName: "Root",
            lastName: "Admin",
            email: "root@dsh.co.ke",
            password: "Short1!",
          },
          tx
        ),
      (err: unknown) =>
        err instanceof AuthDomainError && err.statusCode === 400
    );

    const bootstrapped = await bootstrapInitialSuperAdmin(
      {
        firstName: "  Grace ",
        lastName: " Njeri ",
        email: "  GRACE.ROOT@DSH.CO.KE ",
        phoneNumber: "0712 345 678",
        password: secretPassword,
      },
      tx
    );

    assert.equal(bootstrapped.role, "SUPER_ADMIN");
    assert.equal(bootstrapped.status, "ACTIVE");
    assert.equal(bootstrapped.email, "grace.root@dsh.co.ke");
    assert.equal(bootstrapped.phoneNumber, "+254712345678");
    assert.ok(bootstrapped.emailVerifiedAt);
    assert.equal(
      "passwordHash" in (bootstrapped as unknown as Record<string, unknown>),
      false
    );

    // Second bootstrap attempt must be refused with 409 SUPER_ADMIN_ALREADY_BOOTSTRAPPED
    await assert.rejects(
      async () =>
        bootstrapInitialSuperAdmin(
          {
            firstName: "Second",
            lastName: "Owner",
            email: "second.root@dsh.co.ke",
            password: "AnotherStrongSuperAdminPass#99",
          },
          tx
        ),
      (err: unknown) =>
        err instanceof AuthDomainError &&
        err.statusCode === 409 &&
        err.code === "SUPER_ADMIN_ALREADY_BOOTSTRAPPED"
    );

    // Verify audit logs recorded both bootstrap and duplicate refusal without leaking password or hash
    const logs = await tx.select().from(auditLogs);
    const actions = logs.map((l) => l.action);
    assert.ok(actions.includes("auth.super_admin.bootstrapped"));
    assert.ok(actions.includes("auth.super_admin.bootstrap_refused_existing"));
    const serialized = JSON.stringify(logs);
    assert.equal(serialized.includes(secretPassword), false);
    assert.equal(serialized.includes("$argon2"), false);
  });
});

test("3. End-to-End RBAC, IDOR Protection, STAFF Financial Restrictions, ADMIN Boundaries & SUPER_ADMIN Concurrency Guard", async () => {
  await withRolledBackTransaction(async (tx) => {
    const rateLimitStore = new MemoryRateLimitStore();
    const app = createApp(tx, undefined, {
      rateLimitStore,
      registerIpMax: 100,
      loginIpMax: 100,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // ----------------------------------------------------------------------
      // Step 3.0: Bootstrap Initial SUPER_ADMIN & Provision Test Actors
      // ----------------------------------------------------------------------
      const superAdmin1Dto = await bootstrapInitialSuperAdmin(
        {
          firstName: "Mwangi",
          lastName: "SuperAdmin",
          email: "mwangi.super@dsh.co.ke",
          phoneNumber: "0700111001",
          password: "SuperAdminPassword#2026!",
        },
        tx
      );

      const [superAdmin1Row] = await tx
        .select()
        .from(users)
        .where(eq(users.id, superAdmin1Dto.id));
      const superAdmin1User = toSafeAuthenticatedUser(superAdmin1Row);
      const superAdmin1Sess = await createSession(
        { userId: superAdmin1User.id, ipAddress: "127.0.0.1" },
        tx
      );
      const superAdmin1Csrf = await fetchCsrfToken(
        baseUrl,
        superAdmin1Sess.rawToken
      );
      const superAdmin1Headers = buildAuthHeaders(
        superAdmin1Sess.rawToken,
        superAdmin1Csrf
      );

      // Seed ADMIN 1, STAFF 1, Customer A, and Customer B inside the rolled-back transaction
      const admin1Seed = await seedTestUserFixtureInTx(tx, {
        firstName: "Faith",
        lastName: "Admin",
        email: "faith.admin@dsh.co.ke",
        phoneNumber: "0700111002",
        password: "AdminStrongPassword#123",
        role: "ADMIN",
      });
      const admin1User = admin1Seed.safeUser;
      const admin1Sess = await createSession(
        { userId: admin1User.id, ipAddress: "127.0.0.1" },
        tx
      );
      const admin1Csrf = await fetchCsrfToken(baseUrl, admin1Sess.rawToken);
      const admin1Headers = buildAuthHeaders(admin1Sess.rawToken, admin1Csrf);

      const staff1Seed = await seedTestUserFixtureInTx(tx, {
        firstName: "Kevin",
        lastName: "Staff",
        email: "kevin.staff@dsh.co.ke",
        phoneNumber: "0700111003",
        password: "StaffStrongPassword#123",
        role: "STAFF",
      });
      const staff1Id = staff1Seed.row.id;
      const staff1User = staff1Seed.safeUser;
      const staff1Sess = await createSession(
        { userId: staff1User.id, ipAddress: "127.0.0.1" },
        tx
      );
      const staff1Csrf = await fetchCsrfToken(baseUrl, staff1Sess.rawToken);
      const staff1Headers = buildAuthHeaders(staff1Sess.rawToken, staff1Csrf);

      const customerASeed = await seedTestUserFixtureInTx(tx, {
        firstName: "Alice",
        lastName: "Customer",
        email: "alice.customer@example.com",
        phoneNumber: "0700111004",
        password: "CustomerPassword#123",
        role: "CUSTOMER",
      });
      const customerADto = customerASeed.dto;

      const customerBSeed = await seedTestUserFixtureInTx(tx, {
        firstName: "Bob",
        lastName: "Customer",
        email: "bob.customer@example.com",
        phoneNumber: "0700111005",
        password: "CustomerPassword#123",
        role: "CUSTOMER",
      });
      const customerBDto = customerBSeed.dto;

      const customerASess = await createSession(
        { userId: customerADto.id, ipAddress: "127.0.0.1" },
        tx
      );
      const customerACsrf = await fetchCsrfToken(
        baseUrl,
        customerASess.rawToken
      );
      const customerAHeaders = buildAuthHeaders(
        customerASess.rawToken,
        customerACsrf
      );

      const customerBSess = await createSession(
        { userId: customerBDto.id, ipAddress: "127.0.0.1" },
        tx
      );
      const customerBCsrf = await fetchCsrfToken(
        baseUrl,
        customerBSess.rawToken
      );
      const customerBHeaders = buildAuthHeaders(
        customerBSess.rawToken,
        customerBCsrf
      );

      // ----------------------------------------------------------------------
      // Step 3.1: Seed Isolated Domain Fixtures (Orders, Wi-Fi Sessions, Payments, Files, Messages)
      // ----------------------------------------------------------------------
      const [catalogService] = await tx.select().from(serviceCatalog).limit(1);
      assert.ok(catalogService, "Seeded service_catalog must exist");

      const [wifiPkg] = await tx.select().from(wifiPackages).limit(1);
      assert.ok(wifiPkg, "Seeded wifi_packages must exist");

      // Order 1 belongs to Customer A (will be assigned to Staff 1)
      const [orderA] = await tx
        .insert(serviceOrders)
        .values({
          orderNumber: "DSH-TEST-ORD-A001",
          customerId: customerADto.id,
          serviceId: catalogService.id,
          serviceNameSnapshot: catalogService.name,
          quantity: 1,
          unitPriceSnapshot: "1200.00",
          totalAmount: "1200.00",
          currency: "KES",
          pricingUnitSnapshot: catalogService.pricingUnit,
          status: "PAID",
          customerRequirements: "Format CV for engineering role",
        })
        .returning();

      // Order 2 belongs to Customer B (unassigned to Staff 1)
      const [orderB] = await tx
        .insert(serviceOrders)
        .values({
          orderNumber: "DSH-TEST-ORD-B002",
          customerId: customerBDto.id,
          serviceId: catalogService.id,
          serviceNameSnapshot: catalogService.name,
          quantity: 1,
          unitPriceSnapshot: "1200.00",
          totalAmount: "1200.00",
          currency: "KES",
          pricingUnitSnapshot: catalogService.pricingUnit,
          status: "PAID",
          customerRequirements: "Cover letter for accounting role",
        })
        .returning();

      // Files on Order A and Order B
      const [fileA] = await tx
        .insert(serviceOrderFiles)
        .values({
          orderId: orderA.id,
          uploadedBy: customerADto.id,
          originalFilename: "alice_cv_draft.pdf",
          storageKey: "test/orders/a/alice_cv_draft.pdf",
          mimeType: "application/pdf",
          fileSize: 24500,
          checksum: "a".repeat(64),
          isDeliverable: false,
        })
        .returning();

      const [fileB] = await tx
        .insert(serviceOrderFiles)
        .values({
          orderId: orderB.id,
          uploadedBy: customerBDto.id,
          originalFilename: "bob_cover_letter.pdf",
          storageKey: "test/orders/b/bob_cover_letter.pdf",
          mimeType: "application/pdf",
          fileSize: 18200,
          checksum: "b".repeat(64),
          isDeliverable: true,
        })
        .returning();

      // Messages on Order A: one CUSTOMER-visible, one INTERNAL staff note
      const [customerMsgA] = await tx
        .insert(serviceOrderMessages)
        .values({
          orderId: orderA.id,
          senderUserId: customerADto.id,
          body: "Please highlight my Python and TypeScript experience.",
          visibility: "CUSTOMER",
        })
        .returning();

      const [internalMsgA] = await tx
        .insert(serviceOrderMessages)
        .values({
          orderId: orderA.id,
          senderUserId: staff1Id,
          body: "INTERNAL NOTE: Verify formatting template v2 before delivery.",
          visibility: "INTERNAL",
        })
        .returning();

      // Wi-Fi Sessions for Customer A, Customer B, and an anonymous guest (customer_id = NULL)
      const [wifiSessA] = await tx
        .insert(wifiSessions)
        .values({
          customerId: customerADto.id,
          packageId: wifiPkg.id,
          packageNameSnapshot: wifiPkg.name,
          amountSnapshot: wifiPkg.price,
          currency: "KES",
          durationMinutesSnapshot: wifiPkg.durationMinutes,
          phoneNumber: "+254700111004",
          status: "ACTIVE",
        })
        .returning();

      const [wifiSessB] = await tx
        .insert(wifiSessions)
        .values({
          customerId: customerBDto.id,
          packageId: wifiPkg.id,
          packageNameSnapshot: wifiPkg.name,
          amountSnapshot: wifiPkg.price,
          currency: "KES",
          durationMinutesSnapshot: wifiPkg.durationMinutes,
          phoneNumber: "+254700111005",
          status: "ACTIVE",
        })
        .returning();

      const [guestWifiSess] = await tx
        .insert(wifiSessions)
        .values({
          customerId: null,
          packageId: wifiPkg.id,
          packageNameSnapshot: wifiPkg.name,
          amountSnapshot: wifiPkg.price,
          currency: "KES",
          durationMinutesSnapshot: wifiPkg.durationMinutes,
          phoneNumber: "+254700999888",
          status: "ACTIVE",
        })
        .returning();

      // Service Order Payments for Order A and Order B
      const [paymentA] = await tx
        .insert(payments)
        .values({
          reference: "PAY-TEST-A001",
          serviceOrderId: orderA.id,
          provider: "MPESA",
          amount: "1200.00",
          currency: "KES",
          status: "SUCCESS",
          paidAt: new Date(),
        })
        .returning();

      const [paymentB] = await tx
        .insert(payments)
        .values({
          reference: "PAY-TEST-B002",
          serviceOrderId: orderB.id,
          provider: "MPESA",
          amount: "1200.00",
          currency: "KES",
          status: "SUCCESS",
          paidAt: new Date(),
        })
        .returning();

      // Wi-Fi Payments for Customer A, Customer B, and Guest (XOR constraint: wifi_session_id IS NOT NULL, service_order_id IS NULL)
      const [wifiPaymentA] = await tx
        .insert(payments)
        .values({
          reference: "PAY-WIFI-A001",
          wifiSessionId: wifiSessA.id,
          provider: "MPESA",
          amount: "100.00",
          currency: "KES",
          status: "SUCCESS",
          paidAt: new Date(),
        })
        .returning();

      const [wifiPaymentB] = await tx
        .insert(payments)
        .values({
          reference: "PAY-WIFI-B002",
          wifiSessionId: wifiSessB.id,
          provider: "MPESA",
          amount: "100.00",
          currency: "KES",
          status: "SUCCESS",
          paidAt: new Date(),
        })
        .returning();

      const [guestWifiPayment] = await tx
        .insert(payments)
        .values({
          reference: "PAY-WIFI-GUEST003",
          wifiSessionId: guestWifiSess.id,
          provider: "MPESA",
          amount: "100.00",
          currency: "KES",
          status: "SUCCESS",
          paidAt: new Date(),
        })
        .returning();

      // ----------------------------------------------------------------------
      // Step 3.2: Test CUSTOMER Access, Ownership Joins, IDOR Protection & Anti-Escalation
      // ----------------------------------------------------------------------
      // Customer A can list & access own orders, own Wi-Fi sessions, own service & Wi-Fi payments, own files, and customer-visible messages
      const custListOrdersRes = await fetch(`${baseUrl}/api/v1/orders`, {
        headers: customerAHeaders,
      });
      assert.equal(custListOrdersRes.status, 200);
      const custListOrdersBody = (await custListOrdersRes.json()) as {
        data: { orders: Array<{ id: string }> };
      };
      assert.deepEqual(
        custListOrdersBody.data.orders.map((o) => o.id),
        [orderA.id],
        "Customer A order list must contain only Customer A's order"
      );

      const custOwnOrderRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnOrderRes.status, 200);

      const custListWifiRes = await fetch(`${baseUrl}/api/v1/wifi/sessions`, {
        headers: customerAHeaders,
      });
      assert.equal(custListWifiRes.status, 200);
      const custListWifiBody = (await custListWifiRes.json()) as {
        data: { wifiSessions: Array<{ id: string }> };
      };
      assert.deepEqual(
        custListWifiBody.data.wifiSessions.map((ws) => ws.id),
        [wifiSessA.id],
        "Customer A Wi-Fi session list must contain only wifi_sessions where customer_id = customerA.id (excluding Customer B and NULL guest sessions)"
      );

      const custOwnWifiRes = await fetch(
        `${baseUrl}/api/v1/wifi/sessions/${wifiSessA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnWifiRes.status, 200);

      // Customer A can list and fetch BOTH own service payment (via service_orders.customer_id) AND own Wi-Fi payment (via wifi_sessions.customer_id)
      const custListPaymentsRes = await fetch(`${baseUrl}/api/v1/payments`, {
        headers: customerAHeaders,
      });
      assert.equal(custListPaymentsRes.status, 200);
      const custListPaymentsBody = (await custListPaymentsRes.json()) as {
        data: { payments: Array<{ id: string }> };
      };
      assert.deepEqual(
        custListPaymentsBody.data.payments.map((p) => p.id).sort(),
        [paymentA.id, wifiPaymentA.id].sort(),
        "Customer A payment list must return both owned service payment and owned Wi-Fi payment, excluding Customer B and guest payments"
      );

      const custOwnPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${paymentA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnPaymentRes.status, 200);

      const custOwnWifiPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${wifiPaymentA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnWifiPaymentRes.status, 200);

      const custListFilesRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/files`,
        { headers: customerAHeaders }
      );
      assert.equal(custListFilesRes.status, 200);
      const custListFilesBody = (await custListFilesRes.json()) as {
        data: { files: Array<{ id: string }> };
      };
      assert.deepEqual(
        custListFilesBody.data.files.map((f) => f.id),
        [fileA.id]
      );

      const custOwnFileRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/files/${fileA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnFileRes.status, 200);

      const custOwnMsgsRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/messages`,
        { headers: customerAHeaders }
      );
      assert.equal(custOwnMsgsRes.status, 200);
      const custOwnMsgsBody = (await custOwnMsgsRes.json()) as {
        data: { messages: Array<{ id: string; visibility: string }> };
      };
      assert.equal(
        custOwnMsgsBody.data.messages.length,
        1,
        "Customer must only receive CUSTOMER-visibility messages; INTERNAL notes must be filtered out"
      );
      assert.equal(custOwnMsgsBody.data.messages[0].id, customerMsgA.id);

      // Customer A cannot directly fetch an INTERNAL message on their own order
      const custInternalMsgRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/messages/${internalMsgA.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(
        custInternalMsgRes.status,
        404,
        "Direct IDOR access to an INTERNAL message by a customer must be rejected with 404"
      );

      // IDOR: Customer A cannot access Customer B's order, Wi-Fi session, guest Wi-Fi session, service payment, Wi-Fi payment, guest Wi-Fi payment, files, or messages
      const idorOrderRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(idorOrderRes.status, 404);

      const idorWifiRes = await fetch(
        `${baseUrl}/api/v1/wifi/sessions/${wifiSessB.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(idorWifiRes.status, 404);

      const idorGuestWifiRes = await fetch(
        `${baseUrl}/api/v1/wifi/sessions/${guestWifiSess.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(
        idorGuestWifiRes.status,
        404,
        "Customer must not access an anonymous Wi-Fi session where customer_id IS NULL"
      );

      const idorPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${paymentB.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(idorPaymentRes.status, 404);

      const idorWifiPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${wifiPaymentB.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(
        idorWifiPaymentRes.status,
        404,
        "Customer A must not access Customer B's Wi-Fi payment"
      );

      const idorGuestWifiPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${guestWifiPayment.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(
        idorGuestWifiPaymentRes.status,
        404,
        "Customer A must not access an anonymous guest Wi-Fi payment"
      );

      const idorListFilesRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}/files`,
        { headers: customerAHeaders }
      );
      assert.equal(idorListFilesRes.status, 404);

      const idorFileRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}/files/${fileB.id}`,
        { headers: customerAHeaders }
      );
      assert.equal(idorFileRes.status, 404);

      const idorMsgsRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}/messages`,
        { headers: customerAHeaders }
      );
      assert.equal(idorMsgsRes.status, 404);

      // Customer A cannot access STAFF or ADMIN endpoints
      const custAdminUsersRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        headers: customerAHeaders,
      });
      assert.equal(custAdminUsersRes.status, 403);

      const custFinReportRes = await fetch(
        `${baseUrl}/api/v1/reports/financial`,
        { headers: customerAHeaders }
      );
      assert.equal(custFinReportRes.status, 403);

      const custUpdateOrderStatusRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/status`,
        {
          method: "PATCH",
          headers: customerAHeaders,
          body: JSON.stringify({ status: "COMPLETED" }),
        }
      );
      assert.equal(custUpdateOrderStatusRes.status, 403);

      // Customer A cannot modify role or status via PATCH /api/v1/auth/me
      const custSelfRoleEscalateRes = await fetch(
        `${baseUrl}/api/v1/auth/me`,
        {
          method: "PATCH",
          headers: customerAHeaders,
          body: JSON.stringify({
            firstName: "Alice",
            role: "SUPER_ADMIN",
          }),
        }
      );
      assert.equal(custSelfRoleEscalateRes.status, 403);

      const custSelfStatusRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: "PATCH",
        headers: customerAHeaders,
        body: JSON.stringify({
          status: "ACTIVE",
        }),
      });
      assert.equal(custSelfStatusRes.status, 403);

      // Customer A CAN update permitted profile fields (firstName, lastName)
      const custValidProfileRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: "PATCH",
        headers: customerAHeaders,
        body: JSON.stringify({
          firstName: "Alicia",
          lastName: "Wambui",
        }),
      });
      assert.equal(custValidProfileRes.status, 200);
      const custValidProfileBody = (await custValidProfileRes.json()) as {
        data: { user: { firstName: string; role: string } };
      };
      assert.equal(custValidProfileBody.data.user.firstName, "Alicia");
      assert.equal(custValidProfileBody.data.user.role, "CUSTOMER");

      // ----------------------------------------------------------------------
      // Step 3.3: Test STAFF Assigned-Work Scope & Mandatory Financial Restrictions
      // ----------------------------------------------------------------------
      // Before assignment, Staff 1 cannot access Order A (unassigned) and receives empty assigned order/payment lists
      const staffPreAssignOrdersRes = await fetch(`${baseUrl}/api/v1/orders`, {
        headers: staff1Headers,
      });
      assert.equal(staffPreAssignOrdersRes.status, 200);
      const staffPreAssignOrdersBody =
        (await staffPreAssignOrdersRes.json()) as {
          data: { orders: Array<{ id: string }> };
        };
      assert.equal(staffPreAssignOrdersBody.data.orders.length, 0);

      const staffPreAssignPaymentsRes = await fetch(
        `${baseUrl}/api/v1/payments`,
        { headers: staff1Headers }
      );
      assert.equal(staffPreAssignPaymentsRes.status, 200);
      const staffPreAssignPaymentsBody =
        (await staffPreAssignPaymentsRes.json()) as {
          data: { payments: Array<{ id: string }> };
        };
      assert.equal(staffPreAssignPaymentsBody.data.payments.length, 0);

      const staffUnassignedOrderARes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}`,
        { headers: staff1Headers }
      );
      assert.equal(
        staffUnassignedOrderARes.status,
        404,
        "STAFF must not access an order before being assigned to it"
      );

      // ADMIN 1 assigns Staff 1 to Order A via POST /api/v1/orders/:id/assign
      const assignRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/assign`,
        {
          method: "POST",
          headers: admin1Headers,
          body: JSON.stringify({
            staffUserId: staff1Id,
            notes: "Priority CV formatting assignment",
          }),
        }
      );
      assert.equal(assignRes.status, 201);

      // Now Staff 1 CAN access assigned Order A, update its status, view its files, read INTERNAL + CUSTOMER messages,
      // and view operational payment status for Order A
      const staffPostAssignOrdersRes = await fetch(`${baseUrl}/api/v1/orders`, {
        headers: staff1Headers,
      });
      assert.equal(staffPostAssignOrdersRes.status, 200);
      const staffPostAssignOrdersBody =
        (await staffPostAssignOrdersRes.json()) as {
          data: { orders: Array<{ id: string }> };
        };
      assert.deepEqual(
        staffPostAssignOrdersBody.data.orders.map((o) => o.id),
        [orderA.id],
        "STAFF order list must return only actively assigned orders"
      );

      const staffAssignedOrderARes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffAssignedOrderARes.status, 200);

      const staffUpdateStatusRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/status`,
        {
          method: "PATCH",
          headers: staff1Headers,
          body: JSON.stringify({
            status: "IN_PROGRESS",
            note: "Started formatting CV",
          }),
        }
      );
      assert.equal(staffUpdateStatusRes.status, 200);

      const staffAssignedFileRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/files/${fileA.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffAssignedFileRes.status, 200);

      const staffAssignedMsgsRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderA.id}/messages`,
        { headers: staff1Headers }
      );
      assert.equal(staffAssignedMsgsRes.status, 200);
      const staffAssignedMsgsBody = (await staffAssignedMsgsRes.json()) as {
        data: { messages: Array<{ id: string; visibility: string }> };
      };
      assert.equal(
        staffAssignedMsgsBody.data.messages.length,
        2,
        "Assigned STAFF must see both CUSTOMER and INTERNAL messages on assigned orders"
      );

      const staffListPaymentsRes = await fetch(`${baseUrl}/api/v1/payments`, {
        headers: staff1Headers,
      });
      assert.equal(staffListPaymentsRes.status, 200);
      const staffListPaymentsBody = (await staffListPaymentsRes.json()) as {
        data: { payments: Array<{ id: string; reference: string }> };
      };
      assert.deepEqual(
        staffListPaymentsBody.data.payments.map((p) => p.id),
        [paymentA.id],
        "STAFF payment list must return operational payment details ONLY for actively assigned service orders"
      );

      const staffAssignedPaymentRes = await fetch(
        `${baseUrl}/api/v1/payments/${paymentA.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffAssignedPaymentRes.status, 200);
      const staffAssignedPaymentBody =
        (await staffAssignedPaymentRes.json()) as {
          data: {
            payment: {
              id: string;
              reference: string;
              status: string;
              amount: string;
            };
          };
        };
      assert.equal(staffAssignedPaymentBody.data.payment.status, "SUCCESS");
      assert.equal(
        staffAssignedPaymentBody.data.payment.reference,
        "PAY-TEST-A001"
      );

      // Staff 1 still CANNOT access unassigned Order B, its files, its messages, its payment, or Wi-Fi payments
      const staffUnassignedOrderBRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffUnassignedOrderBRes.status, 404);

      const staffUnassignedFileBRes = await fetch(
        `${baseUrl}/api/v1/orders/${orderB.id}/files/${fileB.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffUnassignedFileBRes.status, 404);

      const staffUnassignedPaymentBRes = await fetch(
        `${baseUrl}/api/v1/payments/${paymentB.id}`,
        { headers: staff1Headers }
      );
      assert.equal(staffUnassignedPaymentBRes.status, 404);

      const staffWifiPaymentARes = await fetch(
        `${baseUrl}/api/v1/payments/${wifiPaymentA.id}`,
        { headers: staff1Headers }
      );
      assert.equal(
        staffWifiPaymentARes.status,
        404,
        "STAFF must not access Wi-Fi payments (which are not assigned service orders)"
      );

      // MANDATORY: Staff 1 CANNOT access aggregate revenue or financial reports (HTTP & Service Layer)
      const staffFinHttpRes = await fetch(
        `${baseUrl}/api/v1/reports/financial`,
        { headers: staff1Headers }
      );
      assert.equal(
        staffFinHttpRes.status,
        403,
        "STAFF must be blocked from GET /api/v1/reports/financial with 403 FORBIDDEN"
      );

      await assert.rejects(
        async () =>
          getAuthorizedFinancialSummary(staff1User, "127.0.0.1", tx),
        (err: unknown) =>
          err instanceof AuthDomainError && err.statusCode === 403
      );

      // Staff 1 CANNOT manage users or modify business settings
      const staffUsersRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        headers: staff1Headers,
      });
      assert.equal(staffUsersRes.status, 403);

      const staffCreateUserRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        method: "POST",
        headers: staff1Headers,
        body: JSON.stringify({
          firstName: "Rogue",
          lastName: "Staff",
          email: "rogue@dsh.co.ke",
          password: "StrongPassword#123",
          role: "STAFF",
        }),
      });
      assert.equal(staffCreateUserRes.status, 403);

      const staffSettingsRes = await fetch(
        `${baseUrl}/api/v1/settings/wifi.support_phone`,
        {
          method: "PATCH",
          headers: staff1Headers,
          body: JSON.stringify({ value: "+254700000000" }),
        }
      );
      assert.equal(staffSettingsRes.status, 403);

      // ----------------------------------------------------------------------
      // Step 3.4: Test ADMIN Capabilities, Disabled Direct Provisioning & Strict SUPER_ADMIN Protection Boundaries
      // ----------------------------------------------------------------------
      // Direct account provisioning with an admin-supplied password (POST /api/v1/admin/users and POST /api/v1/admin/users/invitations)
      // is disabled with 503 INVITATION_SCHEMA_REQUIRED until the user_invitations migration is applied.
      const adminCreateAdminRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        method: "POST",
        headers: admin1Headers,
        body: JSON.stringify({
          firstName: "David",
          lastName: "AdminTwo",
          email: "david.admin2@dsh.co.ke",
          password: "AdminTwoPassword#123",
          role: "ADMIN",
        }),
      });
      assert.equal(
        adminCreateAdminRes.status,
        503,
        "Direct privileged account creation must be disabled (503 INVITATION_SCHEMA_REQUIRED) until user_invitations is migrated"
      );
      const adminCreateAdminBody = (await adminCreateAdminRes.json()) as {
        error: { code: string };
      };
      assert.equal(
        adminCreateAdminBody.error.code,
        "INVITATION_SCHEMA_REQUIRED"
      );

      const adminInviteStaffRes = await fetch(
        `${baseUrl}/api/v1/admin/users/invitations`,
        {
          method: "POST",
          headers: admin1Headers,
          body: JSON.stringify({
            firstName: "Grace",
            lastName: "StaffInvite",
            email: "grace.staff@dsh.co.ke",
            role: "STAFF",
          }),
        }
      );
      assert.equal(adminInviteStaffRes.status, 503);

      // ADMIN 1 CANNOT create or invite a SUPER_ADMIN account (blocked with 403 FORBIDDEN before invitation schema check)
      const adminCreateSuperRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        method: "POST",
        headers: admin1Headers,
        body: JSON.stringify({
          firstName: "Escalated",
          lastName: "Root",
          email: "escalated.root@dsh.co.ke",
          password: "SuperStrongPassword#12345",
          role: "SUPER_ADMIN",
        }),
      });
      assert.equal(
        adminCreateSuperRes.status,
        403,
        "ADMIN must never be permitted to create a SUPER_ADMIN account"
      );

      await assert.rejects(
        async () =>
          createManagedUser(
            admin1User,
            {
              firstName: "Escalated",
              lastName: "Root",
              email: "escalated.root@dsh.co.ke",
              role: "SUPER_ADMIN",
            },
            { ipAddress: "127.0.0.1" },
            tx
          ),
        (err: unknown) =>
          err instanceof AuthDomainError && err.statusCode === 403
      );

      // ADMIN 1 CANNOT promote an account to SUPER_ADMIN
      const adminPromoteToSuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${staff1Id}/role`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({ role: "SUPER_ADMIN" }),
        }
      );
      assert.equal(
        adminPromoteToSuperRes.status,
        403,
        "ADMIN must never be permitted to promote a user to SUPER_ADMIN"
      );

      // ADMIN 1 CANNOT demote, disable, revoke sessions of, or view a SUPER_ADMIN account
      const adminDemoteSuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}/role`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({ role: "ADMIN" }),
        }
      );
      assert.equal(adminDemoteSuperRes.status, 403);

      const adminDisableSuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}/status`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({ status: "DISABLED" }),
        }
      );
      assert.equal(adminDisableSuperRes.status, 403);

      const adminRevokeSuperSessRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}/revoke-sessions`,
        {
          method: "POST",
          headers: admin1Headers,
        }
      );
      assert.equal(adminRevokeSuperSessRes.status, 403);

      const adminViewSuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}`,
        { headers: admin1Headers }
      );
      assert.equal(adminViewSuperRes.status, 403);

      const adminListSuperFilterRes = await fetch(
        `${baseUrl}/api/v1/admin/users?role=SUPER_ADMIN`,
        { headers: admin1Headers }
      );
      assert.equal(adminListSuperFilterRes.status, 403);

      // ADMIN 1 user listing excludes SUPER_ADMIN rows automatically
      const adminListUsersRes = await fetch(`${baseUrl}/api/v1/admin/users`, {
        headers: admin1Headers,
      });
      assert.equal(adminListUsersRes.status, 200);
      const adminListUsersBody = (await adminListUsersRes.json()) as {
        data: { users: Array<{ id: string; role: string }> };
      };
      assert.equal(
        adminListUsersBody.data.users.some((u) => u.role === "SUPER_ADMIN"),
        false,
        "ADMIN user listings must never expose SUPER_ADMIN records"
      );

      // ADMIN 1 CAN access authorized financial reports (with real DB aggregate of KES 2700.00 from 5 payments)
      const adminFinRes = await fetch(`${baseUrl}/api/v1/reports/financial`, {
        headers: admin1Headers,
      });
      assert.equal(adminFinRes.status, 200);
      const adminFinBody = (await adminFinRes.json()) as {
        data: {
          report: {
            successfulPaymentsCount: number;
            totalConfirmedRevenueKes: string;
          };
        };
      };
      assert.equal(adminFinBody.data.report.successfulPaymentsCount, 5);
      assert.equal(
        adminFinBody.data.report.totalConfirmedRevenueKes,
        "2700.00"
      );

      // ADMIN 1 CAN update operational settings, but CANNOT update system.* security settings
      const adminOpSettingRes = await fetch(
        `${baseUrl}/api/v1/settings/wifi.support_phone`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({
            value: "+254711000999",
            description: "Customer support WhatsApp line",
          }),
        }
      );
      assert.equal(adminOpSettingRes.status, 200);

      const adminSysSettingRes = await fetch(
        `${baseUrl}/api/v1/settings/system.security_mode`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({ value: "strict" }),
        }
      );
      assert.equal(adminSysSettingRes.status, 403);

      // ADMIN 1 CAN disable Customer B, which atomically revokes Customer B's active session
      const disableCustomerBRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${customerBDto.id}/status`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({
            status: "DISABLED",
            reason: "Terms of service violation",
          }),
        }
      );
      assert.equal(disableCustomerBRes.status, 200);
      const disableCustomerBBody = (await disableCustomerBRes.json()) as {
        data: {
          user: { status: string };
          revokedSessionsCount: number;
        };
      };
      assert.equal(disableCustomerBBody.data.user.status, "DISABLED");
      assert.equal(disableCustomerBBody.data.revokedSessionsCount, 1);

      // Customer B's session is immediately invalid on GET /api/v1/auth/me
      const customerBMeAfterDisable = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: customerBHeaders,
      });
      assert.equal(customerBMeAfterDisable.status, 401);

      // Re-enable Customer B
      const enableCustomerBRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${customerBDto.id}/status`,
        {
          method: "PATCH",
          headers: admin1Headers,
          body: JSON.stringify({ status: "ACTIVE" }),
        }
      );
      assert.equal(enableCustomerBRes.status, 200);

      // ----------------------------------------------------------------------
      // Step 3.5: Test SUPER_ADMIN Privileged Operations & Concurrent Demotion Guard
      // ----------------------------------------------------------------------
      // SUPER_ADMIN 1 can update system.* security settings
      const superSysSettingRes = await fetch(
        `${baseUrl}/api/v1/settings/system.security_mode`,
        {
          method: "PATCH",
          headers: superAdmin1Headers,
          body: JSON.stringify({ value: "enforced" }),
        }
      );
      assert.equal(superSysSettingRes.status, 200);

      // SUPER_ADMIN 1 cannot demote or disable themselves when they are the ONLY active SUPER_ADMIN
      const demoteOnlySuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}/role`,
        {
          method: "PATCH",
          headers: superAdmin1Headers,
          body: JSON.stringify({ role: "ADMIN" }),
        }
      );
      assert.equal(demoteOnlySuperRes.status, 409);
      const demoteOnlySuperBody = (await demoteOnlySuperRes.json()) as {
        error: { code: string };
      };
      assert.equal(demoteOnlySuperBody.error.code, "LAST_SUPER_ADMIN_PROTECTED");

      const disableOnlySuperRes = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin1Dto.id}/status`,
        {
          method: "PATCH",
          headers: superAdmin1Headers,
          body: JSON.stringify({ status: "DISABLED" }),
        }
      );
      assert.equal(disableOnlySuperRes.status, 409);

      // Seed a second verified ADMIN user who set their own password, then promote them to SUPER_ADMIN
      // via PATCH /api/v1/admin/users/:id/role as SUPER_ADMIN 1
      const superAdmin2Candidate = await seedTestUserFixtureInTx(tx, {
        firstName: "Njeri",
        lastName: "SuperAdminTwo",
        email: "njeri.super2@dsh.co.ke",
        phoneNumber: "0700111099",
        password: "SecondSuperAdminPass#2026!",
        role: "ADMIN",
      });

      const promoteSuper2Res = await fetch(
        `${baseUrl}/api/v1/admin/users/${superAdmin2Candidate.row.id}/role`,
        {
          method: "PATCH",
          headers: superAdmin1Headers,
          body: JSON.stringify({
            role: "SUPER_ADMIN",
          }),
        }
      );
      assert.equal(promoteSuper2Res.status, 200);
      const promoteSuper2Body = (await promoteSuper2Res.json()) as {
        data: { user: { id: string; role: string } };
      };
      const superAdmin2Id = promoteSuper2Body.data.user.id;
      assert.equal(promoteSuper2Body.data.user.role, "SUPER_ADMIN");

      const [superAdmin2Row] = await tx
        .select()
        .from(users)
        .where(eq(users.id, superAdmin2Id));
      const superAdmin2User = toSafeAuthenticatedUser(superAdmin2Row);

      // CONCURRENT DEMOTION WRITE-SKEW TEST:
      // Two simultaneous requests attempt to demote SuperAdmin 1 -> ADMIN and SuperAdmin 2 -> ADMIN.
      // Because withSuperAdminRoleGuardLock acquires pg_advisory_xact_lock + FOR UPDATE on all active SUPER_ADMINs,
      // the first demotion succeeds (200) and the second MUST fail with 409 LAST_SUPER_ADMIN_PROTECTED!
      const concurrentDemotions = await Promise.all([
        changeUserRole(
          superAdmin2User,
          superAdmin1Dto.id,
          { role: "ADMIN" },
          { ipAddress: "127.0.0.1" },
          tx
        ).then(
          () => 200,
          (err: unknown) =>
            err instanceof AuthDomainError ? err.statusCode : 500
        ),
        changeUserRole(
          superAdmin1User,
          superAdmin2Id,
          { role: "ADMIN" },
          { ipAddress: "127.0.0.1" },
          tx
        ).then(
          () => 200,
          (err: unknown) =>
            err instanceof AuthDomainError ? err.statusCode : 500
        ),
      ]);

      assert.deepEqual(
        concurrentDemotions.sort(),
        [200, 409],
        "Concurrent demotion of the last two active SUPER_ADMINs must allow one (200) and block the second (409 LAST_SUPER_ADMIN_PROTECTED)"
      );

      // Verify exactly 1 active SUPER_ADMIN remains in PostgreSQL
      const remainingActiveSupers = await tx
        .select()
        .from(users)
        .where(
          and(eq(users.role, "SUPER_ADMIN"), eq(users.status, "ACTIVE"))
        );
      assert.equal(
        remainingActiveSupers.length,
        1,
        "Exactly one active SUPER_ADMIN must remain after concurrent demotion attempt"
      );

      // Verify that the demoted SUPER_ADMIN's prior session was automatically revoked
      const demotedSuperId =
        remainingActiveSupers[0].id === superAdmin1Dto.id
          ? superAdmin2Id
          : superAdmin1Dto.id;
      const activeSessionsForDemoted = await tx
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, demotedSuperId),
            isNull(sessions.revokedAt)
          )
        );
      assert.equal(
        activeSessionsForDemoted.length,
        0,
        "All active sessions for the demoted SUPER_ADMIN must be revoked immediately"
      );

      // Verify audit logs contain zero passwords, hashes, or raw tokens
      const allAuditLogs = await tx.select().from(auditLogs);
      const serializedAudit = JSON.stringify(allAuditLogs);
      assert.equal(
        serializedAudit.includes("SuperAdminPassword#2026!"),
        false
      );
      assert.equal(
        serializedAudit.includes("SecondSuperAdminPass#2026!"),
        false
      );
      assert.equal(serializedAudit.includes("$argon2"), false);
      assert.equal(
        serializedAudit.includes(superAdmin1Sess.rawToken),
        false
      );
      assert.equal(serializedAudit.includes(CSRF_CONTEXT_COOKIE_NAME), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test.after(async () => {
  await pool.end();
});
