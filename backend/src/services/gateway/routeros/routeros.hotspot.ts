import { isIP } from "node:net";
import { parsePortalConfig } from "../../portal/portal-context";
import type { DeviceVerificationRequest, DeviceVerificationResult, DeviceVerifier } from "../device-verification";
import { RouterOsApiClient, RouterOsClientDeps, withRouterOsClient } from "./routeros.client";
import { parseRouterOsFeatureFlags, requireRouterOsConfig, RouterOsConnectionConfig } from "./routeros.config";
import { RouterOsError } from "./routeros.errors";

/**
 * RouterOS HotSpot reads and device verification (read-only, `dsh_api` account).
 *
 * A captive-portal claim (MAC + IP from the browser) is verified only when the router's own HotSpot
 * host table shows exactly that device, on the expected HotSpot server, inside the hotspot subnets,
 * recently seen, with no other device holding the same IP. The frontend's word is never enough, an IP
 * alone never identifies a device, and nothing here can change the router.
 */

type Row = Record<string, string>;

/* ── RouterOS duration strings ─────────────────────────────────────────────────────────────── */

const UNIT_SECONDS: Record<string, number> = { w: 604_800, d: 86_400, h: 3_600, m: 60, s: 1 };

/**
 * Parses RouterOS durations into seconds: "1w2d3h4m5s", "30s", "500ms", "00:05:00", "1d00:05:00".
 * Returns null for anything else (callers treat unparseable as unknown, never as zero).
 */
