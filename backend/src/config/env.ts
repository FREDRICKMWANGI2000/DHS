import * as dotenv from "dotenv";
import * as path from "path";

// Resolve the monorepo root .env.local relative to this file (backend/src/config or backend/dist/config)
export const ROOT_ENV_LOCAL_PATH = path.resolve(__dirname, "../../../.env.local");

dotenv.config({ path: ROOT_ENV_LOCAL_PATH });

export function getRequiredEnv(key: string): string {
  const val = process.env[key];
  if (!val || val.trim() === "") {
    throw new Error(
      `Missing required environment variable '${key}'. Ensure it is configured in ${ROOT_ENV_LOCAL_PATH}.`
    );
  }
  return val;
}

export const MIN_SESSION_SECRET_LENGTH = 32;
const PLACEHOLDER_SESSION_SECRET =
  "replace_with_secure_random_at_least_32_chars_secret_for_sessions";

export const PLACEHOLDER_RESEND_API_KEY = "re_placeholder_development_api_key";
export const PLACEHOLDER_EMAIL_FROM_DOMAIN = "@yourdomain.com";

export function validateSessionSecret(
  secret: string | undefined,
  nodeEnv: string = process.env.NODE_ENV || "development"
): string {
  if (!secret || secret.trim() === "") {
    throw new Error(
      `Missing required environment variable 'SESSION_SECRET'. Ensure it is configured in ${ROOT_ENV_LOCAL_PATH}.`
    );
  }
  const trimmed = secret.trim();
  if (trimmed.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(
      `Invalid 'SESSION_SECRET': must be at least ${MIN_SESSION_SECRET_LENGTH} characters long.`
    );
  }
  if (nodeEnv === "production" && trimmed === PLACEHOLDER_SESSION_SECRET) {
    throw new Error(
      "Invalid 'SESSION_SECRET': placeholder secret from .env.example cannot be used in production."
    );
  }
  return trimmed;
}

export interface ValidatedResendConfig {
  apiKey: string;
  emailFrom: string;
}

/**
 * Validates Resend email delivery configuration when enabled.
 * Never includes secret API key values in error messages.
 */
export function validateResendConfig(
  apiKey: string | undefined = process.env.RESEND_API_KEY,
  emailFrom: string | undefined = process.env.EMAIL_FROM,
  nodeEnv: string = process.env.NODE_ENV || "development"
): ValidatedResendConfig {
  const trimmedKey = apiKey?.trim() ?? "";
  if (!trimmedKey) {
    throw new Error(
      "Missing required environment variable 'RESEND_API_KEY' for Resend email provider."
    );
  }
  if (
    trimmedKey === PLACEHOLDER_RESEND_API_KEY ||
    trimmedKey.startsWith("re_placeholder")
  ) {
    throw new Error(
      "Invalid 'RESEND_API_KEY': placeholder value from .env.example is not a live Resend API key."
    );
  }
  if (!trimmedKey.startsWith("re_") || trimmedKey.length < 10) {
    throw new Error(
      "Invalid 'RESEND_API_KEY': must be a valid Resend API key starting with 're_'."
    );
  }

  const trimmedFrom = emailFrom?.trim() ?? "";
  if (!trimmedFrom || !trimmedFrom.includes("@")) {
    throw new Error(
      "Missing or invalid required environment variable 'EMAIL_FROM' for Resend email provider."
    );
  }
  if (
    nodeEnv === "production" &&
    trimmedFrom.toLowerCase().includes(PLACEHOLDER_EMAIL_FROM_DOMAIN)
  ) {
    throw new Error(
      "Invalid 'EMAIL_FROM': placeholder domain '@yourdomain.com' cannot be used in production."
    );
  }

  return {
    apiKey: trimmedKey,
    emailFrom: trimmedFrom,
  };
}

/**
 * Returns true only when both RESEND_API_KEY and EMAIL_FROM are configured with non-placeholder values.
 */
export function isResendConfigured(
  apiKey: string | undefined = process.env.RESEND_API_KEY,
  emailFrom: string | undefined = process.env.EMAIL_FROM,
  nodeEnv: string = process.env.NODE_ENV || "development"
): boolean {
  try {
    validateResendConfig(apiKey, emailFrom, nodeEnv);
    return true;
  } catch {
    return false;
  }
}

