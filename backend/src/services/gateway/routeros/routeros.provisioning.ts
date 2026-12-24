import { randomBytes } from "node:crypto";
import { GatewayError } from "../gateway.errors";
import type { GatewayAccessStatus, ProvisionAccessResult, ReconnectAccessRequest, ReconnectAccessResult, ReconnectPrecheck, RevokeAccessResult, ValidProvisionAccessRequest } from "../gateway.types";
import { MIN_RECONNECT_SECONDS } from "../gateway.types";
import { RouterOsApiClient, RouterOsClientDeps, withRouterOsClient } from "./routeros.client";
import { RouterOsConnectionConfig } from "./routeros.config";
import { RouterOsError, routerOsToGatewayError } from "./routeros.errors";
import {
  evaluateHostVerification,
  findHotspotHostsByMac,
  findHotspotUserProfile,
  findHotspotUsers,
  formatRouterOsDuration,
  HotspotUserProfile,
  Ipv4Subnet,
  isValidIpv4,
  listHotspotActive,
  listHotspotCookies,
  normalizeHotspotMac,
  readHostVerificationData,
} from "./routeros.hotspot";

/**
 * RouterOS HotSpot provisioning for one paid, device-verified DSH Wi-Fi session.
 *
 * Correlation: each session owns exactly one HotSpot user, named `dsh-<uuid without dashes>` and
 * commented `dsh-session:<uuid>`. Nothing else (no phone, email, payment or customer data) is written
 * to the router. DSH only ever touches entries carrying both that name and that comment.
 *
 * Mapping (package snapshot -> HotSpot):
 *   user.profile      = wifi_packages.gateway_profile_name (the profile must already exist on the router)
 *   user.mac-address  = the gateway-verified device MAC (binds the user to that one device)
 *   user.limit-uptime = durationMinutesSnapshot (cumulative online time cap, router-side backstop)
 *   user.server       = ROUTEROS_HOTSPOT_SERVER when configured
 *   profile.shared-users    must be 1
 *   profile.session-timeout must be set and >= the duration (router-side backstop)
 *   profile.rate-limit      must equal "<up>k/<down>k" when the package defines speeds (rx/tx from the
 *                           router's view = client upload/download); not required when it defines none
 *   limit-bytes-total       not set: DSH packages have no data cap.
 * The paid duration is WALL-CLOCK (expiresAt = activatedAt + duration), enforced by DSH's expiry sweep,
 * which revokes the user. limit-uptime/session-timeout only guarantee the router never grants more.
 *
 * Idempotency: provisioning finds an existing user by comment and reuses it; if the device is already
 * logged in as that user nothing is changed. A partial failure (user created, login failed) is
 * repaired by the next attempt. Access is reported ACTIVE only after the router lists the login.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function routerOsUserName(wifiSessionId: string): string {
  if (!UUID_RE.test(wifiSessionId)) throw new GatewayError("GATEWAY_INVALID_REQUEST", "Invalid Wi-Fi session ID.", false);
  return `dsh-${wifiSessionId.replace(/-/g, "").toLowerCase()}`;
}

export function routerOsCorrelationComment(wifiSessionId: string): string {
  if (!UUID_RE.test(wifiSessionId)) throw new GatewayError("GATEWAY_INVALID_REQUEST", "Invalid Wi-Fi session ID.", false);
  return `dsh-session:${wifiSessionId.toLowerCase()}`;
}

export const routerOsGatewayReference = (userName: string) => `routeros:${userName}`;

export interface ProfileExpectation {
  name: string;
  sharedUsers: "1";
  minSessionTimeoutSeconds: number;
  rateLimit: string | null;
}

export interface ProvisioningPlan {
  wifiSessionId: string;
  userName: string;
  comment: string;
  gatewayReference: string;
  macAddress: string;
  clientIp: string | null;
  server: string | null;
  durationMinutes: number;
  limitUptime: string;
  durationSemantics: "WALL_CLOCK";
  profile: ProfileExpectation;
  /** The exact commands that would be sent. Passwords are shown as <generated>. */
  commands: Array<{ command: string; attributes: Record<string, string> }>;
}