export function parseRouterOsDuration(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null;
  const text = raw.trim();
  if (text === "" || text.length > 64) return null;
  const clock = text.match(/^(?:(\d+)d)?(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
  if (clock) return Number(clock[1] ?? 0) * 86_400 + Number(clock[2]) * 3_600 + Number(clock[3]) * 60 + Number(clock[4]);
  if (!/^(\d+(ms|w|d|h|m|s))+$/.test(text)) return null;
  let seconds = 0;
  for (const [, n, unit] of text.matchAll(/(\d+)(ms|w|d|h|m|s)/g)) seconds += unit === "ms" ? Number(n) / 1000 : Number(n) * UNIT_SECONDS[unit];
  return seconds;
}

/** Seconds -> RouterOS duration ("2h", "1d30m"). Whole seconds only. */
export function formatRouterOsDuration(totalSeconds: number): string {
  if (!Number.isInteger(totalSeconds) || totalSeconds <= 0) throw new RangeError("Duration must be a positive whole number of seconds.");
  let rest = totalSeconds;
  let out = "";
  for (const unit of ["w", "d", "h", "m", "s"] as const) {
    const n = Math.floor(rest / UNIT_SECONDS[unit]);
    if (n > 0) {
      out += `${n}${unit}`;
      rest -= n * UNIT_SECONDS[unit];
    }
  }
  return out;
}

/* ── identifiers ───────────────────────────────────────────────────────────────────────────── */

/** Strict MAC normalisation for router data: AA:BB:CC:DD:EE:FF, unicast only; null if not valid. */
export function normalizeHotspotMac(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const hex = raw.trim().replace(/[:-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) return null;
  if (/^0{12}$/.test(hex) || /^F{12}$/.test(hex) || (parseInt(hex.slice(0, 2), 16) & 1) === 1) return null;
  return hex.match(/.{2}/g)!.join(":");
}

export function isValidIpv4(raw: string | undefined | null): raw is string {
  return typeof raw === "string" && isIP(raw) === 4 && raw.split(".").every((p) => String(Number(p)) === p);
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

export interface Ipv4Subnet {
  base: number;
  mask: number;
  text: string;
}

export function ipInSubnets(ip: string, subnets: readonly Ipv4Subnet[]): boolean {
  const n = ipv4ToInt(ip);
  return subnets.some((s) => ((n & s.mask) >>> 0) === s.base);
}

/* ── read helpers ──────────────────────────────────────────────────────────────────────────── */

export interface HotspotServer {
  name: string;
  interface: string | null;
  profile: string | null;
  disabled: boolean;
}

export interface HotspotHost {
  id: string;
  macAddress: string | null;
  address: string | null;
  toAddress: string | null;
  server: string | null;
  authorized: boolean;
  bypassed: boolean;
  idleSeconds: number | null;
  hostDeadSeconds: number | null;
}

export interface HotspotActiveEntry {
  id: string;
  user: string | null;
  macAddress: string | null;
  address: string | null;
  server: string | null;
  uptimeSeconds: number | null;
}

export interface HotspotUser {
  id: string;
  name: string;
  profile: string | null;
  macAddress: string | null;
  server: string | null;
  limitUptimeSeconds: number | null;
  /** Online time over all sessions (RouterOS read-only counter). */
  uptimeSeconds: number | null;
  comment: string | null;
  disabled: boolean;
}

export interface HotspotCookie {
  id: string;
  user: string | null;
  macAddress: string | null;
  expiresInSeconds: number | null;
  /** True for MAC cookies (flag M), false for browser cookies of the `cookie` login method. */
  macCookie: boolean;
}

export interface HotspotUserProfile {
  id: string;
  name: string;
  sharedUsers: string | null;
  rateLimit: string | null;
  sessionTimeoutSeconds: number | null;
}

const yes = (v: string | undefined) => v === "true" || v === "yes";
const str = (v: string | undefined) => (v === undefined || v === "" ? null : v);

export async function listHotspotServers(client: RouterOsApiClient): Promise<HotspotServer[]> {
  const rows = await client.print("/ip/hotspot", { proplist: ["name", "interface", "profile", "disabled"] });
  return rows.map((r: Row) => ({ name: r.name ?? "", interface: str(r.interface), profile: str(r.profile), disabled: yes(r.disabled) }));
}

function toHost(r: Row): HotspotHost {
  return {
    id: r[".id"] ?? "",
    macAddress: normalizeHotspotMac(r["mac-address"]),
    address: str(r.address),
    toAddress: str(r["to-address"]),
    server: str(r.server),
    authorized: yes(r.authorized),
    bypassed: yes(r.bypassed),
    idleSeconds: parseRouterOsDuration(r["idle-time"]),
    hostDeadSeconds: parseRouterOsDuration(r["host-dead-time"]),
  };
}
const HOST_PROPS = [".id", "mac-address", "address", "to-address", "server", "authorized", "bypassed", "idle-time", "host-dead-time"];

export async function findHotspotHostsByMac(client: RouterOsApiClient, mac: string): Promise<HotspotHost[]> {
  return (await client.print("/ip/hotspot/host", { proplist: HOST_PROPS, where: { "mac-address": mac } })).map(toHost);
}
export async function findHotspotHostsByAddress(client: RouterOsApiClient, ip: string): Promise<HotspotHost[]> {
  return (await client.print("/ip/hotspot/host", { proplist: HOST_PROPS, where: { address: ip } })).map(toHost);
}

function toActive(r: Row): HotspotActiveEntry {
  return { id: r[".id"] ?? "", user: str(r.user), macAddress: normalizeHotspotMac(r["mac-address"]), address: str(r.address), server: str(r.server), uptimeSeconds: parseRouterOsDuration(r.uptime) };
}
const ACTIVE_PROPS = [".id", "user", "mac-address", "address", "server", "uptime"];

export async function listHotspotActive(client: RouterOsApiClient, where?: Record<string, string>): Promise<HotspotActiveEntry[]> {
  return (await client.print("/ip/hotspot/active", { proplist: ACTIVE_PROPS, ...(where ? { where } : {}) })).map(toActive);
}

function toUser(r: Row): HotspotUser {
  return {
    id: r[".id"] ?? "",
    name: r.name ?? "",
    profile: str(r.profile),
    macAddress: normalizeHotspotMac(r["mac-address"]),
    server: str(r.server),
    limitUptimeSeconds: parseRouterOsDuration(r["limit-uptime"]),
    uptimeSeconds: parseRouterOsDuration(r.uptime),
    comment: str(r.comment),
    disabled: yes(r.disabled),
  };
}
// Never request the `password` property.
const USER_PROPS = [".id", "name", "profile", "mac-address", "server", "limit-uptime", "uptime", "comment", "disabled"];

export async function findHotspotUsers(client: RouterOsApiClient, where: Record<string, string>): Promise<HotspotUser[]> {
  return (await client.print("/ip/hotspot/user", { proplist: USER_PROPS, where })).map(toUser);
}

/** Cookie entries (both login methods). `where` filters exactly, e.g. { user: "dsh-…" }. */
export async function listHotspotCookies(client: RouterOsApiClient, where?: Record<string, string>): Promise<HotspotCookie[]> {
  const rows = await client.print("/ip/hotspot/cookie", { proplist: [".id", "user", "mac-address", "expires-in", "mac-cookie"], ...(where ? { where } : {}) });
  return rows.map((r: Row) => ({ id: r[".id"] ?? "", user: str(r.user), macAddress: normalizeHotspotMac(r["mac-address"]), expiresInSeconds: parseRouterOsDuration(r["expires-in"]), macCookie: yes(r["mac-cookie"]) }));
}

export async function findHotspotUserProfile(client: RouterOsApiClient, name: string): Promise<HotspotUserProfile | null> {
  const rows = await client.print("/ip/hotspot/user/profile", { proplist: [".id", "name", "shared-users", "rate-limit", "session-timeout"], where: { name } });
  if (rows.length !== 1) return null;
  const r = rows[0];
  return { id: r[".id"] ?? "", name: r.name ?? "", sharedUsers: str(r["shared-users"]), rateLimit: str(r["rate-limit"]), sessionTimeoutSeconds: parseRouterOsDuration(r["session-timeout"]) };
}

/* ── verification (pure) ───────────────────────────────────────────────────────────────────── */

export type HostVerificationCode =
  | "VERIFIED"
  | "INVALID_MAC"
  | "INVALID_IP"
  | "IP_REQUIRED"
  | "HOTSPOT_NOT_CONFIGURED"
  | "HOTSPOT_SERVER_DISABLED"
  | "HOTSPOT_SUBNETS_NOT_CONFIGURED"
  | "ROUTER_IDENTITY_MISMATCH"
  | "NOT_ON_HOTSPOT"
  | "AMBIGUOUS_HOST"
  | "IP_MISMATCH"
  | "OUTSIDE_HOTSPOT_NETWORK"
  | "WRONG_HOTSPOT_SERVER"
  | "HOST_STALE"
  | "IP_CONFLICT"
  | "HOST_BYPASSED";

export interface HostVerificationInput {
  claimedMac: string;
  claimedIp: string | null;
  claimedIdentity: string | null;
  routerIdentity: string | null;
  servers: HotspotServer[];
  expectedServer: string | null;
  clientSubnets: readonly Ipv4Subnet[];
  hostsForMac: HotspotHost[];
  hostsForIp: HotspotHost[];
  maxIdleSeconds: number;
}

export interface HostVerificationDecision {
  outcome: "VERIFIED" | "REJECTED" | "UNAVAILABLE";
  code: HostVerificationCode;
}

/**
 * Decides a device claim from router data. Order matters: problems with the claim itself, then with the
 * router configuration (UNAVAILABLE: nothing can be verified yet, try later), then the host match.
 * A stale host is UNAVAILABLE (the device may simply be asleep), everything contradictory is REJECTED.
 */
export function evaluateHostVerification(input: HostVerificationInput): HostVerificationDecision {
  const mac = normalizeHotspotMac(input.claimedMac);
  if (!mac) return { outcome: "REJECTED", code: "INVALID_MAC" };
  if (input.claimedIp === null || input.claimedIp === "") return { outcome: "UNAVAILABLE", code: "IP_REQUIRED" };
  if (!isValidIpv4(input.claimedIp)) return { outcome: "REJECTED", code: "INVALID_IP" };

  const enabled = input.servers.filter((s) => !s.disabled);
  if (input.servers.length === 0) return { outcome: "UNAVAILABLE", code: "HOTSPOT_NOT_CONFIGURED" };
  if (input.expectedServer) {
    const s = input.servers.find((x) => x.name === input.expectedServer);
    if (!s) return { outcome: "UNAVAILABLE", code: "HOTSPOT_NOT_CONFIGURED" };
    if (s.disabled) return { outcome: "UNAVAILABLE", code: "HOTSPOT_SERVER_DISABLED" };
  } else if (enabled.length === 0) return { outcome: "UNAVAILABLE", code: "HOTSPOT_SERVER_DISABLED" };
  if (input.clientSubnets.length === 0) return { outcome: "UNAVAILABLE", code: "HOTSPOT_SUBNETS_NOT_CONFIGURED" };
  if (input.claimedIdentity && input.routerIdentity && input.claimedIdentity !== input.routerIdentity) return { outcome: "REJECTED", code: "ROUTER_IDENTITY_MISMATCH" };

  const hosts = input.hostsForMac.filter((h) => h.macAddress === mac);
  if (hosts.length === 0) return { outcome: "REJECTED", code: "NOT_ON_HOTSPOT" };
  if (hosts.length > 1) return { outcome: "REJECTED", code: "AMBIGUOUS_HOST" };
  const host = hosts[0];
  if (host.bypassed) return { outcome: "REJECTED", code: "HOST_BYPASSED" };
  if (host.address !== input.claimedIp && host.toAddress !== input.claimedIp) return { outcome: "REJECTED", code: "IP_MISMATCH" };
  if (!ipInSubnets(input.claimedIp, input.clientSubnets)) return { outcome: "REJECTED", code: "OUTSIDE_HOTSPOT_NETWORK" };
  const serverNames = input.expectedServer ? [input.expectedServer] : enabled.map((s) => s.name);
  if (!host.server || !serverNames.includes(host.server)) return { outcome: "REJECTED", code: "WRONG_HOTSPOT_SERVER" };
  const idle = Math.max(host.idleSeconds ?? Infinity, 0);
  const dead = host.hostDeadSeconds ?? 0;
  if (idle > input.maxIdleSeconds || dead > input.maxIdleSeconds) return { outcome: "UNAVAILABLE", code: "HOST_STALE" };
  if (input.hostsForIp.some((h) => h.macAddress !== mac && (h.address === input.claimedIp || h.toAddress === input.claimedIp))) return { outcome: "REJECTED", code: "IP_CONFLICT" };
  return { outcome: "VERIFIED", code: "VERIFIED" };
}

/* ── verifier ──────────────────────────────────────────────────────────────────────────────── */

export interface RouterOsDeviceVerifierOptions {
  config: RouterOsConnectionConfig;
  clientSubnets: readonly Ipv4Subnet[];
  expectedServer: string | null;
  maxIdleSeconds: number;
  clientDeps?: RouterOsClientDeps;
  now?: () => Date;
}

/** Gathers router data and applies `evaluateHostVerification`. Read-only; never throws for router problems. */
export async function readHostVerificationData(client: RouterOsApiClient, mac: string, ip: string) {
  const identityRows = await client.print("/system/identity", { proplist: ["name"] });
  const servers = await listHotspotServers(client);
  if (servers.length === 0) return { routerIdentity: identityRows[0]?.name ?? null, servers, hostsForMac: [], hostsForIp: [] };
  const hostsForMac = await findHotspotHostsByMac(client, mac);
  const hostsForIp = await findHotspotHostsByAddress(client, ip);
  return { routerIdentity: identityRows[0]?.name ?? null, servers, hostsForMac, hostsForIp };
}

export class RouterOsDeviceVerifier implements DeviceVerifier {
  readonly mode = "routeros";
  readonly simulated = false;
  private readonly now: () => Date;

  constructor(private readonly options: RouterOsDeviceVerifierOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async verifyDevice(request: DeviceVerificationRequest): Promise<DeviceVerificationResult> {
    const base = { mode: this.mode, simulated: false as const };
    const done = (d: { outcome: DeviceVerificationResult["outcome"]; code: string }): DeviceVerificationResult => ({ ...base, ...d, checkedAt: this.now() });
    const mac = normalizeHotspotMac(request.macAddress);
    if (!mac) return done({ outcome: "REJECTED", code: "INVALID_MAC" });
    if (!request.ipAddress) return done({ outcome: "UNAVAILABLE", code: "IP_REQUIRED" });
    if (!isValidIpv4(request.ipAddress)) return done({ outcome: "REJECTED", code: "INVALID_IP" });
    try {
      const data = await withRouterOsClient(this.options.config, (c) => readHostVerificationData(c, mac, request.ipAddress!), this.options.clientDeps);
      return done(
        evaluateHostVerification({
          claimedMac: mac,
          claimedIp: request.ipAddress,
          claimedIdentity: request.hotspotIdentity,
          routerIdentity: data.routerIdentity,
          servers: data.servers,
          expectedServer: this.options.expectedServer,
          clientSubnets: this.options.clientSubnets,
          hostsForMac: data.hostsForMac,
          hostsForIp: data.hostsForIp,
          maxIdleSeconds: this.options.maxIdleSeconds,
        })
      );
    } catch (err) {
      const code = err instanceof RouterOsError ? err.code : "ROUTEROS_ERROR";
      return done({ outcome: "UNAVAILABLE", code });
    }
  }
}

/** RouterOS mode with ROUTEROS_DEVICE_VERIFICATION_ENABLED off: nothing is verified, ever. */
export class DisabledRouterOsDeviceVerifier implements DeviceVerifier {
  readonly mode = "routeros";
  readonly simulated = false;
  constructor(private readonly now: () => Date = () => new Date()) {}
  async verifyDevice(): Promise<DeviceVerificationResult> {
    return { outcome: "UNAVAILABLE", code: "DEVICE_VERIFICATION_DISABLED", mode: this.mode, simulated: false, checkedAt: this.now() };
  }
}

/** Builds the RouterOS verifier from the environment (read-only account). */
export function createRouterOsDeviceVerifier(env: NodeJS.ProcessEnv = process.env, clientDeps: RouterOsClientDeps = {}): DeviceVerifier {
  const flags = parseRouterOsFeatureFlags(env);
  if (!flags.enabled || !flags.deviceVerificationEnabled) return new DisabledRouterOsDeviceVerifier();
  return new RouterOsDeviceVerifier({
    config: { ...requireRouterOsConfig(env), allowMutations: false },
    clientSubnets: parsePortalConfig(env).clientSubnets,
    expectedServer: flags.hotspotServer,
    maxIdleSeconds: flags.hostMaxIdleSeconds,
    clientDeps,
  });
}
