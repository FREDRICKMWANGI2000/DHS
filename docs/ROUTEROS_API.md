# DSH ↔ RouterOS CHR: API-SSL integration

The DSH backend connects to the isolated MikroTik CHR over the native RouterOS API on TLS (API-SSL, port 8729).

- **Stage 1 (live, read-only):** identity, version, resources, licence, interfaces and addresses, on an admin health endpoint and `npm run routeros:check`.
- **Stage 2 (built and tested against a fake router; switched off):** HotSpot device verification, package-to-profile mapping, provisioning, status, revocation, expiry and admin endpoints. Every write path sits behind separate switches that default to off, and a separate router account that does not exist yet. See sections 7 to 14.

**Nothing in this repository has changed the real CHR.** The simulated gateway remains the default.

## 1. How the backend reaches the router

```
DSH backend (Node, runs directly on Omarchy, not in Docker)
   │  source 10.99.0.1 (virbr-dsh-mgmt, isolated libvirt network dsh-mgmt)
   ▼
dsh-chr  10.99.0.10:8729  API-SSL, TLS 1.2 only, certificate SAN IP:10.99.0.10
         (8728 disabled; api-ssl allowed from 10.99.0.1/32 only)
```

`ip route get 10.99.0.10` on the host returns `dev virbr-dsh-mgmt src 10.99.0.1`, so a backend running on the host connects from the only address API-SSL allows. If the backend is ever moved into Docker, its traffic would leave from a Docker address and be refused. Don't widen the router's restrictions for that; run the backend on the host, or redesign the management path deliberately.

## 2. Create the dedicated API account (run by hand on the CHR)

Use the CHR console (`virsh -c qemu:///system console dsh-chr` or virt-manager) logged in as your administrator, **not** an SSH session from a shell that records history. DSH itself never creates or changes RouterOS accounts.

**1. Generate the password on the host.** Store it in your password manager and in `.env.local` only. Hex avoids characters that RouterOS or `.env` would need to quote.

```
openssl rand -hex 24
```

**2. Create a read-only API group.** Only `api` and `read` are granted. Everything else (local, telnet, ssh, ftp, reboot, write, policy, test, winbox, password, web, sniff, sensitive, romon, rest-api) is left out.

```
/user group add name=dsh-api-read policy=api,read comment="DSH backend: read-only API (Stage 1)"
```

**3. Create the user disabled, limited to the management host.** Set its password, then enable it.

```
/user add name=dsh_api group=dsh-api-read address=10.99.0.1/32 disabled=yes comment="DSH backend API (read-only)"
/user set dsh_api password="PASTE-THE-GENERATED-HEX-HERE"
/user enable dsh_api
/console clear-history
```

**4. Verify.** The group policy must read exactly `api,read`; the user must show `address=10.99.0.1/32`.

```
/user group print detail where name=dsh-api-read
/user print detail where name=dsh_api
/ip service print detail where name~"api"
```

Expected: `api` disabled, `api-ssl` port 8729 with `address=10.99.0.1/32`, your certificate, and `tls-version=only-1.2`.

`/console clear-history` removes the typed password from the console's command history. Don't use `/export` while the password is in recent history.

## 3. Backend settings (`.env.local`, never committed)

```
GATEWAY_MODE=simulated          # keep the simulator as the active gateway until provisioning is approved
ROUTEROS_ENABLED=true           # allow the read-only health check / smoke test to contact the router
ROUTEROS_HOST=10.99.0.10
ROUTEROS_PORT=8729
ROUTEROS_USERNAME=dsh_api
ROUTEROS_PASSWORD=<the generated hex>
ROUTEROS_CA_CERT_PATH=/home/codewithfred/.local/share/dsh-chr-pki/dsh-root-ca.crt
ROUTEROS_TLS_REJECT_UNAUTHORIZED=true
```

Remove the older `MIKROTIK_HOST`, `MIKROTIK_PORT`, `MIKROTIK_USER` and `MIKROTIK_PASSWORD` lines. They are still read as fallbacks, so `MIKROTIK_PORT=8728` would be refused, and old and new values that differ are refused as a conflict.

The backend refuses:
- port 8728
- the `admin` account
- a public or non-IP router address
- `ROUTEROS_TLS_REJECT_UNAUTHORIZED` set to anything but `true`
- a CA file that is unreadable, isn't a CA certificate, or contains a private key

## 4. Run the real read-only check

```
npm run routeros:check
```

The check:
1. connects to `10.99.0.10:8729`
2. verifies the certificate against the DSH root CA and the router IP
3. logs in as `dsh_api`
4. runs only `/system/identity/print`, `/system/resource/print`, `/system/license/print`, `/interface/print` and `/ip/address/print`