/** Parses TRUST_PROXY_HOPS: a whole number from 0 to 5. Anything else is a configuration error. */
export function parseTrustProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0;
  const hops = Number(raw.trim());
  if (!Number.isInteger(hops) || hops < 0 || hops > 5) {
    throw new Error("Invalid 'TRUST_PROXY_HOPS': must be a whole number from 0 to 5.");
  }
  return hops;
}

/**
 * PORTAL_URL: the address hotspot devices use to open the captive portal (e.g. http://portal.dsh.lan).
 * It is an extra allowed browser origin besides FRONTEND_URL. Must be an origin (no path).
 */
export function parsePortalOrigin(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Invalid 'PORTAL_URL': must be an absolute http(s) URL such as http://portal.dsh.lan.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("Invalid 'PORTAL_URL': must be an origin only (scheme, host and optional port).");
  }
  return url.origin;
}

/** Where rate-limit counters are kept. `memory` (default) is per process; `postgres` is shared. */
export type RateLimitStoreMode = "memory" | "postgres";

/** RATE_LIMIT_STORE: `memory` (default) or `postgres`. Any other value is a configuration error, never a silent default. */
export function parseRateLimitStoreMode(raw: string | undefined): RateLimitStoreMode {
  if (raw === undefined || raw.trim() === "") return "memory";
  const mode = raw.trim().toLowerCase();
  if (mode !== "memory" && mode !== "postgres") {
    throw new Error("Invalid 'RATE_LIMIT_STORE': must be 'memory' or 'postgres'.");
  }
  return mode;
}

export const DEFAULT_RATE_LIMIT_QUERY_TIMEOUT_MS = 300;

/** RATE_LIMIT_QUERY_TIMEOUT_MS: whole milliseconds from 50 to 2000 (default 300). */
export function parseRateLimitQueryTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RATE_LIMIT_QUERY_TIMEOUT_MS;
  const ms = Number(raw.trim());
  if (!Number.isInteger(ms) || ms < 50 || ms > 2000) {
    throw new Error("Invalid 'RATE_LIMIT_QUERY_TIMEOUT_MS': must be a whole number of milliseconds from 50 to 2000.");
  }
  return ms;
}

export const MIN_RATE_LIMIT_HMAC_SECRET_BYTES = 32;

/**
 * Validates RATE_LIMIT_HMAC_SECRET (decision R20) and returns the decoded key bytes.
 * Required only when RATE_LIMIT_STORE=postgres. It must be hexadecimal, at least 32 bytes
 * (64 hex characters, e.g. `openssl rand -hex 32`), not one repeated character, and not the
 * session secret. There is no fallback to any other secret. Error messages never contain the value.
 */
export function validateRateLimitHmacSecret(
  secret: string | undefined,
  sessionSecret: string | undefined
): Buffer {
  const trimmed = secret?.trim() ?? "";
  if (!trimmed) {
    throw new Error(
      "Missing required environment variable 'RATE_LIMIT_HMAC_SECRET' (required when RATE_LIMIT_STORE=postgres). Generate one with: openssl rand -hex 32"
    );
  }
  if (!/^[0-9a-fA-F]+$/.test(trimmed) || trimmed.length % 2 !== 0) {
    throw new Error("Invalid 'RATE_LIMIT_HMAC_SECRET': must be hexadecimal (generate with: openssl rand -hex 32).");
  }
  if (trimmed.length < MIN_RATE_LIMIT_HMAC_SECRET_BYTES * 2) {
    throw new Error(
      `Invalid 'RATE_LIMIT_HMAC_SECRET': must be at least ${MIN_RATE_LIMIT_HMAC_SECRET_BYTES} bytes (${MIN_RATE_LIMIT_HMAC_SECRET_BYTES * 2} hex characters).`
    );
  }
  if (/^(.)\1*$/i.test(trimmed)) {
    throw new Error("Invalid 'RATE_LIMIT_HMAC_SECRET': must be random, not one repeated character.");
  }
  const session = sessionSecret?.trim();
  if (session && session.toLowerCase() === trimmed.toLowerCase()) {
    throw new Error("Invalid 'RATE_LIMIT_HMAC_SECRET': must be different from 'SESSION_SECRET'.");
  }
  return Buffer.from(trimmed, "hex");
}

