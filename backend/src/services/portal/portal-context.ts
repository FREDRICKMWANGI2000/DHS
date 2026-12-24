import { isIP } from "net";
import { z } from "zod";

/**
 * Captive portal redirect contract (MikroTik RouterOS HotSpot).
 *
 * The router's login page (see docs/CAPTIVE_PORTAL.md) redirects unauthenticated devices to
 *   <PORTAL_URL>/hotspot?mac=$(mac-esc)&ip=$(ip)&login=$(link-login-only-esc)&dst=$(link-orig-esc)&identity=$(identity)
 *
 * Everything in that URL is controlled by the browser, so it is validated here and stored only as a
 * CLAIM. A MAC address from a URL is never proof of which device is connected; the gateway verifies it
 * later. The router login URL must point at a configured router, and the original URL is only ever
 * offered as a link after real access has been granted (never an automatic redirect).
 */

export interface PortalConfig {
  /** Router hosts allowed in the HotSpot login URL (hostname or IPv4, optionally with :port). */
  routerHosts: string[];
  /** IPv4 CIDRs the hotspot hands out. Empty = no subnet restriction configured yet. */
  clientSubnets: Array<{ base: number; mask: number; text: string }>;
  /** Address hotspot devices use to reach the portal (e.g. http://portal.dsh.lan). Null = not configured. */
  portalUrl: string | null;
}

export class PortalContextError extends Error {
  constructor(public readonly field: string, message: string) {
    super(message);
    this.name = "PortalContextError";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function parseCidr(text: string): { base: number; mask: number; text: string } {
  const m = text.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m || isIP(m[1]) !== 4 || Number(m[2]) > 32) throw new Error(`'${text.trim()}' is not an IPv4 CIDR such as 10.5.50.0/24.`);
  const bits = Number(m[2]);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (ipv4ToInt(m[1]) & mask) >>> 0, mask, text: `${m[1]}/${bits}` };
}

const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/i;

/** Reads HOTSPOT_ROUTER_HOSTS, HOTSPOT_CLIENT_SUBNETS and PORTAL_URL. Throws with the variable name on bad values. */
export function parsePortalConfig(env: NodeJS.ProcessEnv = process.env): PortalConfig {
  const list = (key: string) =>
    (env[key] ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);

  const routerHosts = list("HOTSPOT_ROUTER_HOSTS").map((h) => {
    const host = h.toLowerCase();
    if (!HOST_RE.test(host)) throw new Error(`HOTSPOT_ROUTER_HOSTS contains an invalid host: '${h}'.`);
    return host;
  });

  const clientSubnets = list("HOTSPOT_CLIENT_SUBNETS").map((c) => {
    try {
      return parseCidr(c);
    } catch (err) {
      throw new Error(`HOTSPOT_CLIENT_SUBNETS: ${(err as Error).message}`);
    }
  });

  let portalUrl: string | null = null;
  const rawPortal = (env.PORTAL_URL ?? "").trim();
  if (rawPortal) {
    let url: URL;
    try {
      url = new URL(rawPortal);
    } catch {
      throw new Error("PORTAL_URL must be an absolute http(s) URL such as http://portal.dsh.lan.");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
      throw new Error("PORTAL_URL must be an origin only (scheme, host and optional port), e.g. http://portal.dsh.lan.");
    }
    portalUrl = url.origin;
  }
  return { routerHosts, clientSubnets, portalUrl };
}

/** Raw parameters as the browser forwards them from the HotSpot redirect. */
export const portalContextInputSchema = z
  .object({
    mac: z.string().max(64),
    ip: z.string().max(64).optional(),
    loginUrl: z.string().max(512).optional(),
    originalUrl: z.string().max(2048).optional(),
    identity: z.string().max(64).optional(),
  })
  .strict();
export type PortalContextInput = z.infer<typeof portalContextInputSchema>;

export interface DeviceClaim {
  /** AA:BB:CC:DD:EE:FF, a claim until the gateway verifies it. */
  mac: string;
  ip: string | null;
  routerLoginUrl: string | null;
  originalUrl: string | null;
  hotspotIdentity: string | null;
}