It prints the TLS details, identity, version, licence, interfaces and addresses, and never prints the password. It exits with 0 only when connected and verified. On failure it names the cause (`DISABLED`, `NOT_CONFIGURED`, `UNREACHABLE`, `TIMEOUT`, `TLS_ERROR` or `AUTH_FAILED`) with a hint.

## 5. Admin health endpoint

`GET /api/v1/admin/gateway/routeros/health` is for signed-in ADMIN and SUPER_ADMIN users (permission `wifi:manage_sessions`). Customers and staff get 403; anonymous requests get 401.

It returns:
- `provider`, `enabled`, `status`, `readOnly: true` (the check itself), `provisioningEnabled` and `features` (the Stage 2 switches)
- `checkedAt`, `latencyMs`, `lastSuccessfulConnectionAt`
- `tls`: verified, failure reason, protocol, cipher, certificate subject, issuer, SAN and expiry
- `router`: identity, version, uptime, architecture, board, licence level, CPU and memory
- `interfaces` and `addresses`

Results are reused for 10 seconds, and concurrent requests share one router connection. The response never contains the password, certificates, keys or raw error text.

## 6. Security properties of the client

- **TLS only, no plain-TCP code path.** `rejectUnauthorized: true` and TLS ≥ 1.2. Only the configured CA is trusted, not the system store. The certificate's IP SAN must match `ROUTEROS_HOST`.
- **Credentials only over a verified connection.** They are never sent before the certificate is verified; tests confirm that untrusted, mismatched and expired certificates never see a login.
- **Allow-lists in the client.** Reads are `<path>/print` for a fixed list of menus (the five above plus the HotSpot menus), with validated property lists and exact-match filters. Writes are a separate list of five HotSpot commands with per-command attributes, refused unless the connection was opened with mutations allowed (section 8). Anything else is refused before it is sent.
- **One command at a time.** Each command has a timeout. A timeout, protocol error or unexpected reply closes the connection instead of reusing it. Sockets are always closed after each check.
- **Safe errors.** Errors are classified as unreachable, timeout, TLS (untrusted, expired, not yet valid, address mismatch, handshake failure), authentication, command refused, or protocol. Messages are fixed strings: no passwords, router messages or raw socket text.
- **No third-party client library.** `@fibercom/routeros-api` was evaluated and not used, for these reasons:
  - it maps every socket and TLS error to one generic exception
  - it falls back to plain TCP on 8728 when TLS options are missing
  - it depends on `ip`, which has an unpatched SSRF advisory
  - it publishes no source repository
  - it bundles DHCP and lease *mutation* helpers

  `node-routeros` and `routeros-client` are discontinued. The DSH client is about 300 lines, has no dependencies and is fully tested.

## 7. Stage 2 / 2A at a glance

| Capability | Code | State today |
| --- | --- | --- |
| Device verification against `/ip/hotspot/host` | `RouterOsDeviceVerifier` (`routeros.hotspot.ts`) | Off (`ROUTEROS_DEVICE_VERIFICATION_ENABLED=false`). The CHR has no HotSpot yet, so it would answer `HOTSPOT_NOT_CONFIGURED`. |
| Package → HotSpot mapping, preview | `buildProvisioningPlan`, `checkProfile` (`routeros.provisioning.ts`) | Preview works with the read-only account. The five profiles exist on the CHR. |
| Provision / reconnect / status / revoke | `RouterOsProvisioner`, `RouterOsGatewayProvider` | Writes off (`ROUTEROS_PROVISIONING_ENABLED=false`, `ROUTEROS_ALLOW_MUTATIONS=false`, and no `dsh_provision` account). |
| Wall-clock expiry, router cleanup, reconnection sweep | `lifecycle.worker.ts` (Stage 2A, section 16) | Runs at startup and every `WIFI_LIFECYCLE_INTERVAL_MS`. Separate from the payment worker. |
| Pass vs connectivity status | `connectivity.ts`, `purchase-status.ts` | "Connected" only when the router lists the login. |
| Admin and customer endpoints | `routes/wifi.ts`, `routes/payments.ts` | Provisioning and reconnect answer 409 while disabled. |

## 8. Two router accounts and what they can do

| | `dsh_api` (exists) | `dsh_provision` (proposed, not created) |
| --- | --- | --- |
| Group policy | `api,read` | `api,read,write` |
| Source address | `10.99.0.1/32` | `10.99.0.1/32` |
| Used for | health, device verification, status, preview, active list, cookie list | `user/add`, `user/set`, `user/remove`, `active/login`, `active/remove`, `cookie/remove` only |
| Created | yes | only after approval, and created **disabled** |

