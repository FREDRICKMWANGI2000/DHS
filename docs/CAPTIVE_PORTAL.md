# DSH captive portal and guest checkout

This document covers how customers on the DSH Wi-Fi network buy a pass without an account. It also covers what has to be configured on a MikroTik HotSpot so that this works on real hardware.

> **Status (December 2026).**
>
> - **Built and covered by automated tests:**
>   - the portal page, guest checkout, pay-for-someone-else, the device claim and verification contract, the guest status API, and rate limits and CSRF
>   - the database guarantees: the receiving device can't change, one payment per session, one active session per device
> - **Simulated:**
>   - Wi-Fi activation (the simulated gateway)
>   - device verification (no router is queried). By default the backend says it *cannot* verify devices, so paid guests wait honestly.
> - **Not yet tested on hardware:**
>   - every RouterOS command and the `login.html` template below
>   - the walled garden
>   - the post-payment login handoff
>
> These are marked **UNTESTED**. Nothing here has been run against MikroTik CHR or a physical access point.

## 1. The two network paths

Captive portal traffic and the M-Pesa callback take completely different paths. Keep them apart.

```
Customer phone ──Wi-Fi──▶ Access point ──▶ MikroTik HotSpot (CHR) ──LAN──▶ DSH portal (Next.js :3000)
   (no internet yet)                        walled garden allows             └─/api/v1 proxy─▶ backend :4000
                                            only the portal host

Safaricom Daraja ──HTTPS──▶ Cloudflare Tunnel ──▶ backend :4000 /api/v1/payments/mpesa/callback
   (public internet)         (callbacks only)
```

- **Portal path.**
  - Customers reach the portal over the hotspot LAN, before they have internet. The portal must not depend on any public host.
  - The Next app proxies `/api/v1/*` to the backend (`BACKEND_URL`), so the browser talks to one origin, and one walled-garden entry covers both the pages and the API.
- **Callback path.**
  - Safaricom needs a public HTTPS URL. The Cloudflare tunnel exposes only the callback route (see `docs/MPESA_SANDBOX.md`).
  - Customers never use the tunnel, and the callback never decides a payment by itself: STK Query does.

## 2. Configuration

### Frontend (Next.js)

| Variable | Value for the hotspot LAN |
| --- | --- |
| `BACKEND_URL` | `http://127.0.0.1:4000` (where the Next server reaches the backend) |
| `NEXT_PUBLIC_API_URL` | `/api/v1` (the browser stays on the portal origin) |
| `NEXT_PUBLIC_DSH_WEBSITE_URL` | optional. By default "Explore DSH Services" opens `/services` on the same host. |

### Backend

| Variable | Value for the hotspot LAN |
| --- | --- |
| `PORTAL_URL` | the origin customers see, e.g. `http://10.5.50.2:3000`. It is added to the CORS and CSRF allowed origins. |
| `TRUST_PROXY_HOPS` | `1` when requests arrive through the Next proxy, so rate limits see the client IP |
| `HOTSPOT_ROUTER_HOSTS` | the router address(es) whose `/login` page may be used, e.g. `10.5.50.1`. If it is empty, any router login URL sent by the browser is refused. |
| `HOTSPOT_CLIENT_SUBNETS` | the hotspot pool, e.g. `10.5.50.0/24`. Claimed IPs outside it are refused. |
| `GATEWAY_SIMULATED_HOTSPOT_HOSTS` | **development only** (refused in production): pretend hotspot devices for the simulator, e.g. `02:00:00:00:00:01=10.5.50.10` |

All values are validated at use. An invalid value makes guest checkout answer `503 PORTAL_NOT_CONFIGURED`, and the variable name (never its value) is logged.

> **Binding note:** in local development both dev servers listen on all interfaces (`*:3000`, `*:4000`), so they are already reachable from other machines on the same LAN. On the real hotspot network, restrict `:4000` to localhost or the management network with a host firewall rule when you deploy. This milestone deliberately did not change any firewall rules.

## 3. Redirect contract (router → portal)

The router's HotSpot `login.html` sends the browser to:

```
http://<portal>/hotspot?mac=$(mac-esc)&ip=$(ip)&login=$(link-login-only-esc)&dst=$(link-orig-esc)&identity=$(identity)
```