function normalizeMac(raw: string): string {
  const hex = raw.trim().replace(/[:-]/g, "").toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(hex)) throw new PortalContextError("mac", "The device address from the Wi-Fi login page is not valid.");
  const mac = hex.match(/.{2}/g)!.join(":");
  const firstOctet = parseInt(hex.slice(0, 2), 16);
  // All-zero, broadcast and multicast addresses never identify a single device.
  if (/^0{12}$/.test(hex) || /^F{12}$/.test(hex) || (firstOctet & 1) === 1) {
    throw new PortalContextError("mac", "The device address from the Wi-Fi login page is not valid.");
  }
  return mac;
}

function hostOf(url: URL): string {
  return url.port ? `${url.hostname.toLowerCase()}:${url.port}` : url.hostname.toLowerCase();
}

/**
 * Validates captive-portal context. Throws PortalContextError naming the field (never echoing the value).
 * MikroTik HotSpot is IPv4 only, so only IPv4 client addresses are accepted.
 */
export function parsePortalContext(raw: unknown, config: PortalConfig): DeviceClaim {
  const parsed = portalContextInputSchema.safeParse(raw);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? "device");
    throw new PortalContextError(field, "The Wi-Fi login details are incomplete or not valid. Reconnect to DSH Wi-Fi and try again.");
  }
  const input = parsed.data;
  const mac = normalizeMac(input.mac);

  let ip: string | null = null;
  if (input.ip !== undefined && input.ip.trim() !== "") {
    const candidate = input.ip.trim();
    if (isIP(candidate) !== 4) throw new PortalContextError("ip", "The device IP address from the Wi-Fi login page is not valid.");
    if (config.clientSubnets.length > 0) {
      const n = ipv4ToInt(candidate);
      if (!config.clientSubnets.some((s) => ((n & s.mask) >>> 0) === s.base)) {
        throw new PortalContextError("ip", "This device address is not on the DSH Wi-Fi network.");
      }
    }
    ip = candidate;
  }

  let routerLoginUrl: string | null = null;
  if (input.loginUrl !== undefined && input.loginUrl.trim() !== "") {
    let url: URL;
    try {
      url = new URL(input.loginUrl.trim());
    } catch {
      throw new PortalContextError("loginUrl", "The Wi-Fi login address is not valid.");
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/login" ||
      !config.routerHosts.includes(hostOf(url))
    ) {
      // Not one of our routers (or not its login page): refuse rather than ever sending the customer there.
      throw new PortalContextError("loginUrl", "The Wi-Fi login address does not belong to a DSH hotspot.");
    }
    routerLoginUrl = `${url.protocol}//${hostOf(url)}/login`;
  }

  let originalUrl: string | null = null;
  if (input.originalUrl !== undefined && input.originalUrl.trim() !== "") {
    try {
      const url = new URL(input.originalUrl.trim());
      // Only plain web pages; never javascript:, data:, file: or URLs carrying credentials.
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) originalUrl = url.toString().slice(0, 2048);
    } catch {
      originalUrl = null; // A bad "original page" is dropped, not fatal: it is only a convenience link.
    }
  }

  let hotspotIdentity: string | null = null;
  if (input.identity !== undefined && input.identity.trim() !== "") {
    if (!/^[A-Za-z0-9 ._-]{1,64}$/.test(input.identity.trim())) throw new PortalContextError("identity", "The hotspot name is not valid.");
    hotspotIdentity = input.identity.trim();
  }

  return { mac, ip, routerLoginUrl, originalUrl, hotspotIdentity };
}

/** "AA:BB:CC:DD:EE:FF" -> "AA:BB:••:••:••:FF" for logs and audit entries. */
export function maskMac(mac: string | null | undefined): string | null {
  if (!mac) return null;
  const parts = mac.split(":");
  return parts.length === 6 ? `${parts[0]}:${parts[1]}:••:••:••:${parts[5]}` : null;
}
