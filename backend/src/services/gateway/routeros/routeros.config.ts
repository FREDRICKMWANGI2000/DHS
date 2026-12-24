import fs from "node:fs";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { isIPv4 } from "node:net";
import { RouterOsError } from "./routeros.errors";

/**
 * RouterOS API-SSL settings (backend only; never NEXT_PUBLIC_).
 *
 *   ROUTEROS_ENABLED=false                 master switch: nothing contacts the router unless "true"
 *   ROUTEROS_HOST=10.99.0.10               private IPv4 of the router's management interface
 *   ROUTEROS_PORT=8729                     API-SSL; the plain API port 8728 is refused
 *   ROUTEROS_USERNAME=dsh_api              dedicated least-privilege user; "admin" is refused
 *   ROUTEROS_PASSWORD=                     secret, from the environment only
 *   ROUTEROS_CA_CERT_PATH=/abs/path/ca.crt the DSH lab root CA that signed the router certificate
 *   ROUTEROS_TLS_REJECT_UNAUTHORIZED=true  may only be true; certificate checks can't be turned off
 *   ROUTEROS_CONNECT_TIMEOUT_MS / ROUTEROS_REQUEST_TIMEOUT_MS
 *
 * The earlier MIKROTIK_HOST / _PORT / _USER / _PASSWORD / _CA_CERT_PATH / _*_TIMEOUT_MS names are still
 * read as fallbacks. If an old and a new name are both set they must be equal.
 */

export const ROUTEROS_API_SSL_PORT = 8729;
export const ROUTEROS_PLAIN_API_PORT = 8728;
export const DEFAULT_ROUTEROS_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_ROUTEROS_REQUEST_TIMEOUT_MS = 10_000;

type Env = Record<string, string | undefined>;

export interface RouterOsConnectionConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  /** PEM of the trusted CA (only that CA is trusted; system CAs are not). */
  ca: Buffer;
  caPath: string;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  /** Only the provisioning connection sets this, and only when ROUTEROS_ALLOW_MUTATIONS=true. */
  allowMutations?: boolean;
}

/** Safe description: what is configured, never the password or certificate contents. */
export interface RouterOsConfigSummary {
  enabled: boolean;
  hostConfigured: boolean;
  port: number;
  usernameConfigured: boolean;
  passwordConfigured: boolean;
  caCertificateConfigured: boolean;
  tls: true;
  tlsRejectUnauthorized: true;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
}

const invalid = (message: string) => new RouterOsError("ROUTEROS_CONFIG_INVALID", { message });

function blank(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

/** Reads the new name, falling back to the legacy MIKROTIK_ name; both set must agree. */
function read(env: Env, name: string, legacy?: string): string | undefined {
  const current = blank(env[name]);
  const old = legacy ? blank(env[legacy]) : undefined;
  if (current !== undefined && old !== undefined && current !== old) {
    throw invalid(`${name} and the legacy ${legacy} are both set with different values. Remove ${legacy}.`);
  }
  return current ?? old;
}

function flag(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const v = raw.toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw invalid(`${name} must be "true" or "false".`);
}

function positiveInt(name: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max) throw invalid(`${name} must be a whole number between 1 and ${max}.`);
  return Number(raw);
}