export function expectedRateLimit(downloadKbps: number | null, uploadKbps: number | null): string | null {
  if (downloadKbps === null && uploadKbps === null) return null;
  if (downloadKbps === null || uploadKbps === null) {
    throw new GatewayError("GATEWAY_INVALID_REQUEST", "A package must define both upload and download speeds, or neither.", false);
  }
  return `${uploadKbps}k/${downloadKbps}k`;
}

export function buildProvisioningPlan(request: ValidProvisionAccessRequest, server: string | null): ProvisioningPlan {
  const userName = routerOsUserName(request.wifiSessionId);
  const comment = routerOsCorrelationComment(request.wifiSessionId);
  const mac = normalizeHotspotMac(request.macAddress);
  if (!mac) throw new GatewayError("GATEWAY_INVALID_REQUEST", "Invalid device MAC address.", false);
  const ip = request.clientIp ?? null;
  const limitUptime = formatRouterOsDuration(request.durationMinutes * 60);
  const addAttrs: Record<string, string> = {
    name: userName,
    password: "<generated>",
    profile: request.gatewayProfileName,
    "mac-address": mac,
    "limit-uptime": limitUptime,
    comment,
    ...(server ? { server } : {}),
  };
  return {
    wifiSessionId: request.wifiSessionId,
    userName,
    comment,
    gatewayReference: routerOsGatewayReference(userName),
    macAddress: mac,
    clientIp: ip,
    server,
    durationMinutes: request.durationMinutes,
    limitUptime,
    durationSemantics: "WALL_CLOCK",
    profile: {
      name: request.gatewayProfileName,
      sharedUsers: "1",
      minSessionTimeoutSeconds: request.durationMinutes * 60,
      rateLimit: expectedRateLimit(request.downloadLimitKbps, request.uploadLimitKbps),
    },
    commands: [
      { command: "/ip/hotspot/user/add", attributes: addAttrs },
      { command: "/ip/hotspot/active/login", attributes: { user: userName, password: "<generated>", "mac-address": mac, ip: ip ?? "<required>" } },
    ],
  };
}

export type ProfileCheckCode = "PROFILE_OK" | "PROFILE_MISSING" | "PROFILE_SHARED_USERS_MISMATCH" | "PROFILE_SESSION_TIMEOUT_MISMATCH" | "PROFILE_RATE_LIMIT_MISMATCH";

/** Compares a router profile with what the package requires. Never "fixes" the profile. */
export function checkProfile(profile: HotspotUserProfile | null, expected: ProfileExpectation): ProfileCheckCode {
  if (!profile) return "PROFILE_MISSING";
  if (profile.sharedUsers !== expected.sharedUsers) return "PROFILE_SHARED_USERS_MISMATCH";
  if (profile.sessionTimeoutSeconds === null || profile.sessionTimeoutSeconds <= 0 || profile.sessionTimeoutSeconds < expected.minSessionTimeoutSeconds) return "PROFILE_SESSION_TIMEOUT_MISMATCH";
  if (expected.rateLimit !== null && (profile.rateLimit ?? "").trim() !== expected.rateLimit) return "PROFILE_RATE_LIMIT_MISMATCH";
  return "PROFILE_OK";
}

/** The provisioning lifecycle as DSH presents it, derived from existing session and attempt data. */
export type ProvisioningLifecycleState =
  | "PENDING_PAYMENT"
  | "PAYMENT_CONFIRMED"
  | "DEVICE_VERIFIED"
  | "PROVISIONING_PENDING"
  | "ACTIVE"
  | "EXPIRED"
  | "REVOKED"
  | "PROVISIONING_FAILED";