**RouterOS policies are not per-command permissions.** `write` lets an account change almost any configuration: firewall, addresses, interfaces, services (including re-enabling port 8728), DHCP, routes and scheduler scripts. It does not include `policy` (managing users and groups), `sensitive` (reading secrets), `reboot`, `ftp`, `ssh`, `winbox` or `web`. There is no RouterOS setting that limits an API account to HotSpot menus.

What limits the residual risk:
- **Source address:** the account only logs in from `10.99.0.1`, which is the host itself.
- **DSH client allowlist:** the client sends only the six commands in `MUTATION_COMMANDS`, each with its own attribute list. Values are printable text only, `.id` values must look like `*1A`, and anything else is refused before it is sent. No HTTP input is ever passed through as a command.
- **Separate credentials:** the read path never holds the write password, and `dsh_api` is not elevated.
- **Switches:** the account stays disabled until provisioning is approved.
- **Router-side audit:** add `/system logging add topics=account` to log logins and configuration changes.

The residual risk is that anyone who steals `ROUTEROS_PROVISION_PASSWORD` **and** runs code on the host can reconfigure the router. For production, the stronger design is **RADIUS**: DSH (or FreeRADIUS backed by DSH) authenticates HotSpot users and sends CoA/Disconnect messages, so DSH needs no RouterOS write account at all. Treat this as a recommendation to evaluate; it is not verified for this setup.

## 9. Device verification

A captive-portal MAC and IP are only a claim. `RouterOsDeviceVerifier` uses the read-only account to read `/system/identity`, `/ip/hotspot` and `/ip/hotspot/host`, filtered by the claimed MAC and IP. It returns `VERIFIED` only when every one of these holds:

1. The MAC is a valid unicast address and the IP is a valid dotted IPv4 address. The IP is required, because DSH never verifies by MAC alone, and never by IP alone.
2. A HotSpot server exists and is enabled (`ROUTEROS_HOTSPOT_SERVER` when set). Otherwise the result is `UNAVAILABLE HOTSPOT_NOT_CONFIGURED` or `HOTSPOT_SERVER_DISABLED`.
3. `HOTSPOT_CLIENT_SUBNETS` is configured. Otherwise the result is `UNAVAILABLE HOTSPOT_SUBNETS_NOT_CONFIGURED`.
4. The portal's `identity` claim, if any, equals the router identity. Otherwise `REJECTED ROUTER_IDENTITY_MISMATCH`.
5. Exactly one host entry has that MAC. None is `REJECTED NOT_ON_HOTSPOT`; more than one is `AMBIGUOUS_HOST`.
6. The entry is not bypassed (`HOST_BYPASSED`), and its `address` or `to-address` equals the claimed IP (`IP_MISMATCH`).
7. The IP is inside the hotspot subnets (`OUTSIDE_HOTSPOT_NETWORK`), and the entry belongs to the expected server (`WRONG_HOTSPOT_SERVER`).
8. `idle-time` and `host-dead-time` are within `ROUTEROS_HOST_MAX_IDLE_SECONDS` (default 300). Otherwise `UNAVAILABLE HOST_STALE`, which is retried later.
9. No other MAC holds the same IP. Otherwise `REJECTED IP_CONFLICT`.

The result records `mode: "routeros"` and `simulated: false`. The existing `verifyClaimedDevice` stores the time and `deviceVerifiedBy = "routeros"`. Router errors (unreachable, TLS, timeout) are `UNAVAILABLE`, so the device stays `CLAIMED`.

In RouterOS mode with verification switched off, the verifier always answers `UNAVAILABLE DEVICE_VERIFICATION_DISABLED`. The simulated verifier is never used in RouterOS mode. The provisioning service also refuses a session whose device was verified by anything other than the active gateway (`DEVICE_NOT_VERIFIED`).

## 10. Package mapping

The values come from `wifi_packages` and the session's purchase-time snapshot; nothing is invented.