/** Router management addresses must be private (RFC 1918) or loopback (tests); never a public address. */
export function isPrivateIpv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function parseCommon(env: Env) {
  const enabled = flag("ROUTEROS_ENABLED", blank(env.ROUTEROS_ENABLED), false);

  const tlsLegacy = blank(env.MIKROTIK_TLS);
  if (tlsLegacy !== undefined && !flag("MIKROTIK_TLS", tlsLegacy, true)) {
    throw invalid("Plain RouterOS API is not permitted. DSH only uses API-SSL (port 8729) on the private management network.");
  }
  const reject = blank(env.ROUTEROS_TLS_REJECT_UNAUTHORIZED);
  if (reject !== undefined && reject.toLowerCase() !== "true") {
    throw invalid("ROUTEROS_TLS_REJECT_UNAUTHORIZED can only be true: DSH never connects to a router whose certificate it can't verify.");
  }

  const host = read(env, "ROUTEROS_HOST", "MIKROTIK_HOST") ?? null;
  if (host !== null && !isPrivateIpv4(host)) {
    throw invalid("ROUTEROS_HOST must be the router's private IPv4 management address (for example 10.99.0.10).");
  }
  const port = positiveInt("ROUTEROS_PORT", read(env, "ROUTEROS_PORT", "MIKROTIK_PORT"), ROUTEROS_API_SSL_PORT, 65_535);
  if (port === ROUTEROS_PLAIN_API_PORT) {
    throw invalid("ROUTEROS_PORT 8728 is the unencrypted RouterOS API and is not permitted. Use API-SSL (8729).");
  }
  const username = read(env, "ROUTEROS_USERNAME", "MIKROTIK_USER");
  if (username !== undefined) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) throw invalid("ROUTEROS_USERNAME may only contain letters, digits, dot, dash and underscore.");
    if (username.toLowerCase() === "admin") throw invalid("ROUTEROS_USERNAME must be the dedicated DSH API user, never the RouterOS admin account.");
  }
  const password = read(env, "ROUTEROS_PASSWORD", "MIKROTIK_PASSWORD");
  if (password !== undefined && password.length > 256) throw invalid("ROUTEROS_PASSWORD is too long.");
  const caPath = read(env, "ROUTEROS_CA_CERT_PATH", "MIKROTIK_CA_CERT_PATH");

  return {
    enabled,
    host,
    port,
    username,
    password,
    caPath,
    connectTimeoutMs: positiveInt("ROUTEROS_CONNECT_TIMEOUT_MS", read(env, "ROUTEROS_CONNECT_TIMEOUT_MS", "MIKROTIK_CONNECT_TIMEOUT_MS"), DEFAULT_ROUTEROS_CONNECT_TIMEOUT_MS, 120_000),
    requestTimeoutMs: positiveInt("ROUTEROS_REQUEST_TIMEOUT_MS", read(env, "ROUTEROS_REQUEST_TIMEOUT_MS", "MIKROTIK_REQUEST_TIMEOUT_MS"), DEFAULT_ROUTEROS_REQUEST_TIMEOUT_MS, 300_000),
  };
}

/** Validates the settings and describes them safely. Does not read the CA file or contact the router. */
export function summarizeRouterOsConfig(env: Env = process.env): RouterOsConfigSummary {
  return toSummary(parseCommon(env));
}

/** The router address, for the admin health check only. */
export function routerOsHostOf(env: Env = process.env): string | null {
  return parseCommon(env).host;
}

function toSummary(c: ReturnType<typeof parseCommon>): RouterOsConfigSummary {
  return {
    enabled: c.enabled,
    hostConfigured: c.host !== null,
    port: c.port,
    usernameConfigured: c.username !== undefined,
    passwordConfigured: c.password !== undefined,
    caCertificateConfigured: c.caPath !== undefined,
    tls: true,
    tlsRejectUnauthorized: true,
    connectTimeoutMs: c.connectTimeoutMs,
    requestTimeoutMs: c.requestTimeoutMs,
  };
}

/**
 * Loads the trusted CA. It must be a readable PEM CA certificate and must not contain a private key
 * (a CA key next to the backend would let anyone who reads it impersonate the router).
 */
export function loadRouterOsCa(caPath: string): Buffer {
  if (!path.isAbsolute(caPath)) throw invalid("ROUTEROS_CA_CERT_PATH must be an absolute path.");
  let pem: Buffer;
  try {
    pem = fs.readFileSync(caPath);
  } catch {
    throw invalid("ROUTEROS_CA_CERT_PATH can't be read. Check the path and file permissions.");
  }
  const text = pem.toString("utf8");
  if (/PRIVATE KEY-----/.test(text)) throw invalid("ROUTEROS_CA_CERT_PATH contains a private key. Point it at the CA certificate only.");
  if (!text.includes("-----BEGIN CERTIFICATE-----")) throw invalid("ROUTEROS_CA_CERT_PATH is not a PEM certificate.");
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw invalid("ROUTEROS_CA_CERT_PATH is not a valid X.509 certificate.");
  }
  if (!cert.ca) throw invalid("ROUTEROS_CA_CERT_PATH is not a CA certificate (basicConstraints CA:TRUE is missing).");
  return pem;
}

/**
 * Full connection settings, for code that is about to contact the router.
 * Throws ROUTEROS_DISABLED unless ROUTEROS_ENABLED=true, and ROUTEROS_CONFIG_INVALID naming the
 * missing or bad variables (names only, never values).
 */
export function requireRouterOsConfig(env: Env = process.env): RouterOsConnectionConfig {
  const c = parseCommon(env);
  if (!c.enabled) throw new RouterOsError("ROUTEROS_DISABLED");
  const missing = [
    c.host === null && "ROUTEROS_HOST",
    c.username === undefined && "ROUTEROS_USERNAME",
    c.password === undefined && "ROUTEROS_PASSWORD",
    c.caPath === undefined && "ROUTEROS_CA_CERT_PATH",
  ].filter(Boolean);
  if (missing.length) throw invalid(`RouterOS is enabled but these settings are missing: ${missing.join(", ")}.`);
  return {
    host: c.host!,
    port: c.port,
    username: c.username!,
    password: c.password!,
    ca: loadRouterOsCa(c.caPath!),
    caPath: c.caPath!,
    connectTimeoutMs: c.connectTimeoutMs,
    requestTimeoutMs: c.requestTimeoutMs,
  };
}