export function provisioningLifecycleState(input: {
  sessionStatus: string;
  paymentSucceeded: boolean;
  deviceIdentityStatus: string;
  deviceVerifiedBy: string | null;
  gatewayMode: string;
  hasPendingAttempt: boolean;
}): ProvisioningLifecycleState {
  switch (input.sessionStatus) {
    case "ACTIVE":
      return "ACTIVE";
    case "EXPIRED":
      return "EXPIRED";
    case "REVOKED":
      return "REVOKED";
    case "FAILED":
      return "PROVISIONING_FAILED";
  }
  if (!input.paymentSucceeded) return "PENDING_PAYMENT";
  if (input.hasPendingAttempt) return "PROVISIONING_PENDING";
  const verifiedHere = input.deviceIdentityStatus === "VERIFIED" && (input.gatewayMode === "simulated" ? input.deviceVerifiedBy === "simulated" : input.deviceVerifiedBy === input.gatewayMode);
  return verifiedHere ? "DEVICE_VERIFIED" : "PAYMENT_CONFIRMED";
}

/* ── live operations ────────────────────────────────────────────────────────────────────────── */

export interface RouterOsProvisionerOptions {
  /** Provisioning-account connection (allowMutations true only when ROUTEROS_ALLOW_MUTATIONS=true). */
  config: RouterOsConnectionConfig;
  server: string | null;
  clientSubnets: readonly Ipv4Subnet[];
  maxIdleSeconds: number;
  clientDeps?: RouterOsClientDeps;
  now?: () => Date;
  /** For tests only: deterministic passwords. */
  generatePassword?: () => string;
}

const reject = (code: string, message: string, retryable = false) => new GatewayError(retryable ? "GATEWAY_UNAVAILABLE" : "GATEWAY_REJECTED", `${code}: ${message}`, retryable);

function toGateway(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  if (err instanceof RouterOsError) return routerOsToGatewayError(err);
  return new GatewayError("GATEWAY_INTERNAL_ERROR", "The RouterOS operation failed unexpectedly.", true);
}

export class RouterOsProvisioner {
  private readonly now: () => Date;
  private readonly generatePassword: () => string;

  constructor(private readonly options: RouterOsProvisionerOptions) {
    this.now = options.now ?? (() => new Date());
    this.generatePassword = options.generatePassword ?? (() => randomBytes(18).toString("hex"));
  }

  get mutationsAllowed(): boolean {
    return this.options.config.allowMutations === true;
  }

  private run<T>(fn: (client: RouterOsApiClient) => Promise<T>): Promise<T> {
    return withRouterOsClient(this.options.config, fn, this.options.clientDeps).catch((err) => {
      throw toGateway(err);
    });
  }

  /** DSH-owned users for a session: exact name AND exact comment. Anything else is never touched. */
  private async ownedUsers(client: RouterOsApiClient, plan: { userName: string; comment: string }) {
    const users = await findHotspotUsers(client, { comment: plan.comment });
    return users.filter((u) => u.name === plan.userName && u.comment === plan.comment);
  }

  /** Read-only: what provisioning would do and whether the router is ready for it. Sends no writes. */
  async preview(request: ValidProvisionAccessRequest) {
    const plan = buildProvisioningPlan(request, this.options.server);
    return this.run(async (client) => {
      const profile = await findHotspotUserProfile(client, plan.profile.name);
      const ip = plan.clientIp;
      const data = ip && isValidIpv4(ip) ? await readHostVerificationData(client, plan.macAddress, ip) : null;
      const device = data
        ? evaluateHostVerification({ claimedMac: plan.macAddress, claimedIp: ip, claimedIdentity: null, routerIdentity: data.routerIdentity, servers: data.servers, expectedServer: this.options.server, clientSubnets: this.options.clientSubnets, hostsForMac: data.hostsForMac, hostsForIp: data.hostsForIp, maxIdleSeconds: this.options.maxIdleSeconds })
        : { outcome: "UNAVAILABLE" as const, code: ip ? "INVALID_IP" : "IP_REQUIRED" };
      const existing = await this.ownedUsers(client, plan);
      return {
        plan,
        profileCheck: checkProfile(profile, plan.profile),
        profileFound: profile ? { name: profile.name, sharedUsers: profile.sharedUsers, rateLimit: profile.rateLimit, sessionTimeoutSeconds: profile.sessionTimeoutSeconds } : null,
        deviceCheck: device,
        existingUser: existing.length > 0,
        mutationsAllowed: this.mutationsAllowed,
      };
    });
  }