| HotSpot field | Value |
| --- | --- |
| user `name` | `dsh-<session uuid without dashes>` |
| user `comment` | `dsh-session:<session uuid>`: the only correlation; no phone, email, payment or customer data |
| user `password` | 36 random hex characters, replaced before **every** DSH-initiated login (provision or reconnect); never stored, logged or returned |
| user `profile` | `wifi_packages.gateway_profile_name` (for example `dsh-standard`) |
| user `mac-address` | the router-verified device MAC, so the user only works on that device |
| user `limit-uptime` | Re-set before every DSH login to *uptime already used + seconds left until `expiresAt`*. At first login that is the full duration (for example `2h`). See section 16.2. |
| user `server` | `ROUTEROS_HOTSPOT_SERVER` when set |
| profile `shared-users` | must be `1` |
| profile `session-timeout` | must be set and at least the package duration |
| profile `rate-limit` | must equal `<upload>k/<download>k` when the package defines speeds (rx/tx from the router's side). Today every package has none, so none is required. |
| `limit-bytes-total` | not set: DSH packages have no data cap |

**Duration is wall-clock.** `expiresAt = activatedAt + duration`, which is what the customer was sold, and DSH is the authority for it. The lifecycle worker ends the session and removes the router user when it passes. Router-side limits are a backstop, not the source of truth: section 16.2 explains exactly what they do and don't guarantee while DSH is down.

DSH never creates or edits profiles. A missing or mismatched profile is a non-retryable rejection (`PROFILE_MISSING`, `PROFILE_SHARED_USERS_MISMATCH`, `PROFILE_SESSION_TIMEOUT_MISMATCH`, `PROFILE_RATE_LIMIT_MISMATCH`).

## 11. Lifecycle and the provisioning workflow

These states are derived from existing columns; no migration was needed.

| Stage 2 state | Existing data |
| --- | --- |
| `PAYMENT_CONFIRMED` | payment `SUCCESS`, session `PENDING_AUTHORIZATION` |
| `DEVICE_VERIFIED` | plus `device_identity_status = VERIFIED` and `device_verified_by` = the active gateway mode |
| `PROVISIONING_PENDING` | a `PENDING` row in `wifi_gateway_attempts` |
| `PROVISIONED` / `ACTIVE` | session `ACTIVE`, set only after the router lists the login |
| `EXPIRED` / `REVOKED` | session status |
| `PROVISIONING_FAILED` | session `FAILED`, or a failed attempt that is still retryable |

`activatePaidWifiSession` (unchanged structure, two new gates) runs these steps:

1. Phase A runs in one transaction with a row lock:
   - payment `SUCCESS`, amount matches, session state valid
   - **provider provisioning enabled** (otherwise `PROVISIONING_DISABLED`, and no attempt is recorded)
   - package active with a profile, MAC present, device `VERIFIED` **by this gateway**
   - record a `PENDING` attempt
2. Phase B, outside the transaction, calls `RouterOsProvisioner.provision`. On one provisioning-account connection it:
   1. re-checks the device live in the host table (same rules as section 9)
   2. checks the profile
   3. if the device is already logged in as this session's user, returns success without changing anything (`created: false`)
   4. refuses if the device is logged in as anyone else (`DEVICE_ALREADY_ACTIVE`)
   5. finds this session's user by exact name and comment and sets a new password, `disabled=no` and the remaining-time `limit-uptime`, or adds the user. More than one matching user is `DUPLICATE_ROUTER_USER`; a user bound to another MAC or profile is `ROUTER_USER_CONFLICT`.
   6. runs `/ip/hotspot/active/login` with user, password, MAC and IP
   7. reads `/ip/hotspot/active` and returns success only if the login is listed. Otherwise it fails with a retryable `LOGIN_NOT_CONFIRMED`.
3. Phase C records `ACTIVE` with `gateway_reference = routeros:<user>` and the expiry, or a failure (retryable failures keep the session waiting).

**Partial failures:** if the connection drops after the user is added, the next attempt finds the user by its comment and continues. If DSH fails after the router succeeded, the next attempt sees the login and succeeds idempotently. If the session was revoked while provisioning ran, the existing Phase C code revokes on the router again.

## 12. Revocation, expiry and reconciliation

All three are **DSH-first** since Stage 2A: DSH's own record is changed first, then the router is cleaned up. A router outage can therefore delay cleanup, but it can never keep a session alive in DSH.

- **Revoke** (`revokeWifiSessionAccess`, admin endpoint):
  1. In one transaction, with the session row locked, mark it `REVOKED` and audit `wifi.session.revoked`.
  2. Clean up the router as a `REVOKE` attempt in `wifi_gateway_attempts`:
     1. disable this session's user (by exact name **and** comment)
     2. remove cookies whose `user` is that name
     3. remove `/ip/hotspot/active` entries for that user
     4. remove the user
     5. remove any cookies created in the meantime
     6. read everything again; anything left over is a retryable `CLEANUP_INCOMPLETE`

  Outcomes are `REVOKED`, `ALREADY_INACTIVE` (a second call; it still finishes a pending cleanup) or `CLEANUP_PENDING` (DSH is revoked, the router is not clean yet). Other customers' users, logins and cookies, and administrative accounts, are never matched.
- **Expiry** (`expireDueWifiSessions`, lifecycle worker): the same steps with `EXPIRED`, for at most 200 `ACTIVE` sessions per pass whose `expiresAt` has passed. The row is re-checked under its lock (`onlyIfDue`), so two overlapping runs end each session once. The audit entry `wifi.session.expired` records `processedLateMs`: how long after `expiresAt` DSH actually acted (for example after a restart). `expiresAt` itself is never changed.
- **Pending cleanup** (`runRouterCleanupSweep`): an ended session still needs router cleanup when it has a successful `PROVISION` attempt in the current gateway mode and no successful `REVOKE` attempt. It is retried with backoff of 15 s, 30 s, 60 s, 120 s and then every 300 s until it succeeds. Each attempt is audited (`wifi.gateway.revoke.succeeded` / `failed`).
- **Never reactivated:** activation, reconnection and every worker require `status = ACTIVE` (or `PENDING_AUTHORIZATION` for first activation) under a row lock. `EXPIRED` and `REVOKED` are terminal. If a session ends while a reconnect is running, the reconnect cleans the router up again and reports `WITHDRAWN`.
- **Reconcile** (admin endpoint) compares DSH with the router status and reports one of:
  - `IN_SYNC_ACTIVE`
  - `ACTIVE_IN_DSH_NOT_LOGGED_IN_ON_ROUTER`
  - `ENDED_IN_DSH_PRESENT_ON_ROUTER`
  - `NOT_ACTIVE_IN_DSH_PRESENT_ON_ROUTER`
  - `IN_SYNC_NO_ROUTER_ENTRY`

  Its only automatic action is removing router entries for a session DSH has already ended, and only when provisioning is enabled. It never changes DSH state on the router's word.

## 13. Endpoints

**Admin** (ADMIN / SUPER_ADMIN, permission `wifi:manage_sessions`). None of these accepts a MAC, IP, profile or command from the request. Everything comes from the stored session and package. POST endpoints need the CSRF token. MACs are masked in responses.

| Method and path | Effect |
| --- | --- |
| `GET /api/v1/admin/wifi/sessions/:id/routeros/provisioning-preview` | Read-only plan, profile check, live device check and lifecycle |
| `POST /api/v1/admin/wifi/sessions/:id/routeros/verify-device` | Runs RouterOS verification for a `CLAIMED` device (read-only on the router) |
| `POST /api/v1/admin/wifi/sessions/:id/routeros/provision` | `activatePaidWifiSession`; **409 `PROVISIONING_DISABLED`** while switched off |
| `POST /api/v1/admin/wifi/sessions/:id/routeros/reconnect` | Logs a still-valid `ACTIVE` session's device back in (section 16.3). 200, or 502 when the router attempt failed. Never extends the pass. |
| `POST /api/v1/admin/wifi/sessions/:id/routeros/reconcile` | Comparison report (section 12) |
| `POST /api/v1/admin/wifi/sessions/:id/routeros/revoke` | DSH-first revoke. 200 when the router is clean, **202** when DSH is revoked and router cleanup is still pending |
| `GET /api/v1/admin/gateway/routeros/active-sessions` | DSH-owned logins only (`dsh-` + 32 hex characters), MACs masked |

Customers and staff get 403; anonymous requests get 401. With the simulated gateway these endpoints answer 409 `GATEWAY_NOT_ROUTEROS`.

**Customer** (Stage 2A). Both need the CSRF token and are rate-limited (30 per IP per window). Neither accepts a MAC: the device is the one DSH verified.

| Method and path | Who |
| --- | --- |
| `POST /api/v1/wifi/guest/purchase/reconnect` | The holder of the guest-checkout cookie for that purchase |
| `POST /api/v1/wifi/purchases/:paymentId/reconnect` | The signed-in owner of the purchase; anyone else gets 404 |

They answer 200 with `{ outcome, connected, expiresAt }`, or 409 with a friendly message for `PASS_EXPIRED`, `INVALID_SESSION_STATE`, `OPERATION_IN_PROGRESS`, `PROVISIONING_DISABLED` or `RECONNECT_NOT_SUPPORTED`.

## 14. Switches, environment variables and testing

| Variable | Default | Meaning |
| --- | --- | --- |
| `ROUTEROS_DEVICE_VERIFICATION_ENABLED` | `false` | Read the host table to verify claimed devices |
| `ROUTEROS_PROVISIONING_ENABLED` | `false` | Allow the RouterOS provider to provision and reconnect; alone this is a **dry run** |
| `ROUTEROS_ALLOW_MUTATIONS` | `false` | Hard switch for any write; needed together with the line above |
| `ROUTEROS_PROVISION_USERNAME` / `_PASSWORD` | unset | Separate account. Refused if it is `admin`, the same user as `ROUTEROS_USERNAME`, or the same password as `ROUTEROS_PASSWORD`. |
| `ROUTEROS_HOTSPOT_SERVER` | unset | Expected HotSpot server name |
| `ROUTEROS_HOST_MAX_IDLE_SECONDS` | `300` | Host entries idle longer than this are stale |
| `HOTSPOT_CLIENT_SUBNETS` | unset | Required for verification (already used by the captive portal) |
| `WIFI_LIFECYCLE_INTERVAL_MS` | `30000` | Lifecycle worker period (expiry, cleanup, reconnection). Values under 5000 fall back to the default. |

Credentials existing never enables anything. The health endpoint and `routeros:check` report these switches.

**Tests.** Every RouterOS test uses a stateful **fake** RouterOS (`backend/scripts/lib/fake-routeros.ts`) over real TLS, with rolled-back transactions on the `dsh_gateway_test` database. The real CHR is never written to by any test.

- `npm run test:routeros-provisioning --workspace=@dsh/backend` (12 tests): verification outcomes, flags and accounts, the command allowlist and injection attempts, mapping, provisioning, duplicates and revocation, disabled and dry-run modes, partial-failure recovery, unreachable/TLS/timeout failures, admin RBAC and CSRF, simulated-gateway regression.
- `npm run test:wifi-lifecycle --workspace=@dsh/backend` (13 tests, Stage 2A): reconnection (new IP, session-timeout logout, duplicates and concurrency, refusals after expiry or revocation, conflicting or absent devices, router down), exact wall-clock expiry with repeated and overlapping runs, router offline at expiry, restart after expiry, MAC-cookie creation/expiry/removal and isolation, the documented cookie-login overrun, credential rotation and secrecy, pass-vs-connectivity status, reconnect endpoint authorisation.

**A fake-router pass is not proof of real-router behaviour.** The fake models RouterOS as documented (section 16.4 lists what the documentation does not state). Those points must be confirmed on the lab CHR during the approved live test.

**Manual router changes:** the proposed commands are in [ROUTEROS_STAGE2_PROPOSED_COMMANDS.md](ROUTEROS_STAGE2_PROPOSED_COMMANDS.md). Only group B (the five profiles) has been run, by hand.

## 15. Housekeeping notes

- `~/.local/share/dsh-chr-pki/` holds the **root CA private key** (`dsh-root-ca.key`) next to the CA certificate the backend reads. The backend only reads the certificate. Still, consider moving the CA key offline (an encrypted USB stick or password manager) once you don't need to issue new router certificates.
- Re-issue the router certificate before `Mar 27 2029` (its current expiry).

## 16. Stage 2A: session lifecycle hardening

Sources: MikroTik RouterOS manual, HotSpot chapters (User, User profile, Active, Cookie, Server profile). The pages consulted describe RouterOS 7 generally (current edition 7.26), not 7.24.8 specifically. Anything marked *not documented* below must be confirmed on the lab CHR.

### 16.1 Four different clocks

| Setting | What RouterOS documents | Is it wall-clock? |
| --- | --- | --- |
| profile `session-timeout` | Time after which a user is logged out. *The user can log in again.* Applies to one login. | No |
| user `limit-uptime` | Total time the user can be logged in, **over all sessions**. When reached, the user is logged out and cannot log in. Offline time does not count. | No |
| profile `mac-cookie-timeout` | How long a MAC cookie stays valid for automatic login (default 3d) | No; *whether a cookie login refreshes it is not documented* |
| DSH `expiresAt` | `activatedAt + package duration`, fixed at activation, never changed | **Yes**, and it is the authority |

None of the router settings is a wall-clock deadline. They are not interchangeable, and none of them alone enforces DSH's expiry.

### 16.2 Wall-clock enforcement design

1. **DSH is the authority.** The lifecycle worker ends every session whose `expiresAt` has passed and removes its router user, cookies and logins (section 12). A fresh login, a reconnect, a worker run or a restart never changes `expiresAt`.
2. **Router backstop for DSH-initiated logins.** Before every login DSH makes (first provision or reconnect), it sets the user's `limit-uptime` to *uptime already used + seconds left until `expiresAt`*. Uptime only grows while logged in, so a login that then stays up continuously is logged out by the router at or before `expiresAt`, **even if DSH is down**. A reconnect with less than 30 seconds left is refused (`PASS_EXPIRED`).
3. **Profile `session-timeout`** stays equal to the package duration. It ends any single login no later than one full duration after it started.

**Can DSH enforce wall-clock expiry while the backend is unavailable? Only partly.**

- **Guaranteed:** a login DSH started ends at or before `expiresAt` without DSH.
- **Not guaranteed:** logins the router starts by itself from a cookie (`mac-cookie` or `cookie` in the server profile's `login-by`). They don't go through DSH, so `limit-uptime` still holds the value from DSH's last login. A device that was offline for *T* and comes back by cookie login while DSH is down can stay online up to *T* past `expiresAt`. Test C3 demonstrates this. When DSH comes back, the next worker pass ends it.
- **To make new logins fail-closed while DSH is down,** turn off router-side cookie logins: server-profile `login-by=http-chap` without `cookie` or `mac-cookie` (proposed in group C). Then every new login must come from DSH, and DSH refuses expired passes.
- **Recommended production design: RADIUS.** DSH (or FreeRADIUS backed by DSH) answers each login with `Session-Timeout` = seconds left until `expiresAt` and sends Disconnect/CoA at expiry. That gives exact wall-clock enforcement for every login method, and needs no RouterOS write account.

### 16.3 Reconnection of an already ACTIVE pass

A phone that sleeps or wanders off is logged out by `keepalive-timeout` (2m on the DSH profiles) while its pass is still valid. DSH logs it back in, and the customer doesn't pay again.

- **Triggers:** the lifecycle worker's reconnect sweep (automatic), the customer endpoints and the admin endpoint (section 13).
- **The sweep** reads the router (read-only) for every valid `ACTIVE` session provisioned in this gateway mode and records what it sees: `CONNECTED`, `READY` (back on the hotspot, not logged in), `NOT_PRESENT` or `CONFLICT`. It only acts on `READY`, and only when provisioning is enabled.
- **Checks before any write** (`reconnectWifiSession` → `RouterOsProvisioner.reconnect`):
  1. Session `ACTIVE` under a row lock, payment `SUCCESS`, not expired or revoked, at least 30 s left.
  2. One reconnect at a time per session: a pending `UPDATE` attempt makes a second request answer `OPERATION_IN_PROGRESS`. Two requests at once produce one login.
  3. The router finds the device **by its verified MAC** in `/ip/hotspot/host`: exactly one entry, not bypassed, not stale, inside the hotspot subnets, on the expected server. The IP may have changed (new DHCP lease), so the router's IP is used. A different MAC on the old IP is never accepted. If the customer's request claims an IP, it must match.
  4. Not already logged in as this user (if it is, the result is `ALREADY_CONNECTED` and nothing is written). The MAC is not logged in under another user (`DEVICE_ALREADY_ACTIVE`). This user is not logged in on another device (`USER_ACTIVE_ON_OTHER_DEVICE`).
  5. The router user must already exist with this session's name, comment, MAC and profile. It is **never re-created** on reconnect (`ROUTER_USER_MISSING`), and two matching users are refused (`DUPLICATE_ROUTER_USER`).
- **The write:** a new password, `disabled=no`, the remaining-time `limit-uptime`, then `/ip/hotspot/active/login`, confirmed by reading `/ip/hotspot/active`. The stored `clientIp` is updated if it changed; `expiresAt` is not touched.
- **Audit:** `wifi.gateway.reconnect.succeeded`, `failed` or `withdrawn`.

### 16.4 MAC cookies

**Documented:**
- `/ip/hotspot/cookie` lists cookies for both the `cookie` and `mac-cookie` login methods, with `user`, `mac-address` and `expires-in`.
- Removing a cookie entry makes the device log in again.
- A MAC cookie is removed when the user logs out from the status page.
- The user-profile default is `add-mac-cookie=yes`, but the server-profile default `login-by` is `cookie,http-chap`, which does **not** include `mac-cookie`. So a MAC cookie only logs a device in when the server profile lists `mac-cookie`.

**Not documented:** whether removing a user removes its cookies; whether a cookie login refreshes `expires-in`; whether a cookie can log in a user that no longer exists or is disabled; what happens to active logins when a user is disabled.

**What DSH does, assuming the worst case for every undocumented point:**
- Cookies are tied to a session only through the cookie's `user` field, which equals the session's unique router user name. DSH never removes a cookie by MAC alone.
- Revoke and expiry **disable** the user first (so no cookie can log it in), remove its cookies, remove its active logins, remove the user, remove cookies again, then re-read. Leftovers make the cleanup retry. Test C2 runs this against a fake router where cookies outlive their user.
- Other customers' cookies are never matched (test C1).
- An IP change doesn't matter: cookies and DSH reconnection both key on the MAC.

**Recommendation:** keep `add-mac-cookie=yes` on the profiles; it is harmless when unused. Leave **`mac-cookie` and `cookie` out of the server profile's `login-by`** (group C, `login-by=http-chap`). Reconnection then always goes through DSH, which checks expiry, revocation and device ownership first.
- **Customer experience:** a returning phone is logged back in by the reconnect sweep (within one worker interval, 30 s by default) or immediately when the portal calls the reconnect endpoint. It doesn't happen instantly at the router, and it doesn't happen while DSH is down.
- **If instant router-side reconnection matters more** than fail-closed expiry, enabling `mac-cookie` is a deliberate trade-off. Accept the overrun described in 16.2, or move to RADIUS.

### 16.5 Credentials

- The router password is 36 random hex characters, generated for **each** DSH-initiated login, sent only to the router, and never stored, logged, returned or put in a comment. Test K1 checks the database, the audit log and console output.
- **This is compatible with every path:**
  - Cookie login needs no password.
  - Backend re-login (reconnect, a retry after a partial failure, recovery after a restart) sets a fresh password with `user/set` and logs in with it in the same operation, so DSH never needs an old password back.
- **No encrypted credential storage was needed, so there is no migration.** If a future flow needed the customer to type a router password themselves, that would need encrypted storage with its own key. Nothing does today.

### 16.6 Lifecycle worker reliability

- **Separate from the payment worker.** It starts with the backend, runs an immediate **startup recovery pass**, then repeats every `WIFI_LIFECYCLE_INTERVAL_MS` (30 s by default, at least 5 s).
- **Each pass:** expire due sessions → retry pending router cleanups → reconnect sweep.
- **No overlap within the process:** a pass that is still running is awaited, not duplicated.
- **Safe with more than one process:** expiry re-checks each row under `FOR UPDATE` and only acts if the session is still `ACTIVE` and due, so a session is ended and audited once. Router operations go through `wifi_gateway_attempts`, whose partial unique index allows one `PENDING` attempt per session and operation (provision, reconnect, revoke).
- **Router down:** sessions still end in DSH immediately. Cleanup becomes `CLEANUP_PENDING` and is retried with backoff. Nothing is extended because the router or backend was unavailable.
- **Restart after downtime:** the startup pass ends everything that expired meanwhile. `processedLateMs` in the audit log shows how late.
- **Limitation:** connectivity observations (16.7) are cached in process memory for 2 minutes. With more than one backend process, each has its own view until its own sweep runs.

### 16.7 Pass validity versus connectivity

The purchase status (`GET` guest and account purchase status) now returns two separate fields:

- `access.pass`: `NOT_STARTED`, `PENDING`, `VALID`, `EXPIRED`, `REVOKED` or `FAILED`. This comes from DSH.
- `access.connectivity`: `CONNECTED`, `TEMPORARILY_DISCONNECTED`, `RECONNECTING` (a reconnect is in progress), `UNKNOWN` (no recent router observation) or `SIMULATED`. This comes **only from what the router reported** in the last 2 minutes.

`realInternet` is true only when the pass is `VALID`, the gateway is not simulated **and** connectivity is `CONNECTED`. An `ACTIVE` row alone never shows "connected". The account page label changed from "Connected" to "Pass active".

### 16.8 Requirements before the live provisioning test

All of these need your explicit approval. None has been done.

1. Group C network built on the lab CHR: a customer interface, DHCP, the HotSpot server with `login-by=http-chap` (no cookie methods), walled garden for the portal only, and `HOTSPOT_CLIENT_SUBNETS` / `ROUTEROS_HOTSPOT_SERVER` set to match.
2. Group A: `dsh_provision` created **disabled**, then enabled only for the test window. `dsh_api` unchanged.
3. `.env.local`: `ROUTEROS_DEVICE_VERIFICATION_ENABLED=true`, then `ROUTEROS_PROVISIONING_ENABLED=true` and `ROUTEROS_ALLOW_MUTATIONS=true` only for the test.
4. One test device with a known MAC and a sandbox payment. Then confirm on the real CHR each point the fake router can't prove:
   - `active/login` works with `api,read,write`
   - `limit-uptime` set below the used uptime is accepted
   - what happens to cookies when a user is disabled and when it is removed
   - whether a cookie login refreshes `expires-in`
   - keepalive logout, then reconnect with a new IP
   - revoke and expiry leave no user, login or cookie behind
5. Afterwards, disable `dsh_provision` and set both provisioning switches back to `false` until production is approved.
