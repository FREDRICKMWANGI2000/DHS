# M-Pesa (Daraja) sandbox setup

DSH takes Wi-Fi payments through Safaricom's **Lipa na M-Pesa Online (STK Push)** API. This version supports the **sandbox only**. The backend has no production mode and refuses `MPESA_ENVIRONMENT=production`. Sandbox payments move no real money.

## How a payment works

1. A signed-in customer chooses a package on `/connect`, enters their M-Pesa number and confirms.
2. The backend reads the price from `wifi_packages` (the browser never sends an amount). It creates the Wi-Fi session, payment and payment attempt, then sends the STK Push.
3. Safaricom acknowledges the request and returns a `CheckoutRequestID`. **An acknowledgement is not a payment.** The payment stays `PENDING`.
4. The customer enters their PIN. Safaricom then POSTs the result to `MPESA_CALLBACK_URL`.
5. The callback is stored, but it is only a claim. The backend asks Safaricom directly (STK Query, using the stored `CheckoutRequestID`). Only a successful query answer marks the payment `SUCCESS`.
6. The paid session is handed to the gateway provisioning service. Today that is the **simulated** gateway: no router is contacted and no real internet access is granted.

A background reconciler also queries every pending payment on a backoff schedule (25 s, then 20 s, 30 s, 1 min, 2 min, 5 min, then every 10 min). A missing or blocked callback therefore delays confirmation but never loses it. All of its state is in PostgreSQL, so restarting the backend loses nothing.

Two situations are held for a person to check, and never failed automatically:

- **Unanswered requests.** If Safaricom's answer to the STK Push is lost (for example a timeout), the payment stays pending for 5 minutes and is then flagged for review. During that window the customer can't trigger a second prompt.
- **Conflicting or overdue payments.** A callback whose amount, phone number or request ID doesn't match what DSH sent is flagged for review. So is any payment still unresolved after 24 hours.

`GET /api/v1/admin/payments/mpesa/status` (admins only) shows configuration problems by variable name and the number of pending and flagged payments.

## 1. Create a sandbox app

1. Sign in at <https://developer.safaricom.co.ke> and open **My Apps**.
2. Create an app with **Lipa Na M-Pesa Sandbox** (M-Pesa Express) enabled.
3. Open the app and copy its **Consumer Key** and **Consumer Secret**. These belong to your account: keep them in `.env.local` only.

## 2. Shortcode and passkey

On the Daraja portal, open **APIs → M-Pesa Express → Simulate**. It shows Safaricom's published sandbox test values:

- **Business shortcode:** `174379` (a test paybill)
- **Passkey:** the long test passkey shown there

These are shared test values, not your secrets, but keep them in `.env.local` like everything else. With a real paybill you would use your own shortcode and the passkey Safaricom issues for it. That is a production step and isn't supported yet.

## 3. Callback URL and HTTPS tunnel

Safaricom's servers have to reach your callback, so it needs a **public HTTPS** address. `localhost`, private addresses like `192.168.x.x`, and placeholders like `example.com` are refused by the backend's configuration check.

For local development, run an HTTPS tunnel that forwards to the backend on port 4000, for example Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:4000`) or ngrok (`ngrok http 4000`). The tool prints an `https://…` address. Set:

```
MPESA_CALLBACK_URL=https://<your-tunnel-address>/api/v1/payments/mpesa/callback
```

The path must be exactly `/api/v1/payments/mpesa/callback`. It is the one API route without CSRF protection: Safaricom can't send a CSRF token, and nothing on that route trusts the caller.

Leave the tunnel running only while you test. Anyone who knows the address can reach your local backend through it.

## 4. Configure `.env.local`

```
MPESA_ENVIRONMENT=sandbox        # MPESA_ENV=sandbox also works
MPESA_CONSUMER_KEY=<from step 1>
MPESA_CONSUMER_SECRET=<from step 1>
MPESA_SHORTCODE=174379
MPESA_PASSKEY=<sandbox passkey from step 2>
MPESA_TRANSACTION_TYPE=CustomerPayBillOnline
MPESA_CALLBACK_URL=https://<tunnel>/api/v1/payments/mpesa/callback
```

Restart the backend. Its startup log shows one of these lines:

- `M-Pesa sandbox reconciler running every 15s`: the configuration passed.
- `M-Pesa checkout disabled (…)`: the line lists missing or invalid variables by name, never their values.

While checkout is disabled, `/connect` keeps the assisted "Choose this pass" flow.

## 5. First sandbox payment

1. Sign in as a customer and open `/connect`. The cards now say **Buy with M-Pesa**.
2. Choose a pass and enter a phone number that the sandbox can prompt. The Daraja simulator lists the sandbox test MSISDN (commonly `254708374149`), or use your own Safaricom line if your sandbox app allows it.
3. Approve the prompt. The checkout shows **Payment: confirmed**, then **Wi-Fi access**. Without a captive portal the access step says the device hasn't been identified yet. This is expected: see the limitation below.

## Current limitation: device identity

Internet access is granted per device (MAC address). The captive portal that identifies the customer's device isn't built yet. Until it is, a confirmed payment leaves the session waiting for its device (`PENDING_AUTHORIZATION`). DSH never guesses a MAC address. When the captive portal supplies the MAC, the same handoff activates the session through the gateway, as the automated tests show.

## Tests

`npm run test:mpesa --workspace=@dsh/backend` runs the payment tests against a migrated test database. They use a scripted stand-in for Safaricom and never contact the sandbox, so passing tests are not sandbox transactions.
