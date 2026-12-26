# DSH Phase 1A: Platform Core, Technical Specification

**Status:** revision 6. Stage 6 (rate limiting) is implemented, and `0007` is applied to `dsh_gateway_test` only (7.9). Stage 5 J2 (job queue code, no migration) is implemented (6.15). Everything else is still a proposal.
**Scope:** the platform foundations the Neighborhood Super-App needs (zones, generic payments, ledger, roles, job queue, shared rate limiting) while existing Wi-Fi billing keeps working exactly as it does today.

Labels used throughout:
- **[V]** verified in the current code or database
- **[P]** proposed design
- **[D]** a decision that needs your approval (all listed in section 13)
- **[T]** PostgreSQL behaviour the design relies on, which an integration test must prove before the feature is enabled

### Revision 2 changes (from the technical review)
| Review item | Where resolved |
|---|---|
| Blocker 1: deferred balance check inside a savepoint | 4.4, 4.5, 4.9 (tests T-L1 to T-L12) |
| Blocker 2: guaranteed ledger recovery | 4.6, 4.7, 4.8 |
| Blocker 3: multi-router fail-closed behaviour | 2.2, 2.3, 2.5, 2.6, 2.7 |
| Blocker 4: journal database invariants | 4.3, 4.4 |
| Payment-intent status inside the confirmation transaction | 3.2, 3.6, 4.5 |
| Accounting for confirmed but unmatched payments | 9.3 B, 9.7, 4.7 |
| Job lease constraint and expired leases at maximum attempts | 6.2, 6.6, 6.7 |
| Limits of per-process rate-limit fallback | 7.3 |
| Standard vendor and rider permission names | 5.2, 5.4, 9.6 |
| Migration and rollback implications | new section 15; 12 and 13 updated |

### Revision 3 changes (final clarifications)
| Item | Where resolved |
|---|---|
| A payment intent that cannot become `PAID` rolls back the whole core transaction (replaces the revision 2 "confirm anyway" rule) | 3.2, 3.6, 3.7 (tests T-PI-1 to T-PI-5), 4.1, 4.5, 8.2, 9.3 B, 9.7 check 8, R14, R18 |
| Unresolved suspense stays visible to administrators | new 9.10; 4.7, 4.8 |
| Public `ledger: ok/degraded` indicator, recommended, with nothing sensitive exposed | 4.7, R17 |
| Memory fallback is not a distributed rate limit | 7.3, R11 |
| VAT and M-Pesa charges stay unresolved; nothing is calculated | 9.2, 9.9, R16 |

### Revision 4 changes (final independent audit)
Each correction below fixes a defect found by checking the document against the current code (read-only).

| # | Defect in revision 3 | Correction | Sections | New risk | Verifying test |
|---|---|---|---|---|---|
| C1 | Admin permissions (`jobs:*`, `zones:*`, `routers:*`, `ledger:*`) were introduced in Stage 4, but Stages 5, 1 and 3 (implemented earlier) already needed them. | Each stage adds its own admin permissions. Stage 4 adds only `VENDOR`, `RIDER`, scopes and the `vendors:*` / `riders:*` permissions. | 2.4, 4.8, 5.2, 6.4, 12 | None; the existing `test-auth-rbac.ts` check that SUPER_ADMIN holds all permissions stays true [V]. | Per-stage permission tests; the existing RBAC test unmodified. |
| C2 | The intent-conflict flag could **overwrite** an existing review reason (`flagForReview` updates by id with no guard [V]), and the call site was unclear. | Flag only inside a new transaction that locks the attempt and checks it is still `PENDING` and not yet `needs_review`. The call site is the catch in `processClaimed`. Retry spacing comes from the existing claim lease [V]. | 3.2, 3.6, 3.7 | None. | T-PI-6, T-PI-7 |
| C3 | The backfill was a one-time migration, yet "re-run" was promised. Payments created between the backfill and enabling dual-write would be left without intents. `REVERSED` was unmapped. | The backfill is an idempotent, re-runnable script, run **after** dual-write is on. The status mapping is complete. | 3.3, 3.6, 15 | A data-writing script outside the migration system (needs approval, R2). | Backfill tests extended. |
| C4 | The spec did not account for Drizzle applying **all pending migrations in one transaction** (`drizzle-orm/pg-core/dialect.js`, `migrate()` [V]). "A separate migration" does not make a new enum value usable later in the same run. | Rule added: no migration or seed in the same batch may use new enum values. Rollback and backup notes reflect all-or-nothing batches. | 0, 5.3, 15 | None. | Migration dry run on `dsh_gateway_test`. |
| C5 | Ledger account rows could be edited after postings (code, type, normal balance, currency, owner), which silently changes the meaning of history. | New invariant I9: only `name` and `is_active` may change once an account exists. | 4.3 | None. | T-L13 |
| C6 | Nothing technically stopped Phase 1A code from posting `SUSPENSE_RESOLVED` or other events. | The posting service allows only `PAYMENT_CONFIRMED` and `PAYMENT_HELD_IN_SUSPENSE` in Phase 1A. | 4.4, 9.10 | None. | T-L14 |
| C7 | The ledger cutover lives in `business_settings`, which the existing `PATCH /settings/:key` can change [V]. Moving the cutover forward would hide unposted payments from check 1. | The cutover is written once and is read-only: the settings endpoint refuses `ledger.*` keys, and a trigger refuses updates. | 9.8 | None. | T-L15 |
| C8 | `ledger_posting_issues.last_error_class` could not record a duplicate-mismatch outcome. | `DUPLICATE_MISMATCH` added to the enum. | 4.2, 4.6 | None. | Recovery test for a mismatched duplicate. |
| C9 | The public health value's behaviour at startup and across instances was unspecified. | It starts as `degraded` until the first scan finishes, is per-instance, and the HTTP status stays 200. | 4.7 | Brief `degraded` after each deploy (the monitor should alert only after 2 consecutive failures). | Health tests extended. |
| C10 | Rate-limit keys used unsalted SHA-256. Phone numbers and IPv4 addresses are small enough sets to reverse by brute force. A slow database could also hang the limiter. | Keyed HMAC-SHA-256 on identifiers [D]; a short query timeout that falls back to memory. | 7.2, 7.3, 7.5 | A new secret, or a key derived from an existing one (R20). | Rate-limit tests extended. |
| C11 | A job running longer than its lease could be claimed by a second worker **while still running**. Fencing stopped the result from being saved twice, but not the work from running twice. The `IN (subquery … LIMIT)` claim form can also over-claim under some plans. | Lease heartbeat with abort on lost lease; claim through a `MATERIALIZED` CTE; a cap on runner connections. No financial job in Phase 1A. | 6.2, 6.6, 6.7 | None. | Job tests extended. |
| C12 | Router identity relied only on captive-portal data (browser-supplied) and the shared CA. | Each connection checks that `/system identity` matches the router row before any command (using the existing read-only `getRouterIdentity` [V]). The binding trigger compares `NULL`s safely. | 2.3, 2.5, 2.7 | None. | Zone tests extended. |
| C13 | Section 9 contained illustrative commission and delivery percentages, and a rounding policy (the remainder goes to the platform), both stated as if decided. | The percentages are replaced by symbols. The rounding policy, refund policy and payout policy are marked as business decisions. | 9.1, 9.4, R16 | None. | None (documentation). |
| C14 | The spec silently relied on each payment having exactly one attempt. | Stated as a verified assumption [V] (`purchase.service.ts` only ever creates `attemptNumber: 1`), with the rule required if that changes. | 1, 9.3, R21 | Future retry-on-same-payment work must handle a second confirmed attempt. | None now. |
| C15 | "Suspense cannot activate Wi-Fi" was implied, not shown. | Stated with evidence: `runActivationSweep` and `afterVerified` act only on `payments.status = 'SUCCESS'` [V], and suspense payments stay `PENDING`. | 8.2, 9.10 | None. | T-PI-1 and a suspense activation test. |

### Revision 5 changes (decision R20)

| # | Change | Sections |
|---|---|---|
| D1 | **R20 decided:** the rate-limit HMAC key is a dedicated secret, `RATE_LIMIT_HMAC_SECRET`. It is not derived from `SESSION_SECRET`, and there is no fallback to it. The revision 4 recommendation (HKDF from `SESSION_SECRET`) is withdrawn. Requirements: at least 32 random bytes; mandatory when `RATE_LIMIT_STORE=postgres`; validated at startup; never logged, stored or returned; never committed; rotation effects documented. | 7.2, 7.5, 13 (R20) |

### Revision 6 changes (Stage 5 job queue, J1)

| # | Change | Sections |
|---|---|---|
| Q1 | Decisions J-D1 to J-D9 recorded as approved: in-house queue; only `jobs.purge` in Phase 1A; retention 30/90 days; concurrency 2 (max 4), lease 60 s, heartbeat 20 s, 8 attempts; graceful release gives the attempt back; safe error codes only; dedicated control pool (max 2); admin-only visibility; audited DEAD retry with a mandatory reason. | 6.2 |
| Q2 | **Attempt accounting (requirement A)**: every event defined; the release decrement is fenced by the execution's own lease token, so it can't touch another execution's attempt. | 6.5 |
| Q3 | **Lease integrity (requirement B)**: all three lease fields cleared outside `RUNNING` (revision 4 kept `lease_owner`, which contradicted B); diagnostics moved to `last_lease_owner`. Abort on lease loss or 45 s without a renewal. | 6.4, 6.6 |
| Q4 | **At-least-once execution (requirement C)** stated; idempotent handlers required; queue never schedules money, provisioning, revocation or expiry; import guard test. | 6.3, 6.12 |
| Q5 | **Payload and admin security (requirement D)**: validation at enqueue and claim, unknown kinds and versions rejected at enqueue and never claimed, secret-like keys rejected at any depth, admin API never returns payloads or exception text, audited retry and cancel. | 6.7, 6.10 |
| Q6 | **Purge safety (requirement E)**: terminal rows only, database time, bounded batches, repeatable. | 6.8 |
| Q7 | Contradictions resolved: `router.health_snapshot` removed (needs Stage 1, which comes later); rate-limit cleanup stays on its Stage 6 timer; the queue gets its own control pool instead of "N connections from the shared pool"; error messages are no longer stored when they come from exceptions; runners claim only kinds and versions they know, so a rolling deploy can't kill new jobs. | 6.0, 6.6, 6.7, 6.9 |

---

## 0. Ground rules for all of Phase 1A

1. **Additive migrations only.** Never edit `0000`–`0006`. Each stage ships its own migrations, generated with `drizzle-kit generate` (or `--custom` for SQL Drizzle cannot express, such as triggers). Final file numbers are assigned at generation time.
2. **Every migration on `dsh_db`** needs your explicit approval and a verified backup in `~/backups/dsh/` first. Existing backups are kept.
3. **Expand → backfill → switch → contract.** New columns start nullable. Old columns stay. Phase 1A has no destructive contract step.
4. **Feature flags** gate every behaviour change and default to the current behaviour. A stage can ship and sit dormant.
5. **The 82 existing tests must pass unmodified** after every stage. No assertion is weakened. New suites run on `dsh_gateway_test` through `scripts/test-env.sh`, against real PostgreSQL 18 (no database mocks for transaction or trigger behaviour).
6. **No router contact.** Multi-router tests use the fake RouterOS server (`backend/scripts/lib/fake-routeros.ts`). No RouterOS writes on the real CHR.
7. **Deployment caution [D].** `render.yaml` runs `db:migrate` on every start [V]. Once Render and Neon are live, merging a migration to `main` applies it to Neon automatically. Phase 1A migrations must not reach `main` until each one is approved for that environment too (risk R12).
8. **Every migration includes a reviewed rollback note** (section 15). Drizzle has no down migrations, so a rollback is a code rollback, a forward-fix migration, or, as a last resort, a backup restore.
9. **Drizzle applies every pending migration in one transaction** [V] (`drizzle-orm/pg-core/dialect.js`, `migrate()`). A batch is therefore all-or-nothing. A migration may not depend on anything that only becomes usable after an earlier migration in the same batch commits, such as a new enum value. Data backfills are run as separate, idempotent scripts, not as migrations (3.3).

---

## 1. Baseline: what Phase 1A builds on [V]

| Area | Current implementation |
|---|---|
| Payments | `payments` (one per checkout; `wifi_session_id` XOR `service_order_id`, check `payments_target_xor_chk`; unique per target; `amount numeric(10,2)`), `payment_attempts` (STK requests, `request_state`, reconciler lease `next_check_at`, `needs_review`, `last_error_code`), `payment_callback_events` (idempotency key). Schema: `backend/src/db/schema/payments.ts`. |
| Confirmation point | A payment becomes `SUCCESS` in **one place**: the transaction in `reconcileAttempt` in `backend/src/services/payments/mpesa/reconciliation.service.ts` (about line 196). It runs `UPDATE payments SET status='SUCCESS' … WHERE status='PENDING'`, after an STK Query confirms. Callbacks never confirm on their own. The update does not currently use `RETURNING`. |
| Review flags | `flagForReview` (same file) sets `payment_attempts.needs_review = true`, `review_reason` and optionally `last_error_code`. It never changes `payments.status`. It has five call sites. Only one, `CALLBACK_CONFLICT` (about line 176), runs **after** the STK Query reported SUCCESS. That is, Safaricom says the money arrived, but a callback disagreed on the amount, phone number or request id. In that case the payment stays `PENDING`. |
| Fulfilment | `handoffVerifiedPayment` (same file) inner-joins `payments.wifi_session_id` and calls `activatePaidWifiSession` (`services/gateway/provisioning.service.ts`). The M-Pesa services only handle Wi-Fi: `serviceOrderId` is never used in `services/payments/mpesa/`. |
| Refunds and reversals | Status `REVERSED` and permission `payments:refund` exist, but nothing writes `REVERSED`. There is no refund flow. |
| Attempts per payment | Each payment has **exactly one** STK attempt: `purchase.service.ts` only inserts `attemptNumber: 1`. A payment can therefore be confirmed at most once. |
| After confirmation | Receipts (`onPaymentSucceeded`) and Wi-Fi handoff run in `afterVerified`, **after** the confirmation transaction commits, and only for a `SUCCESS` result. `runActivationSweep` selects only sessions whose payment has `status = 'SUCCESS'`. |
| Reconciler claims | `claimDueAttempts` selects `PENDING` attempts with `needs_review = false` and a due `next_check_at`, using `FOR UPDATE SKIP LOCKED`. In a separate committed transaction it moves `next_check_at` forward by `leaseMs`, so a failed processing pass is retried only after the lease. `runReconciliationCycle` catches processing errors per attempt. |
| Settings | `business_settings` (`key` unique, `value`) can be changed through the existing `PATCH /api/v1/settings/:key` (`routes/rbac-resources.ts`). |
| Gateway | `gateway.factory.ts` keeps **one** shared provider built from environment variables (`GATEWAY_MODE`, `ROUTEROS_HOST`, …). The captive portal allows router hosts from `HOTSPOT_ROUTER_HOSTS` (`services/portal/portal-context.ts`). There are no router or zone tables. |
| Wi-Fi tables | `wifi_packages` (global), `wifi_sessions` (one active per MAC, device identity checks), `customer_devices`, `wifi_gateway_attempts` (one pending per session and operation, one successful provision per session), `guest_checkouts`. |
| RBAC | `user_role` = `CUSTOMER`, `STAFF`, `ADMIN`, `SUPER_ADMIN`. Permissions are `<plural resource>:<action>[_own\|_assigned]` strings (for example `users:read_own`, `orders:read_assigned`) in `services/auth/permissions.ts`; each role inherits the one below it. Enforced by `middleware/authorize.ts`. A super-admin guard uses an advisory lock (`session.service.ts`). Existing role endpoint: `PATCH /api/v1/admin/users/:id/role`. |
| Workers | Timers inside the API process: `services/payments/mpesa/worker.ts` (claims with `FOR UPDATE SKIP LOCKED`, safe across several instances) and `services/gateway/lifecycle.worker.ts` (expire, then cleanup, then reconnect; guards against overlap within one process). Both start in `src/index.ts`. |
| Rate limiting | The `RateLimitStore` interface is in `middleware/rate-limit.ts`. `MemoryRateLimitStore` is the only implementation; routes use the limiters 23 times. |
| Audit | `audit_logs` table and `recordSecurityAudit` (`services/auth/audit.service.ts`). An ordinary table, not protected as append-only. |
| Data | `dsh_db`: 23 tables, about 10 MB, development and sandbox data only. |

---

## 2. Stage 1: Multiple zones (towns, zones, sites, routers)

### 2.1 Current files and tables affected
- Read or extended: `services/gateway/gateway.factory.ts`, `gateway.config.ts`, `routeros/routeros.config.ts`, `services/gateway/device-verification.ts`, `services/portal/portal-context.ts`, `services/payments/mpesa/purchase.service.ts`, `services/gateway/provisioning.service.ts`.
- Tables extended with **nullable** columns: `wifi_sessions`, `wifi_gateway_attempts`, `guest_checkouts`.

### 2.2 Two routing modes [P]
A single setting, `GATEWAY_ROUTING_MODE`, chooses how a session's router is decided. **The default is `legacy`.**

| | `legacy` (default) | `multi` |
|---|---|---|
| Meaning | **Exactly today's behaviour.** One router, configured by environment variables. | Many routers, each registered in the database. |
| Router at checkout | Not resolved. `router_id` is never written (stays `NULL`). | Must resolve to one registered **ACTIVE** router, or the checkout is refused. |
| Provider used | `getDefaultGatewayProvider()`, unchanged. | Only the provider built for the session's own `router_id`. There is **no default provider** in this mode. |
| Captive-portal host allowlist | `HOTSPOT_ROUTER_HOSTS`, unchanged. | Registered **ACTIVE** routers only. `HOTSPOT_ROUTER_HOSTS` is ignored, with a startup warning. |
| Unknown, inactive or unregistered router | Not applicable. | **Fail closed.** Refused with a clear error code, and never sent to another router or the default provider. |
| Sessions with `router_id = NULL` | Normal. | Fail closed with `ROUTER_UNASSIGNED` (see 2.6). |

