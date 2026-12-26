import crypto from "node:crypto";

/** `ip` limits use the client address; `id` limits use an identifier (email, phone, user id, MAC). */
export type RateLimitKeyKind = "ip" | "id";

/** Scope names in use, e.g. `auth:login:ip`, `wifi_guest_payer`. Lowercase, digits, `_` and `:`. */
export const RATE_LIMIT_SCOPE_PATTERN = /^[a-z0-9_:]{1,56}$/;

/**
 * Shape of every key the PostgreSQL store accepts: `<kind>:<scope>:<64 hex HMAC>`. The same rule is
 * enforced by the table's CHECK constraint, so a raw IP, phone number or email can never be stored.
 */
export const HASHED_RATE_LIMIT_KEY_PATTERN = /^(ip|id):[a-z0-9_:]{1,56}:[0-9a-f]{64}$/;

export class RateLimitKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitKeyError";
  }
}

/**
 * Builds a privacy-preserving key: HMAC-SHA-256 under RATE_LIMIT_HMAC_SECRET over kind, scope and
 * identifier (NUL-separated, so the same IP gives unrelated values in different scopes). Without
 * the secret the stored value can't be matched to an identifier by trying every phone number or IP.
 */
export function computeRateLimitKey(
  hmacKey: Buffer,
  kind: RateLimitKeyKind,
  scope: string,
  identifier: string
): string {
  if (kind !== "ip" && kind !== "id") throw new RateLimitKeyError("Invalid rate-limit key kind.");
  if (!RATE_LIMIT_SCOPE_PATTERN.test(scope)) throw new RateLimitKeyError("Invalid rate-limit scope name.");
  const digest = crypto
    .createHmac("sha256", hmacKey)
    .update(`${kind}\u0000${scope}\u0000${identifier}`, "utf8")
    .digest("hex");
  return `${kind}:${scope}:${digest}`;
}

export function isHashedRateLimitKey(key: string): boolean {
  return key.length <= 128 && HASHED_RATE_LIMIT_KEY_PATTERN.test(key);
}
