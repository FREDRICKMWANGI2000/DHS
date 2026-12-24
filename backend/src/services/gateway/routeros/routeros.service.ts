import { RouterOsApiClient, RouterOsClientDeps, RouterOsTlsInfo, withRouterOsClient } from "./routeros.client";
import { parseRouterOsFeatureFlags, requireRouterOsConfig, requireRouterOsProvisioningConfig, routerOsHostOf, RouterOsConnectionConfig, summarizeRouterOsConfig } from "./routeros.config";
import { RouterOsError, RouterOsErrorCode, RouterOsTlsFailure } from "./routeros.errors";

/**
 * Read-only RouterOS operations for Stage 1: identity, version and resources, interfaces, IP
 * addresses and the connection itself. Results are trimmed to the fields DSH needs; no
 * configuration export, users, secrets or certificates are ever read.
 */

export interface RouterIdentity { name: string | null }
export interface RouterResources {
  version: string | null;
  uptime: string | null;
  architecture: string | null;
  boardName: string | null;
  platform: string | null;
  cpuCount: number | null;
  cpuLoadPercent: number | null;
  freeMemoryBytes: number | null;
  totalMemoryBytes: number | null;
}
export interface RouterLicense { level: string | null }
export interface RouterInterface { name: string; type: string | null; running: boolean; disabled: boolean; mtu: number | null }
export interface RouterAddress { address: string; network: string | null; interface: string | null; disabled: boolean; dynamic: boolean }

const num = (v: string | undefined): number | null => (v !== undefined && /^\d+(\.\d+)?$/.test(v) ? Number(v) : null);
const bool = (v: string | undefined): boolean => v === "true" || v === "yes";
const str = (v: string | undefined): string | null => (v === undefined || v === "" ? null : v.slice(0, 256));

export async function getRouterIdentity(client: RouterOsApiClient): Promise<RouterIdentity> {
  const [row] = await client.print("/system/identity", { proplist: ["name"] });
  return { name: str(row?.name) };
}

export async function getRouterResources(client: RouterOsApiClient): Promise<RouterResources> {
  const [row = {}] = await client.print("/system/resource", {
    proplist: ["version", "uptime", "architecture-name", "board-name", "platform", "cpu-count", "cpu-load", "free-memory", "total-memory"],
  });
  return {
    version: str(row.version),
    uptime: str(row.uptime),
    architecture: str(row["architecture-name"]),
    boardName: str(row["board-name"]),
    platform: str(row.platform),
    cpuCount: num(row["cpu-count"]),
    cpuLoadPercent: num(row["cpu-load"]),
    freeMemoryBytes: num(row["free-memory"]),
    totalMemoryBytes: num(row["total-memory"]),
  };
}

/** CHR licence level (free, p1, p10, p-unlimited…). Read with the same `read` policy. */
export async function getRouterLicense(client: RouterOsApiClient): Promise<RouterLicense> {
  const [row = {}] = await client.print("/system/license", { proplist: ["level"] });
  return { level: str(row.level) };
}

export async function getRouterInterfaces(client: RouterOsApiClient): Promise<RouterInterface[]> {
  const rows = await client.print("/interface", { proplist: ["name", "type", "running", "disabled", "mtu"] });
  return rows.map((r) => ({ name: str(r.name) ?? "(unnamed)", type: str(r.type), running: bool(r.running), disabled: bool(r.disabled), mtu: num(r.mtu) }));
}

export async function getRouterAddresses(client: RouterOsApiClient): Promise<RouterAddress[]> {
  const rows = await client.print("/ip/address", { proplist: ["address", "network", "interface", "disabled", "dynamic"] });
  return rows.map((r) => ({ address: str(r.address) ?? "", network: str(r.network), interface: str(r.interface), disabled: bool(r.disabled), dynamic: bool(r.dynamic) }));
}

/* ── Health ──────────────────────────────────────────────────────────────────────────────── */

export type RouterOsHealthStatus = "CONNECTED" | "DISABLED" | "NOT_CONFIGURED" | "UNREACHABLE" | "TIMEOUT" | "TLS_ERROR" | "AUTH_FAILED" | "ERROR";

export interface RouterOsHealth {
  provider: "routeros";
  enabled: boolean;
  status: RouterOsHealthStatus;
  /** This health check only reads (read-only account); it never changes the router. */
  readOnly: true;
  /** ROUTEROS_PROVISIONING_ENABLED and ROUTEROS_ALLOW_MUTATIONS are both true (separate account). */
  provisioningEnabled: boolean;
  /** Feature switches as configured (false when they cannot be parsed). */
  features: { deviceVerification: boolean; provisioningRequested: boolean; mutationsAllowed: boolean; dryRun: boolean };
  checkedAt: string;
  latencyMs: number | null;
  lastSuccessfulConnectionAt: string | null;
  connection: { host: string | null; port: number; transport: "api-ssl" };
  tls: { verified: boolean; failure: RouterOsTlsFailure | null; protocol: string | null; cipher: string | null; certificateSubject: string | null; certificateIssuer: string | null; certificateSubjectAltName: string | null; certificateValidTo: string | null };
  router: { identity: string | null; version: string | null; uptime: string | null; architecture: string | null; boardName: string | null; licenseLevel: string | null; cpuLoadPercent: number | null; freeMemoryBytes: number | null; totalMemoryBytes: number | null } | null;
  interfaces: RouterInterface[] | null;
  addresses: RouterAddress[] | null;
  /** Safe, fixed message and code; never raw socket, TLS or router text. */
  error: { code: RouterOsErrorCode; message: string } | null;
}