Switching from `legacy` to `multi` is a separately approved operation (R9) with a precondition: no non-terminal session has `router_id = NULL`, unless an admin has first bound each one to a router row with an audited command (2.4). Phase 1A ships with `legacy` and does **not** switch modes.

### 2.3 Proposed tables and files [P]
```
towns(id uuid pk, name, slug unique, county, is_active, created_at, updated_at)
zones(id uuid pk, town_id fk→towns restrict, name, slug, is_active, created_at, updated_at, unique(town_id, slug))
sites(id uuid pk, zone_id fk→zones restrict, name, slug, kind enum(HOTSPOT, OFFICE, OTHER),
      address_note, is_active, created_at, updated_at, unique(zone_id, slug))
routers(id uuid pk, site_id fk→sites restrict, name, slug unique,
        provider_mode enum(simulated, routeros),
        router_identity varchar(64) unique,        -- RouterOS /system identity
        management_host inet not null,             -- private address only (check + zod)
        api_port int not null default 8729 check (api_port <> 8728),
        hotspot_login_host varchar(255) unique,    -- host the captive portal posts to
        credential_ref varchar(64),                -- NAME of a secret group, never the secret
        status enum(ACTIVE, MAINTENANCE, RETIRED) not null default 'MAINTENANCE',
        created_at, updated_at)
router_health_checks(id bigserial pk, router_id fk, checked_at, reachable bool, tls_ok bool,
        latency_ms int, routeros_version varchar(32), error_code varchar(64))   -- append-only
wifi_package_zones(package_id fk→wifi_packages, zone_id fk→zones, pk(package_id, zone_id))
```
- New routers start in `MAINTENANCE`, so a router is only used after someone deliberately sets it to `ACTIVE`.
- New nullable columns: `wifi_sessions.router_id` and `wifi_sessions.zone_id` (indexed), `wifi_gateway_attempts.router_id`, `guest_checkouts.router_id`.
- **The router binding is set once and never changes.** A trigger on `wifi_sessions` allows `router_id` to change from `NULL` to a value once, and refuses any other change (value → other value, value → `NULL`).
- **Every gateway attempt goes to its session's router.** A trigger on `wifi_gateway_attempts` rejects an insert unless `NEW.router_id IS NOT DISTINCT FROM session.router_id`. This null-safe comparison accepts the legacy case where both are `NULL`, and rejects a `NULL` on one side only.
- **Package availability:** a package with no `wifi_package_zones` rows is available everywhere (today's behaviour). With rows, it is limited to those zones.

Files:
- `backend/src/db/schema/zones.ts`
- `backend/src/services/zones/zone.service.ts`: CRUD with zod validation and audit.
- `backend/src/services/gateway/gateway.registry.ts`. It has two entry points, kept deliberately separate:
  - `getLegacyProvider()` returns `getDefaultGatewayProvider()`. It is only callable when the mode is `legacy`, and throws `ROUTING_MODE_MISMATCH` otherwise.
  - `getProviderForRouter(routerId: string)` takes a **non-null** id and is only callable when the mode is `multi`. It reads the router row on every call, so a status change takes effect at once. It refuses anything other than `ACTIVE` for provisioning, builds or reuses a cached provider keyed by router id and `updated_at`, and has no fallback branch.
  - `providerForSession(session, operation)` is the only function the Wi-Fi services call. It chooses between the two by mode.
- `backend/src/services/gateway/router-resolution.ts`: in `multi` mode, maps validated captive-portal context to a router. Both the login host and, when present, the hotspot identity must point to the **same** ACTIVE router. Conflicting or unknown values are refused; it never guesses.
- `backend/src/routes/admin-zones.ts`

### 2.4 API changes
| Endpoint | Permission | Notes |
|---|---|---|
| `GET /api/v1/zones` | public | Active towns and zones (id, name, slug only). |
| `GET/POST/PATCH /api/v1/admin/towns`, `/admin/zones`, `/admin/sites` | `zones:read` / `zones:manage` | Deactivate instead of delete. |
| `GET/POST/PATCH /api/v1/admin/routers` | `routers:read` / `routers:manage` | Never returns credentials; `credential_ref` is shown only as "configured" or "missing". |

**This stage adds `zones:read`, `zones:manage`, `routers:read` and `routers:manage`** to `services/auth/permissions.ts`: `*:read` to STAFF and above, `*:manage` to ADMIN and above (C1).
| `GET /api/v1/admin/routers/:id/health` | `routers:read` | Stored health rows. |
| `POST /api/v1/admin/wifi/sessions/:id/bind-router` | `routers:manage` | Binds a `NULL`-router session to one router; once only; audited. Used only to prepare a switch to `multi`. |
| `GET /api/v1/wifi/packages?zone=<slug>` | public | Optional parameter. Without it, the response is identical to today's. |

Existing endpoints keep their paths, requests and responses. In `multi` mode a checkout that cannot be resolved returns 409 `ROUTER_UNRESOLVED`, or 409 `ROUTER_UNAVAILABLE` when the router is not ACTIVE. Both use the existing `sendError` format.

### 2.5 Security
- **Fail closed in `multi` mode:**
  - The default provider is unreachable from that code path, enforced by the `ROUTING_MODE_MISMATCH` guard.
  - An unknown, conflicting, inactive or unregistered router is refused, and the refusal is audited (`wifi.router.refused`).
- **Router credentials stay out of the database [D].** A router row names a credential group. The registry reads `ROUTEROS_CRED_<REF>_USERNAME` and `ROUTEROS_CRED_<REF>_PASSWORD` from the environment, and a missing group fails with `GATEWAY_CONFIG_INVALID`. In `legacy` mode, today's `ROUTEROS_*` variables are used unchanged.
- TLS rules don't change: certificate verification is always on, port 8728 is refused by a check constraint, and there is no `rejectUnauthorized=false`.
- `management_host` must be a private address.
- **The router's identity is checked on every connection in `multi` mode.** After the TLS handshake succeeds (certificate verified against the configured CA), the provider runs the existing read-only `getRouterIdentity` [V] (`routeros/routeros.service.ts`), and compares the result with `routers.router_identity` **before any other command**. A mismatch raises `ROUTER_IDENTITY_MISMATCH` and the connection is closed. The command is not sent, there is no fallback, and the mismatch is audited.
  - This catches a wrong `management_host`, a swapped device, or an address reused by another router signed by the same CA.
  - Captive-portal values (login host, hotspot identity) come from the browser. They only *select* a router; they never prove which router is present.
  - A per-router CA or certificate pin is a later hardening step for the WireGuard design (R9).
- **Phase 1A never changes router configuration.** Router rows are metadata. Network provisioning (WireGuard, interfaces, HotSpot servers) stays a separate concern that needs its own approval.
- The mutation flags (`ROUTEROS_PROVISIONING_ENABLED`, `ROUTEROS_ALLOW_MUTATIONS`) stay **global and off**. No new command enters the allowlist in `routeros.client.ts`.
- **Device verification is router-specific.** A device must be seen on the session's own router. A device seen on another router gives `DEVICE_ON_OTHER_ROUTER` (rejected), never "verified".

### 2.6 Failures and recovery
| Failure | `legacy` | `multi` |
|---|---|---|
| Captive-portal context matches no router | N/A (not resolved) | Checkout refused (409 `ROUTER_UNRESOLVED`). No session, no payment, no STK Push. |
| Login host and identity point to different routers | N/A | Refused, and audited as suspicious. |
| Router `MAINTENANCE` or `RETIRED` at checkout | N/A | Refused (409 `ROUTER_UNAVAILABLE`). |
| Router becomes `MAINTENANCE` after payment, before provisioning | N/A | Provisioning refused, retryable. The session stays `PENDING_AUTHORIZATION` and the existing sweep retries; another router is never tried. |
| Expiry or revocation for a session on a `MAINTENANCE` router | N/A | Still allowed, because removing access must always be possible. On a `RETIRED` (unreachable) router it is recorded as cleanup-pending. Expiry is still enforced on the router itself by `limit-uptime` and `session-timeout` (Stage 2A). |
| Session with `router_id = NULL` | Normal path | Every gateway operation fails with `ROUTER_UNASSIGNED`, and the default provider is never called. Admin status shows the count. |
| Credential group missing | N/A | `GATEWAY_CONFIG_INVALID`, retryable after configuration; never a fallback. |
| Router unreachable | As today (attempt `FAILED`, retryable) | Same, per router; a health row records it. |

### 2.7 Automated tests (`test:zones`, new)
- CRUD with permissions; deactivation instead of delete; new routers start in `MAINTENANCE`.
- **`legacy` mode:** `router_id` stays `NULL` everywhere and `providerForSession` returns the same instance as `getDefaultGatewayProvider()`. The full existing Wi-Fi suites pass unmodified.
- **A device can never be provisioned through the wrong router (`multi` mode, two fake routers A and B, plus a spy on the default provider):**
  - A session bound to A is provisioned, verified, expired, reconnected and revoked on A only. B and the default provider receive **zero** commands.
  - Captive-portal context naming B for a session already bound to A is refused, and the binding trigger rejects any change.
  - A gateway attempt row with a different `router_id` from its session is rejected by the trigger, even through direct SQL.
  - With A set to `MAINTENANCE` between payment and provisioning, provisioning is refused and B and the default provider receive zero commands.
  - Unknown host gives 409 with no session row. Conflicting host and identity are refused.
  - A `NULL`-router session gives `ROUTER_UNASSIGNED`, and the default-provider spy is never called.
  - Calling `getLegacyProvider()` in `multi` mode throws `ROUTING_MODE_MISMATCH`.
  - A device present on B for a session bound to A gives `DEVICE_ON_OTHER_ROUTER`.
  - A router status change is picked up on the next operation (no stale cache).
  - **Identity mismatch:** fake router A answers `/system identity` with B's name. Every operation gives `ROUTER_IDENTITY_MISMATCH`, only the identity read reaches A, and B and the default provider receive nothing.
  - The binding trigger rejects a gateway attempt with `router_id` `NULL` for a bound session, and a non-`NULL` `router_id` for an unbound one.
- Missing credential group gives `GATEWAY_CONFIG_INVALID`, and the simulator is never used.
- Package zone filtering; check constraints (port 8728, public `management_host`).

### 2.8 Migration sequence
1. `zones_schema`: the six tables, the nullable columns, indexes and the two binding triggers (custom SQL).
2. `zones_seed_default` **[D, optional]**: one town (Ruiru), zone ("Lab"), site ("Lab") and router row for the lab CHR, in `MAINTENANCE`. Metadata only; no router contact.

### 2.9 Rollback
Deploy the previous code, which ignores the new tables and the always-`NULL` columns. In `legacy` mode no existing row changes, so no data rollback is needed. If `multi` mode was ever enabled, switch back to `legacy` only after every non-terminal session is on the default router (R9). See section 15.

### 2.10 Dependencies
None. Stage 4 depends on this stage for zone scopes.

---

## 3. Stage 2: Payment intents

### 3.1 Current files and tables affected
- `backend/src/db/schema/payments.ts`: `payments` gains a nullable `payment_intent_id`.
- `services/payments/mpesa/purchase.service.ts` (`initiateWifiPurchase`, `initiateGuestWifiPurchase`): creates the intent and the payment in one transaction.
- `services/payments/mpesa/reconciliation.service.ts`: marks the intent `PAID` in the confirmation transaction, and hands off by purpose.
- Unchanged in Phase 1A: `purchase-status.ts`, `receipt.service.ts` (they keep reading `payments.wifi_session_id`).

### 3.2 Design [P]
- A **payment intent** is *what* is being paid for and *how much*, fixed by the server.
- A **payment** stays the M-Pesa money movement, with its attempts and callbacks.
- One payment per intent in Phase 1A.

```
payment_intents(
  id uuid pk,
  purpose enum(WIFI_SESSION, SERVICE_ORDER),          -- later phases add values
  wifi_session_id  uuid null fk→wifi_sessions  restrict unique,
  service_order_id uuid null fk→service_orders restrict unique,
  customer_id uuid null fk→users set null,
  zone_id uuid null fk→zones restrict,
  amount numeric(10,2) not null check (amount > 0),
  currency varchar(3) not null default 'KES' check (currency = 'KES'),
  status enum(OPEN, PAID, CANCELLED, EXPIRED, REFUNDED, PARTIALLY_REFUNDED) not null default 'OPEN',
  paid_at timestamptz null, created_at, updated_at, expires_at null,
  check (num_nonnulls(wifi_session_id, service_order_id) = 1),
  check ((purpose = 'WIFI_SESSION') = (wifi_session_id IS NOT NULL)),
  check ((status = 'PAID') = (paid_at IS NOT NULL) OR status IN ('REFUNDED','PARTIALLY_REFUNDED'))
)
payments.payment_intent_id uuid null fk→payment_intents restrict, unique
```
- **Exclusive arc:** each purpose has its own typed column with a real foreign key, matching the existing `payments_target_xor_chk` style.
- **The amount** comes from the server-side price, which is the Wi-Fi package snapshot today. When the intent and payment are created together, the code asserts `payment.amount = intent.amount`.
- **Phase 1A writes only `OPEN` and `PAID`.** The other statuses are defined for later phases, and no Phase 1A code writes them.
- **Fulfilment registry:** `services/payments/fulfillment.ts` maps `purpose` to a handler. `WIFI_SESSION` calls the existing `handoffVerifiedPayment` logic unchanged. `SERVICE_ORDER` is registered but disabled.

**Status update during confirmation (core, not in the ledger savepoint):** right after the guarded payment update returns one row, inside the same transaction:
```sql
UPDATE payment_intents SET status='PAID', paid_at=$now, updated_at=$now
WHERE id = $payment_intent_id AND status = 'OPEN' AND amount = $payment_amount
RETURNING id
```
**Rule: a payment is never committed as `SUCCESS` unless its intent (when it has one) becomes `PAID` in the same transaction.** The payment and its intent change together or not at all.

| Result | Meaning | Action |
|---|---|---|
| `payment_intent_id` is `NULL` | Legacy payment (before backfill, or flag off) | Skip. Identical to today. |
| 1 row | Normal | Continue. |
| 0 rows (intent not `OPEN`, or intent amount ≠ payment amount) | **Intent state conflict.** It can't happen in Phase 1A, because nothing writes other statuses and amounts are asserted equal at creation, but it is handled defensively. | Throw `IntentStateConflictError`, outside any savepoint. **The entire core transaction rolls back:** payment stays `PENDING`, attempt stays `PENDING`, the Wi-Fi session is unchanged, callback events stay unprocessed, and no journal is written. |
| Database fault during the update | Transient | The whole transaction rolls back and the reconciler retries on its next lease, exactly like a fault in the existing `wifi_sessions` update today. |

**After an intent state conflict.** `processClaimed` (the function that runs the confirmation transaction for a claimed attempt) catches `IntentStateConflictError` **after** the confirmation transaction has rolled back. Any other error keeps today's path: it propagates to `runReconciliationCycle`, which logs it, and the lease retries. The catch opens a **new, separate transaction**:
1. `SELECT … FROM payment_attempts WHERE id=$1 FOR UPDATE`.
2. **Overwrite guard:** proceed only if the attempt is still `status = 'PENDING'` **and** `needs_review = false`. If it is already flagged (any code) or settled, do nothing and audit `payments.intent.state_conflict.skipped`. An existing review reason is never replaced.
3. Call the existing `flagForReview` with code `INTENT_STATE_CONFLICT`. `flagForReview` itself is unchanged; this is a new, guarded call site. It sets `needs_review` and clears `next_check_at`.
4. Audit `payments.intent.state_conflict` with the intent status and whether the amounts matched. No customer data is recorded.
5. Commit.

Why retries stop, and why a failure doesn't block reconciliation:
- **Once flagged, the attempt is never claimed again:** `claimDueAttempts` requires `needs_review = false` and a non-null `next_check_at` [V]. The reconciler therefore cannot retry a correctly flagged conflict indefinitely.
- **If the flagging transaction fails,** nothing is committed. The attempt stays `PENDING` and unflagged, with the `next_check_at` lease the claim already committed [V]. The next pass, one lease later, repeats the STK Query, reaches the same conflict, and tries flagging again. Retries are spaced by `leaseMs`, so a persistent fault costs one STK Query per lease interval. It is logged at error level each time, and it never blocks other attempts, which are processed independently.

Safaricom has confirmed this money, so it is a provider-confirmed review item. The scanner holds it in suspense (9.3 B) while the payment stays `PENDING`, which is consistent with the intent. Nothing is committed in an inconsistent state.

### 3.3 Migration sequence
1. `payment_intents_schema`: the table, nullable `payments.payment_intent_id` and its unique index. Old code keeps working.
2. Code behind `PAYMENT_INTENTS_WRITE` (default `false`) writes both rows for new purchases, and updates the intent at confirmation. Reads are unchanged.
3. **Backfill script** `npm run payments:backfill-intents` **[D]**. It is not a migration, because migrations run once per batch (rule 0.9) and couldn't cover payments created later.
   - **Run it only after step 2 is enabled**, so no new payment can appear without an intent while it runs or afterwards.
   - It creates exactly one intent per payment that has none, in batches. Each batch is one transaction that locks the payment rows (`FOR UPDATE SKIP LOCKED`), so it runs safely alongside the live reconciler.
   - It is idempotent (`… WHERE payment_intent_id IS NULL`) and can be re-run at any time.

   Complete status mapping from `payments.status`:

   | Payment status | Intent status | `paid_at` |
   |---|---|---|
   | `PENDING` | `OPEN` | `NULL` |
   | `SUCCESS` | `PAID` | copied |
   | `FAILED`, `CANCELLED` | `EXPIRED` | `NULL` |
   | `REVERSED` (none exist today [V]) | `REFUNDED` | copied |

   The script is the only writer of `EXPIRED` and `REFUNDED` in Phase 1A. A `FAILED` or `CANCELLED` payment can never become `SUCCESS` later, because the confirmation update requires `status = 'PENDING'` [V]. An `EXPIRED` intent therefore cannot cause a conflict.

   Verification query, run by the script at the end: 0 payments without an intent, 0 intents without a payment, 0 amount mismatches, and 0 status-mapping mismatches.
4. Later, separately approved: `payments.payment_intent_id SET NOT NULL`.
5. **Deferred to Phase 3:** replacing `payments_target_xor_chk`. `payments.wifi_session_id` is not dropped in Phase 1.

### 3.4 API changes
None to existing endpoints; their responses are byte-for-byte the same. New read-only `GET /api/v1/admin/payment-intents/:id` (`payments:read_all`).

### 3.5 Security
- Amounts come only from the server.
- `client_request_id` idempotency is unchanged: a replayed checkout returns the same payment and therefore the same intent.
- Callback verification, STK Query confirmation and `needs_review` are untouched.

### 3.6 Failures and recovery
| Failure | Behaviour |
|---|---|
| Intent insert fails at checkout | The checkout transaction rolls back and no STK Push is sent. |
| Payment without intent | Legacy path (3.2 table). Backfill closes the gap. |
| Intent update finds a non-`OPEN` intent, or a different amount | **Whole core transaction rolls back** (payment stays `PENDING`). A separate transaction flags review (`INTENT_STATE_CONFLICT`). The scanner holds the money in suspense (3.2, 9.3 B). |
| The flagging transaction after a conflict fails | Attempt still unflagged and `PENDING`; the next reconciler pass reaches the conflict again and retries flagging. Never a `SUCCESS` payment with an unpaid intent. |
| Database fault during the intent update | Whole confirmation rolls back; the reconciler retries (existing behaviour). |
| Backfill interrupted | Each batch is atomic; re-run the script; the verification query reports any gap. |
| Payments created during or after the backfill | Covered by dual-write (step 2 enabled first); a re-run of the script finds nothing to do. |

### 3.7 Automated tests (`test:payment-intents`, new)
- Account and guest purchases create one intent and one payment with equal amounts; a replay creates no second intent.
- Check constraints reject bad rows.
- A legacy payment without an intent reconciles and activates.

Integration tests for payment and intent consistency (real PostgreSQL, fake router):
- **T-PI-1 conflict rolls back everything:**
  - Setup: the intent is set to `CANCELLED` by direct SQL before reconciliation, and the STK Query is mocked as SUCCESS.
  - After `reconcileAttempt`:
    - payment is `PENDING` with `paid_at` `NULL`
    - attempt is not `SUCCESS`
    - `wifi_sessions.status` is still `PENDING_PAYMENT`
    - callback events are unprocessed
    - there are 0 journal rows and no gateway attempts
    - no receipt is issued
  - Then the attempt has `needs_review = true`, `last_error_code = 'INTENT_STATE_CONFLICT'` and `next_check_at` `NULL`, and the audit event exists.
- **T-PI-2 amount mismatch:** the intent amount differs from the payment amount (direct SQL). Same outcome as T-PI-1.
- **T-PI-3 no partial commit under a fault:** a test-only trigger on `payment_intents` raises an error on update. The whole transaction rolls back, and the attempt is **not** flagged (it is a transient fault). Once the trigger is removed, the next pass confirms the payment and the intent together.
- **T-PI-4 flagging failure:** after a conflict, the flagging transaction is made to fail. The payment remains `PENDING` and unflagged, and the next pass flags it. At no point is there a committed `SUCCESS` payment with a non-`PAID` intent; this is checked after every step.
- **T-PI-6 no overwrite:** the attempt already has `needs_review = true` with code `CALLBACK_CONFLICT`. Calling the conflict-flag path leaves `review_reason` and `last_error_code` unchanged and audits `…state_conflict.skipped`.
- **T-PI-7 no endless retry:** after a conflict is flagged, five reconciler cycles in a row neither claim the attempt nor call the STK Query mock.
- Backfill: run while a concurrent dual-write purchase is happening; status mapping for every payment status; second run is a no-op.
- **T-PI-5 invariant query:** after every test in the suite, `SELECT … FROM payments p JOIN payment_intents i ON i.id=p.payment_intent_id WHERE p.status='SUCCESS' AND i.status <> 'PAID'` returns 0 rows.
- After a conflict, the scanner holds the payment in suspense (cross-check with `test:ledger`).
- Backfill run twice gives 0 gaps, 0 duplicates and correct status mapping.
- Concurrent duplicate checkout gives one intent.

### 3.8 Rollback
`PAYMENT_INTENTS_WRITE=false` or previous code. Old code ignores the nullable column, and intents left `OPEN` are harmless. See section 15.

### 3.9 Dependencies
Soft dependency on Stage 1 (`zone_id`). Stage 3 uses intents only to choose a revenue account, which it can also derive from `payments.wifi_session_id` or `service_order_id`, so Stage 3 depends on Stage 2 only softly.

---

## 4. Stage 3: Double-entry ledger (engineering)

The accounting rules are in **section 9**.

### 4.1 Current files affected
- `services/payments/mpesa/reconciliation.service.ts`, in the confirmation transaction only:
  1. `.returning({ id })` on the guarded payment update
  2. the intent update (3.2)
  3. the ledger savepoint block (4.5)

  4. in the caller, after an `IntentStateConflictError` rollback, a separate transaction that calls the unchanged `flagForReview` with `INTENT_STATE_CONFLICT` (3.2)

  `flagForReview` itself and the other branches are **not changed**. Suspense journals are posted by the independent scanner (4.7).
- `src/index.ts`: starts the ledger worker (4.7) when `LEDGER_POSTING_ENABLED=true`.

### 4.2 Proposed tables [P]
```
ledger_accounts(
  id uuid pk, code varchar(64) not null unique, name varchar(120) not null,
  type enum(ASSET, LIABILITY, EQUITY, REVENUE, EXPENSE) not null,
  normal_balance enum(DEBIT, CREDIT) not null,
  owner_type enum(PLATFORM, VENDOR, RIDER, CUSTOMER) not null, owner_id uuid null,
  currency varchar(3) not null default 'KES' check (currency = 'KES'),
  is_active boolean not null default true, created_at,
  check ((owner_type = 'PLATFORM') = (owner_id IS NULL)),
  unique (id, currency),                                         -- target of composite FK
  unique (owner_type, owner_id, code) where owner_id is not null)

journal_entries(
  id uuid pk, journal_number bigint generated always as identity unique,
  event_type enum(PAYMENT_CONFIRMED, PAYMENT_HELD_IN_SUSPENSE, PAYMENT_REVERSED, SUSPENSE_RESOLVED,
                  REFUND_ISSUED, REFUND_PAID, PAYOUT_INITIATED, PAYOUT_CONFIRMED, PAYOUT_FAILED,
                  ADJUSTMENT, HISTORICAL_OPENING) not null,
  source_type varchar(32) not null, source_id uuid not null,
  idempotency_key varchar(160) not null unique,
  reverses_journal_id uuid null fk→journal_entries restrict unique,
  currency varchar(3) not null check (currency = 'KES'),
  description varchar(300) not null,
  effective_at timestamptz not null, posted_at timestamptz not null default now(),
  created_by uuid null fk→users restrict,
  created_xact xid8 not null default pg_current_xact_id(),       -- transaction that created it
  safe_metadata jsonb,
  unique (id, currency))                                         -- target of composite FK
-- exactly one "money-in" journal per payment (confirmed, or held in suspense):
unique index journal_entries_money_in_once on journal_entries(source_type, source_id)
  where event_type in ('PAYMENT_CONFIRMED', 'PAYMENT_HELD_IN_SUSPENSE')

journal_lines(
  id uuid pk, journal_id uuid not null, line_no smallint not null check (line_no >= 1),
  account_id uuid not null, currency varchar(3) not null,
  direction enum(DEBIT, CREDIT) not null,
  amount_minor bigint not null check (amount_minor > 0), memo varchar(200),
  unique (journal_id, line_no),
  foreign key (journal_id, currency) references journal_entries(id, currency) on delete restrict,
  foreign key (account_id, currency) references ledger_accounts(id, currency) on delete restrict)

ledger_posting_issues(                                           -- durable recovery record (4.6)
  payment_id uuid pk fk→payments restrict,
  status enum(OPEN, RESOLVED, DEAD) not null default 'OPEN',
  attempts int not null default 0 check (attempts >= 0),
  first_failed_at timestamptz not null, last_failed_at timestamptz not null,
  next_attempt_at timestamptz not null,
  last_error_class enum(LEDGER_RULE, CONSTRAINT, CONCURRENCY, DUPLICATE_MISMATCH, UNKNOWN) not null,
  last_error_code varchar(64) not null,                          -- SQLSTATE or internal code, never data
  resolved_at timestamptz null, resolved_journal_id uuid null fk→journal_entries,
  check ((status = 'RESOLVED') = (resolved_at IS NOT NULL)))
```
Money is stored as **`bigint` minor units (cents) [D]**. Conversion from `numeric(10,2)` is exact in SQL (`(amount * 100)::bigint`), never done with JavaScript floats.

### 4.3 Database invariants (custom SQL migration)
| # | Invariant | Mechanism | When checked |
|---|---|---|---|
| I1 | A journal has **at least two lines** and **Σ debits = Σ credits** | `CREATE CONSTRAINT TRIGGER journal_entries_valid AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_assert_journal_valid()`. The function counts the journal's lines and compares the debit and credit sums, raising SQLSTATE `LG002` (fewer than 2 lines) or `LG001` (unbalanced). | At `COMMIT`, or earlier when forced by `SET CONSTRAINTS journal_entries_valid IMMEDIATE` (4.4). |
| I2 | Lines can only be added **in the transaction that created the journal** | `BEFORE INSERT ON journal_lines`: the parent's `created_xact` must equal `pg_current_xact_id()`, otherwise `LG004`. `pg_current_xact_id()` returns the top-level transaction id even inside a savepoint **[T]**. | Each line insert. |
| I3 | **Append-only** | `BEFORE UPDATE OR DELETE` row triggers on `journal_entries` and `journal_lines`, and `BEFORE TRUNCATE` statement triggers, all raising `LG003`. | Immediately. |
| I4 | **Currency consistency** (line = journal = account) | The two composite foreign keys on `journal_lines`, plus `currency = 'KES'` checks. | Each line insert. |
| I5 | Lines post only to **active** accounts | `BEFORE INSERT ON journal_lines`, raising `LG005`. | Each line insert. |
| I6 | **Exactly one money-in journal per payment** | Unique partial index `journal_entries_money_in_once`, plus unique `idempotency_key`. | Each insert. A concurrent duplicate waits, then fails with `23505`. |
| I7 | One reversal per journal | Unique `reverses_journal_id`; the reversed journal must already exist (foreign key). | Each insert. |
| I8 | Positive amounts | `amount_minor > 0`. | Each line insert. |
| I9 | **An account's meaning cannot change.** Only `name` and `is_active` may be updated; `code`, `type`, `normal_balance`, `owner_type`, `owner_id` and `currency` are fixed. Accounts are never deleted once they have lines (foreign key `restrict`). | `BEFORE UPDATE ON ledger_accounts`, raising `LG006` when a fixed column changes. | Each update. |

**Trigger function detail.** `ledger_assert_journal_valid()` looks up the journal by `NEW.id`. A header rolled back with its savepoint never reaches the function, because its queued event is discarded **[T]**. The function also treats a missing header as "nothing to check", so the outcome doesn't depend on that behaviour. T-L1 proves the event is discarded.

**Why I1 is a trigger on the journal header, not on lines.** The header trigger event is queued when the header is inserted, and it runs once, at commit or when forced. By then every line of that transaction has been inserted. I2 guarantees no line can be added in a later transaction. A header inserted with no lines therefore fails I1 at commit, so I1 also covers the "zero or one line" case. A line-level deferred trigger would run once per line and adds nothing.

**These invariants hold for every insertion path:** the application posting service, the recovery scanner, a future admin tool and hand-written SQL in `psql`. Application-side checks (4.4) only give earlier, clearer errors; the database is the authority.

### 4.4 How the triggers and transaction boundaries work together
`postJournal(executor, input)` in `services/ledger/posting.service.ts` is the **only** application writer:
0. **Phase 1A event allowlist (C6):** only `PAYMENT_CONFIRMED` and `PAYMENT_HELD_IN_SUSPENSE` are accepted. Anything else throws `LedgerRuleError('EVENT_NOT_ENABLED')` before any SQL runs. So no Phase 1A code path can release suspense, reverse, refund or adjust, even by mistake. Later phases widen the list in reviewed code.
1. **Application pre-checks** (fast, clear errors, no I/O): at least 2 lines, Σ debits = Σ credits, every amount a positive integer, one currency, accounts known and active. Failure throws `LedgerRuleError` (class `LEDGER_RULE`).
2. `INSERT INTO journal_entries …`. This queues the deferred I1 check.
3. One multi-row `INSERT INTO journal_lines …`. I2, I4, I5 and I8 are checked now.
4. `SET CONSTRAINTS journal_entries_valid IMMEDIATE`. PostgreSQL then runs every pending I1 check for this transaction **during this statement**. The documentation says a change from DEFERRED to IMMEDIATE "takes effect retroactively" **[T]**. An I1 failure therefore raises its error here, *inside whatever savepoint the caller opened*, instead of at the outer `COMMIT`.
5. The caller finishes (4.5).

`postJournal` never opens or ends a top-level transaction itself. It always runs inside a caller's transaction or savepoint. When nothing forces the check early (a hand-written path), I1 still runs at `COMMIT` and fails that transaction, which is the correct outcome for any path other than live payment confirmation.

### 4.5 Posting inside the payment confirmation transaction (Blocker 1)
```
BEGIN                                    -- existing reconcileAttempt transaction (READ COMMITTED)
  … existing attempt lock and updates …
  UPDATE payments SET status='SUCCESS' … WHERE id=$p AND status='PENDING' RETURNING id
      -- 0 rows → already confirmed elsewhere → no intent update, no posting (exactly once)
  UPDATE payment_intents … WHERE id=$i AND status='OPEN' AND amount=$amt RETURNING id
      -- core (3.2), NOT in the savepoint; 0 rows → IntentStateConflictError → whole transaction rolls back
  UPDATE wifi_sessions … PENDING_AUTHORIZATION                    -- existing, unchanged
  UPDATE payment_callback_events … processed_at                   -- existing, unchanged
  -- ledger block, only when LEDGER_POSTING_ENABLED and the payment update returned 1 row:
  SAVEPOINT ledger_post
    postJournal(PAYMENT_CONFIRMED …)                              -- steps 1–4 of 4.4
  RELEASE SAVEPOINT ledger_post                                   -- success
  ── on a recoverable error (4.6 table):
  ROLLBACK TO SAVEPOINT ledger_post                               -- discards the header, lines and queued I1 events
  SAVEPOINT ledger_issue
    UPSERT ledger_posting_issues (payment_id, attempts+1, next_attempt_at = now()+1 min, error class/code)
    audit 'ledger.posting.deferred'
  RELEASE SAVEPOINT ledger_issue         -- if THIS fails: ROLLBACK TO SAVEPOINT ledger_issue; log to stderr
  ── always, after either branch:
  SET CONSTRAINTS journal_entries_valid DEFERRED                  -- restores the default deterministically
  … existing audit 'payments.mpesa.payment.verified' …
COMMIT
```
Why this is safe:
- **A ledger error cannot abort the payment confirmation.**
  - Every ledger statement, including the forced I1 check, runs inside `ledger_post`.
  - An error there puts only that subtransaction into the failed state. `ROLLBACK TO SAVEPOINT` returns the outer transaction to a usable state, and discards the rows and the trigger events queued since the savepoint **[T]**.
  - The outer `COMMIT` then has no pending ledger check left to fail.
- **The constraint mode is reset explicitly.** It does not rely on how savepoints treat `SET CONSTRAINTS` state. `SET CONSTRAINTS … DEFERRED` runs in the outer transaction after the block, whichever branch ran.
- **The ledger block runs last among the payment statements**, so every core update has already succeeded before ledger work starts.
- In Drizzle, the block uses a nested `tx.transaction(...)`, which issues `SAVEPOINT`, `RELEASE` and `ROLLBACK TO`. The error is caught **outside** the nested call, then classified. Integration test T-L3 confirms the exact SQL Drizzle emits **[T]**.
- **Fatal errors are re-thrown, never swallowed** (4.6). The whole confirmation then rolls back and the existing reconciler retries it, as today.

### 4.6 Error classes and recovery (Blocker 2)
| Class | Examples (SQLSTATE) | Inside `ledger_post` | Outcome |
|---|---|---|---|
| `LEDGER_RULE` | `LedgerRuleError`, `LG001`, `LG002`, `LG004`, `LG005` | Roll back to savepoint | Payment confirmed; issue recorded; scanner retries. |
| `CONSTRAINT` | `23503` foreign key, `23514` check, `23502` not null | Roll back to savepoint | Same as above. |
| `ALREADY_POSTED` | `23505` on `journal_entries_money_in_once` or `idempotency_key` | Roll back to savepoint, then read the existing journal | If it matches (same source, same amounts), treat it as **success**: no issue row. If not, record the issue with class `DUPLICATE_MISMATCH` and alert. |
| `CONCURRENCY` | `40P01` deadlock, `40001` serialisation, `55P03` lock not available, `57014` statement timeout | Roll back to savepoint | Payment confirmed; issue recorded; scanner retries. |
| **`FATAL`** | `08***` connection, `53***` insufficient resources, `57P01`–`57P03` shutdown, `58***` system, `XX***` internal, any error raised **outside** the savepoint, or a failed `ROLLBACK TO` | **Re-thrown** | The outer transaction is lost and the payment is **not** confirmed in this pass. The existing reconciler lease (`next_check_at`) retries the whole confirmation, including a fresh STK Query, exactly as today. |
| `UNKNOWN` | any other SQLSTATE raised inside the savepoint | Roll back to savepoint | Treated as recoverable, recorded with class `UNKNOWN` and alerted. |

Classification lives in `services/ledger/errors.ts` and is unit-tested on SQLSTATE codes. Dropping the connection mid-transaction is integration-tested (T-L10).

### 4.7 Durable recovery: issue record, scanner, dead letter, alerts
Recovery works in layers, each independent of the one before it:

| Layer | Mechanism | Covers |
|---|---|---|
| L1 | Live posting in the confirmation transaction (4.5). | The normal case. |
| L2 | **Issue record** written in the same outer transaction (savepoint `ledger_issue`), so it commits atomically with the payment confirmation. | A recoverable posting failure, with error details and backoff. |
| L3 | **Independent scanner**, which finds unposted payments by querying the data itself. It does **not** need the L2 row or the job queue. | L2 also failed; L1 was skipped (flag just turned on); a process crashed after commit; any bug that confirmed a payment without posting. |
| L4 | **Daily consistency check** (9.7). | Anything else, including duplicate or mismatched journals. |
| L5 | **Dead letter and alerts.** | Repeated failures needing a human. |

**What happens if recording the issue (L2) also fails:** that savepoint is rolled back. The payment confirmation still commits, and an error line `[ledger] issue_record_failed payment=<id> code=<SQLSTATE>` goes to the logs. Nothing is lost, because L3 finds the payment from the data within one scan interval.

**Scanner** (`services/ledger/ledger.worker.ts`): its own timer, started in `src/index.ts` when `LEDGER_POSTING_ENABLED=true`. Interval `LEDGER_SCAN_INTERVAL_MS`, default 60 000. It guards against overlap within one process, like the lifecycle worker, and does **not** depend on the Stage 5 job runner.
```sql
-- A. confirmed payments with no money-in journal
SELECT p.id FROM payments p
WHERE p.status IN ('SUCCESS','REVERSED') AND p.paid_at >= :cutover
  AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.source_type='payment' AND j.source_id=p.id
                  AND j.event_type IN ('PAYMENT_CONFIRMED','PAYMENT_HELD_IN_SUSPENSE'))
  AND NOT EXISTS (SELECT 1 FROM ledger_posting_issues i WHERE i.payment_id=p.id
                  AND (i.status='DEAD' OR i.next_attempt_at > now()))
ORDER BY p.paid_at LIMIT 100;
-- B. provider-confirmed money under review (9.3 B) with no money-in journal
SELECT DISTINCT a.payment_id FROM payment_attempts a JOIN payments p ON p.id=a.payment_id
WHERE a.needs_review AND a.last_error_code IN (:PROVIDER_CONFIRMED_REVIEW_CODES)  -- CALLBACK_CONFLICT, INTENT_STATE_CONFLICT
  AND p.status='PENDING'
  AND a.last_checked_at >= :cutover
  AND NOT EXISTS (… same money-in and issue filters …) LIMIT 100;
```
For each payment, in its **own** transaction:
1. `SELECT … FROM payments WHERE id=$1 FOR UPDATE SKIP LOCKED`. Skip it if another instance holds the lock.
2. Check again that no money-in journal exists.
3. Call `postJournal` with the rule for A (`PAYMENT_CONFIRMED`) or B (`PAYMENT_HELD_IN_SUSPENSE`).
4. Mark the issue row `RESOLVED`, if one exists, then commit.

On failure, that transaction rolls back, and a **separate** short transaction updates the issue row:
- `attempts + 1`
- `next_attempt_at = now() + least(2^attempts minutes, 6 hours)`
- error class and code
- after `LEDGER_MAX_ATTEMPTS` (default 10), `status = DEAD`

**Idempotency:** a retry can never post twice, because of the money-in index and the idempotency key. `23505` means "already posted" (see `ALREADY_POSTED` in 4.6).

**Dead letter:** a `DEAD` issue is never retried automatically. It appears in the admin view with its error code. `POST /admin/ledger/issues/:paymentId/retry` (`ledger:adjust`, audited) sets it back to `OPEN` once the cause is fixed. The attempt history is kept.

**Alerts:**
- Error-level log lines for every deferred posting, issue-record failure, `DEAD` transition and consistency failure.
- Audit events `ledger.posting.deferred`, `ledger.posting.recovered`, `ledger.posting.dead` and `ledger.consistency.failed`.
- `GET /api/v1/admin/ledger/health` (`ledger:read`) returns:
  - `status`: `ok`, `degraded` (an unposted payment older than 15 minutes, or no scan in 5 minutes) or `failing` (a `DEAD` issue, or a failed consistency check)
  - `unpostedCount`, `oldestUnpostedAgeSeconds`, `deadCount`
  - `lastScanAt`, `lastConsistencyAt`
  - `suspenseOpenCount`, `oldestSuspenseAgeSeconds` (9.10)

  Open suspense is an expected business state awaiting review, not a fault, so it does not change `status`.

**Public health indicator (recommended, R17).** The existing public `GET /api/v1/health` gains one field, `ledger: "ok" | "degraded"`:
- `"degraded"` when the admin status above is `degraded` **or** `failing`. The public value deliberately doesn't tell the two apart.
- The field is **omitted** when `LEDGER_POSTING_ENABLED=false`.
- **Never exposed:** amounts, balances, counts, payment references, phone numbers, customer data, account codes, error codes, SQLSTATEs or timestamps of internal events.
- **No per-request database query.** The value comes from a status kept in memory by the scanner after each pass. It reads `degraded` if no pass has finished in the last 5 minutes, so a stalled scanner is visible too. An unauthenticated caller therefore cannot make the endpoint run ledger queries.
- **Startup and restarts (C9):** the in-memory status starts as "no pass yet", which reads `degraded` until the first full pass of this process succeeds. A restart therefore can never carry over a stale `ok`. Each pass recomputes the counts with bounded, indexed queries, and a pass that throws leaves the status `degraded`.
- **Per instance:** each API process runs its own scanner and reports its own view. That is accurate for the single-instance deployment. With several instances, a monitor sees whichever instance answers, and every instance must report `ok` for the ledger to be healthy (the same single-instance boundary as 7.3).
- **HTTP status stays 200** with `status: "ok"`. Only the `ledger` field changes, so existing liveness checks are unaffected. The monitor should alert on the `ledger` value, and only after 2 consecutive `degraded` results, so the brief `degraded` right after a deploy doesn't page anyone.
- **Known limitation:** the indicator reflects the scanner's view at its last pass, up to one scan interval (60 s) old. It is a signal to look, not a statement about individual payments. The admin endpoint and the consistency check remain the source of truth.
- Purpose: a free external uptime monitor can check the endpoint for `"ledger":"ok"` and alert someone, because DSH has no paging system. Setting up the monitor is an operational step for you, not part of the code.

### 4.8 API changes
**This stage adds `ledger:read`** (ADMIN, SUPER_ADMIN) **and `ledger:adjust`** (SUPER_ADMIN) to `services/auth/permissions.ts` (C1). `payouts:*` is not added until Phase 5.

Read-only, except the dead-letter retry:
- `GET /api/v1/admin/ledger/accounts` (balances from lines)
- `GET /api/v1/admin/ledger/journals?source_type=&source_id=`
- `GET /api/v1/admin/ledger/health`
- `GET /api/v1/admin/ledger/consistency`
- `GET /api/v1/admin/ledger/issues?status=`
- `GET /api/v1/admin/ledger/suspense` and `GET /api/v1/admin/ledger/review-items` (`ledger:read`, 9.10)
- `POST /api/v1/admin/ledger/issues/:paymentId/retry` (`ledger:adjust`)
- Existing public `GET /api/v1/health`: adds the `ledger` field only (4.7)

There is no manual journal posting in Phase 1A.

### 4.9 Automated tests (`test:ledger`, new; real PostgreSQL 18 on `dsh_gateway_test`)
Database and transaction integration tests:
- **T-L1 savepoint isolation:** an unbalanced journal inside `ledger_post` makes `SET CONSTRAINTS … IMMEDIATE` raise `LG001`. After `ROLLBACK TO SAVEPOINT`, the outer transaction commits the payment as `SUCCESS`, with no journal rows and an issue row present.
- **T-L2 too few lines:** a header with one line, and a header with zero lines, both raise `LG002` the same way and leave the outer commit unaffected.
- **T-L3 happy path, and the SQL Drizzle emits:** a valid journal commits with the payment. Statement logging asserts the order `SAVEPOINT`, inserts, `SET CONSTRAINTS … IMMEDIATE`, `RELEASE`, `SET CONSTRAINTS … DEFERRED`.
- **T-L4 mode restored:** after either branch, inserting a deliberately unbalanced journal **outside** a savepoint in the same transaction is not rejected until `COMMIT`, which proves the mode is back to DEFERRED.
- **T-L5 bypass path:** raw SQL inserting an unbalanced journal (no application code) fails at `COMMIT`.
- **T-L6 later lines:** adding a line to a committed journal in a new transaction raises `LG004`.
- **T-L7 currency:** a line whose currency differs from its journal or account fails with `23503`.
- **T-L8 inactive account** raises `LG005`.
- **T-L9 append-only:** `UPDATE`, `DELETE` and `TRUNCATE` on journals and lines raise `LG003`.
- **T-L10 fatal error:** another connection calls `pg_terminate_backend` on the confirming backend inside `ledger_post`. The payment stays `PENDING`, the reconciler's next pass confirms it, and exactly one journal exists.
- **T-L11 concurrent duplicate:** two transactions post the same payment at once. One commits the journal. The other gets `23505` inside its savepoint, is classified `ALREADY_POSTED`, and its outer transaction commits with no issue row.
- **T-L12 `pg_current_xact_id()` in a savepoint** equals the top-level value, so I2 accepts lines inserted inside a savepoint by the same transaction.
- **T-L13 account immutability:** changing `code`, `type`, `normal_balance`, `owner_*` or `currency` raises `LG006`; changing `name` or `is_active` succeeds; deleting an account with lines fails.
- **T-L14 event allowlist:** `postJournal` with `SUSPENSE_RESOLVED`, `PAYMENT_REVERSED`, `REFUND_*`, `PAYOUT_*` or `ADJUSTMENT` throws `EVENT_NOT_ENABLED`, and no SQL runs (statement counter at 0).
- **T-L15 cutover protection:** `PATCH /api/v1/settings/ledger.cutover_at` returns 403 even for SUPER_ADMIN; a direct SQL `UPDATE` or `DELETE` of that row raises an error; a second "first enable" does not change the stored value.

How the tests exercise real PostgreSQL behaviour:
- Every T-L test runs against the real PostgreSQL 18 test database (`dsh_gateway_test`) through `scripts/test-env.sh`, never against a mock driver.
- Each **[T]** item is covered directly:
  - retroactive `SET CONSTRAINTS`: T-L1, T-L2, T-L4
  - discarded events on `ROLLBACK TO`: T-L1
  - `pg_current_xact_id()` in a savepoint: T-L12
  - the SQL Drizzle emits: T-L3, read from server-side statement logging or the `pg` client's query log
- T-L10 uses a test-only hook that pauses inside the savepoint (it waits on an advisory lock), so the terminating connection hits at a deterministic point.
- None of these tests has been run yet.

Recovery tests:
- An injected `LedgerRuleError` gives payment `SUCCESS`, session activated, no journal and an issue row. The next scan then posts exactly one journal and marks the issue `RESOLVED`.
- **The issue insert also fails** (fault injected into the issue upsert): the payment is still `SUCCESS` and the error is logged. The scanner finds it with **no issue row** and posts exactly one journal.
- Persistent failure: attempts grow with backoff, reach `DEAD` at the limit, and the health status is `failing`. Admin retry sets it back to `OPEN`; after the fix, it posts and resolves.
- Two scanners in parallel give one journal per payment (`SKIP LOCKED` plus the unique index).
- A `CALLBACK_CONFLICT` payment, and an `INTENT_STATE_CONFLICT` payment, each get a `PAYMENT_HELD_IN_SUSPENSE` journal (Dr 1100 / Cr 2900). A later attempt to post `PAYMENT_CONFIRMED` for the same payment is rejected by I6.
- **Suspense visibility (9.10):**
  - an open suspense item appears in `GET /admin/ledger/suspense` with its payment reference, amount, reason code and age
  - the listed total equals the balance of account `2900`
  - a non-provider-confirmed review item appears only in `/review-items`, never in suspense
  - customers, staff and anonymous callers get 403 or 401
- **Public health:**
  - the response has only `ledger: "ok"` or `"degraded"`; a test asserts the field's value is one of those two strings and that the body contains no amount, count, reference or error code
  - `failing` maps to `"degraded"`
  - a stalled scanner (no pass in 5 minutes) gives `"degraded"`
  - with the flag off, the field is absent
  - the endpoint runs no ledger query (query counter)
- Rule unit tests: every event type balances, and commission rounding never loses a cent.
- **No change to Wi-Fi:** the full existing suite passes with `LEDGER_POSTING_ENABLED` both on and off.

### 4.10 Security
- Separate permissions: `ledger:read` (ADMIN, SUPER_ADMIN), `ledger:adjust` (SUPER_ADMIN only), and `payouts:approve` and `payouts:execute` (Phase 5, held by different people).
- The append-only triggers apply to every database role. A separate migration owner role and application role **[D]** would also stop the application from dropping the triggers.
- `safe_metadata` and `ledger_posting_issues` never hold full phone numbers, tokens or secrets.

### 4.11 Rollback
`LEDGER_POSTING_ENABLED=false` stops both live posting and the scanner. Existing journals remain as history; journals are never deleted as a rollback step. See section 15.

### 4.12 Dependencies
Section 9 must be approved first. Soft dependency on Stage 2. **No dependency on Stage 5:** recovery uses its own scanner. The daily consistency check runs on the scanner timer, and Stage 5 is only an optional home for it later.

---

## 5. Stage 4: RBAC with VENDOR and RIDER, scoped by vendor and zone

### 5.1 Current files and tables affected
- `backend/src/db/schema/enums.ts`: `user_role` gains `VENDOR` and `RIDER`.
- `services/auth/permissions.ts`: new permissions and role sets.
- `middleware/authorize.ts`: a new scoped check modelled on `requireAssignedOrderAccess`.
- `services/auth/user-management.service.ts`: role-change rules.
- Untouched: `session.service.ts`, the super-admin guard, CSRF.

### 5.2 Design [P]
Two layers, both required:
1. **Role → permissions**, as today. `VENDOR` and `RIDER` inherit `CUSTOMER`.
2. **Scope**: membership tables limit which vendor's or zone's resources a permission applies to.

```
vendors(id uuid pk, display_name, legal_name null, status enum(PENDING, ACTIVE, SUSPENDED, CLOSED), created_at, updated_at)
vendor_memberships(vendor_id fk, user_id fk, member_role enum(OWNER, STAFF), status enum(ACTIVE, REVOKED),
                   created_at, revoked_at, pk(vendor_id, user_id))
vendor_zones(vendor_id fk, zone_id fk, pk(vendor_id, zone_id))
rider_profiles(user_id pk fk→users, status enum(PENDING, ACTIVE, SUSPENDED), home_zone_id fk→zones null, created_at, updated_at)
staff_zone_assignments(user_id fk, zone_id fk, created_by fk, created_at, pk(user_id, zone_id))
```

**Which stage adds which permission (C1).** Admin permissions are added by the stage that first needs them:
- `jobs:*` in Stage 5
- `zones:*` and `routers:*` in Stage 1
- `ledger:*` in Stage 3

**Stage 4 adds only** the `VENDOR` and `RIDER` roles, the scope tables, and the `vendors:*` and `riders:*` permissions. The table below is the complete Phase 1A picture.

Adding permissions keeps the existing `test-auth-rbac.ts` check valid [V]: it asserts that SUPER_ADMIN holds exactly `ALL_PERMISSIONS`, which stays true when new permissions are added.

**Permission names, following the existing convention** (`<plural resource>:<action>`, with `_own` meaning "my own" and `_assigned` meaning "assigned to me"):

| Permission | Granted to | Meaning |
|---|---|---|
| `zones:read`, `routers:read` | STAFF and above | View zones and routers. |
| `zones:manage`, `routers:manage` | ADMIN and above | Create and change zones and routers. |
| `vendors:read`, `vendors:manage` | ADMIN and above | Any vendor. |
| `vendors:read_own` | VENDOR | Vendors where the user has an active membership. |
| `vendors:manage_own_members` | VENDOR | Only with membership role `OWNER` (checked by scope). |
| `riders:read`, `riders:manage` | ADMIN and above | Any rider profile. |
| `riders:read_own` | RIDER | Own profile. |
| `riders:update_own_availability` | RIDER | Own availability (used in Phase 4). |
| `ledger:read` | ADMIN and above | View ledger. |
| `ledger:adjust` | SUPER_ADMIN | Retry dead issues now; manual journals later. |
| `payouts:approve`, `payouts:execute` | none in Phase 1A | Phase 5; separate holders. |
| `jobs:read`, `jobs:manage` | ADMIN and above | Job queue view and actions. |

`ledger` and `audit` stay singular, like the existing `audit:read` and `settings:*`, because they name one shared resource.

| Role | Global or scoped |
|---|---|
| CUSTOMER | Own data only (unchanged). |
| VENDOR | `vendors:*_own` only for vendors with an **active** membership and status `ACTIVE`. |
| RIDER | Own profile only. |
| STAFF | Unchanged by default. With `staff_zone_assignments` rows, operational reads are filtered to those zones [D]. |
| ADMIN | **Global, unchanged** [D]. |
| SUPER_ADMIN | Global, unchanged. |

Middleware: `requireScopedPermission(permission, loadScope)`. Service-layer queries also filter by scope, so a forgotten middleware cannot leak data.

### 5.3 Migration sequence
1. `roles_enum`: `ALTER TYPE user_role ADD VALUE 'VENDOR'; … 'RIDER';`. PostgreSQL 12+ allows this inside a transaction, but the new values **cannot be used until that transaction commits**. Because Drizzle applies all pending migrations in one transaction (rule 0.9), a separate file is not enough. **No migration or seed in the same batch may reference `VENDOR` or `RIDER`** (no default, check or insert using them). `access_scopes` doesn't. Assigning the roles happens only later, through the API. **It is irreversible [D].**
2. `access_scopes`: the five tables.

### 5.4 API changes
- `PATCH /api/v1/admin/users/:id/role` (existing) accepts `VENDOR` and `RIDER`, under the existing rules.
- New:
  - `POST /api/v1/admin/vendors`, `PATCH /admin/vendors/:id` (`vendors:manage`)
  - `POST/DELETE /admin/vendors/:id/members` (`vendors:manage`)
  - `POST/DELETE /api/v1/vendor/me/members` (`vendors:manage_own_members`, owner scope)
  - `GET /api/v1/vendor/me` (`vendors:read_own`)
  - `GET /api/v1/rider/me` (`riders:read_own`)
  - `POST/DELETE /admin/users/:id/zones` (`users:manage`)
- `GET /api/v1/auth/me` (existing) adds `memberships`; existing fields are unchanged.

### 5.5 Security
- Deny by default: 403 when the permission is missing, 404 when the resource is outside the user's scope.
- Scope is read from the database on each request, never cached in the session.
- Role and membership changes are audited.
- Frontend route guards only affect what is displayed.

### 5.6 Failures and recovery
| Failure | Behaviour |
|---|---|
| Vendor suspended mid-session | Next request is denied. |
| Last vendor owner removed | Refused. |
| Role without membership | No vendor access. |

### 5.7 Automated tests (`test:rbac-scopes`, new)
- Every role checked against every permission, with exact sets; an unclassified new permission fails the test.
- Vendor A staff cannot see vendor B (404), including in lists.
- A revoked membership or suspended vendor is denied immediately.
- Vendor owner versus vendor staff for member management.
- A vendor can still buy Wi-Fi.
- Zone-assigned staff see only their zones; staff without assignments behave as today.
- Existing `test:auth` passes unmodified (17/17).

### 5.8 Rollback
Code rollback is possible after making sure no user holds `VENDOR` or `RIDER` (a guard test covers this). **The enum values remain.** See section 15.

### 5.9 Dependencies
Stage 1.

---

## 6. Stage 5: PostgreSQL job queue

> **Revision 6.** This section was rewritten after the Stage 5 implementation scope review. Decisions J-D1 to J-D9 and requirements A to E are approved (revision 6 table). The revision 4 text is superseded where it differs. The main differences:
> - Lease fields are all cleared outside `RUNNING`; diagnostics move to `last_lease_owner`.
> - The queue has its own control pool.
> - Errors are stored as codes plus safe messages only.
> - A graceful release gives the attempt back.
> - Phase 1A ships only `jobs.purge`.

### 6.0 Findings that shape the design [V]
| Existing work | How it runs today | Decision |
|---|---|---|
| M-Pesa reconciliation and activation sweep (`services/payments/mpesa/worker.ts`) | Every 15 s. Claims `payment_attempts` with `FOR UPDATE SKIP LOCKED` and leases them by moving `next_check_at`. Confirms under a row lock with `WHERE status='PENDING'`. All state is in the payment tables. | **Stays as it is.** It already survives restarts and is safe across instances. A queue would add a second scheduler for the same rows. |
| Wi-Fi lifecycle (`services/gateway/lifecycle.worker.ts`) | Every 30 s plus a startup recovery pass. Expiry is `expires_at <= now()` on the wall clock. Router cleanup and reconnect retry from `wifi_gateway_attempts`, under row locks. | **Stays as it is.** Expiry must never be a scheduled job: a delayed or dead job would extend a session for free. |
| Rate-limit cleanup (Stage 6, 7.9) | A 10-minute timer per instance with idempotent batched deletes. | **Stays on its Stage 6 timer** (verified). Moving it to the queue is optional, later. |
| Emails and receipt SMS | Sent inline (in the request, or after verification). | Future outbox candidates, **not Phase 1A**. |
| `router.health_snapshot` (revision 4 list) | Needs the Stage 1 router registry, and Stage 1 comes after Stage 5. | **Removed from Phase 1A** (J-D2). |

### 6.1 Current files affected
`src/index.ts` (start and stop), `src/app.ts` (mounts the admin routes), `src/config/env.ts` (settings), `services/auth/permissions.ts` (`jobs:read`, `jobs:manage`). **Not changed:** the payment worker, the lifecycle worker, reconciliation, provisioning, and every Stage 6 file.

### 6.2 Approved decisions (revision 6)
| # | Decision |
|---|---|
| J-D1 | Built in-house, no new dependency. |
| J-D2 | **Phase 1A ships exactly one handler: `jobs.purge`.** |
| J-D3 | Retention: `SUCCEEDED` and `CANCELLED` 30 days, `DEAD` 90 days, counted from `completed_at`. |
| J-D4 | Concurrency default 2, hard maximum 4. Lease 60 s, heartbeat 20 s, `max_attempts` 8, backoff `min(2^attempts × 5 s, 1 h)` ± 20 % jitter. Polling 1 s while jobs are found, doubling to 15 s when idle. |
| J-D5 | **A graceful-shutdown release does not consume an attempt** (6.5). |
| J-D6 | Errors are stored as a code plus a handler-provided safe message. Anything else becomes `UNHANDLED`, with no message. |
| J-D7 | A dedicated queue control pool of at most **2** connections. Handlers use the application pool, limited separately by the concurrency setting. |
| J-D8 | Admin-only list and summary endpoints; no public health field. |
| J-D9 | Retrying a `DEAD` job needs `jobs:manage` and a mandatory reason, and is audited. |

### 6.3 Execution guarantee (requirement C)
**Execution is at-least-once, not exactly-once.**
- The lease token guarantees that only the current claimant can record a result.
- A job can still *run* more than once, for example:
  - a process frozen longer than its lease
  - a completion write lost in a database failure
  - an admin retry
- Therefore:
  - **Every handler must be idempotent.** Running it twice must leave the same state as running it once.
  - **The queue only says when to look.** Any future job touching money or access must be keyed to its business row and recheck that row under `FOR UPDATE`, as the existing workers do. Money is posted only through `postJournal` with an idempotency key (4.4).
  - **Phase 1A never schedules** payment confirmation, ledger posting, provisioning, revocation or session expiry through the queue. This is enforced by the registry allowlist and a test that fails if any handler imports the payment, ledger, provisioning, gateway or RouterOS modules (6.10).
  - **`jobs.purge` is idempotent by construction:** it deletes rows matching a fixed age rule, so repeating it removes nothing extra (6.8).

### 6.4 Schema [P] (migration `0008_jobs_queue`, purely additive)
```sql
CREATE TYPE job_status AS ENUM ('QUEUED','RUNNING','SUCCEEDED','FAILED_RETRYABLE','DEAD','CANCELLED');
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue varchar(64) NOT NULL CHECK (queue ~ '^[a-z0-9_.]{1,64}$'),
  kind  varchar(64) NOT NULL CHECK (kind  ~ '^[a-z0-9_.]{1,64}$'),
  payload_version smallint NOT NULL DEFAULT 1 CHECK (payload_version >= 1),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 8192),
  status job_status NOT NULL DEFAULT 'QUEUED',
  priority smallint NOT NULL DEFAULT 100 CHECK (priority BETWEEN 0 AND 1000),
  run_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 25),
  release_count integer NOT NULL DEFAULT 0 CHECK (release_count >= 0),
  lease_token uuid,
  lease_owner varchar(80),
  lease_expires_at timestamptz,
  last_lease_owner varchar(80),
  dedupe_key varchar(200),
  last_error_code varchar(64) CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  last_error_message varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  CONSTRAINT jobs_attempts_bounds CHECK (attempts >= 0 AND attempts <= max_attempts),
  CONSTRAINT jobs_running_has_lease CHECK (status <> 'RUNNING'
    OR (lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CONSTRAINT jobs_idle_has_no_lease CHECK (status = 'RUNNING'
    OR (lease_token IS NULL AND lease_owner IS NULL AND lease_expires_at IS NULL)),
  CONSTRAINT jobs_terminal_has_completed_at CHECK (
    (status IN ('SUCCEEDED','DEAD','CANCELLED')) = (completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX jobs_dedupe_unique ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX jobs_due_idx   ON jobs (queue, priority, run_at) WHERE status IN ('QUEUED','FAILED_RETRYABLE');
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE status = 'RUNNING';
CREATE INDEX jobs_purge_idx ON jobs (completed_at) WHERE status IN ('SUCCEEDED','DEAD','CANCELLED');
```
Notes:
- **Lease integrity (requirement B) is enforced by the database itself:**
  - `RUNNING` needs all three lease fields.
  - Every other status has all three cleared, which replaces revision 4's "keep `lease_owner`".
  - The owner of the most recent lease is kept in `last_lease_owner`, for diagnostics only.
- **`release_count`** counts graceful releases. It is for visibility only and never limits execution (6.5).
- **Creating `job_status` and using it in the same migration is allowed.** The same-transaction restriction applies only to `ALTER TYPE … ADD VALUE` (rule 0.9).
- **A dedupe key blocks a second enqueue only while its row exists**, which means until purge (J-D3).

### 6.5 Attempt accounting (requirement A)
`attempts` counts **claims that consume an attempt**. Every change is a single SQL statement, and every change made by a worker is fenced by that execution's `lease_token`. A token is a fresh `gen_random_uuid()` per claim, so one execution can never change a row that belongs to another.

| Event | `attempts` | Resulting state | Fence |
|---|---|---|---|
| **Claim** | **+1**, in the claim `UPDATE` | `RUNNING`; new token, owner, `lease_expires_at = now() + lease`, `started_at = now()` | Only rows with `status IN ('QUEUED','FAILED_RETRYABLE')`, `run_at <= now()` and `attempts < max_attempts`, under `FOR UPDATE SKIP LOCKED` |
| Handler running, heartbeat | unchanged | `lease_expires_at` renewed | `WHERE id=$id AND status='RUNNING' AND lease_token=$token` |
| **Success** | unchanged | `SUCCEEDED`, `completed_at = now()`, lease cleared, `last_lease_owner` set | same fence |
| **Retryable failure** | unchanged | `FAILED_RETRYABLE` with `run_at = now() + backoff` if `attempts < max_attempts`, otherwise `DEAD` with `completed_at` | same fence |
| **Permanent failure** (including invalid payload at claim) | unchanged | `DEAD`, `completed_at = now()` | same fence |
| **Graceful release** (shutdown) | **−1**: gives back the attempt this execution's claim took | `QUEUED`, `run_at = now()`, lease cleared, `release_count + 1`, `last_error_code = 'RELEASED_ON_SHUTDOWN'` | same fence; `attempts >= 1` holds because this execution's claim added 1 |
| **Process crash** | unchanged (the attempt is consumed) | stays `RUNNING` until the lease expires | none needed |
| **Lease expiry** (sweep) | unchanged (consumed) | `DEAD` if `attempts >= max_attempts`, otherwise `FAILED_RETRYABLE` with `run_at = now() + backoff`; `last_error_code = 'LEASE_EXPIRED'` | `WHERE status='RUNNING' AND lease_expires_at < now()` |
| Admin retry of `DEAD` (J-D9) | **reset to 0** | `QUEUED`, `run_at = now()`, `completed_at = NULL` | `WHERE id=$id AND status='DEAD'` |
| Admin cancel | unchanged | `CANCELLED`, `completed_at = now()` | `WHERE id=$id AND status IN ('QUEUED','FAILED_RETRYABLE')` |

Why a release can't decrement another execution's attempt:
- The `−1` is in the same statement as `lease_token = $token AND status = 'RUNNING'`. Only the execution whose claim added that attempt holds the token.
- **If the lease already expired**, the sweep has cleared the token, so the release matches 0 rows. Nothing is given back, and the attempt counts as consumed.
- **If another worker has re-claimed the job**, the token is different, so again 0 rows.
- **If the handler finished first**, its completion already moved the row out of `RUNNING`, so again 0 rows.

**Release order during shutdown** (6.9):
1. Abort the handler and wait up to 2 s for it to settle.
2. If it recorded a result, stop. Otherwise send the fenced release.

**A process frozen past its lease is still the residual risk.** It is the reason for requirement C.

### 6.6 Claim, heartbeat, completion, sweep [P]
**Claim.** A `MATERIALIZED` CTE runs the locked selection exactly once, so `LIMIT` holds. Each runner claims only the **kind and version pairs it knows**: a job enqueued by a newer deployment waits instead of being failed by an older instance.
```sql
WITH picked AS MATERIALIZED (
  SELECT id FROM jobs
   WHERE queue = $queue AND status IN ('QUEUED','FAILED_RETRYABLE') AND run_at <= now()
     AND attempts < max_attempts
     AND (kind || ':' || payload_version) = ANY($known_kind_versions)
   ORDER BY priority, run_at
   FOR UPDATE SKIP LOCKED
   LIMIT $n)
UPDATE jobs j SET status='RUNNING', lease_token=gen_random_uuid(), lease_owner=$owner,
       last_lease_owner=$owner, lease_expires_at=now()+$lease, started_at=now(),
       attempts=j.attempts+1, updated_at=now()
  FROM picked WHERE j.id = picked.id
RETURNING j.*
```
`$n` is the number of free handler slots, never more than the concurrency setting.

**Heartbeat** runs every 20 s (lease ÷ 3):
```sql
UPDATE jobs SET lease_expires_at = now() + $lease, updated_at = now()
 WHERE id = $id AND status = 'RUNNING' AND lease_token = $token
```
The runner **aborts the handler** through its `AbortSignal` and discards its result when either:
- a renewal affects 0 rows (the lease was lost), or
- **no renewal has succeeded for 45 s** (lease − 15 s), for example while the database is unreachable. The handler then stops before any other worker could claim the job.

Each kind also has a hard timeout shorter than the lease (`jobs.purge`: 30 s).

**Completion, failure and release** all end with `WHERE id=$id AND status='RUNNING' AND lease_token=$token`. A stale worker therefore affects 0 rows and can't overwrite a newer result. When that happens it is logged as `jobs.stale_result_discarded` (job id and kind only).

**Expired-lease sweep** runs every 30 s on each runner, as one statement:
```sql
UPDATE jobs SET
  status       = CASE WHEN attempts >= max_attempts THEN 'DEAD'::job_status ELSE 'FAILED_RETRYABLE'::job_status END,
  completed_at = CASE WHEN attempts >= max_attempts THEN now() END,
  run_at       = CASE WHEN attempts >= max_attempts THEN run_at ELSE now() + $backoff END,
  lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
  last_error_code = 'LEASE_EXPIRED', last_error_message = NULL, updated_at = now()
 WHERE status = 'RUNNING' AND lease_expires_at < now()
RETURNING id, kind, status
```
Every move to `DEAD`, from completion, failure or the sweep, is audited (`jobs.dead`: job id, kind, error code) and logged at error level.

**Recurring jobs.** A scheduler tick every 60 s enqueues due recurring jobs with database-time keys. `jobs.purge` is daily, keyed `jobs.purge:` + `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')`, using `INSERT … ON CONFLICT (dedupe_key) DO NOTHING`. Several instances therefore enqueue it once a day.

**Polling** is 1 s while claims return jobs, doubling up to 15 s while idle.

### 6.7 Payloads, errors and admin security (requirement D, J-D6)
- **Registry** (allowlist): each kind declares its queue, current version, supported versions (each with a zod schema), timeout, retry class and `max_attempts`.
- **At enqueue**, the job is rejected if:
  - its kind is unknown or its version unsupported
  - its payload fails the schema or exceeds 8 KB
  - any key at any depth looks secret (`password`, `passwd`, `secret`, `token`, `api_key`/`apikey`, `private_key`, `authorization`, `cookie`, `passkey`, or exactly `key`)

  Payloads carry ids, never personal data.
- **At claim**, the payload is validated again. If it fails, the job goes to permanent `DEAD` with `PAYLOAD_INVALID`. Unknown kinds and versions are never claimed (6.6), and the admin summary shows them.
- **Errors:**
  - Handlers throw `JobError(code, safeMessage, retryable)`, where `code` matches `^[A-Z][A-Z0-9_]{1,63}$` and `safeMessage` is at most 300 characters, written by the handler and never copied from an exception.
  - **Any other thrown value is stored as `UNHANDLED` with no message.** It is logged with code only, never the exception message or a database detail.
  - Retry class: a `JobError` says whether it can be retried. `UNHANDLED` is retryable.
- **Admin API (J-D8, J-D9)** never returns `payload`, `dedupe_key`, `lease_token` or exception text. It returns:
  - id, queue, kind, version, status, priority, `run_at`, attempts, `max_attempts`, `release_count`, `last_error_code`, `last_error_message`, `last_lease_owner`, the timestamps, and whether a lease is held
- **Admin actions** need a `reason` of 10 to 500 characters and are audited (`jobs.retry`, `jobs.cancel`) with the actor, job id, kind, previous status, previous attempts and the reason. The reason passes through the existing audit metadata sanitizer.

### 6.8 `jobs.purge` (requirement E)
```sql
DELETE FROM jobs WHERE id IN (
  SELECT id FROM jobs
   WHERE (status IN ('SUCCEEDED','CANCELLED') AND completed_at < now() - interval '30 days')
      OR (status = 'DEAD' AND completed_at < now() - interval '90 days')
   ORDER BY completed_at
   LIMIT 1000
   FOR UPDATE SKIP LOCKED)
```
- **Only terminal rows are deleted.** The status filter never includes `RUNNING`, `QUEUED` or `FAILED_RETRYABLE`, and `completed_at` is non-null only on terminal rows (constraint). The purge job's own row is `RUNNING` while it runs, so it is never a candidate.
- **The age is measured with PostgreSQL's `now()`**, never the application clock.
- **Deletion is bounded:** at most 1,000 rows per batch and at most 20 batches per run. Each batch is its own short transaction with a 5 s statement timeout, and the abort signal is checked between batches.
- **Safe to repeat:** a second run, or a concurrent one on another instance (`SKIP LOCKED`), deletes only rows that still match. That is nothing extra.
- **A `DEAD` job retried by an admin** gets `completed_at = NULL`, so it is no longer eligible.

### 6.9 Lifecycle in the process [P]
- **Settings:**
  - `JOB_RUNNER_ENABLED` (default `false`)
  - `JOB_RUNNER_CONCURRENCY` (1–4, default 2)
  - `JOB_LEASE_MS` (30,000–300,000, default 60,000; the heartbeat is a third of it)
  - `JOB_POLL_MAX_MS` (1,000–60,000, default 15,000)

  An invalid value stops startup.
- **Startup, when enabled:** check the `jobs` table exists and refuse to start if it doesn't (as S6-D2). Then, after `listen`, start the runner, the sweep and the scheduler. When disabled, nothing is created and nothing connects.
- **Control pool** (J-D7): `max: 2`, `connectionTimeoutMillis: 2000`, `statement_timeout: 5000`, `application_name: dsh-job-queue`. Claims, heartbeats, completions, sweeps and the scheduler use it. Handlers do their work on the application pool, at most `JOB_RUNNER_CONCURRENCY` at a time, so the queue's worst case is 2 + 4 connections.
- **Shutdown** in `index.ts`, after the payment and Wi-Fi workers stop and before `server.close`:
  1. stop claiming, the scheduler and the sweep
  2. wait up to 10 s for running handlers
  3. abort the rest, wait up to 2 s, and release each unfinished job (fenced, 6.5)
  4. close the control pool

  This fits Render's shutdown grace period.
- **Database failure:** claims, sweeps and the scheduler back off from 1 s to 30 s and log `jobs.runner_degraded` at most once a minute, with reason codes only. Running handlers are protected by the 45 s renewal rule. Jobs stay in PostgreSQL and continue after recovery.

### 6.10 API changes
**This stage adds `jobs:read` and `jobs:manage`** (ADMIN and above) to `services/auth/permissions.ts` (C1).
- `GET /api/v1/admin/jobs` (`jobs:read`): paged; filters for status, queue and kind; fields as in 6.7.
- `GET /api/v1/admin/jobs/summary` (`jobs:read`): counts by queue and status; age of the oldest due job; `DEAD` count in the last 24 h; queued jobs of kinds or versions no runner knows; jobs with `release_count > 5`.
- `POST /api/v1/admin/jobs/:id/retry` (`jobs:manage`): `DEAD` only, body `{ reason }`, audited (J-D9).
- `POST /api/v1/admin/jobs/:id/cancel` (`jobs:manage`): `QUEUED` or `FAILED_RETRYABLE` only, body `{ reason }`, audited.

### 6.11 Failures and recovery
| Failure | Behaviour |
|---|---|
| Worker crash mid-job | The lease expires; the sweep makes the job `FAILED_RETRYABLE`, or `DEAD` at the last attempt. The attempt is consumed. |
| Same worker reclaims its own expired job | The old run's token no longer matches, so its result is discarded. |
| Handler runs longer than its lease | The heartbeat keeps the lease. A lost lease, or 45 s without a renewal, aborts the handler. Residual risk: a frozen process (6.3). |
| Graceful shutdown mid-job | The job is released after the abort; the attempt is given back (6.5). |
| Queue saturated or stuck | At most 2 control connections plus the handler limit; payment reconciliation and Wi-Fi lifecycle are unaffected. |
| Two instances claim at once | `SKIP LOCKED` gives each job to one claimant. |
| Rolling deploy with a new kind | Older instances don't claim it (6.6). |
| Poison job | `DEAD` at `max_attempts`, audited and logged. |
| Invalid payload at claim | Permanent `DEAD` with `PAYLOAD_INVALID`. |
| Database unavailable | Backoff; handlers abort after 45 s without a renewal; jobs persist. |

### 6.12 Automated tests (`test:jobs`, new; real PostgreSQL on `dsh_gateway_test` once `0008` is applied)
- **Enqueue:** a rolled-back enqueue leaves no job; a duplicate `dedupe_key` leaves one; unknown kind, unsupported version, a schema failure, a payload over 8 KB and a secret-like key at depth 3 are all rejected.
- **Claim:**
  - 20 concurrent claimers on 100 jobs: each job runs exactly once.
  - 10 concurrent calls with `LIMIT 5` over 50 jobs: exactly 5 each, no job twice.
  - Unknown kinds and versions are never claimed.
  - A job at `max_attempts` is never claimed.
- **Attempt accounting (A):** claim gives +1; success, retryable and permanent failure leave it unchanged.
  - A graceful release gives −1, but only with the current token. With a stale token, after the sweep, after a reclaim, or after the handler completed, it matches 0 rows and `attempts` is unchanged.
  - A crash, simulated by an abandoned lease, consumes the attempt.
  - Admin retry resets to 0.
- **Lease integrity (B):**
  - The constraints reject `RUNNING` without a token, owner or expiry, and any idle status with a lease field set.
  - Heartbeat, completion, failure and release with a stale token affect 0 rows, and a stale result never overwrites a newer one.
  - The heartbeat keeps a handler running for 3 × the lease.
  - A lost lease, or renewals blocked for 45 s, aborts the handler.
- **Sweep:** an expired lease on the last attempt becomes `DEAD` with `completed_at`, never `FAILED_RETRYABLE`.
- **At-least-once (C):** running `jobs.purge` twice, and concurrently on two runners, gives the same final state as running it once.
- **Payload and admin (D):**
  - Invalid payload at claim goes to `DEAD` with `PAYLOAD_INVALID`.
  - Admin responses never contain payload, `dedupe_key`, the token or exception text.
  - Retry and cancel need `jobs:manage` and a reason, and write an audit row; `jobs:read` alone gets 403.
  - Error storage: a `JobError` stores its code and message; a plain `Error` with a database-like message stores `UNHANDLED` and no message.
- **Purge (E):** rows of every status at ages just inside and just outside 30 and 90 days; only the expired terminal rows go. `RUNNING`, `QUEUED` and `FAILED_RETRYABLE` rows of any age stay. Batching works with a small batch size, and the age uses database time.
- **Lifecycle:**
  - Disabled by default: no pool and no connection.
  - Enabled without the table: startup is refused.
  - Graceful stop releases unfinished jobs.
  - Two schedulers enqueue one daily purge.
  - With the database down (closed port), the runner backs off and logs reason codes only.
- **Isolation:** the control pool never exceeds 2, and a payment reconciliation cycle completes while the runner is saturated.
- **Import guard:** no handler imports payment, ledger, provisioning, gateway or RouterOS modules.
- **Regression:** `test:rate-limit` and every existing suite, typecheck, lint and builds, plus a startup and shutdown harness with the workers replaced by stubs (as in Stage 6).

Concurrency tests commit rows under a random queue name per run and delete them afterwards.

### 6.13 Rollback
- `JOB_RUNNER_ENABLED=false` is immediate. Nothing existing depends on the queue, and the table can stay.
- Removing it later is a new forward migration, with approval (section 15).
- Deploying `0008` to a database that lacks `0007` applies both in one batch (R22).

### 6.14 Dependencies and staged approval
**Dependencies:** none. Stage 6 keeps its own cleanup timer.

**Approval steps**, each separately approved:
1. **J1:** this revision.
2. **J2:** code and the tests that need no database, without a migration.
3. **J3:** generate `0008` and compare it with 6.4.
4. **J4:** apply to `dsh_gateway_test` only and run `test:jobs` plus the regression.
5. **J5:** startup and shutdown verification.
6. **J6:** back up `dsh_db` and apply there, then deploy. This would also carry `0007`.

**Files expected:**
- **New:** `src/db/schema/jobs.ts`; `src/services/jobs/{types,errors,registry,queue.service,runner,scheduler}.ts`; `src/services/jobs/handlers/jobs-purge.ts`; `src/routes/admin-jobs.ts`; `scripts/test-jobs.ts`; and in J3, `drizzle/0008_jobs_queue.sql` with its meta files.
- **Modified:** `src/config/env.ts`, `src/index.ts`, `src/app.ts`, `src/services/auth/permissions.ts`, `src/db/schema/index.ts`, `package.json` (`test:jobs`).

### 6.15 As built (J2)
J2 implements 6.3 to 6.10 without a migration. `0008` has not been generated or applied, and the queue is off by default (`JOB_RUNNER_ENABLED=false`).

**Files.** As listed in 6.14, plus `src/services/jobs/runtime.ts`, which holds the default registry, the control pool, the startup table check and the start and shutdown wiring.

**Differences from the text above**, all minor:
1. **Named checks.** The Drizzle schema (`db/schema/jobs.ts`) gives every check constraint a name (`jobs_queue_format`, `jobs_payload_object_size`, `jobs_attempts_bounds`, `jobs_running_has_lease`, …), where 6.4 shows some as unnamed column checks. J3 compares the generated SQL with 6.4 on that basis.
2. **Claim returns named columns**, not `j.*`. The payload is returned only to the runner, never logged.
3. **Sweep and scheduler timing.** They keep their fixed 30 s and 60 s intervals, which already meet the 30 s backoff cap. A failure there is logged as `jobs.runner_degraded` (reason code only, at most once a minute). Only the claim loop uses the 1 s to 30 s backoff.
4. **Sweep backoff.** The sweep's backoff is `computeBackoffMs(1)` (about 10 s ± 20 %) for every swept row.
5. **Shutdown and handler results.** A handler aborted for shutdown never records a result. Its job is released (attempt −1) if it had not already sent a result. If it finishes after the abort, its result is ignored, and the job runs again (at-least-once).
6. **Unresponsive handlers.** A handler that ignores its abort signal is abandoned once the abort fires. A lost lease, a renewal timeout, a hard timeout or shutdown all count. Its job is treated as above, and the abandoned promise can still finish in the background. This is the same residual risk as 6.3, and the reason handlers must be idempotent.
7. **Enqueue errors.** `enqueueJob` also rejects an empty or over-long `dedupe_key` (`DEDUPE_KEY_INVALID`) and delays outside 0 to 30 days (`DELAY_INVALID`). A database CHECK violation at enqueue becomes `PAYLOAD_REJECTED_BY_DATABASE`, with no detail.
8. **Admin error codes.**
   - An `:id` that is not a UUID returns 404.
   - Retry or cancel in the wrong state returns 409 `INVALID_JOB_STATE`.
   - The `reason` body is strict: any extra field is a 400.
9. **`jobs.dead` audit metadata** uses `errorCode`, not `code`, because the audit sanitizer drops a key named `code`.
10. **Purge failures.** A failed purge batch is rolled back and reported as retryable `PURGE_BATCH_FAILED`. A purge stopped by its signal between batches reports retryable `PURGE_ABORTED`.

**Tested in J2** (`test:jobs`, 53 tests; fakes, mocks and SQL text inspection only, no database):
- configuration
- registry and payload validation
- error classification
- backoff
- the fences in the SQL text
- runner attempt accounting, stale results, heartbeat renewal, lease loss, renewal timeout and hard timeout
- graceful and fenced shutdown release
- concurrency limit, database backoff and DEAD auditing
- scheduler dedupe on a fake store
- purge batching, abort and rollback on a mock pool
- import boundary
- admin RBAC and response sanitization

A startup harness ran the real `index.ts` with the workers stubbed:
- **Disabled, by default or explicitly:** the server listens, no queue pool is created, and shutdown is clean.
- **Enabled without the table:** startup is refused with exit 1, before listen and before any worker starts.
- **Invalid settings:** configuration loading fails.

**Not yet tested, waiting for J4** on `dsh_gateway_test` once `0008` is applied: every PostgreSQL behaviour in 6.12. That covers real claim concurrency and `SKIP LOCKED`, the constraints, fenced statements against real rows, sweep transitions, the daily-key race between two schedulers, purge ages measured on database time, admin retry and cancel with their audit rows, the control-pool limit, and isolation from payment reconciliation.

**Proposed configuration entries, not applied.** `.env.example` and `render.yaml` were not edited. Add these only when the queue is approved for deployment (J6):
```
JOB_RUNNER_ENABLED=false     # true only after 0008 is applied
JOB_RUNNER_CONCURRENCY=2     # 1-4
JOB_LEASE_MS=60000           # 30000-300000; heartbeat = lease / 3
JOB_POLL_MAX_MS=15000        # 1000-60000
```

---

## 7. Stage 6: Rate limiting in PostgreSQL

### 7.1 Current files affected
`middleware/rate-limit.ts`: add `PostgresRateLimitStore implements RateLimitStore`. The interface, limiter factories, limits and the 23 route uses stay unchanged. Selection is by `RATE_LIMIT_STORE=memory|postgres`, default `memory`.

### 7.2 Design [P]
```
rate_limit_buckets(key varchar(128) pk,  -- 'scope:' + hex(HMAC-SHA-256(rate_limit_key, identifier))
                   count int not null check (count >= 1), reset_at timestamptz not null)
index on rate_limit_buckets(reset_at)
```
```sql
INSERT INTO rate_limit_buckets(key, count, reset_at) VALUES ($1, 1, now() + $window)
ON CONFLICT (key) DO UPDATE SET
  count    = CASE WHEN rate_limit_buckets.reset_at <= now() THEN 1 ELSE rate_limit_buckets.count + 1 END,
  reset_at = CASE WHEN rate_limit_buckets.reset_at <= now() THEN now() + $window ELSE rate_limit_buckets.reset_at END
RETURNING count, reset_at
```
- This is atomic under concurrency and uses database time. The row lock taken by `ON CONFLICT DO UPDATE` serialises concurrent increments of one key, so N parallel requests produce counts 1…N, and only those over the limit are refused.
- **Keyed hashing (C10).** Identifiers are phone numbers, emails and IP addresses, all small enough sets that a plain SHA-256 can be reversed by trying every value. Keys therefore use HMAC-SHA-256 with a server-side key that never leaves the backend.
- **HMAC key: `RATE_LIMIT_HMAC_SECRET` (R20, decided in revision 5).** A dedicated secret, independent of every other credential.
  1. **Strength:** at least 32 bytes from a cryptographically secure generator. Format: hexadecimal, at least 64 hex characters (generate with `openssl rand -hex 32`). A single format keeps decoding unambiguous.
  2. **Mandatory with PostgreSQL rate limiting:** when `RATE_LIMIT_STORE=postgres`, a missing or invalid value stops the backend at startup. With `RATE_LIMIT_STORE=memory` (the default) it is not required and not read.
  3. **Startup validation** in `config/env.ts`, alongside `validateSessionSecret`. The value must:
     - be present and hexadecimal
     - decode to at least 32 bytes
     - not be a placeholder or a single repeated character
     - **not equal `SESSION_SECRET`**

     Startup cannot prove a value is random: these checks reject obvious mistakes, and generating it as above is the operator's responsibility.
  4. **Never exposed:** it is not logged, not stored in the database, not returned by any endpoint, and not included in error messages. Validation errors name the variable, never its value. Only the decoded key bytes are kept in memory.
  5. **No silent fallback:** the backend never derives, defaults or falls back to `SESSION_SECRET` or any other secret. If the value is unusable while PostgreSQL rate limiting is enabled, the backend refuses to start.
  6. **Rotation effects:**
     - Every key changes, so all PostgreSQL counters effectively restart from zero, and each client immediately gets one fresh window.
     - Old rows are never matched again; the normal cleanup removes them within one window plus an hour.
     - No data migration is needed, and only one key is ever active.
     - Rotate during low traffic and restart the API. With several instances, they must all switch together (the single-instance rule in 7.3 already applies).
  7. **Never committed:** the value lives only in the local, gitignored environment file and in the hosting provider's secret settings (Render: `sync: false`). Tracked files (the example environment file, `render.yaml`) may contain the variable **name** with no value, never a value or an example value.
- Logged table, not `UNLOGGED` [D].
- Cleanup deletes rows whose `reset_at` is more than an hour past.

### 7.3 Failure policy and its limits [D]
> **The memory fallback is not a distributed rate limit.** It enforces limits only inside a single API process. It is acceptable only while DSH runs **one** API instance, and this policy **must be revisited and re-approved before running more than one instance** (for example, by scaling Render beyond one instance or adding a second region). Until then, deploying more than one instance counts as a change that needs approval, not a routine scaling step.

If PostgreSQL is unreachable, the store falls back to a per-process `MemoryRateLimitStore` and logs `rate_limit.store_degraded` once a minute while degraded. It switches back automatically on the first successful database call.

**A slow database counts as unreachable (C10).** The limiter query runs with a client-side query timeout (`RATE_LIMIT_QUERY_TIMEOUT_MS`, default 300 ms). A timeout, a pool-acquire timeout, or any connection error triggers the memory fallback for that request. The limiter never waits indefinitely, and it **never lets a request through unchecked** ("fail open"). Every request is counted by one store or the other.

**What the fallback does *not* guarantee:**
- **Limits become per-instance.** With N API instances, a client spreading requests across them can make up to N × the limit per window. Instances behind a load balancer don't share memory.
- **Counters start from zero** at fallback and at every restart, so a burst during the switch is not counted against earlier traffic.
- **Counts made during the outage are not merged back** into PostgreSQL afterwards.

Why this is acceptable for Phase 1A:
- The rate-limited routes (sign-up, sign-in, verification, recovery, receipts, purchases) all need PostgreSQL to do their real work, so during an outage they fail anyway, before any harmful action.
- The free Render plan runs one instance (N = 1).

**Revisit before scaling to several instances.** If an endpoint that works without the database is ever rate-limited, it would need a fail-closed policy instead (return 503 when the shared store is down).

### 7.4 API changes
None.

### 7.5 Security
- Identifiers are stored only as keyed HMACs (7.2), never raw and never as plain hashes. The HMAC key is the dedicated `RATE_LIMIT_HMAC_SECRET` (R20), separate from session credentials.
- No request body, header, user agent or path is stored; only the key, count and reset time.
- Keys are length-limited.
- Everything reaches SQL as bound parameters.

Tests added to 7.6:
- a stored key cannot be matched by computing plain `sha256` of the known identifier
- a database stall beyond the timeout falls back to memory within that timeout and still counts the request

### 7.6 Automated tests (`test:rate-limit`, new)
- The existing limiter behaviour holds against both stores.
- 50 parallel increments give exactly 50.
- Two pools share one counter.
- A database failure falls back to memory, still limits and logs. On recovery the store switches back to PostgreSQL.
- No raw identifier is stored.

### 7.7 Rollback
`RATE_LIMIT_STORE=memory`.

### 7.8 Dependencies
None.

### 7.9 Stage 6 implementation decisions (approved) and as-built notes
Decisions approved for Stage 6:
- **S6-D1:** an over-limit request gets 429 even if writing its audit row fails. The failure is logged as `rate_limit.audit_failed` with a reason code only.
- **S6-D2:** with `RATE_LIMIT_STORE=postgres`, the backend refuses to start if `rate_limit_buckets` is missing.
- **S6-D3:** while PostgreSQL is failing, at most one call every 5 s tries it again. Other requests go straight to memory.
- **S6-D4:** cleanup runs every 10 minutes and deletes rows whose window ended more than 1 hour ago (batches of 5,000, at most 10 per run).
- **S6-D5:** no rate-limit field in the public health endpoint.
- **S6-D6: the high-frequency payment status polls stay in memory.** This covers `wifi_guest_status` and `wifi_purchase_status`, both 900 per 15 minutes per IP.
  - **Limitation:** these two limits are per process in both modes. With N API instances, one client can poll up to N × 900 per window, and the counters reset on every restart.
  - Acceptable while DSH runs one instance. Revisit before scaling out (7.3), or if polling abuse becomes a problem.

As built:
- **Scope names contain `:`** (for example `auth:login:ip`, `receipts:view:ip`), so the key format is `^(ip|id):[a-z0-9_:]{1,56}:[0-9a-f]{64}$`. The longest key is 124 characters, within `varchar(128)`.
- **HMAC input** is `kind NUL scope NUL identifier`, so one IP gives unrelated digests in different scopes.
- **Keys are hashed before they reach any store** (`keyFor`). In postgres mode the memory fallback never holds a raw identifier either. Memory mode keeps today's plain keys, held in process memory only.
- **Dedicated pool**, separate from the application pool:
  - at most **4** connections
  - `connectionTimeoutMillis`, `query_timeout` and server-side `statement_timeout` all equal `RATE_LIMIT_QUERY_TIMEOUT_MS` (default 300)
  - an overall deadline of timeout + 50 ms per call

  Because `statement_timeout` is a startup parameter, this needs a direct (non-PgBouncer) connection.
- **The startup table check and cleanup use the application pool**, which allows longer waits; cleanup sets a 5 s statement timeout per batch.
- **Reset time** is "time left" returned by the database and added to the application's clock, so a clock difference can't distort `Retry-After`.
- **Logs and startup errors carry only reason codes:** `deadline`, `timeout`, `connect`, `connect_timeout`, `bad_result`, or `query_error_<SQLSTATE>`. PostgreSQL messages and details are never logged, because a constraint error quotes the failing row.

---

## 8. Stage 7: Wi-Fi compatibility

### 8.1 What each stage changes in Wi-Fi flows

| Wi-Fi flow (code) | S1 Zones (`legacy` mode) | S1 (`multi`, not enabled in 1A) | S2 Intents | S3 Ledger | S4 RBAC | S5 Jobs | S6 Rate limit |
|---|---|---|---|---|---|---|---|
| Package list | optional `?zone`; default identical | same | – | – | – | – | – |
| Account purchase `initiateWifiPurchase` | – | router bound at device claim | + intent row | – | – | – | store swap |
| Guest purchase and portal | – | must resolve an ACTIVE router, or 409 | + intent row | – | – | – | store swap |
| Callback `recordStkCallback` | – | – | – | – | – | – | – |
| Reconciliation `reconcileAttempt` | – | – | `RETURNING`; intent `OPEN→PAID` | savepoint posting | – | – | – |
| Review flags `flagForReview` | – | – | – | **unchanged** (scanner posts suspense) | – | – | – |
| Handoff and activation | default provider (unchanged) | session's router only | registry → same function | – | – | – | – |
| Device verification | unchanged | on the session's router only | – | – | – | – | – |
| Expiry, cleanup, reconnection | unchanged | session's router only | – | – | – | – | – |
| Admin RouterOS endpoints | unchanged | session's router | – | – | permissions unchanged | – | – |
| Receipts | – | – | – | – | – | – | – |

"–" means no change.

### 8.2 Invariants that must hold after every stage
1. All 82 existing tests pass **unmodified**.
2. In `legacy` mode, every session has `router_id = NULL` and uses the same provider instance as today.
3. In `multi` mode, no gateway operation ever reaches a router other than the session's own, or the default provider (2.7).
4. A payment becomes `SUCCESS` only through STK Query confirmation, once. The session status changes are as today. **A `SUCCESS` payment with an intent always has that intent `PAID`.** They are committed together or not at all (T-PI-1 to T-PI-7).
5. No ledger error can abort or delay a payment confirmation (4.5, T-L1 and T-L2). Only `FATAL` database errors can, exactly as today.
6. Expiry is still enforced on the router (`limit-uptime`, `session-timeout`) and by the lifecycle worker.
7. No new router command is added to the allowlist.
8. **A payment held in suspense never activates Wi-Fi.** Activation (`afterVerified` and `runActivationSweep`) acts only on `payments.status = 'SUCCESS'` [V], and a suspense payment stays `PENDING`. A `test:wifi-compat` case asserts no gateway attempt and no receipt for a `CALLBACK_CONFLICT` payment and an `INTENT_STATE_CONFLICT` payment after many reconciler, activation and scanner cycles.

### 8.3 New compatibility suite (`test:wifi-compat`)
- **Golden path, before and after:** guest purchase → callback → STK Query success → device verification → provisioning → expiry → cleanup → reconnection (fake router), run with every flag off and then every flag on (`legacy` routing mode). Wi-Fi columns must match exactly; new columns and tables are compared separately.
- A legacy payment (no intent) reconciles and activates with every flag on.
- Ledger failure injection, including failure of the issue record, leaves Wi-Fi activated on time.
- The two-router wrong-router suite from 2.7 runs in `multi` mode.
- The rate-limit store swap gives identical 429 behaviour.

### 8.4 Gate
A stage is complete only when its own suite, the 82 existing tests, `test:wifi-compat`, typecheck, lint and both builds pass. Results are labelled *fake-router* or *mock*, as the project guide requires.

---

## 9. Financial accounting specification

### 9.1 Principles
1. **Double entry:** every journal has at least 2 lines and balances, enforced by the database (I1).
2. **Append-only:** journals are never changed (I3). Corrections are new journals.
3. **Exactly one money-in journal per payment for which money was received**: either `PAYMENT_CONFIRMED` or `PAYMENT_HELD_IN_SUSPENSE`, never both and never two (I6).
4. **The payment system decides payment truth; the ledger records it.** Journals are posted only after Safaricom's STK Query reports success, never from a callback alone.
5. **Integer money:** amounts are in cents, and splits are calculated in cents so lines always sum exactly. **Phase 1A has no splits**: every Phase 1A journal has one debit line and one credit line of the same amount. Who receives a leftover cent when a later split doesn't divide evenly is a **business decision [D]**, not decided here.
6. **Traceability:** every journal has a source, and a reversal points to the journal it reverses.

### 9.2 Chart of accounts (Phase 1A seed) [P]
| Code | Name | Type | Normal | Use |
|---|---|---|---|---|
| `1100` | M-Pesa paybill clearing | ASSET | Debit | Customer money received at the paybill. |
| `1200` | M-Pesa B2C float | ASSET | Debit | Money available for payouts (Phase 5). |
| `1300` | Payouts in transit | ASSET | Debit | B2C sent, not confirmed (Phase 5). |
| `2100` | Refunds payable | LIABILITY | Credit | Refunds approved, not paid. |
| `2200:<vendor>` | Vendor payable | LIABILITY | Credit | One account per vendor. |
| `2300:<rider>` | Rider payable | LIABILITY | Credit | One account per rider. |
| `2900` | Suspense: payments under review | LIABILITY | Credit | Money received that cannot yet be recognised as a sale. |
| `4100` | Wi-Fi sales | REVENUE | Credit | |
| `4200` | Cyber service sales | REVENUE | Credit | |
| `4300` | Marketplace commission | REVENUE | Credit | Phase 3. |
| `4400` | Delivery commission | REVENUE | Credit | Phase 4. |
| `4900` | Sales refunds and reversals | REVENUE (contra) | Debit | Keeps gross sales visible. |

**Not created in Phase 1A:** `2500 VAT payable` and `5100 M-Pesa charges`. Both wait for the business decisions in 9.9. No Phase 1A rule calculates, estimates or posts VAT or M-Pesa charges.

### 9.3 Event → journal rules (Phase 1A live)
**A. Payment confirmed, Wi-Fi KES 20** (live posting, or scanner query A):
```
PAYMENT_CONFIRMED  source=payment:<id>  key=payment:<id>:money_in
  Dr 1100 M-Pesa clearing   20.00
  Cr 4100 Wi-Fi sales       20.00      (4200 for a SERVICE_ORDER payment)
```

**B. Confirmed but unmatched: money received, payment under review.**

*Definition.* Safaricom's STK Query reported success for this exact request, so the money is at the paybill. But DSH cannot safely recognise the payment as a sale, so the payment stays `PENDING` with `needs_review`. Two review codes mean exactly this; together they form the shared constant `PROVIDER_CONFIRMED_REVIEW_CODES`:
- `CALLBACK_CONFLICT` (current code [V]): a callback for the same request carried a different amount, phone number or request id.
- `INTENT_STATE_CONFLICT` (new, 3.2): the payment's intent was not `OPEN`, or its amount differed, so the confirmation was rolled back.

*Not covered.* The other review reasons (`QUERY_ID_MISMATCH`, interrupted STK Push, query errors, missing payment link) are **not** "provider-confirmed for this payment". They get **no journal**, because the ledger records only money known to belong to a payment. They remain review items outside the ledger (listed by check 6 in 9.7).

*Treatment.* Recognise the cash, and hold it as a liability until a person decides:
```
PAYMENT_HELD_IN_SUSPENSE  source=payment:<id>  key=payment:<id>:money_in   (posted by scanner query B)
  Dr 1100 M-Pesa clearing          x
  Cr 2900 Suspense                 x
```
How the review is resolved (Phase 5 adds the review screen; until then the balance stays in suspense and is visible):
```
Resolved as a valid sale:    SUSPENSE_RESOLVED  key=payment:<id>:suspense_resolved
  Dr 2900 Suspense  x   Cr 4100 Wi-Fi sales  x
  (fulfilment then runs through the normal path; no PAYMENT_CONFIRMED is posted, because I6 already has the money-in)
Resolved as refund due:      SUSPENSE_RESOLVED
  Dr 2900 Suspense  x   Cr 2100 Refunds payable  x      → then REFUND_PAID (9.4 E)
```
*Amount.* `x` is the payment's recorded amount (`payments.amount`). The conflicting callback amount is never used for the journal; it goes in `safe_metadata` for the reviewer.

**C. M-Pesa reversal of a confirmed payment** (no flow today; rule defined):
```
PAYMENT_REVERSED  reverses_journal_id=<A>  key=payment:<id>:reversed
  Dr 4900 Sales refunds/reversals 20.00
  Cr 1100 M-Pesa clearing         20.00
```

### 9.4 Rules for later phases (structure only; no rates, policies or schedules are decided)
These show **which accounts** later phases will use, so the chart doesn't need to change. All rates, refund rules, payout schedules and rounding rules are **business decisions** taken in those phases, not here.

**D. Marketplace order.** Goods `G`, delivery fee `F`, vendor commission `c(G)`, rider share `r(F)`, all in cents, with `c` and `r` to be decided:
```
  Dr 1100 G+F | Cr 2200:<vendor> G−c(G) | Cr 4300 c(G) | Cr 2300:<rider> r(F) | Cr 4400 F−r(F)
```
**E. Refund:** `REFUND_ISSUED` (Dr 4900 and the relevant payables, Cr 2100), then `REFUND_PAID` (Dr 2100, Cr 1200).

**F. Settlement:** `PAYOUT_INITIATED` (Dr 2200, Cr 1300), then `PAYOUT_CONFIRMED` (Dr 1300, Cr 1200). If the payout fails, `PAYOUT_FAILED` reverses `PAYOUT_INITIATED`.

E and F describe **accounting mechanics only**. Who may receive a refund, how much, within what time, and when and how often vendors and riders are paid are business policies for later phases. Partial refund amounts will follow whatever policy is decided then.

### 9.5 Balances
Balances are computed from `journal_lines` when read. A cached balance table is a later optimisation and must always be rebuildable from lines.

### 9.6 Who may do what
| Action | Permission | Roles |
|---|---|---|
| View ledger, health, issues | `ledger:read` | ADMIN, SUPER_ADMIN |
| Retry a dead issue; later: adjustments and suspense resolution | `ledger:adjust` | SUPER_ADMIN |
| Approve or execute payouts | `payouts:approve` / `payouts:execute` | Phase 5, different people |

Automatic journals have `created_by = NULL`. Manual journals (later) require `created_by` and a reason.

### 9.7 Consistency checks (daily, on the scanner timer, and on demand)
```sql
-- 1. Every confirmed payment since the cutover has exactly one money-in journal
SELECT p.id FROM payments p
LEFT JOIN journal_entries j ON j.source_type='payment' AND j.source_id=p.id
                            AND j.event_type IN ('PAYMENT_CONFIRMED','PAYMENT_HELD_IN_SUSPENSE')
WHERE p.status IN ('SUCCESS','REVERSED') AND p.paid_at >= :cutover
GROUP BY p.id HAVING count(j.id) <> 1;
-- 2. A PAYMENT_CONFIRMED journal only for a confirmed payment
SELECT j.id FROM journal_entries j LEFT JOIN payments p ON p.id=j.source_id
WHERE j.event_type='PAYMENT_CONFIRMED' AND (p.id IS NULL OR p.status NOT IN ('SUCCESS','REVERSED'));
-- 3. A suspense journal only for a payment with a provider-confirmed review code
SELECT j.id FROM journal_entries j
WHERE j.event_type='PAYMENT_HELD_IN_SUSPENSE' AND NOT EXISTS (
  SELECT 1 FROM payment_attempts a WHERE a.payment_id=j.source_id
    AND a.last_error_code IN (:PROVIDER_CONFIRMED_REVIEW_CODES));
-- 4. Money-in amounts equal payment amounts
SELECT j.id FROM journal_entries j JOIN payments p ON p.id=j.source_id
JOIN journal_lines l ON l.journal_id=j.id AND l.direction='DEBIT'
WHERE j.event_type IN ('PAYMENT_CONFIRMED','PAYMENT_HELD_IN_SUSPENSE')
GROUP BY j.id, p.amount HAVING sum(l.amount_minor) <> (p.amount*100)::bigint;
-- 5. Every journal balances and has at least 2 lines (proves I1)
SELECT journal_id FROM journal_lines GROUP BY journal_id
HAVING count(*) < 2 OR sum(CASE WHEN direction='DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0;
-- 6. (report, not a failure) Review items outside the ledger: needs_review attempts other than CALLBACK_CONFLICT
-- 7. Trial balance: total debits = total credits
-- 8. No SUCCESS payment with an unpaid intent (proves the 3.2 rule)
SELECT p.id FROM payments p JOIN payment_intents i ON i.id=p.payment_intent_id
WHERE p.status='SUCCESS' AND i.status <> 'PAID';
-- 9. Open suspense (9.10) equals the balance of account 2900
--    sum(open PAYMENT_HELD_IN_SUSPENSE amounts) − sum(SUSPENSE_RESOLVED amounts) = credit balance of 2900
```
A non-empty result (or a mismatch) for checks 1–5 or 7–9 sets ledger health to `failing`, audits `ledger.consistency.failed` and logs. Nothing is corrected automatically; fixes are new journals.

External reconciliation against M-Pesa statements is Phase 5.

### 9.8 Cutover and historical data [D]
`dsh_db` has 4 sandbox `SUCCESS` payments.
- **(a) Cutover date, recommended:** the ledger starts when `LEDGER_POSTING_ENABLED` is turned on, and the scanner and checks use `paid_at >= cutover`.
  - **Storage:** the cutover is written once to the existing `business_settings` table as key `ledger.cutover_at`, with `INSERT … ON CONFLICT (key) DO NOTHING`, when the flag is first enabled.
  - **The cutover is read-only (C7).** Moving it forward would hide unposted payments from the scanner and check 1, so:
    - the existing `PATCH /api/v1/settings/:key` refuses any `ledger.*` key with 403, for every role
    - a `BEFORE UPDATE OR DELETE` trigger on `business_settings` refuses changes to `ledger.*` rows
    - the scanner reads the value at the start of each pass, and refuses to run (health `failing`) if it is missing while the flag is on
  - Changing the cutover later is a reviewed, approved operation, not an admin setting.
- **(b) Backfill** `HISTORICAL_OPENING` journals for the existing payments. This is a data write that needs a backup and approval.

A fresh Neon database has no history, so the two options are the same there.

### 9.9 Unresolved business decisions: VAT and M-Pesa charges
These are **open business and accounting decisions**, to be taken with an accountant. Phase 1A implements **no** assumed treatment:
- **VAT (16 %):** whether Wi-Fi and cyber prices include VAT, and whether VAT should be split into a `VAT payable` liability when a sale is posted.
- **M-Pesa charges:** whether paybill transaction charges are borne by the business, and how they are recorded.

What Phase 1A does, and what it does not do:
- It posts the **gross amount received**, exactly as recorded in `payments.amount`, to the sales account, with no split.
- **This is not a tax position.** It is the absence of one, recorded so that nothing is lost.
- It creates no VAT or charges account, computes no VAT or charge amount, and adds no rate setting.
- Once decided, the treatment is added as new posting rules for later sales. Any reclassification of earlier sales is done with new `ADJUSTMENT` journals, which the append-only design allows. Historical journals are never rewritten.
- If an accountant decides that earlier sales must be split, that reclassification is a separate, approved change.

### 9.10 Suspense visibility in Phase 1A
Phase 1A has no screen for resolving or refunding suspense items (out of scope, section 14), but every unresolved item stays visible to administrators.

**Definition of open suspense:** a `PAYMENT_HELD_IN_SUSPENSE` journal with no `SUSPENSE_RESOLVED` journal for the same payment. In Phase 1A nothing can post `SUSPENSE_RESOLVED`: the posting allowlist forbids it (4.4, T-L14), and no endpoint exists. Every suspense item therefore stays open, and **there is no automatic release or adjustment of suspense in Phase 1A**. Suspense payments stay `PENDING`, so they also cannot activate Wi-Fi (8.2 item 8).

**No duplicate suspense:** the money-in index (I6) allows one `PAYMENT_HELD_IN_SUSPENSE` or `PAYMENT_CONFIRMED` journal per payment, and the scanner re-checks under `FOR UPDATE SKIP LOCKED`.

**`GET /api/v1/admin/ledger/suspense`** (`ledger:read`: ADMIN, SUPER_ADMIN), read-only and paginated, oldest first. Each item:

| Field | Source |
|---|---|
| `paymentId`, `paymentReference` | `payments.id`, `payments.reference` (the `DSH…` reference used with Safaricom and the customer) |
| `amount`, `currency` | the suspense journal (equals `payments.amount`) |
| `heldSince`, `ageSeconds` | the journal's `effective_at` |
| `reviewCode`, `reviewReason` | `payment_attempts.last_error_code` and `review_reason` |
| `attemptNumber`, `checkoutRequestId` | `payment_attempts` (for looking the payment up on the M-Pesa portal) |
| `payerPhoneMasked` | `maskMsisdn` from `services/payments/mpesa/phone.ts` [V]; the full number is never returned |
| `purpose`, `wifiSessionId` | the intent or payment (for context) |
| `journalNumber` | the suspense journal |

The response also includes `totalOpenAmount` and `openCount`. `totalOpenAmount` must equal the balance of account `2900`. If it doesn't, consistency check 9 records `failing`.

**`GET /api/v1/admin/ledger/review-items`** (`ledger:read`) lists review items **outside the ledger**: `needs_review` attempts whose code is not provider-confirmed (`QUERY_ID_MISMATCH`, interrupted STK Push and so on), with the same identifying fields and a clear `inLedger: false` label. This keeps "money held in suspense" separate from "we don't know if money arrived".

Other places they show up:
- `GET /admin/ledger/health` reports `suspenseOpenCount` and `oldestSuspenseAgeSeconds`.
- `GET /admin/ledger/accounts` shows the `2900` balance.
- The existing operational payment views (`routes/rbac-resources.ts`, `payments:read_operational`) are unchanged.

Rules for these endpoints:
- No resolution, refund or edit endpoint exists in Phase 1A.
- Each read is audited as `ledger.suspense.viewed` (actor only, no payload).
- A read-only admin page listing these items is optional in Phase 1A [D]. The API is the required part.
- Consistency check 9 (9.7) proves that the list and the `2900` balance agree.

---

## 10. Dependency diagram

```mermaid
graph LR
  S6[S6 Rate limiting] --> S7
  S5[S5 Job queue] --> S7
  S1[S1 Zones, routers<br/>legacy mode default] --> S4[S4 RBAC]
  S1 -. optional zone_id .-> S2[S2 Payment intents]
  S2 -. revenue account by purpose .-> S3[S3 Ledger<br/>own recovery scanner]
  FIN[Section 9 approved] --> S3
  S1 --> S7
  S2 --> S7
  S3 --> S7
  S4 --> S7
  S7[S7 Wi-Fi compatibility gate]
```
```
S6 Rate limit ─────────────────────────────────┐
S5 Job queue ──────────────────────────────────┤   (ledger no longer depends on the queue)
S1 Zones ──► S4 RBAC ──────────────────────────┼──► S7 Wi-Fi compatibility gate (after EVERY stage)
   └ ─(optional)─► S2 Intents ─ ─(soft)─► S3 ──┘
Section 9 approval ──► S3
```

## 11. Proposed database relationships

```mermaid
erDiagram
  towns ||--o{ zones : has
  zones ||--o{ sites : has
  sites ||--o{ routers : hosts
  routers ||--o{ router_health_checks : logs
  zones ||--o{ wifi_package_zones : offers
  wifi_packages ||--o{ wifi_package_zones : "limited to"
  routers |o--o{ wifi_sessions : "bound once"
  zones |o--o{ wifi_sessions : in
  routers |o--o{ wifi_gateway_attempts : "same as session"
  routers |o--o{ guest_checkouts : via
  wifi_packages ||--o{ wifi_sessions : sold_as
  wifi_sessions |o--|| payment_intents : "paid by"
  service_orders |o--|| payment_intents : "paid by"
  zones |o--o{ payment_intents : in
  users |o--o{ payment_intents : owes
  payment_intents ||--o| payments : "settled by"
  payments ||--o{ payment_attempts : has
  payment_attempts ||--o{ payment_callback_events : receives
  payments ||--o| receipts : issues
  payments ||--o{ journal_entries : "source of"
  payments ||--o| ledger_posting_issues : "recovery record"
  journal_entries ||--|{ journal_lines : "2+ lines"
  ledger_accounts ||--o{ journal_lines : posted_to
  journal_entries |o--o| journal_entries : reverses
  users ||--o{ vendor_memberships : member
  vendors ||--o{ vendor_memberships : has
  vendors ||--o{ vendor_zones : "trades in"
  zones ||--o{ vendor_zones : hosts
  users ||--o| rider_profiles : is
  zones |o--o{ rider_profiles : "home of"
  users ||--o{ staff_zone_assignments : assigned
  zones ||--o{ staff_zone_assignments : covers
  vendors ||--o| ledger_accounts : "payable acct"
  rider_profiles ||--o| ledger_accounts : "payable acct"
```
`jobs` and `rate_limit_buckets` are standalone.

---

## 12. Staged implementation and testing plan

**The order is unchanged from revision 1.** The ledger no longer needs the job queue, but the queue remains a low-risk early step. Revision 4 removes the one hidden dependency that broke this order: each stage now adds the admin permissions its own endpoints need (C1), so no stage waits for Stage 4. Each step ships alone (one stage's migrations per deploy, R22).

| Step | Stage | Migrations (placeholders) | New suite | Flag (default) | Approval gates |
|---|---|---|---|---|---|
| 1 | S6 Rate limiting | `rate_limit_buckets` | `test:rate-limit`; `test:wifi-compat` skeleton | `RATE_LIMIT_STORE=memory` | migration + backup |
| 2 | S5 Job queue | `0008_jobs_queue` (`job_status` type and `jobs` table) | `test:jobs` | `JOB_RUNNER_ENABLED=false` | migration + backup |
| 3 | S1 Zones | `zones_schema` (+ binding triggers), optional `zones_seed_default` | `test:zones` | `GATEWAY_ROUTING_MODE=legacy` | migration, seed row |
| 4 | S2 Payment intents | `payment_intents_schema`, then (after dual-write is on) the backfill **script** | `test:payment-intents` | `PAYMENT_INTENTS_WRITE=false` | migration; enabling dual-write; running the backfill script |
| 5 | Section 9 sign-off | – | – | – | accounting approval |
| 6 | S3 Ledger | `ledger_schema` + triggers (custom SQL), `chart_of_accounts_seed` | `test:ledger` (T-L1 to T-L15 plus recovery) | `LEDGER_POSTING_ENABLED=false` | migration, cutover choice, enabling the flag |
| 7 | S4 RBAC | `roles_enum` (irreversible), `access_scopes` | `test:rbac-scopes` | new roles unassigned | enum change, migration |
| 8 | S7 final gate | – | `test:wifi-compat` complete | all flags on, in test; routing `legacy` | sign-off |

Not part of Phase 1A: switching `GATEWAY_ROUTING_MODE` to `multi` (R9).

Each step follows the same sequence:
1. Code and tests on a feature branch, against test databases.
2. New suite, the 82 existing tests, `test:wifi-compat`, typecheck, lint and builds, all labelled.
3. Report and wait for review.
4. Backup, then apply the migration with approval.
5. Turn on the flag with approval.
6. Commit or push only when you ask, and never auto-migrate Neon until approved (R12).

---

## 13. Risks and decisions that need your approval

| # | Decision or risk | Recommendation |
|---|---|---|
| R1 | Applying each new migration to `dsh_db` (backup first). | Approve per step. |
| R2 | Payment-intent backfill (data write, status mapping in 3.3). | Approve with verification query. |
| R3 | Ledger cutover date versus historical backfill (9.8). | Cutover date. |
| R4 | Ledger posting in a savepoint with forced `SET CONSTRAINTS … IMMEDIATE`, plus the issue record and the independent scanner, instead of failing the payment confirmation on a ledger error. | Approve; enable only after T-L1 to T-L15 pass. |
| R5 | Ledger money as `bigint` cents. | Approve. |
| R6 | Append-only enforced by triggers; separate database roles (migration owner versus application) as a later infrastructure task. | Triggers now; roles later. |
| R7 | `VENDOR` and `RIDER` enum values cannot be removed. | Approve at Stage 4. |
| R8 | `ADMIN` stays global; zone scoping only for `STAFF`, opt-in. | Approve. |
| R9 | `GATEWAY_ROUTING_MODE` stays `legacy` in Phase 1A. Switching to `multi` later is a separate approval with preconditions: every non-terminal session bound to a router, routers registered and ACTIVE, credential groups configured, and, for real routers, the WireGuard network agent. The router credential pattern is `ROUTEROS_CRED_<REF>_*` environment variables. | Approve `legacy` plus the pattern. |
| R10 | Seeding a town, zone, site and lab router row (metadata only, `MAINTENANCE`). | Optional. |
| R11 | Rate-limit table logged; fall back to per-process memory with the documented limits (7.3). **The fallback is not a distributed rate limit.** | Approve for **one API instance only**. Running more than one instance requires revisiting and re-approving this policy first. |
| R12 | `render.yaml` auto-migrates Neon on start. | Keep Phase 1A on a branch until each migration is approved for Neon too. |
| R13 | In-house job queue, no new dependency. | **Decided (revision 6, J-D1).** Execution is at-least-once; handlers must be idempotent (6.3). |
| R14 | Wi-Fi payment code edits are limited to `reconciliation.service.ts`: `RETURNING`, the intent update (whose conflict rolls back the whole confirmation), the ledger savepoint block, and a separate transaction after a conflict that calls the unchanged `flagForReview` with `INTENT_STATE_CONFLICT`. | Approve, guarded by `test:wifi-compat`, T-PI-1 to T-PI-7 and T-L1 to T-L15. |
| R15 | Replacing `payments_target_xor_chk` is deferred to Phase 3. | Approve. |
| R16 | VAT and M-Pesa charge treatment (9.9) are **unresolved business decisions**. Phase 1A posts gross amounts and calculates neither. | Decide with an accountant; until then, implement nothing assumed. |
| R17 | **No paging or alerting system exists.** | **Recommended:** add `ledger: "ok" \| "degraded"` to the public health endpoint, served from the scanner's in-memory status with no amounts, counts, references, customer data or error details (4.7). You set up a free external uptime monitor on it. |
| R18 | **Suspense posting depends on review codes** (`PROVIDER_CONFIRMED_REVIEW_CODES` = `CALLBACK_CONFLICT`, `INTENT_STATE_CONFLICT`) stored in `last_error_code`. A rename would silently stop suspense posting. | Implementation adds the shared constant, used by both the reconciler and the scanner, and a test that fails if a review code is added or renamed without being classified. |
| R20 | **Rate-limit HMAC key source (7.2). DECIDED in revision 5:** a dedicated `RATE_LIMIT_HMAC_SECRET` of at least 32 random bytes. It is mandatory when `RATE_LIMIT_STORE=postgres`, validated at startup, never logged or committed, and never falls back to `SESSION_SECRET`. | Decided. Rotation resets all counters (7.2). |
| R21 | **One attempt per payment is relied on [V].** Exactly-once money-in and the guarded `SUCCESS` update assume a payment is confirmed at most once. If a later change allows a second STK attempt on the same payment, the customer could pay twice while only one money-in journal is allowed. | Any such change must post a second confirmed attempt to suspense (a new provider-confirmed review code), and is its own review. |
| R22 | **Drizzle applies all pending migrations in one transaction [V].** Good for atomicity, but a long batch holds locks for its whole duration, and an error anywhere rolls back the whole deploy's migrations. On Render that means the API doesn't start (the migrate step runs before `start`). | Keep each Phase 1A deploy to one stage's migrations; dry-run every batch on `dsh_gateway_test` first. |
| R19 | **The payment–intent rule (3.2) adds a new way for a confirmation to be refused**: an intent conflict stops the payment from becoming `SUCCESS`, holds the money in suspense, and leaves the Wi-Fi session unactivated until a person reviews it. It can't happen in Phase 1A (nothing writes other intent statuses), but a later phase that cancels intents could make it real. | Approve. Any later code that writes `CANCELLED` or `EXPIRED` must handle intents already being paid, which is its own review. |

---

## 14. Out of scope for Phase 1A
Marketplace, boda dispatch, vendor onboarding details, rider verification, SMS provider, inbound SMS and USSD, B2C payouts, refund and suspense-review screens, file storage, AI services, WireGuard agent, enabling `multi` routing, moving the existing payment and lifecycle workers into the queue, and frontend work beyond admin read-only screens.

---

## 15. Migration and rollback review

General rules:
- All Phase 1A migrations add objects. None rewrites an existing table.
- Adding a nullable column without a default is a quick catalogue change in PostgreSQL 11+, but it takes a brief `ACCESS EXCLUSIVE` lock. Migrations should run when the reconciler and lifecycle worker are idle, which takes seconds on this data size.
- **Drizzle runs all pending migrations in one transaction [V]**, so a batch applies completely or not at all. Taking a backup immediately before a batch therefore gives a clean restore point. A failed batch leaves the database exactly as it was, but on Render the API then won't start until the migration is fixed (R22).
- **Forward recovery after data exists:** once journals, intents or role assignments exist, the fix is never to drop or delete. It is a new migration or a reviewed script that moves forward: reversing journals, deactivating accounts, setting a flag off. Restoring a backup discards legitimate later data, so it is a last resort, used only with your approval.
- Because of the single transaction, `CREATE INDEX CONCURRENTLY` cannot be used. That is acceptable at the current size (about 10 MB). Revisit for large tables later.

| Migration | Touches existing tables? | Data written | Reversible? | Rollback |
|---|---|---|---|---|
| `rate_limit_buckets` | No | No | Yes (drop table) | `RATE_LIMIT_STORE=memory`; the table can stay. |
| `jobs` | No | No | Yes | `JOB_RUNNER_ENABLED=false`; the table can stay. |
| `zones_schema` + binding triggers | Adds nullable columns to `wifi_sessions`, `wifi_gateway_attempts`, `guest_checkouts`; adds two triggers | No | Yes: drop the triggers, then the columns (always `NULL` in `legacy` mode) | Previous code; `legacy` mode. Triggers are harmless while columns are `NULL`. |
| `zones_seed_default` | No | Reference rows | Yes (delete rows; nothing refers to them in `legacy` mode) | Delete rows, or leave them. |
| `payment_intents_schema` | Adds nullable `payments.payment_intent_id` | No | Yes | `PAYMENT_INTENTS_WRITE=false`; the column is ignored. |
| Backfill **script** (not a migration, 3.3) | Sets `payments.payment_intent_id` on existing rows | Yes, one intent per payment | Logically yes: set the column back to `NULL` and delete intents, but only with approval and a backup | Normally leave it in place: harmless and useful. Forward recovery: re-run the idempotent script. |
| `ledger_schema` + triggers | No (new tables; foreign keys point **to** `payments`, which is unchanged) | No | Before any journal exists: yes. **After journals exist: no.** Journals are financial history, and the append-only triggers block deletion by design. | `LEDGER_POSTING_ENABLED=false` stops posting and scanning. Never delete journals. A wrong journal is fixed with a reversing journal. |
| `chart_of_accounts_seed` | No | Reference rows | Before journals: yes. After: accounts with lines can only be deactivated. | Deactivate accounts. |
| `roles_enum` | Alters type `user_role` | No | **No** (enum values cannot be dropped without rebuilding the type) | Code rollback after confirming no user holds the new roles. |
| `access_scopes` | No | No | Yes | Previous code; tables ignored. |
| Later: `payment_intent_id SET NOT NULL` | `payments` | No | Yes (`DROP NOT NULL`) | Separate approval. |

Every migration PR includes:
1. the forward SQL
2. a written rollback procedure with a verification query
3. the expected lock and duration on current data
4. a backup taken immediately before applying it, as today

Backups are kept. A restore from backup is a last resort, used only with your approval, because it also discards legitimate data written after the backup.
