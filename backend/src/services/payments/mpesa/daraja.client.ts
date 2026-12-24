import { createHash } from "crypto";
import { MpesaConfig } from "./mpesa.config";
import { MpesaError, toMpesaError } from "./mpesa.errors";
import {
  darajaErrorSchema,
  MpesaClient,
  oauthResponseSchema,
  StkPushAcknowledgement,
  StkPushRequest,
  stkPushResponseSchema,
  StkQueryOutcome,
  stkQueryResponseSchema,
} from "./mpesa.types";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface DarajaClientOptions {
  fetchImpl?: FetchLike;
  now?: () => Date;
  /** Refresh the token this long before Safaricom says it expires. */
  tokenRefreshMarginMs?: number;
}

/** Daraja reports "still processing" for a query on an unanswered prompt with this error code. */
const QUERY_PROCESSING_CODES = new Set(["500.001.1001"]);
/** ResultCodes that mean the transaction is still in progress rather than finished. */
const QUERY_PENDING_RESULT_CODES = new Set(["4999"]);
const CANCELLED_RESULT_CODES = new Set(["1032"]);

/** Daraja timestamps are East Africa Time (UTC+3), formatted YYYYMMDDHHmmss. */
export function darajaTimestamp(date: Date): string {
  const eat = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${eat.getUTCFullYear()}${p(eat.getUTCMonth() + 1)}${p(eat.getUTCDate())}${p(eat.getUTCHours())}${p(eat.getUTCMinutes())}${p(eat.getUTCSeconds())}`;
}

/** STK password: base64(shortcode + passkey + timestamp). Never logged. */
export function stkPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

interface HttpResult {
  status: number;
  body: unknown;
}

/**
 * Real Daraja sandbox client using native fetch. Two timeouts apply: `connectTimeoutMs` until the
 * response headers arrive (native fetch does not expose the TCP connect phase separately) and
 * `requestTimeoutMs` for the whole request.
 */
export class DarajaClient implements MpesaClient {
  readonly environment = "sandbox" as const;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => Date;
  private readonly marginMs: number;
  private token: { value: string; expiresAtMs: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(private readonly config: MpesaConfig, options: DarajaClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.marginMs = options.tokenRefreshMarginMs ?? 60_000;
  }

  /** Forget the cached token (used after Safaricom rejects it). */
  invalidateToken(): void {
    this.token = null;
  }

  private async send(path: string, init: RequestInit): Promise<HttpResult> {
    const controller = new AbortController();
    let phase: "connect" | "body" = "connect";
    const connectTimer = setTimeout(() => controller.abort(), this.config.connectTimeoutMs);
    const totalTimer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.config.baseUrl}${path}`, { ...init, signal: controller.signal, redirect: "error" });
      clearTimeout(connectTimer);
      phase = "body";
      const text = await response.text();
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      return { status: response.status, body };
    } catch {
      if (controller.signal.aborted) {
        throw new MpesaError("MPESA_TIMEOUT", phase === "connect" ? "M-Pesa did not respond in time." : "M-Pesa response was too slow.", true);
      }
      throw new MpesaError("MPESA_NETWORK_ERROR", "Could not reach M-Pesa.", true, null, null);
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
    }
  }

  async getAccessToken(): Promise<string> {
    if (this.token && this.now().getTime() < this.token.expiresAtMs) return this.token.value;
    // One refresh at a time: concurrent callers share the same request.
    if (!this.inflightToken) {
      this.inflightToken = this.fetchToken().finally(() => {
        this.inflightToken = null;
      });
    }
    return this.inflightToken;
  }

  private async fetchToken(): Promise<string> {
    const basic = Buffer.from(`${this.config.consumerKey}:${this.config.consumerSecret}`).toString("base64");
    const result = await this.send("/oauth/v1/generate?grant_type=client_credentials", {
      method: "GET",
      headers: { Authorization: `Basic ${basic}`, Accept: "application/json" },
    });
    if (result.status === 400 || result.status === 401 || result.status === 403) {
      throw new MpesaError("MPESA_AUTH_FAILED", "M-Pesa rejected the consumer key or secret.", false, null, result.status);
    }
    if (result.status === 429) throw new MpesaError("MPESA_RATE_LIMITED", "M-Pesa is rate limiting token requests.", false, null, 429);
    if (result.status >= 500) throw new MpesaError("MPESA_UNAVAILABLE", "M-Pesa authorization service is unavailable.", false, null, result.status);
    const parsed = oauthResponseSchema.safeParse(result.body);
    if (result.status !== 200 || !parsed.success || parsed.data.expires_in <= 0) {
      throw new MpesaError("MPESA_INVALID_RESPONSE", "M-Pesa returned an unexpected authorization response.", false, null, result.status);
    }
    const lifetimeMs = parsed.data.expires_in * 1000;
    const usableMs = Math.max(lifetimeMs - this.marginMs, Math.floor(lifetimeMs / 2));
    this.token = { value: parsed.data.access_token, expiresAtMs: this.now().getTime() + usableMs };
    return this.token.value;
  }

  /** POST with a bearer token; retries once with a fresh token if Safaricom says the token is invalid. */
  private async postAuthorized(path: string, payload: Record<string, unknown>): Promise<HttpResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getAccessToken();
      const result = await this.send(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      if (result.status === 401 && attempt === 0) {
        // Rejected at the gateway before processing, so repeating with a new token is safe.
        this.invalidateToken();
        continue;
      }
      return result;
    }
    throw new MpesaError("MPESA_AUTH_FAILED", "M-Pesa rejected the access token.", false, null, 401);
  }

  async stkPush(request: StkPushRequest): Promise<StkPushAcknowledgement> {
    if (!Number.isInteger(request.amount) || request.amount < 1) {
      throw new MpesaError("MPESA_REJECTED", "STK Push amount must be a whole number of shillings.", false);
    }
    const timestamp = darajaTimestamp(this.now());
    const result = await this.postAuthorized("/mpesa/stkpush/v1/processrequest", {
      BusinessShortCode: this.config.shortcode,
      Password: stkPassword(this.config.shortcode, this.config.passkey, timestamp),
      Timestamp: timestamp,
      TransactionType: this.config.transactionType,
      Amount: request.amount,
      PartyA: request.msisdn,
      PartyB: this.config.shortcode,
      PhoneNumber: request.msisdn,
      CallBackURL: this.config.callbackUrl,
      AccountReference: request.accountReference.slice(0, 12),
      TransactionDesc: request.transactionDesc.slice(0, 13),
    });

    if (result.status === 200) {
      const ack = stkPushResponseSchema.safeParse(result.body);
      if (!ack.success) {
        // Safaricom answered 200 but we cannot read the CheckoutRequestID: a prompt may exist.
        throw new MpesaError("MPESA_INVALID_RESPONSE", "M-Pesa acknowledged the request in an unexpected format.", true, null, 200);
      }
      if (ack.data.ResponseCode !== "0") {
        throw new MpesaError("MPESA_REJECTED", "M-Pesa did not accept the payment request.", false, ack.data.ResponseCode, 200);
      }
      return {
        merchantRequestId: ack.data.MerchantRequestID,
        checkoutRequestId: ack.data.CheckoutRequestID,
        responseCode: ack.data.ResponseCode,
        customerMessage: ack.data.CustomerMessage ?? null,
      };
    }
    throw this.classifyError(result, "payment request");
  }

  async stkQuery(checkoutRequestId: string): Promise<StkQueryOutcome> {
    const timestamp = darajaTimestamp(this.now());
    let result: HttpResult;
    try {
      result = await this.postAuthorized("/mpesa/stkpushquery/v1/query", {
        BusinessShortCode: this.config.shortcode,
        Password: stkPassword(this.config.shortcode, this.config.passkey, timestamp),
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      });
    } catch (err) {
      throw toMpesaError(err);
    }

    if (result.status === 200) {
      const parsed = stkQueryResponseSchema.safeParse(result.body);
      if (!parsed.success) return { kind: "UNKNOWN", detail: "Unreadable query response." };
      const q = parsed.data;
      if (q.ResponseCode !== "0") return { kind: "UNKNOWN", detail: `Query ResponseCode ${q.ResponseCode.slice(0, 16)}.` };
      if (q.ResultCode === undefined) return { kind: "PENDING", detail: "No result yet." };
      const ids = { merchantRequestId: q.MerchantRequestID ?? null, checkoutRequestId: q.CheckoutRequestID ?? null };
      const resultDesc = q.ResultDesc?.slice(0, 300) ?? null;
      if (q.ResultCode === "0") return { kind: "SUCCESS", resultCode: "0", resultDesc, ...ids };
      if (QUERY_PENDING_RESULT_CODES.has(q.ResultCode)) return { kind: "PENDING", detail: `ResultCode ${q.ResultCode}.` };
      if (!/^\d{1,9}$/.test(q.ResultCode)) return { kind: "UNKNOWN", detail: "Unrecognised ResultCode." };
      return { kind: CANCELLED_RESULT_CODES.has(q.ResultCode) ? "CANCELLED" : "FAILED", resultCode: q.ResultCode, resultDesc, ...ids };
    }

    const err = darajaErrorSchema.safeParse(result.body);
    if (err.success && QUERY_PROCESSING_CODES.has(err.data.errorCode)) {
      return { kind: "PENDING", detail: "The transaction is still being processed." };
    }
    throw this.classifyError(result, "status query");
  }

  private classifyError(result: HttpResult, what: string): MpesaError {
    const parsed = darajaErrorSchema.safeParse(result.body);
    const providerCode = parsed.success ? parsed.data.errorCode.slice(0, 64) : null;
    if (result.status === 429) return new MpesaError("MPESA_RATE_LIMITED", `M-Pesa is rate limiting the ${what}.`, false, providerCode, 429);
    if (result.status === 401 || result.status === 403) return new MpesaError("MPESA_AUTH_FAILED", `M-Pesa refused the ${what} credentials.`, false, providerCode, result.status);
    if (parsed.success && result.status >= 400 && result.status < 600) {
      // Daraja answered with a structured error: it processed the request and declined it.
      return new MpesaError("MPESA_REJECTED", `M-Pesa declined the ${what} (${providerCode}).`, false, providerCode, result.status);
    }
    if (result.status >= 500 || result.status === 0) {
      // An unstructured gateway failure: we cannot tell whether the request was acted on.
      return new MpesaError("MPESA_UNAVAILABLE", `M-Pesa could not process the ${what} right now.`, true, null, result.status);
    }
    return new MpesaError("MPESA_INVALID_RESPONSE", `M-Pesa returned an unexpected response to the ${what}.`, result.status >= 500, providerCode, result.status);
  }
}

let defaultClient: { client: DarajaClient; key: string } | null = null;

/** Lazily created client for the configured sandbox app (token cache shared per process). */
export function getDefaultMpesaClient(config: MpesaConfig): MpesaClient {
  // Fingerprint (not the secrets themselves) so a changed key or secret gets a fresh client and token.
  const key = createHash("sha256").update(`${config.consumerKey}\0${config.consumerSecret}\0${config.shortcode}\0${config.callbackUrl}`).digest("hex");
  if (!defaultClient || defaultClient.key !== key) defaultClient = { client: new DarajaClient(config), key };
  return defaultClient.client;
}
