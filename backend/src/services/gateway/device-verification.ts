import { GatewayError } from "./gateway.errors";
import { parseGatewayConfig } from "./gateway.config";
import { createRouterOsDeviceVerifier } from "./routeros/routeros.hotspot";
import { RouterOsError } from "./routeros/routeros.errors";

/**
 * Confirms that a device claimed by the captive portal is really on the hotspot, before any access is
 * granted to it. A RouterOS implementation will check the HotSpot host table (`/ip/hotspot/host`): the
 * MAC is present, its address matches the claim and sits on the hotspot network/interface, and the router
 * identity is the expected one. Session conflicts (the device already holding an active pass) are checked
 * by DSH itself before calling the verifier.
 *
 * Today's gateway is simulated and has no view of a real network, so:
 *  - by default nothing can be verified (UNAVAILABLE / NO_ROUTER_VISIBILITY): paid sessions wait honestly;
 *  - for local development only, GATEWAY_SIMULATED_HOTSPOT_HOSTS can list pretend hotspot devices. Those
 *    "verifications" are labelled simulated everywhere and never mean a real device was seen.
 */

export interface DeviceVerificationRequest {
  wifiSessionId: string;
  macAddress: string;
  ipAddress: string | null;
  hotspotIdentity: string | null;
}

export type DeviceVerificationOutcome = "VERIFIED" | "REJECTED" | "UNAVAILABLE";

export interface DeviceVerificationResult {
  outcome: DeviceVerificationOutcome;
  /** Machine-readable reason, e.g. VERIFIED, NOT_ON_HOTSPOT, IP_MISMATCH, NO_ROUTER_VISIBILITY. */
  code: string;
  mode: string;
  simulated: boolean;
  checkedAt: Date;
}

export interface DeviceVerifier {
  readonly mode: string;
  readonly simulated: boolean;
  verifyDevice(request: DeviceVerificationRequest): Promise<DeviceVerificationResult>;
}

/** The simulated gateway's default: it cannot see any network, so it never verifies anything. */
export class NoVisibilityDeviceVerifier implements DeviceVerifier {
  readonly mode = "simulated";
  readonly simulated = true;
  constructor(private readonly now: () => Date = () => new Date()) {}
  async verifyDevice(): Promise<DeviceVerificationResult> {
    return { outcome: "UNAVAILABLE", code: "NO_ROUTER_VISIBILITY", mode: this.mode, simulated: true, checkedAt: this.now() };
  }
}

/**
 * Development/test stand-in for the RouterOS host table. Results are always marked simulated.
 * Not available when NODE_ENV=production.
 */
export class SimulatedDeviceVerifier implements DeviceVerifier {
  readonly mode = "simulated";
  readonly simulated = true;
  private readonly hosts = new Map<string, string | null>();
  private available = true;

  constructor(hosts: Array<{ mac: string; ip: string | null }> = [], private readonly now: () => Date = () => new Date()) {
    for (const h of hosts) this.addHost(h.mac, h.ip);
  }

  addHost(mac: string, ip: string | null): void {
    this.hosts.set(mac.toUpperCase(), ip);
  }
  removeHost(mac: string): void {
    this.hosts.delete(mac.toUpperCase());
  }
  setAvailable(available: boolean): void {
    this.available = available;
  }

  async verifyDevice(request: DeviceVerificationRequest): Promise<DeviceVerificationResult> {
    const base = { mode: this.mode, simulated: true as const, checkedAt: this.now() };
    if (!this.available) return { ...base, outcome: "UNAVAILABLE", code: "GATEWAY_UNAVAILABLE" };
    const mac = request.macAddress.toUpperCase();
    if (!this.hosts.has(mac)) return { ...base, outcome: "REJECTED", code: "NOT_ON_HOTSPOT" };
    const knownIp = this.hosts.get(mac);
    if (knownIp && request.ipAddress && knownIp !== request.ipAddress) return { ...base, outcome: "REJECTED", code: "IP_MISMATCH" };
    return { ...base, outcome: "VERIFIED", code: "VERIFIED" };
  }
}

/** Parses GATEWAY_SIMULATED_HOTSPOT_HOSTS="AA:BB:CC:DD:EE:01=10.5.50.10,AA:BB:CC:DD:EE:02". */
export function parseSimulatedHosts(raw: string | undefined): Array<{ mac: string; ip: string | null }> {
  if (!raw || raw.trim() === "") return [];
  return raw.split(",").map((entry) => {
    const [macPart, ipPart] = entry.trim().split("=");
    const hex = (macPart ?? "").replace(/[:-]/g, "").toUpperCase();
    if (!/^[0-9A-F]{12}$/.test(hex)) throw new GatewayError("GATEWAY_CONFIG_INVALID", "GATEWAY_SIMULATED_HOTSPOT_HOSTS contains an invalid MAC address.", false);
    const ip = ipPart?.trim() || null;
    if (ip && !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new GatewayError("GATEWAY_CONFIG_INVALID", "GATEWAY_SIMULATED_HOTSPOT_HOSTS contains an invalid IPv4 address.", false);
    return { mac: hex.match(/.{2}/g)!.join(":"), ip };
  });
}

let defaultVerifier: DeviceVerifier | null = null;

/**
 * The verifier matching the configured gateway. In RouterOS mode it reads the real HotSpot host table
 * (when ROUTEROS_DEVICE_VERIFICATION_ENABLED=true) or verifies nothing; the simulated verifier is never
 * used there, so a simulated "verification" can never unlock real access.
 */
export function getDefaultDeviceVerifier(env: NodeJS.ProcessEnv = process.env): DeviceVerifier {
  if (defaultVerifier) return defaultVerifier;
  const config = parseGatewayConfig(env);
  if (config.mode === "routeros") {
    try {
      defaultVerifier = createRouterOsDeviceVerifier(env);
    } catch (err) {
      throw new GatewayError("GATEWAY_CONFIG_INVALID", err instanceof RouterOsError ? err.message : "RouterOS device verification settings are invalid.", false);
    }
    return defaultVerifier;
  }
  const hosts = parseSimulatedHosts(env.GATEWAY_SIMULATED_HOTSPOT_HOSTS);
  if (hosts.length > 0 && (env.NODE_ENV ?? "development") === "production") {
    throw new GatewayError("GATEWAY_CONFIG_INVALID", "GATEWAY_SIMULATED_HOTSPOT_HOSTS is not allowed in production.", false);
  }
  defaultVerifier = hosts.length > 0 ? new SimulatedDeviceVerifier(hosts) : new NoVisibilityDeviceVerifier();
  return defaultVerifier;
}