  private requireMutations(): void {
    if (!this.mutationsAllowed) throw new GatewayError("GATEWAY_CONFIG_INVALID", "RouterOS mutations are disabled (ROUTEROS_ALLOW_MUTATIONS is not true). Nothing was sent.", false);
  }

  /**
   * The single DSH-controlled login step, shared by first provisioning and reconnection.
   *
   * Wall-clock enforcement: before every login the user's `limit-uptime` is set to
   * (online time already used + seconds left until expiresAt). A login that then stays up ends on the
   * router no later than expiresAt, even if DSH is down; a later login needs DSH again (see docs).
   * The password is new on every call and never stored: DSH always rotates it right before it logs the
   * device in, so nothing needs to remember it.
   */
  private async loginOwnedUser(
    client: RouterOsApiClient,
    plan: { userName: string; comment: string; macAddress: string; profileName: string; server: string | null },
    ip: string,
    remainingSeconds: number,
    opts: { createIfMissing: boolean }
  ): Promise<void> {
    const owned = await this.ownedUsers(client, plan);
    if (owned.length > 1) throw reject("DUPLICATE_ROUTER_USER", "More than one HotSpot user carries this session's correlation.");
    const password = this.generatePassword();
    if (owned.length === 1) {
      const u = owned[0];
      if (u.macAddress !== plan.macAddress || u.profile !== plan.profileName) throw reject("ROUTER_USER_CONFLICT", "The existing HotSpot user for this session is bound to a different device or profile.");
      const used = Math.max(0, Math.ceil(u.uptimeSeconds ?? 0));
      await client.mutate("/ip/hotspot/user/set", { ".id": u.id, password, disabled: "no", "limit-uptime": formatRouterOsDuration(used + remainingSeconds) });
    } else if (opts.createIfMissing) {
      await client.mutate("/ip/hotspot/user/add", {
        name: plan.userName,
        password,
        profile: plan.profileName,
        "mac-address": plan.macAddress,
        "limit-uptime": formatRouterOsDuration(remainingSeconds),
        comment: plan.comment,
        ...(plan.server ? { server: plan.server } : {}),
      });
    } else {
      // An ACTIVE DSH session whose router user is gone was removed outside DSH (or by a cleanup that
      // raced this reconnect). Never silently recreate access for it.
      throw reject("ROUTER_USER_MISSING", "This session's HotSpot user no longer exists on the router.");
    }
    try {
      await client.mutate("/ip/hotspot/active/login", { user: plan.userName, password, "mac-address": plan.macAddress, ip });
    } catch (err) {
      // The user exists; a refused login is retried (bounded) and repaired next time.
      if (err instanceof RouterOsError && err.code === "ROUTEROS_COMMAND_FAILED") throw reject("LOGIN_REJECTED", "The router refused the HotSpot login.", true);
      throw err;
    }
    const confirmed = (await listHotspotActive(client, { user: plan.userName })).find((a) => a.macAddress === plan.macAddress);
    if (!confirmed) throw reject("LOGIN_NOT_CONFIRMED", "The router did not list the device as logged in.", true);
  }