/** In-process record of the last good connection (resets on restart). */
let lastSuccessAt: Date | null = null;
export function getLastRouterOsSuccess(): Date | null {
  return lastSuccessAt;
}
/** Tests only. */
export function resetRouterOsHealthState(): void {
  lastSuccessAt = null;
}

const STATUS_BY_CODE: Partial<Record<RouterOsErrorCode, RouterOsHealthStatus>> = {
  ROUTEROS_DISABLED: "DISABLED",
  ROUTEROS_CONFIG_INVALID: "NOT_CONFIGURED",
  ROUTEROS_UNREACHABLE: "UNREACHABLE",
  ROUTEROS_TIMEOUT: "TIMEOUT",
  ROUTEROS_TLS_ERROR: "TLS_ERROR",
  ROUTEROS_AUTH_FAILED: "AUTH_FAILED",
};

export interface RouterOsHealthDeps {
  env?: Record<string, string | undefined>;
  /** Overrides the configuration (tests). */
  config?: RouterOsConnectionConfig;
  client?: RouterOsClientDeps;
  now?: () => Date;
}

/** Runs a full read-only check. Never throws: every failure becomes a classified status. */
export async function checkRouterOsHealth(deps: RouterOsHealthDeps = {}): Promise<RouterOsHealth> {
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const started = now();
  let features = { deviceVerification: false, provisioningRequested: false, mutationsAllowed: false, dryRun: false };
  let provisioningEnabled = false;
  try {
    const f = parseRouterOsFeatureFlags(env);
    features = { deviceVerification: f.enabled && f.deviceVerificationEnabled, provisioningRequested: f.enabled && f.provisioningEnabled, mutationsAllowed: f.allowMutations, dryRun: f.enabled && f.provisioningEnabled && !f.allowMutations };
    provisioningEnabled = features.provisioningRequested && features.mutationsAllowed && requireRouterOsProvisioningConfig(env).allowMutations === true;
  } catch {
    // Invalid settings are reported through the status below.
  }
  const base = (enabled: boolean, host: string | null, port: number): RouterOsHealth => ({
    provider: "routeros",
    enabled,
    status: "ERROR",
    readOnly: true,
    provisioningEnabled,
    features,
    checkedAt: started.toISOString(),
    latencyMs: null,
    lastSuccessfulConnectionAt: lastSuccessAt?.toISOString() ?? null,
    connection: { host, port, transport: "api-ssl" },
    tls: { verified: false, failure: null, protocol: null, cipher: null, certificateSubject: null, certificateIssuer: null, certificateSubjectAltName: null, certificateValidTo: null },
    router: null,
    interfaces: null,
    addresses: null,
    error: null,
  });

  let config: RouterOsConnectionConfig;
  let health: RouterOsHealth;
  try {
    if (deps.config) {
      config = deps.config;
    } else {
      const summary = summarizeRouterOsConfig(env);
      if (!summary.enabled) return { ...base(false, routerOsHostOf(env), summary.port), status: "DISABLED", error: { code: "ROUTEROS_DISABLED", message: new RouterOsError("ROUTEROS_DISABLED").message } };
      config = requireRouterOsConfig(env);
    }
    health = base(true, config.host, config.port);
  } catch (err) {
    const e = err instanceof RouterOsError ? err : new RouterOsError("ROUTEROS_CONFIG_INVALID");
    return { ...base(true, null, 0), status: STATUS_BY_CODE[e.code] ?? "NOT_CONFIGURED", error: { code: e.code, message: e.message } };
  }

  let tlsInfo: RouterOsTlsInfo | null = null;
  try {
    const result = await withRouterOsClient(config, async (client) => {
      tlsInfo = client.tlsInfo;
      const identity = await getRouterIdentity(client);
      const resources = await getRouterResources(client);
      const license = await getRouterLicense(client);
      const interfaces = await getRouterInterfaces(client);
      const addresses = await getRouterAddresses(client);
      return { identity, resources, license, interfaces, addresses };
    }, deps.client);
    const finished = now();
    lastSuccessAt = finished;
    const t = tlsInfo as RouterOsTlsInfo | null;
    return {
      ...health,
      status: "CONNECTED",
      latencyMs: finished.getTime() - started.getTime(),
      lastSuccessfulConnectionAt: finished.toISOString(),
      tls: { verified: true, failure: null, protocol: t?.protocol ?? null, cipher: t?.cipher ?? null, certificateSubject: t?.subject ?? null, certificateIssuer: t?.issuer ?? null, certificateSubjectAltName: t?.subjectAltName ?? null, certificateValidTo: t?.validTo ?? null },
      router: {
        identity: result.identity.name,
        version: result.resources.version,
        uptime: result.resources.uptime,
        architecture: result.resources.architecture,
        boardName: result.resources.boardName,
        licenseLevel: result.license.level,
        cpuLoadPercent: result.resources.cpuLoadPercent,
        freeMemoryBytes: result.resources.freeMemoryBytes,
        totalMemoryBytes: result.resources.totalMemoryBytes,
      },
      interfaces: result.interfaces,
      addresses: result.addresses,
    };
  } catch (err) {
    const e = err instanceof RouterOsError ? err : new RouterOsError("ROUTEROS_PROTOCOL_ERROR");
    // Login and commands only happen after a verified handshake, so a failure there still means TLS was verified.
    const verified = tlsInfo !== null || e.phase === "login" || e.phase === "command";
    return {
      ...health,
      status: STATUS_BY_CODE[e.code] ?? "ERROR",
      latencyMs: now().getTime() - started.getTime(),
      tls: { ...health.tls, verified, failure: e.tlsFailure ?? null },
      error: { code: e.code, message: e.message },
    };
  }
}
