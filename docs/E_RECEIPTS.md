# E-receipts by SMS

After a payment succeeds, DSH issues a receipt and texts the customer a private link to it.

## Flow

1. The payment flow marks `payments.status = 'SUCCESS'` (the M-Pesa STK callback, once it is built).
2. **After that transaction commits**, it calls `handlePaymentSucceeded(paymentId)` from
   `backend/src/services/receipts/receipt.service.ts`.
3. That creates one `receipts` row per payment (idempotent: later calls return the same receipt and
   send nothing) with a snapshot of what was paid for, the amount, the M-Pesa reference and the phone.
4. It texts: `DSH: KES 30 received for Wi-Fi pass - Standard (2 hours). M-Pesa TQ12AB34CD. Receipt: https://<site>/r/<token>`
   The text is kept GSM-7 and within 160 characters, so it bills as one SMS.
5. The customer opens `/r/<token>`. The page reads `GET /api/v1/receipts/:token` and can be saved as a PDF.

## Security

- The token is 128 random bits; only its SHA-256 hash is stored (`receipts.access_token_hash`).
- `GET /api/v1/receipts/:token` is public but rate-limited per IP (60 per 15 minutes), sends
  `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`, and returns
  the same 404 for unknown and malformed tokens. The page is also `noindex` / `no-referrer`.
- The receipt shows a masked phone (`+254 7•• ••• 999`), never the full number.
- Staff with `payments:manage` can re-send: `POST /api/v1/payments/:id/receipt/resend`. Re-sending
  rotates the token (the old link stops working), is audited (`receipt.sms_resent`) and is capped
  at 5 SMS per receipt.
- A reversed payment's receipt stays viewable but is clearly marked **Reversed**.

## SMS provider

No gateway is chosen yet. `SMS_PROVIDER` selects the transactional sender:
unset = not sent (the receipt is marked `FAILED / SMS_UNAVAILABLE` and can be re-sent later);
`console` = printed to the backend console (development only). A live gateway (e.g. Africa's
Talking) implements `SmsDeliveryProvider.sendMessage` and is returned by `getTransactionalSmsProvider()`.

## Trying it locally

```bash
npm run receipts:demo --workspace=@dsh/backend -- --phone 07XXXXXXXX   # prints the SMS and the link
npm run receipts:demo --workspace=@dsh/backend -- --remove             # deletes all DEMO records
npm run test:receipts --workspace=@dsh/backend                         # 7 tests, all in rolled-back transactions
```
The demo refuses to run in production or against a non-local database, and always uses the console
sender, so it never texts a real phone.