  async provision(request: ValidProvisionAccessRequest): Promise<ProvisionAccessResult> {
    this.requireMutations();
    const plan = buildProvisioningPlan(request, this.options.server);
    const ip = plan.clientIp;
    if (!ip || !isValidIpv4(ip)) throw new GatewayError("GATEWAY_INVALID_REQUEST", "RouterOS provisioning needs the verified device's IPv4 address.", false);

    return this.run(async (client) => {
      // 1. Live re-check: the device must still be exactly where it was verified.
      const data = await readHostVerificationData(client, plan.macAddress, ip);
      const device = evaluateHostVerification({ claimedMac: plan.macAddress, claimedIp: ip, claimedIdentity: null, routerIdentity: data.routerIdentity, servers: data.servers, expectedServer: this.options.server, clientSubnets: this.options.clientSubnets, hostsForMac: data.hostsForMac, hostsForIp: data.hostsForIp, maxIdleSeconds: this.options.maxIdleSeconds });
      if (device.outcome !== "VERIFIED") throw reject(device.code, "The device could not be re-confirmed on the hotspot.", device.outcome === "UNAVAILABLE");

      // 2. The package's profile must exist and match; DSH never creates or edits profiles.
      const profileCheck = checkProfile(await findHotspotUserProfile(client, plan.profile.name), plan.profile);
      if (profileCheck !== "PROFILE_OK") throw reject(profileCheck, "The HotSpot user profile for this package is missing or does not match the package.");

      // 3. Already logged in as this session's user? Then nothing to do (idempotent).
      const forMac = await listHotspotActive(client, { "mac-address": plan.macAddress });
      const mine = forMac.find((a) => a.user === plan.userName);
      if (mine) {
        const activatedAt = new Date(this.now().getTime() - Math.max(0, Math.floor(mine.uptimeSeconds ?? 0)) * 1000);
        return this.result(plan, activatedAt, false);
      }
      if (forMac.length > 0) throw reject("DEVICE_ALREADY_ACTIVE", "This device is already logged in to the hotspot under another account.");

      // 4. Create (or repair after a partial failure) this session's user and log the device in.
      await this.loginOwnedUser(client, { ...plan, profileName: plan.profile.name }, ip, plan.durationMinutes * 60, { createIfMissing: true });
      return this.result(plan, this.now(), true);
    });
  }

  private result(plan: ProvisioningPlan, activatedAt: Date, created: boolean): ProvisionAccessResult {
    return {
      mode: "routeros",
      simulated: false,
      state: "ACTIVE",
      gatewayReference: plan.gatewayReference,
      activatedAt,
      expiresAt: new Date(activatedAt.getTime() + plan.durationMinutes * 60_000),
      created,
    };
  }

  /**
   * Finds the device by MAC in the host table (its IP may have changed) and applies the same rules as
   * verification. A claimed IP, when given, must match what the router sees.
   */
  private async locateDevice(client: RouterOsApiClient, mac: string, claimedIp: string | null) {
    const hosts = (await findHotspotHostsByMac(client, mac)).filter((h) => h.macAddress === mac);
    if (hosts.length === 0) return { outcome: "UNAVAILABLE" as const, code: "NOT_ON_HOTSPOT", ip: null };
    if (hosts.length > 1) return { outcome: "REJECTED" as const, code: "AMBIGUOUS_HOST", ip: null };
    const ip = hosts[0].address ?? hosts[0].toAddress;
    if (!ip || !isValidIpv4(ip)) return { outcome: "UNAVAILABLE" as const, code: "HOST_WITHOUT_ADDRESS", ip: null };
    if (claimedIp && claimedIp !== ip && claimedIp !== hosts[0].toAddress) return { outcome: "REJECTED" as const, code: "IP_MISMATCH", ip: null };
    const data = await readHostVerificationData(client, mac, ip);
    const decision = evaluateHostVerification({ claimedMac: mac, claimedIp: ip, claimedIdentity: null, routerIdentity: data.routerIdentity, servers: data.servers, expectedServer: this.options.server, clientSubnets: this.options.clientSubnets, hostsForMac: data.hostsForMac, hostsForIp: data.hostsForIp, maxIdleSeconds: this.options.maxIdleSeconds });
    return { ...decision, ip: decision.outcome === "VERIFIED" ? ip : null };
  }