/* ══ Stage 2: feature gates and the separate provisioning account ══════════════════════════════
 *
 *   ROUTEROS_DEVICE_VERIFICATION_ENABLED=false  read the HotSpot host table to verify claimed devices
 *                                               (read-only, uses the dsh_api account)
 *   ROUTEROS_PROVISIONING_ENABLED=false         allow the RouterOS provider to provision paid sessions
 *   ROUTEROS_ALLOW_MUTATIONS=false              hard switch for ANY configuration-changing command; with
 *                                               provisioning enabled but this false, DSH only previews
 *   ROUTEROS_PROVISION_USERNAME / _PASSWORD     the separate write-capable account (never dsh_api, never admin)
 *   ROUTEROS_HOTSPOT_SERVER                     expected HotSpot server name (e.g. dsh-hotspot)
 *   ROUTEROS_HOST_MAX_IDLE_SECONDS=300          a host-table entry idle longer than this is stale
 *
 * All default to off; credentials existing never enables anything by itself.
 */

export interface RouterOsFeatureFlags {
  enabled: boolean;
  deviceVerificationEnabled: boolean;
  provisioningEnabled: boolean;
  allowMutations: boolean;
  provisioningCredentialsConfigured: boolean;
  hotspotServer: string | null;
  hostMaxIdleSeconds: number;
}

const HOTSPOT_SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseRouterOsFeatureFlags(env: Env = process.env): RouterOsFeatureFlags {
  const c = parseCommon(env);
  const server = blank(env.ROUTEROS_HOTSPOT_SERVER) ?? null;
  if (server !== null && !HOTSPOT_SERVER_NAME.test(server)) throw invalid("ROUTEROS_HOTSPOT_SERVER may only contain letters, digits, dot, dash and underscore.");
  return {
    enabled: c.enabled,
    deviceVerificationEnabled: flag("ROUTEROS_DEVICE_VERIFICATION_ENABLED", blank(env.ROUTEROS_DEVICE_VERIFICATION_ENABLED), false),
    provisioningEnabled: flag("ROUTEROS_PROVISIONING_ENABLED", blank(env.ROUTEROS_PROVISIONING_ENABLED), false),
    allowMutations: flag("ROUTEROS_ALLOW_MUTATIONS", blank(env.ROUTEROS_ALLOW_MUTATIONS), false),
    provisioningCredentialsConfigured: blank(env.ROUTEROS_PROVISION_USERNAME) !== undefined && blank(env.ROUTEROS_PROVISION_PASSWORD) !== undefined,
    hotspotServer: server,
    hostMaxIdleSeconds: positiveInt("ROUTEROS_HOST_MAX_IDLE_SECONDS", blank(env.ROUTEROS_HOST_MAX_IDLE_SECONDS), 300, 86_400),
  };
}

/**
 * Connection settings for the provisioning account. Throws ROUTEROS_DISABLED / ROUTEROS_CONFIG_INVALID
 * unless RouterOS and provisioning are enabled and the separate account is configured. `allowMutations`
 * is true only when ROUTEROS_ALLOW_MUTATIONS=true; otherwise the connection can only read (dry run).
 */
export function requireRouterOsProvisioningConfig(env: Env = process.env): RouterOsConnectionConfig {
  const base = requireRouterOsConfig(env);
  const flags = parseRouterOsFeatureFlags(env);
  if (!flags.provisioningEnabled) throw invalid("RouterOS provisioning is disabled (ROUTEROS_PROVISIONING_ENABLED is not true).");
  const username = blank(env.ROUTEROS_PROVISION_USERNAME);
  const password = blank(env.ROUTEROS_PROVISION_PASSWORD);
  if (!username || !password) throw invalid("RouterOS provisioning needs ROUTEROS_PROVISION_USERNAME and ROUTEROS_PROVISION_PASSWORD (a separate account).");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) throw invalid("ROUTEROS_PROVISION_USERNAME may only contain letters, digits, dot, dash and underscore.");
  if (username.toLowerCase() === "admin") throw invalid("ROUTEROS_PROVISION_USERNAME must be a dedicated account, never admin.");
  if (username === base.username) throw invalid("ROUTEROS_PROVISION_USERNAME must differ from the read-only ROUTEROS_USERNAME.");
  if (password === base.password) throw invalid("The provisioning account must not reuse the read-only account's password.");
  if (password.length > 256) throw invalid("ROUTEROS_PROVISION_PASSWORD is too long.");
  return { ...base, username, password, allowMutations: flags.allowMutations };
}
