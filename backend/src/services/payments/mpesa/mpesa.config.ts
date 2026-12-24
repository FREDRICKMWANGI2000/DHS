import { z } from "zod";
import { MpesaError } from "./mpesa.errors";

/**
 * Daraja configuration. Milestone 2 supports the Safaricom SANDBOX only: the base URL is fixed here
 * (never taken from a client or the environment) and any other environment is refused.
 *
 * Canonical variable: MPESA_ENVIRONMENT. The older MPESA_ENV is accepted as an alias; if both are set
 * they must agree.
 */
export const MPESA_SANDBOX_BASE_URL = "https://sandbox.safaricom.co.ke";
export const MPESA_CALLBACK_PATH = "/api/v1/payments/mpesa/callback";
export const SUPPORTED_TRANSACTION_TYPES = ["CustomerPayBillOnline"] as const;
export type MpesaTransactionType = (typeof SUPPORTED_TRANSACTION_TYPES)[number];

export interface MpesaConfig {
  environment: "sandbox";
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  callbackUrl: string;
  transactionType: MpesaTransactionType;
  /** Time allowed until Safaricom starts answering (response headers). */
  connectTimeoutMs: number;
  /** Total time allowed for one request, including reading the body. */
  requestTimeoutMs: number;
}

/** Safe description of the configuration for diagnostics: names and booleans only, never values. */
export interface MpesaConfigStatus {
  configured: boolean;
  environment: string | null;
  missing: string[];
  problems: string[];
  callbackHost: string | null;
  usesPublicSandboxShortcode: boolean;
}

const PLACEHOLDER = /placeholder|your[_-]|changeme|^x+$/i;
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?$)/i;
const RESERVED_HOST = /(^|\.)(example\.(com|org|net)|invalid|test|localhost)$/i;

function value(env: NodeJS.ProcessEnv, key: string): string {
  return (env[key] ?? "").trim();
}

function parseTimeout(raw: string, key: string, fallback: number, problems: string[]): number {
  if (raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > 120_000) {
    problems.push(`${key} must be a whole number of milliseconds from 1000 to 120000.`);
    return fallback;
  }
  return n;
}

/** Validates configuration and reports problems by variable name, never by value. */
export function inspectMpesaConfig(env: NodeJS.ProcessEnv = process.env): { config: MpesaConfig | null; status: MpesaConfigStatus } {
  const missing: string[] = [];
  const problems: string[] = [];

  const canonical = value(env, "MPESA_ENVIRONMENT").toLowerCase();
  const legacy = value(env, "MPESA_ENV").toLowerCase();
  if (canonical && legacy && canonical !== legacy) {
    problems.push("MPESA_ENVIRONMENT and MPESA_ENV disagree; set only MPESA_ENVIRONMENT.");
  }
  const environment = canonical || legacy || null;
  if (!environment) missing.push("MPESA_ENVIRONMENT");
  else if (environment !== "sandbox") {
    problems.push("Only MPESA_ENVIRONMENT=sandbox is supported in this version; production payments are disabled.");
  }

  const secretLike = (key: string) => {
    const v = value(env, key);
    if (!v) missing.push(key);
    else if (PLACEHOLDER.test(v)) problems.push(`${key} is still the placeholder from .env.example.`);
    return v;
  };
  const consumerKey = secretLike("MPESA_CONSUMER_KEY");
  const consumerSecret = secretLike("MPESA_CONSUMER_SECRET");
  const passkey = secretLike("MPESA_PASSKEY");

  const shortcode = value(env, "MPESA_SHORTCODE");
  if (!shortcode) missing.push("MPESA_SHORTCODE");
  else if (!/^\d{5,7}$/.test(shortcode)) problems.push("MPESA_SHORTCODE must be 5 to 7 digits.");

  const callbackUrl = value(env, "MPESA_CALLBACK_URL");
  let callbackHost: string | null = null;
  if (!callbackUrl) missing.push("MPESA_CALLBACK_URL");
  else {
    try {
      const url = new URL(callbackUrl);
      callbackHost = url.hostname;
      if (url.protocol !== "https:") problems.push("MPESA_CALLBACK_URL must use https.");
      if (PRIVATE_HOST.test(url.hostname) || RESERVED_HOST.test(url.hostname)) {
        problems.push("MPESA_CALLBACK_URL must be a public HTTPS address (for local testing, an HTTPS tunnel), not a placeholder or private host.");
      }
      if (url.pathname.replace(/\/+$/, "") !== MPESA_CALLBACK_PATH) {
        problems.push(`MPESA_CALLBACK_URL must end with the path ${MPESA_CALLBACK_PATH}.`);
      }
      if (url.username || url.password || url.search || url.hash) {
        problems.push("MPESA_CALLBACK_URL must not contain credentials, a query string or a fragment.");
      }
    } catch {
      problems.push("MPESA_CALLBACK_URL is not a valid URL.");
    }
  }

  const transactionType = value(env, "MPESA_TRANSACTION_TYPE") || "CustomerPayBillOnline";
  if (!(SUPPORTED_TRANSACTION_TYPES as readonly string[]).includes(transactionType)) {
    problems.push("MPESA_TRANSACTION_TYPE must be CustomerPayBillOnline (Buy Goods tills are not supported yet).");
  }

  const connectTimeoutMs = parseTimeout(value(env, "MPESA_CONNECT_TIMEOUT_MS"), "MPESA_CONNECT_TIMEOUT_MS", 10_000, problems);
  const requestTimeoutMs = parseTimeout(value(env, "MPESA_REQUEST_TIMEOUT_MS"), "MPESA_REQUEST_TIMEOUT_MS", 30_000, problems);
  if (connectTimeoutMs > requestTimeoutMs) problems.push("MPESA_CONNECT_TIMEOUT_MS cannot exceed MPESA_REQUEST_TIMEOUT_MS.");

  const status: MpesaConfigStatus = {
    configured: missing.length === 0 && problems.length === 0,
    environment,
    missing,
    problems,
    callbackHost,
    usesPublicSandboxShortcode: shortcode === "174379",
  };
  if (!status.configured) return { config: null, status };

  return {
    status,
    config: {
      environment: "sandbox",
      baseUrl: MPESA_SANDBOX_BASE_URL,
      consumerKey,
      consumerSecret,
      shortcode,
      passkey,
      callbackUrl: callbackUrl.replace(/\/+$/, ""),
      transactionType: transactionType as MpesaTransactionType,
      connectTimeoutMs,
      requestTimeoutMs,
    },
  };
}

/** Returns a valid sandbox configuration or throws MpesaError naming what is missing (no values). */
export function parseMpesaConfig(env: NodeJS.ProcessEnv = process.env): MpesaConfig {
  const { config, status } = inspectMpesaConfig(env);
  if (config) return config;
  if (status.missing.length > 0 && status.problems.length === 0) {
    throw new MpesaError("MPESA_NOT_CONFIGURED", `M-Pesa is not configured. Missing: ${status.missing.join(", ")}.`);
  }
  throw new MpesaError(
    "MPESA_CONFIG_INVALID",
    `M-Pesa configuration is invalid. ${[...status.problems, ...(status.missing.length ? [`Missing: ${status.missing.join(", ")}.`] : [])].join(" ")}`
  );
}

export const mpesaTimeoutSchema = z.number().int().min(1000).max(120_000);