  /**
   * Read-only: can this ACTIVE session's device be logged back in right now?
   * CONNECTED (nothing to do), READY, NOT_PRESENT (device away/asleep/stale), CONFLICT (refuse).
   */
  async reconnectPrecheck(request: ReconnectAccessRequest): Promise<ReconnectPrecheck> {
    const userName = routerOsUserName(request.wifiSessionId);
    const mac = normalizeHotspotMac(request.macAddress);
    if (!mac) return { state: "CONFLICT", code: "INVALID_MAC", ip: null };
    return this.run(async (client) => {
      const forMac = await listHotspotActive(client, { "mac-address": mac });
      if (forMac.some((a) => a.user === userName)) return { state: "CONNECTED", code: "LOGGED_IN", ip: forMac.find((a) => a.user === userName)!.address };
      if (forMac.length > 0) return { state: "CONFLICT", code: "DEVICE_ALREADY_ACTIVE", ip: null };
      const elsewhere = (await listHotspotActive(client, { user: userName })).filter((a) => a.user === userName);
      if (elsewhere.length > 0) return { state: "CONFLICT", code: "USER_ACTIVE_ON_OTHER_DEVICE", ip: null };
      const device = await this.locateDevice(client, mac, request.claimedIp ?? null);
      if (device.outcome === "VERIFIED") return { state: "READY", code: "READY", ip: device.ip };
      return { state: device.outcome === "REJECTED" ? "CONFLICT" : "NOT_PRESENT", code: device.code, ip: null };
    });
  }

  /**
   * Logs an already-paid, still-valid session's device back in (after sleep, keepalive-timeout or an IP
   * change). Never creates a second user, never extends expiresAt, refuses within the last
   * MIN_RECONNECT_SECONDS of the pass.
   */
  async reconnect(request: ReconnectAccessRequest): Promise<ReconnectAccessResult> {
    this.requireMutations();
    const userName = routerOsUserName(request.wifiSessionId);
    const comment = routerOsCorrelationComment(request.wifiSessionId);
    const mac = normalizeHotspotMac(request.macAddress);
    if (!mac) throw new GatewayError("GATEWAY_INVALID_REQUEST", "Invalid device MAC address.", false);
    const remaining = Math.floor((request.expiresAt.getTime() - this.now().getTime()) / 1000);
    if (remaining < MIN_RECONNECT_SECONDS) throw reject("PASS_EXPIRED", "The paid time for this session is over.");

    return this.run(async (client) => {
      const forMac = await listHotspotActive(client, { "mac-address": mac });
      const mine = forMac.find((a) => a.user === userName);
      if (mine) return { mode: "routeros", simulated: false, state: "ACTIVE", reconnected: false, ipAddress: mine.address, gatewayReference: routerOsGatewayReference(userName) };
      if (forMac.length > 0) throw reject("DEVICE_ALREADY_ACTIVE", "This device is logged in to the hotspot under another account.");
      if ((await listHotspotActive(client, { user: userName })).some((a) => a.user === userName)) throw reject("USER_ACTIVE_ON_OTHER_DEVICE", "This session's HotSpot user is logged in on another device.");

      const device = await this.locateDevice(client, mac, request.claimedIp ?? null);
      if (device.outcome !== "VERIFIED" || !device.ip) throw reject(device.code, "The device could not be confirmed on the hotspot.", device.outcome === "UNAVAILABLE");

      const profileCheck = checkProfile(await findHotspotUserProfile(client, request.gatewayProfileName), { name: request.gatewayProfileName, sharedUsers: "1", minSessionTimeoutSeconds: Math.min(remaining, request.durationMinutes * 60), rateLimit: null });
      if (profileCheck === "PROFILE_MISSING" || profileCheck === "PROFILE_SHARED_USERS_MISMATCH") throw reject(profileCheck, "The HotSpot user profile for this package is missing or does not match the package.");

      await this.loginOwnedUser(client, { userName, comment, macAddress: mac, profileName: request.gatewayProfileName, server: this.options.server }, device.ip, remaining, { createIfMissing: false });
      return { mode: "routeros", simulated: false, state: "ACTIVE", reconnected: true, ipAddress: device.ip, gatewayReference: routerOsGatewayReference(userName) };
    });
  }