| Parameter | MikroTik variable | Validation (backend `parsePortalContext`) |
| --- | --- | --- |
| `mac` | `$(mac)` | Required. Normalised to `AA:BB:CC:DD:EE:FF`. All-zero, broadcast and multicast are refused. |
| `ip` | `$(ip)` | IPv4 only (HotSpot is IPv4-only). Must be inside `HOTSPOT_CLIENT_SUBNETS` when that is set. |
| `login` | `$(link-login-only)` | http(s), path exactly `/login`, no credentials, query or fragment, and host[:port] in `HOTSPOT_ROUTER_HOSTS`. Anything else is refused, so there is no open redirect. |
| `dst` | `$(link-orig)` | Kept only if it is http(s) without credentials. Shown as "continue" only after **real** (non-simulated) activation. |
| `identity` | `$(identity)` | `[A-Za-z0-9 ._-]{1,64}`. Use a router identity without spaces so it needs no escaping. |

The other parameters (`chap-id`, `chap-challenge`) are not used. DSH never asks the browser to submit a HotSpot password (see §6).

On arrival, `/hotspot`:
1. stores the context in `sessionStorage` (this tab only)
2. removes the parameters from the address bar so the MAC doesn't stay in history
3. sends the context with the purchase, where the backend validates it again

Error responses name the field (`details.field`) but never echo the value. Logs and audit rows only contain a masked MAC (`AA:BB:••:••:••:FF`).

### Example `login.html` (UNTESTED)

Upload it to the HotSpot's HTML directory on the router, replacing the default `login.html`. `10.5.50.2:3000` stands for the DSH portal's address on the hotspot LAN.

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>DSH Wi-Fi</title>
  <meta http-equiv="refresh" content="0; url=http://10.5.50.2:3000/hotspot?mac=$(mac-esc)&amp;ip=$(ip)&amp;login=$(link-login-only-esc)&amp;dst=$(link-orig-esc)&amp;identity=$(identity)">
</head>
<body>
  <p>Opening DSH Wi-Fi…
    <a href="http://10.5.50.2:3000/hotspot?mac=$(mac-esc)&amp;ip=$(ip)&amp;login=$(link-login-only-esc)&amp;dst=$(link-orig-esc)&amp;identity=$(identity)">Continue</a></p>
