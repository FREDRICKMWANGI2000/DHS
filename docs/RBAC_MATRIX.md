# Digital Services Hub (DSH) — Role-Based Access Control (RBAC) Matrix

## 1. Core RBAC Security Invariants

1. **Server-Side Enforcement Only**:
   - Every permission check and resource ownership rule is enforced inside `@dsh/backend` Express middleware and service-layer queries.
   - Frontend navigation menus, sidebars, and route guards in `@dsh/frontend` exist purely for user experience and **must never be treated as a security boundary**.
2. **Four Canonical Roles ([`user_role`](file:///home/codewithfred/Projects/DHS/backend/src/db/schema/enums.ts#L3-L8))**:
   - `CUSTOMER` — Default role assigned to all self-registered public users.
   - `STAFF` — Operational staff who process assigned digital service orders and customer deliverables.
   - `ADMIN` — Hub managers who manage catalog items, orders, staff assignments, customer accounts, and operational finances.
   - `SUPER_ADMIN` — System owners with full administrative authority, privileged role management, and system-level configuration access.
3. **Active Account Requirement**:
   - An authenticated user must have `users.status = 'ACTIVE'` on every request. Transitioning an account to `DISABLED` immediately invalidates all access regardless of role.
4. **Strict Anti-Escalation Rule**:
   - No user may assign or promote any account to a role higher than their own, and **`ADMIN` accounts can never create, promote, demote, or disable a `SUPER_ADMIN` account**.

---

## 2. Role Hierarchy & Scope Summary

| Role | Primary Scope | Prohibited Actions |
| :--- | :--- | :--- |
| **`CUSTOMER`** | Own profile, own devices, own Wi-Fi sessions, own digital service orders, own order files/messages (`CUSTOMER` visibility only), and own payments. | Cannot view or mutate any other customer's records (IDOR protection), cannot view `INTERNAL` order notes, cannot modify catalog prices or order statuses beyond customer cancellation/submission rules. |
| **`STAFF`** | Assigned digital service orders (`staff_assignments`), operational order processing, uploading deliverables, customer communication (`CUSTOMER` and `INTERNAL` messages), and viewing operational payment status (`PAID`/`PENDING`) for assigned orders. | Cannot access aggregate revenue, financial reports, unassigned customer orders (unless operational queue policy explicitly grants read-only queue view), cannot manage other staff, cannot edit catalog pricing, and cannot modify `business_settings`. |
| **`ADMIN`** | Full management of customers, `STAFF` and `ADMIN` accounts, `wifi_packages`, `service_catalog`, all `service_orders`, `staff_assignments`, operational `payments`, and authorized financial/revenue reports. | Cannot create, promote, demote, or disable `SUPER_ADMIN` accounts; cannot modify system-level security settings reserved for `SUPER_ADMIN`. |
| **`SUPER_ADMIN`** | Full administrative permissions across all domains, including `SUPER_ADMIN` lifecycle management, `business_settings`, and full `audit_logs` inspection. | Cannot disable or demote the **last active `SUPER_ADMIN`** account (`LAST_SUPER_ADMIN_PROTECTED`). |

---

## 3. Comprehensive Permission Matrix by Domain

Legend:
- **ALLOW (All)**: Permitted across all records in this resource domain.
- **ALLOW (Own)**: Permitted **only** where `record.user_id = req.auth.user.id` (or `customer_id = req.auth.user.id`).
- **ALLOW (Assigned)**: Permitted **only** where an active row exists in `staff_assignments` (`staff_user_id = req.auth.user.id AND unassigned_at IS NULL`).
- **DENY**: Strictly forbidden (`403 Forbidden`).

### 3.1 Authentication & Self-Profile (`users`, `sessions`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| View & update own profile (`/auth/me`) | ALLOW (Own) | ALLOW (Own) | ALLOW (Own) | ALLOW (Own) | Cannot self-mutate `role` or `status` |
| Change own password & revoke own sessions | ALLOW (Own) | ALLOW (Own) | ALLOW (Own) | ALLOW (Own) | Requires current password verification |
| Register account via public `/auth/register` | Public -> `CUSTOMER` | N/A | N/A | N/A | Always forces `role = 'CUSTOMER'` |

### 3.2 User & Role Management (`users`, `sessions`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| List / search `CUSTOMER` accounts | DENY | DENY | ALLOW (All) | ALLOW (All) | Server-side role check `>= ADMIN` |
| View `CUSTOMER` contact details for assigned order | DENY | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Staff scoped to active `staff_assignments` |
| Create `STAFF` or `ADMIN` account | DENY | DENY | ALLOW | ALLOW | Logged in `audit_logs` |
| Create or promote `SUPER_ADMIN` account | DENY | DENY | **DENY** | ALLOW | Exclusive to `SUPER_ADMIN` |
| Disable/enable `CUSTOMER` or `STAFF` account | DENY | DENY | ALLOW | ALLOW | Revokes target user's active sessions |
| Disable/enable `ADMIN` account | DENY | DENY | ALLOW (Other) | ALLOW | Admin cannot disable `SUPER_ADMIN` |
| Disable/demote `SUPER_ADMIN` account | DENY | DENY | **DENY** | ALLOW* | *Forbidden if target is the last active `SUPER_ADMIN` |

### 3.3 Wi-Fi Packages & Sessions (`wifi_packages`, `wifi_sessions`, `customer_devices`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| View active `wifi_packages` catalog | ALLOW (Public) | ALLOW (Public) | ALLOW (All) | ALLOW (All) | Public sees `is_active = true`; Admin sees all |
| Create / edit / toggle `wifi_packages` | DENY | DENY | ALLOW (All) | ALLOW (All) | Server-authoritative pricing; audited |
| Purchase Wi-Fi session | ALLOW (Public/Own) | ALLOW (Own) | ALLOW (All) | ALLOW (All) | Snapshots price & duration from DB |
| View `wifi_sessions` history | ALLOW (Own) | DENY* | ALLOW (All) | ALLOW (All) | Customer scoped to `customer_id = user.id` |
| Authorize / revoke active Wi-Fi session | DENY | DENY | ALLOW (All) | ALLOW (All) | Audited in `audit_logs` |
| Manage `customer_devices` (MAC addresses) | ALLOW (Own) | DENY | ALLOW (All) | ALLOW (All) | Normalized via `normalizeMacAddress()` |

### 3.4 Digital Service Catalog & Orders (`service_catalog`, `service_orders`, `staff_assignments`, `service_order_status_history`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| View active `service_catalog` | ALLOW (Public) | ALLOW (Public) | ALLOW (All) | ALLOW (All) | Public sees `is_active = true`; Admin sees all |
| Create / update / toggle `service_catalog` | DENY | DENY | ALLOW (All) | ALLOW (All) | Preserves historical order snapshots |
| Create `service_orders` | ALLOW (Own) | ALLOW (Own) | ALLOW (All) | ALLOW (All) | `total_amount = unit_price_snapshot * quantity` |
| View `service_orders` | ALLOW (Own) | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Enforced in SQL `WHERE` clause |
| Assign / unassign staff (`staff_assignments`) | DENY | DENY | ALLOW (All) | ALLOW (All) | Records `assigned_by = req.auth.user.id` |
| Update order workflow status (`IN_PROGRESS`, `WAITING_FOR_CUSTOMER`, `READY`, `COMPLETED`) | DENY | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Appends immutable row to `service_order_status_history` |
| Cancel own `DRAFT` / `PAYMENT_PENDING` order | ALLOW (Own) | DENY | ALLOW (All) | ALLOW (All) | Appends row to `service_order_status_history` |

### 3.5 Order Files & Messages (`service_order_files`, `service_order_messages`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Upload customer input file (`CUSTOMER_UPLOAD`) | ALLOW (Own Order) | DENY | ALLOW (All) | ALLOW (All) | Verified order ownership |
| Upload staff deliverable (`STAFF_DELIVERABLE`) | DENY | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Verified active `staff_assignments` |
| Download order files | ALLOW (Own Order) | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Signed/authorized backend stream |
| Read/send `CUSTOMER` visibility messages | ALLOW (Own Order) | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | `visibility = 'CUSTOMER'` |
| Read/send `INTERNAL` staff notes | **DENY** | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | `visibility = 'INTERNAL'` stripped from customer queries |

### 3.6 Payments & Financial Reporting (`payments`, `payment_attempts`, `payment_callback_events`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Initiate M-Pesa STK Push for own order/session | ALLOW (Own) | ALLOW (Own) | ALLOW (All) | ALLOW (All) | Enforces `payments_target_xor_chk` |
| View own payment receipts & status | ALLOW (Own) | ALLOW (Own) | ALLOW (All) | ALLOW (All) | Scoped to own orders/sessions |
| View payment status (`PAID`/`PENDING`) on assigned order | N/A | ALLOW (Assigned) | ALLOW (All) | ALLOW (All) | Staff sees operational payment state only |
| View aggregate revenue & financial analytics | **DENY** | **DENY** | ALLOW (All) | ALLOW (All) | Restricted to `ADMIN` and `SUPER_ADMIN` |
| Inspect raw `payment_callback_events` / reconcile | **DENY** | **DENY** | ALLOW (All) | ALLOW (All) | Restricted to `ADMIN` and `SUPER_ADMIN` |

### 3.7 System Configuration & Security Audit (`business_settings`, `audit_logs`)
| Operation | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` | Ownership / Enforcement Rule |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Read public operational settings (e.g. support contact) | ALLOW (Public) | ALLOW (Public) | ALLOW (All) | ALLOW (All) | Whitelisted public keys only |
| Modify operational `business_settings` | DENY | DENY | ALLOW (Operational) | ALLOW (All) | System security keys require `SUPER_ADMIN` |
| Modify system-wide security settings | DENY | DENY | **DENY** | ALLOW (All) | Exclusive to `SUPER_ADMIN` |
| Query `audit_logs` | DENY | DENY | ALLOW (Operational) | ALLOW (All) | Append-only (`audit_logs_prevent_mutation_trg`) |

---

## 4. Centralized Permission Registry (`backend/src/services/auth/permissions.ts`)

All backend authorization checks evaluate strongly typed `resource:action` permission identifiers against the authenticated PostgreSQL user record (`req.auth.user.role` and `req.auth.user.status === 'ACTIVE'`).

| Domain | Permission Identifier | `CUSTOMER` | `STAFF` | `ADMIN` | `SUPER_ADMIN` |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **USERS** | `users:read_own`, `users:update_own` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `users:read_assigned_customer` | DENY | ALLOW | ALLOW | ALLOW |
| | `users:read`, `users:create_staff`, `users:create_admin`, `users:update`, `users:change_role`, `users:disable`, `users:manage` | DENY | DENY | ALLOW* | ALLOW |
| | `users:create_super_admin`, `users:change_super_admin_role`, `users:manage_super_admin` | DENY | DENY | **DENY** | ALLOW |
| **ORDERS** | `orders:read_own`, `orders:create` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `orders:read_assigned`, `orders:update_status` | DENY | ALLOW | ALLOW | ALLOW |
| | `orders:read_all`, `orders:assign`, `orders:manage` | DENY | DENY | ALLOW | ALLOW |
| **SERVICES** | `services:read` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `services:manage`, `services:update_prices` | DENY | DENY | ALLOW | ALLOW |
| **WIFI** | `wifi:read_packages`, `wifi:read_own_sessions`, `wifi:manage_own_devices` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `wifi:read_operational_sessions` | DENY | ALLOW | ALLOW | ALLOW |
| | `wifi:manage_packages`, `wifi:manage_sessions`, `wifi:manage_devices` | DENY | DENY | ALLOW | ALLOW |
| **PAYMENTS** | `payments:read_own` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `payments:read_operational` (assigned orders only) | DENY | ALLOW | ALLOW | ALLOW |
| | `payments:read_all`, `payments:manage`, `payments:refund` | DENY | **DENY** | ALLOW | ALLOW |
| **REPORTS** | `reports:read_operational` | DENY | ALLOW | ALLOW | ALLOW |
| | `reports:read_financial` (aggregate revenue & analytics) | **DENY** | **DENY** | ALLOW | ALLOW |
| **FILES** | `files:read_own`, `files:upload` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `files:read_assigned` | DENY | ALLOW | ALLOW | ALLOW |
| | `files:manage` | DENY | DENY | ALLOW | ALLOW |
| **MESSAGES** | `messages:read_own`, `messages:send_own` (`CUSTOMER` visibility) | ALLOW | ALLOW | ALLOW | ALLOW |
| | `messages:read_assigned`, `messages:send_assigned`, `messages:read_internal` | DENY | ALLOW | ALLOW | ALLOW |
| | `messages:manage` | DENY | DENY | ALLOW | ALLOW |
| **SETTINGS** | `settings:read`, `settings:update` (operational keys) | DENY | DENY | ALLOW | ALLOW |
| | `settings:manage_system` (`system.*` / `security.*` keys) | DENY | DENY | **DENY** | ALLOW |
| **AUDIT** | `audit:read_own_events` | ALLOW | ALLOW | ALLOW | ALLOW |
| | `audit:read` | DENY | DENY | ALLOW | ALLOW |
| | `audit:read_all` | DENY | DENY | **DENY** | ALLOW |

*\*`ADMIN` user-management permissions never apply to `SUPER_ADMIN` accounts (`canActorManageTargetRole("ADMIN", "SUPER_ADMIN") === false`).*

---

## 5. Backend Middleware & Resource Ownership Architecture

RBAC and IDOR protections are enforced in `@dsh/backend` at both the Express middleware layer ([`backend/src/middleware/authorize.ts`](file:///home/codewithfred/Projects/DHS/backend/src/middleware/authorize.ts)) and the service/query layer ([`backend/src/services/auth/resource-access.service.ts`](file:///home/codewithfred/Projects/DHS/backend/src/services/auth/resource-access.service.ts) and [`backend/src/services/auth/user-management.service.ts`](file:///home/codewithfred/Projects/DHS/backend/src/services/auth/user-management.service.ts)):

1. **Middleware Helpers (`backend/src/middleware/authorize.ts`)**:
   - `requirePermission(permission)` — Verifies `req.auth.user` is `ACTIVE` and holds `permission`.
   - `requireAnyPermission(...permissions)` / `requireAllPermissions(...permissions)` — Evaluates disjunction/conjunction of permissions.
   - `requireSelfOrPermission(permission, getResourceOwner, options)` — Permits access when the authenticated user owns the target resource or holds the elevated override `permission`.
   - `requireAssignedOrderAccess()` — Enforces `orders:read_all` for `ADMIN`/`SUPER_ADMIN`, active `staff_assignments` (`unassigned_at IS NULL`) for `STAFF`, and `service_orders.customer_id = req.auth.user.id` for `CUSTOMER`.
   - `requireRole(...allowedRoles)` — Compatibility role guard.
2. **Repository / Service-Level Ownership & IDOR Guards (`backend/src/services/auth/resource-access.service.ts`)**:
   - **Orders (`getAuthorizedOrderById`)**: Enforces `customer_id = req.auth.user.id` (`CUSTOMER`) or active `staff_assignments` (`STAFF`).
   - **Wi-Fi Sessions (`getAuthorizedWifiSessionById`)**: Enforces `customer_id = req.auth.user.id` (`CUSTOMER`) or operational session fields (`STAFF`).
   - **Payments (`getAuthorizedPaymentById`)**: Joins `service_orders` and `wifi_sessions` to enforce purchase ownership (`CUSTOMER`), or joins `staff_assignments` to return only operational payment status/reference/amount for assigned orders (`STAFF`).
   - **Files (`getAuthorizedOrderFileById`)**: Verifies order ownership or active staff assignment before returning `service_order_files` records.
   - **Messages (`listAuthorizedOrderMessages`, `getAuthorizedOrderMessageById`)**: Strips `visibility = 'INTERNAL'` messages from `CUSTOMER` queries and blocks direct message ID access (`404 NOT_FOUND`, `auth.idor.internal_message_blocked`).
   - **Financial Reporting (`getAuthorizedFinancialSummary`)**: Enforces `reports:read_financial` (`ADMIN` and `SUPER_ADMIN` only); `STAFF` and `CUSTOMER` are blocked (`403 FORBIDDEN`) and audited (`auth.rbac.financial_access_denied`).

---

## 6. Atomic Concurrency Protection for the Last Active `SUPER_ADMIN`

An independent row lock on only the target account (`SELECT ... WHERE id = $target FOR UPDATE`) is insufficient when two `SUPER_ADMIN` accounts exist and two concurrent requests simultaneously attempt to demote or disable each other (write-skew race condition).

**All application paths** that create, promote, demote, disable, or modify a `SUPER_ADMIN` account's `role` or `status` (including `/api/v1/admin/users/*`, `bootstrap-super-admin.ts`, and `user-management.service.ts`) execute inside [`withSuperAdminRoleGuardLock`](file:///home/codewithfred/Projects/DHS/backend/src/services/auth/session.service.ts#L654-L702):

1. **Start Transaction**: `BEGIN` a PostgreSQL transaction.
2. **Acquire Serialization Locks**:
   - Acquire a 64-bit transaction-level PostgreSQL advisory lock:
     `SELECT pg_advisory_xact_lock(hashtextextended('dsh_super_admin_role_guard', 0));`
   - Lock all active `SUPER_ADMIN` rows in deterministic primary-key order:
     `SELECT id FROM users WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE' ORDER BY id ASC FOR UPDATE;`
3. **Recheck Active `SUPER_ADMIN` Count**:
   - Count the locked active `SUPER_ADMIN` rows returned after acquiring the serialization locks.
4. **Prevent Removal or Demotion of the Last Active `SUPER_ADMIN`**:
   - If the target user is currently an active `SUPER_ADMIN` and `activeSuperAdminCount <= 1`, log `auth.super_admin.last_admin_blocked` in `audit_logs` and return `409 Conflict` (`LAST_SUPER_ADMIN_PROTECTED`).
5. **Perform the Change Atomically**:
   - Update the target user's `role` or `status` (`UPDATE users ...`) and immediately revoke all active sessions for the target user (`UPDATE sessions SET revoked_at = now() WHERE user_id = $target AND revoked_at IS NULL`).
6. **Record Audit Event & Commit**:
   - Insert an immutable audit event (`users.privileged_role.changed` or `users.privileged_status.changed`) into `audit_logs` and `COMMIT`.

---

## 7. Staff/Admin Invitation Schema Assessment & Pending Migration Proposal

### Why Existing Tables Are Insufficient for Token-Based Staff/Admin Invitations
1. **`verification_tokens` (`verification_type = 'EMAIL' | 'PHONE'`)**: Consumed by `POST /api/v1/auth/verify-email`, which only sets `users.email_verified_at` and does not set a user-chosen password or bind an invited role. Reusing `verification_tokens` would allow an invitation token to be consumed on `/verify-email` without setting a password.
2. **`password_reset_tokens`**: Consumed by `POST /api/v1/auth/reset-password` (30-minute TTL), which does not verify `email_verified_at`, does not record `invited_by` administrative provenance or target `role` binding, and can be overwritten by public `/forgot-password` calls.

### Proposed `user_invitations` & `user_invitation_outbox` Migration (Pending Review Before Implementation)
- **Table 1**: `user_invitations`
  - `id` (`uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL`)
  - `email` (`varchar(255) NOT NULL`, normalized lowercase `CHECK ("email" = lower(trim("email")) AND char_length("email") >= 3)`)
  - `phone_number` (`varchar(32)`, nullable E.164 `CHECK ("phone_number" IS NULL OR ("phone_number" = trim("phone_number") AND "phone_number" ~ '^\+[1-9][0-9]{7,14}$'))`)
  - `first_name` (`varchar(100) NOT NULL`, `CHECK (char_length(trim("first_name")) >= 1)`)
  - `last_name` (`varchar(100) NOT NULL`, `CHECK (char_length(trim("last_name")) >= 1)`)
  - `invited_role` (`user_role NOT NULL`, reusing existing `user_role` enum with `CHECK ("invited_role" IN ('STAFF', 'ADMIN', 'SUPER_ADMIN'))`)
  - `token_hash` (`varchar(64) NOT NULL`, unique index `user_invitations_token_hash_unique`, `CHECK ("token_hash" ~ '^[0-9a-f]{64}$')` for SHA-256 hex format)
  - `invited_by_user_id` (`uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT`)
  - `accepted_user_id` (`uuid REFERENCES users(id) ON DELETE RESTRICT`, partial unique index `WHERE accepted_user_id IS NOT NULL`)
  - `delivery_status` (`varchar(16) NOT NULL DEFAULT 'PENDING'`, `CHECK ("delivery_status" IN ('PENDING', 'SENT', 'FAILED'))`)
  - `provider_accepted_at` (`timestamptz`, records when the email provider accepted the submission for delivery)
  - `expires_at` (`timestamptz NOT NULL`, `CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '48 hours')`)
  - `accepted_at` (`timestamptz`)
  - `revoked_at` (`timestamptz`)
  - `created_at` (`timestamptz NOT NULL DEFAULT now()`)
  - **Lifecycle, Delivery & Mutual-Exclusivity Constraints**:
    - `user_invitations_delivery_consistency_chk`: `CHECK (("delivery_status" = 'SENT' AND "provider_accepted_at" IS NOT NULL AND "provider_accepted_at" >= "created_at" AND "provider_accepted_at" <= "expires_at" AND ("revoked_at" IS NULL OR "revoked_at" >= "provider_accepted_at")) OR ("delivery_status" = 'PENDING' AND "provider_accepted_at" IS NULL) OR ("delivery_status" = 'FAILED' AND "provider_accepted_at" IS NULL AND "revoked_at" IS NOT NULL))`
    - `user_invitations_accept_requires_delivery_chk`: `CHECK ("accepted_at" IS NULL OR ("delivery_status" = 'SENT' AND "provider_accepted_at" IS NOT NULL AND "accepted_at" >= "provider_accepted_at" AND "accepted_at" <= "expires_at"))`
    - `user_invitations_state_exclusivity_chk`: `CHECK (("accepted_at" IS NULL OR "revoked_at" IS NULL) AND ("accepted_at" IS NULL OR "accepted_at" >= "created_at") AND ("revoked_at" IS NULL OR "revoked_at" >= "created_at"))`
    - `user_invitations_acceptance_consistency_chk`: `CHECK (("accepted_at" IS NULL AND "accepted_user_id" IS NULL) OR ("accepted_at" IS NOT NULL AND "accepted_user_id" IS NOT NULL))`
    - Partial unique index `user_invitations_active_email_unique` on `("email") WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL` and partial unique index `user_invitations_active_phone_unique` on `("phone_number") WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL AND "phone_number" IS NOT NULL` (serialized via deterministic sorted `L3` identity advisory locks `pg_advisory_xact_lock(hashtextextended('dsh_identity_email:' || email, 0))` and optional `pg_advisory_xact_lock(hashtextextended('dsh_identity_phone:' || phone_number, 0))` shared across invitation issuance, invitation acceptance, and public customer registration).
    - **Identity Reservation, Expired Invitation Cleanup & Explicit Login Policy**: An unexpired active privileged invitation (`accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`) reserves both its normalized `email` and any non-null E.164 `phone_number` against public customer registration (`POST /api/v1/auth/register` returns the generic `400 REGISTRATION_REJECTED` error while a valid reservation exists). During `POST /api/v1/auth/register` (after acquiring sorted `L3` identity locks), any unresolved invitations matching the email or phone where `expires_at <= now()` are locked at `L4 → L5` in deterministic `id ASC` order and cleaned up (`revoked_at = now()`, `delivery_status = 'FAILED'` if `'PENDING'` or preserved as `'SENT'` if already `'SENT'`, eligible `'PENDING'`/`'PROCESSING'` outbox rows transitioned to `'CANCELLED'` with encrypted payloads scrubbed to `NULL`, and `users.invitation.expired_cleanup` audited) before re-checking for remaining unexpired reservations. Accepting an invitation (`POST /api/v1/auth/accept-invitation`) reuses the shared `validatePassword()` and `hashPassword()` in `backend/src/services/auth/password.service.ts` plus `SUPER_ADMIN_MIN_PASSWORD_LENGTH` (`12`) for `SUPER_ADMIN` invitations (never consuming the token if password validation fails), sets `email_verified_at = now()`, leaves `phone_verified_at = NULL`, consumes the invitation, returns a safe `PublicUserDto`, and **never** creates or rotates a `dsh_session` cookie; the invitee must explicitly sign in via `POST /api/v1/auth/login`.
    - `BEFORE UPDATE` trigger `user_invitations_state_transition_trg` preventing mutation of immutable columns, blocking any modification of terminal (`accepted_at IS NOT NULL` or `revoked_at IS NOT NULL`) invitations, and preventing `delivery_status = 'SENT'` regression.
- **Table 2**: `user_invitation_outbox` (Transactional Email Outbox)
  - Persisted atomically in the same PostgreSQL transaction as `user_invitations`.
  - Tracks `email_template_version`, `first_attempt_at` (with a 23-hour retry cutoff within Resend's 24-hour idempotency window), `provider_accepted_at`, and worker fencing columns `lease_generation` (`bigint DEFAULT 0 NOT NULL`, incremented by `+1` on every `PENDING -> PROCESSING` claim) and `lease_token` (`uuid`, non-null only while `status = 'PROCESSING'`).
  - Stores only an `AES-256-GCM` authenticated-encrypted payload (`encrypted_token_ciphertext`, 96-bit `encryption_iv`, 128-bit `encryption_auth_tag`, `encryption_key_version`) encrypted under a dedicated `INVITATION_OUTBOX_ENCRYPTION_KEYS` keyring while `status IN ('PENDING', 'PROCESSING')`. The encrypted payload seals the complete, immutable rendered provider request envelope (sender address, recipient address, subject, HTML/text body, frontend invitation URL + domain, reply-to, headers, canonical expiry representation, role representation, and raw invitation token) so that every eligible retry for the same `idempotency_key` submits the exact same HTTP request body across code or configuration deployments without storing plaintext tokens in PostgreSQL. Enforces via `user_invitation_outbox_payload_lifecycle_chk` that all encrypted payload columns are scrubbed to `NULL` (`payload_scrubbed_at IS NOT NULL`) upon transition to `'SENT'`, `'FAILED'`, or `'CANCELLED'`.
  - Enforces the strict 6-edge state machine (`PENDING -> PROCESSING`, `PROCESSING -> PENDING`, `PROCESSING -> SENT`, `PROCESSING -> FAILED`, `PENDING -> CANCELLED`, `PROCESSING -> CANCELLED`) and terminal state immutability via both conditional `UPDATE ... WHERE status = ... AND lease_token = ... AND lease_generation = ...` queries and the PostgreSQL `BEFORE UPDATE` trigger `user_invitation_outbox_state_transition_trg`. If an administrator revokes an invitation while a Resend HTTP submission is in flight, the invitation remains revoked (`revoked_at IS NOT NULL`), the token remains permanently unusable, the fenced worker detects the cancellation (`lease_token`/`status` mismatch) upon receiving the provider response and never marks the revoked invitation or cancelled outbox row as `SENT`, records a safe diagnostic event (`users.invitation.outbox_delivery_after_revocation` without raw tokens or encrypted payloads), and does not create a replacement invitation (noting that an email already accepted by the external provider cannot be recalled from the recipient's mail server).
- **Status**: Per Checkpoint 04.6 preparation rules, this migration has **not** been generated or applied yet. Until approved and migrated, `POST /api/v1/admin/users` and `POST /api/v1/admin/users/invitations` continue returning `503 INVITATION_SCHEMA_REQUIRED` for authorized callers (`403 FORBIDDEN` for unauthorized callers).