  async status(wifiSessionId: string): Promise<GatewayAccessStatus> {
    const userName = routerOsUserName(wifiSessionId);
    const comment = routerOsCorrelationComment(wifiSessionId);
    return this.run(async (client) => {
      const owned = await this.ownedUsers(client, { userName, comment });
      const active = (await listHotspotActive(client, { user: userName })).find((a) => a.user === userName);
      const cookies = (await listHotspotCookies(client, { user: userName })).filter((c) => c.user === userName);
      const user = owned[0];
      const base = { mode: "routeros" as const, simulated: false as const, wifiSessionId, downloadLimitKbps: null, uploadLimitKbps: null, expiresAt: null };
      if (!user && !active && cookies.length === 0) return { ...base, state: "NOT_FOUND", gatewayReference: null, gatewayProfileName: null, activatedAt: null, detail: "NO_ROUTER_ENTRY" };
      const activatedAt = active ? new Date(this.now().getTime() - Math.max(0, Math.floor(active.uptimeSeconds ?? 0)) * 1000) : null;
      return {
        ...base,
        state: active ? "ACTIVE" : "EXPIRED",
        gatewayReference: routerOsGatewayReference(userName),
        gatewayProfileName: user?.profile ?? null,
        activatedAt,
        detail: active ? "LOGGED_IN" : user ? "USER_PRESENT_NOT_LOGGED_IN" : "COOKIES_ONLY",
      };
    });
  }

  /**
   * Removes every router artifact of this session, matched by exact user name (and comment for the user):
   * the user is disabled first (so no cookie can log it back in), then its cookies, active logins and the
   * user are removed, and the result is re-read. Leftovers make it fail (retryable) so cleanup is retried.
   * Idempotent; never touches other users, logins or cookies.
   */
  async revoke(wifiSessionId: string): Promise<RevokeAccessResult> {
    this.requireMutations();
    const userName = routerOsUserName(wifiSessionId);
    const comment = routerOsCorrelationComment(wifiSessionId);
    return this.run(async (client) => {
      const owned = await this.ownedUsers(client, { userName, comment });
      const active = (await listHotspotActive(client, { user: userName })).filter((a) => a.user === userName);
      const cookies = (await listHotspotCookies(client, { user: userName })).filter((c) => c.user === userName);
      for (const u of owned) if (!u.disabled) await client.mutate("/ip/hotspot/user/set", { ".id": u.id, disabled: "yes" });
      for (const c of cookies) await client.mutate("/ip/hotspot/cookie/remove", { ".id": c.id });
      for (const a of active) await client.mutate("/ip/hotspot/active/remove", { ".id": a.id });
      for (const u of owned) await client.mutate("/ip/hotspot/user/remove", { ".id": u.id });
      // Cookies are removed explicitly: RouterOS documents no automatic cookie removal when a user is removed.
      const leftCookies = (await listHotspotCookies(client, { user: userName })).filter((c) => c.user === userName);
      for (const c of leftCookies) await client.mutate("/ip/hotspot/cookie/remove", { ".id": c.id });
      const leftActive = (await listHotspotActive(client, { user: userName })).filter((a) => a.user === userName);
      const leftUsers = await this.ownedUsers(client, { userName, comment });
      if (leftActive.length > 0 || leftUsers.length > 0 || (await listHotspotCookies(client, { user: userName })).some((c) => c.user === userName)) {
        throw reject("CLEANUP_INCOMPLETE", "Some router entries for this session are still present.", true);
      }
      const nothing = active.length === 0 && owned.length === 0 && cookies.length === 0;
      return { mode: "routeros", simulated: false, state: nothing ? "NOT_FOUND" : "REVOKED", alreadyInactive: active.length === 0 };
    });
  }

  /** Read-only list of DSH-owned active logins (for the admin view). */
  async listDshActive() {
    return this.run(async (client) => (await listHotspotActive(client)).filter((a) => a.user !== null && /^dsh-[0-9a-f]{32}$/.test(a.user)));
  }
}