</body>
</html>
```

## 4. Walled garden (UNTESTED)

Before payment, a customer may reach **only** the DSH portal host. Never add `dst-host=*` or broad wildcards.

```
# Allow the portal by address (works even without DNS):
/ip hotspot walled-garden ip add action=accept dst-address=10.5.50.2 protocol=tcp dst-port=3000 comment="DSH portal"
# Optional friendly name, resolved by the router's own DNS:
/ip dns static add name=portal.dsh.lan address=10.5.50.2
/ip hotspot walled-garden add action=allow dst-host=portal.dsh.lan comment="DSH portal"
```

### What this entry makes reachable before payment

These all work because they are on the same host and use only `/api/v1` through the proxy:

- the portal (`/hotspot`), package list (`GET /api/v1/wifi/packages`), checkout availability, anonymous CSRF (`GET /api/v1/auth/csrf`), guest purchase and guest status
- the DSH website pages, served by the same Next app: `/`, `/services` (catalogue from `/api/v1/services`), `/tools` (tools run in the browser), `/terms`
- sign-in and registration pages

Fonts and images are self-hosted (next/font, `/public`). No third-party host is needed.

### What still needs internet or an account

- WhatsApp links (`wa.me`) used to order services, and the email verification links that open from a mail app. These need internet. **Do not** whitelist WhatsApp or mail domains for this.
- `/account`, `/portal` and receipts need a signed-in session. They load on the same host, but signing in doesn't grant Wi-Fi.
- If `NEXT_PUBLIC_DSH_WEBSITE_URL` points to another host, that host (and its assets and APIs) needs its own deliberate entries. The portal return banner only works on the same origin.

## 5. Guest identity and security model

- **No fake accounts.**
  - A guest purchase is a `wifi_sessions` row with `customer_id = NULL`, plus a `guest_checkouts` row (one per session).
  - The guest checkout row holds the SHA-256 of a 32-byte random capability token, an expiry (36 h) and the router context.
- **Where the token lives.**
  - The token lives in an HttpOnly cookie, `dsh_guest_checkout`, with `SameSite=Lax` and `Path=/api/v1/wifi/guest`. It is never in a response body, a URL, `localStorage` or a log. JavaScript can't read it, so injected scripts can't steal it.
  - Repeating the same request (same `clientRequestId`, same device) rotates the token. A payment ID alone gives nothing (`/wifi/purchases/:id` requires the owning account). A phone number is never proof of anything.
- **Plain-HTTP trade-off.**
  - On the hotspot LAN the portal is plain HTTP (no public certificate for a LAN address), so the cookie is not `Secure` and could be observed on that LAN.
  - It only lets someone read the status of one purchase, for 36 h. It can't move the purchase to another device: the device is fixed in the database, and a trigger refuses changes.
  - If the portal later runs on HTTPS, the cookie becomes `Secure` automatically (`secure: req.secure`).
- **CSRF.** Guests use the existing anonymous CSRF binding. No CSRF exemptions were added. The portal origin is allowed through `PORTAL_URL`.
- **Rate limits.**
  - guest purchases: 15 per IP, plus 6 per device MAC and 6 per payer phone
  - status polling: 900 per IP
  - one open prompt per device and per payer at a time
- **Pay for someone else.**
  - The STK Push goes to the payer's number (`payment_attempts.phone_number`). It is also recorded as `payments.payer_phone_number`, with `payer_relationship = OTHER`.
  - The recipient's number stays on the session. Only the session's device is ever provisioned. The payer's phone gets nothing.
- **Optional claim to an account.** Not implemented. A guest can sign in for receipts, but a guest purchase is not yet attached to an account.

## 6. Device identification

The MAC and IP from the redirect are a **claim** (`device_identity_status = CLAIMED`). They are never treated as verified until the gateway confirms them.

| State | Meaning |
| --- | --- |
| `NOT_PROVIDED` | No device: an account purchase made outside the hotspot |
| `CLAIMED` | The portal reported this MAC. Waiting for the gateway. |
| `VERIFIED` | The gateway confirmed the device. The database requires who verified it and when. |
| `REJECTED` | The gateway says the device isn't on the hotspot, or its IP doesn't match |

The lifecycle is:

1. Guest checkout, then `PENDING_PAYMENT`.
2. STK Push, callback, then STK Query decides `SUCCESS`.
3. `PENDING_AUTHORIZATION`, then **device verification**.
4. `activatePaidWifiSession()` runs, then `ACTIVE`.

Payment success never depends on the device: a paid customer whose device can't be verified yet keeps the payment and sees "Waiting for device verification". The activation sweep re-checks claimed devices every minute.

`activatePaidWifiSession()` itself refuses any session whose device isn't `VERIFIED` (`DEVICE_NOT_VERIFIED`). The database allows only one `ACTIVE` session per MAC.

### Verifiers

- `NoVisibilityDeviceVerifier` (the default): always "can't verify" (`NO_ROUTER_VISIBILITY`). It never pretends to verify.
- `SimulatedDeviceVerifier`: development and tests only. It checks a fixture list (`GATEWAY_SIMULATED_HOTSPOT_HOSTS`), and its results are labelled simulated everywhere.
- **RouterOS verifier (future, UNTESTED plan).** Over the API-SSL management connection:
  - `/ip/hotspot/host/print ?mac-address=<mac>` must exist on the expected server (`HOTSPOT_ROUTER_HOSTS` and identity), with `address` equal to the claimed IP inside `HOTSPOT_CLIENT_SUBNETS`
  - `/ip/hotspot/active/print ?mac-address=<mac>` must have no conflicting active session

### Post-payment login (future, UNTESTED plan)

The RouterOS provider logs the verified device in server-side with `/ip/hotspot/active/login ip=<ip> mac-address=<mac> user=<per-session user>`, where the user is created with the package's profile. No password ever reaches the browser, which avoids `http-pap`'s clear-text form.

The customer page then shows "Wi-Fi access activated". Only for real activation, it shows "continue" to the `dst` URL.

## 7. Trying it locally (simulator, no router)

1. In `.env.local`, add `GATEWAY_SIMULATED_HOTSPOT_HOSTS=02:00:00:00:00:01=10.5.50.10`. If you also want the router login URL accepted, add `HOTSPOT_ROUTER_HOSTS=10.5.50.1`.
2. Restart the backend.
3. Open `http://localhost:3000/hotspot?mac=02:00:00:00:00:01&ip=10.5.50.10&login=http%3A%2F%2F10.5.50.1%2Flogin&identity=DSH-Hotspot`.
4. Buy a pass with the sandbox test number. After STK Query confirms the payment, the simulator "verifies" that device and the simulated gateway activates it. Every screen says it is simulated, and no internet is granted.

Without step 1, the payment completes and the page stays on "Waiting for device verification". That is the correct behaviour when the router can't be asked.

## 8. What needs real CHR and an access point

- the redirect from a real HotSpot `login.html`, and the captive-portal browsers on Android, iOS and Windows
- walled-garden behaviour, including DNS and HTTPS probes from phones
- the RouterOS device verifier and RouterOS provisioning provider (not implemented)
- the hotspot server-side login, profile, rate-limit and expiry enforcement
- reaching the portal from the hotspot LAN, and the host firewall for `:4000`