/** JOB_RUNNER_ENABLED: only the exact values `true` or `false` (default `false`). */
export function parseJobRunnerEnabled(raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  const v = raw.trim().toLowerCase();
  if (v !== "true" && v !== "false") throw new Error("Invalid 'JOB_RUNNER_ENABLED': must be 'true' or 'false'.");
  return v === "true";
}

function parseBoundedInt(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid '${name}': must be a whole number from ${min} to ${max}.`);
  }
  return n;
}

/** Hard maximum for concurrent job handlers (decision J-D4). */
export const JOB_RUNNER_MAX_CONCURRENCY = 4;

export const parseJobRunnerConcurrency = (raw: string | undefined): number =>
  parseBoundedInt("JOB_RUNNER_CONCURRENCY", raw, 2, 1, JOB_RUNNER_MAX_CONCURRENCY);
export const parseJobLeaseMs = (raw: string | undefined): number =>
  parseBoundedInt("JOB_LEASE_MS", raw, 60_000, 30_000, 300_000);
export const parseJobPollMaxMs = (raw: string | undefined): number =>
  parseBoundedInt("JOB_POLL_MAX_MS", raw, 15_000, 1_000, 60_000);

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.BACKEND_PORT || process.env.PORT || 4000),
  /** Number of trusted reverse proxies in front of the API. 0 (default) trusts none. */
  trustProxyHops: parseTrustProxyHops(process.env.TRUST_PROXY_HOPS),
  frontendUrl:
    process.env.FRONTEND_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    "http://localhost:3000",
  /** Captive portal origin for hotspot devices (null when not configured). */
  portalOrigin: parsePortalOrigin(process.env.PORTAL_URL),
  /** Browser origins allowed for CORS and the CSRF origin check. */
  get allowedOrigins(): string[] {
    const list: string[] = [];
    try {
      list.push(new URL(this.frontendUrl).origin);
    } catch {
      /* invalid FRONTEND_URL: no origin allowed */
    }
    if (this.portalOrigin && !list.includes(this.portalOrigin)) list.push(this.portalOrigin);
    return list;
  },
  get databaseUrl(): string {
    return getRequiredEnv("DATABASE_URL");
  },
  get sessionSecret(): string {
    return validateSessionSecret(process.env.SESSION_SECRET, this.nodeEnv);
  },
  get resendApiKey(): string | undefined {
    const val = process.env.RESEND_API_KEY?.trim();
    return val && val.length > 0 ? val : undefined;
  },
  get emailFrom(): string | undefined {
    const val = process.env.EMAIL_FROM?.trim();
    return val && val.length > 0 ? val : undefined;
  },
  get isEmailConfigured(): boolean {
    return isResendConfigured(
      process.env.RESEND_API_KEY,
      process.env.EMAIL_FROM,
      this.nodeEnv
    );
  },
  dbDebug: process.env.DB_DEBUG === "true",
  /** Rate-limit counter store; validated at startup. */
  rateLimitStore: parseRateLimitStoreMode(process.env.RATE_LIMIT_STORE),
  /** Query timeout and connect timeout for the dedicated rate-limit pool. */
  rateLimitQueryTimeoutMs: parseRateLimitQueryTimeoutMs(process.env.RATE_LIMIT_QUERY_TIMEOUT_MS),
  /** Job queue runner (Stage 5). Off unless JOB_RUNNER_ENABLED=true. */
  jobRunnerEnabled: parseJobRunnerEnabled(process.env.JOB_RUNNER_ENABLED),
  jobRunnerConcurrency: parseJobRunnerConcurrency(process.env.JOB_RUNNER_CONCURRENCY),
  jobLeaseMs: parseJobLeaseMs(process.env.JOB_LEASE_MS),
  jobPollMaxMs: parseJobPollMaxMs(process.env.JOB_POLL_MAX_MS),
  /** Decoded HMAC key bytes. Read only in postgres mode; never logged. */
  get rateLimitHmacKey(): Buffer {
    return validateRateLimitHmacSecret(process.env.RATE_LIMIT_HMAC_SECRET, process.env.SESSION_SECRET);
  },
};
