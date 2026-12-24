import { z } from "zod";
import { normalizeMacAddress } from "../../db/normalize";
import { GatewayError } from "./gateway.errors";

/**
 * Provider-neutral contract between DSH billing/session logic and the network gateway that actually
 * grants internet access (today a simulated gateway; later MikroTik RouterOS CHR).
 *
 * Nothing here is sent to the frontend, and no provider-specific detail (RouterOS paths, credentials,
 * hostnames) appears in these types. A new provider implements `GatewayProvider` and nothing in the
 * billing, package or session code has to change.
 */

export const GATEWAY_MODES = ["simulated", "routeros"] as const;
export type GatewayMode = (typeof GATEWAY_MODES)[number];

/** Longest access a single package may grant (31 days). */
export const MAX_ACCESS_DURATION_MINUTES = 31 * 24 * 60;

const macAddressSchema = z.string().transform((value, ctx) => {
  try {
    return normalizeMacAddress(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid device MAC address." });
    return z.NEVER;
  }
});

/** Same rule as the `wifi_packages_gateway_profile_name_chk` database constraint. */
export const gatewayProfileNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "Invalid gateway profile name.");

/** Speeds are kilobits per second; null means no DSH-imposed per-user limit. */
const speedLimitKbpsSchema = z.number().int().positive().max(10_000_000).nullable();

export const provisionAccessRequestSchema = z.object({
  wifiSessionId: z.uuid(),
  customerId: z.uuid().nullable(),
  macAddress: macAddressSchema,
  clientIp: z.union([z.ipv4(), z.ipv6()]).nullable().optional(),
  packageId: z.uuid(),
  packageSlug: z.string().min(1).max(100),
  gatewayProfileName: gatewayProfileNameSchema,
  durationMinutes: z.number().int().positive().max(MAX_ACCESS_DURATION_MINUTES),
  downloadLimitKbps: speedLimitKbpsSchema,
  uploadLimitKbps: speedLimitKbpsSchema,
});
export type ProvisionAccessRequest = z.input<typeof provisionAccessRequestSchema>;
export type ValidProvisionAccessRequest = z.output<typeof provisionAccessRequestSchema>;

export const REVOKE_REASONS = ["EXPIRED", "ADMIN_REVOKED", "PAYMENT_REVERSED", "OTHER"] as const;
export type RevokeReason = (typeof REVOKE_REASONS)[number];

export const revokeAccessRequestSchema = z.object({
  wifiSessionId: z.uuid(),
  reason: z.enum(REVOKE_REASONS),
});
export type RevokeAccessRequest = z.input<typeof revokeAccessRequestSchema>;

export const updateAccessRequestSchema = z
  .object({
    wifiSessionId: z.uuid(),
    gatewayProfileName: gatewayProfileNameSchema.optional(),
    downloadLimitKbps: speedLimitKbpsSchema.optional(),
    uploadLimitKbps: speedLimitKbpsSchema.optional(),
    expiresAt: z.date().optional(),
  })
  .refine(
    (v) =>
      v.gatewayProfileName !== undefined ||
      v.downloadLimitKbps !== undefined ||
      v.uploadLimitKbps !== undefined ||
      v.expiresAt !== undefined,
    { message: "Nothing to update." }
  );
export type UpdateAccessRequest = z.input<typeof updateAccessRequestSchema>;

export const wifiSessionIdSchema = z.uuid();

/** Every result says which gateway produced it, and whether it was a simulation. */
export interface GatewayResultBase {
  mode: GatewayMode;
  /** True when no real router was contacted. A simulated success is not proof of real connectivity. */
  simulated: boolean;
}

export interface GatewayAvailability extends GatewayResultBase {
  available: boolean;
  checkedAt: Date;
  latencyMs: number;
  detail: string;
}

export type GatewayAccessState = "ACTIVE" | "EXPIRED" | "REVOKED" | "NOT_FOUND";

export interface ProvisionAccessResult extends GatewayResultBase {
  state: "ACTIVE";
  gatewayReference: string;
  activatedAt: Date;
  expiresAt: Date;
  /** False when the same session was already provisioned and this call changed nothing. */
  created: boolean;
}

export interface GatewayAccessStatus extends GatewayResultBase {
  wifiSessionId: string;
  state: GatewayAccessState;
  gatewayReference: string | null;
  gatewayProfileName: string | null;
  downloadLimitKbps: number | null;
  uploadLimitKbps: number | null;
  activatedAt: Date | null;
  expiresAt: Date | null;
  /** Optional provider detail code, e.g. LOGGED_IN or USER_PRESENT_NOT_LOGGED_IN. */
  detail?: string;
}

export interface RevokeAccessResult extends GatewayResultBase {
  state: "REVOKED" | "NOT_FOUND";
  /** True when the access was already revoked or expired before this call. */
  alreadyInactive: boolean;
}

export interface UpdateAccessResult extends GatewayResultBase {
  status: GatewayAccessStatus;
}

/** A reconnect is refused when less than this is left of the paid wall-clock time. */
export const MIN_RECONNECT_SECONDS = 30;

/** Logs an ACTIVE, still-valid session's verified device back in. Never changes expiresAt. */
export interface ReconnectAccessRequest {
  wifiSessionId: string;
  /** The session's verified device MAC (from DSH, never from the request). */
  macAddress: string;
  /** Optional captive-portal IP claim; must match what the router sees. The router's view is used. */
  claimedIp?: string | null;
  gatewayProfileName: string;
  durationMinutes: number;
  /** The original paid expiry. */
  expiresAt: Date;
}

export interface ReconnectAccessResult extends GatewayResultBase {
  state: "ACTIVE";
  /** False when the device was already logged in (nothing changed). */
  reconnected: boolean;
  ipAddress: string | null;
  gatewayReference: string;
}

export interface ReconnectPrecheck {
  state: "CONNECTED" | "READY" | "NOT_PRESENT" | "CONFLICT";
  code: string;
  ip: string | null;
}

export interface GatewayProvider {
  readonly mode: GatewayMode;
  readonly simulated: boolean;
  /**
   * False when this provider must not be asked to grant access (e.g. RouterOS provisioning flags off).
   * The provisioning service then refuses before recording any attempt. Undefined means enabled.
   */
  readonly provisioningEnabled?: boolean;
  checkAvailability(): Promise<GatewayAvailability>;
  provisionAccess(request: ProvisionAccessRequest): Promise<ProvisionAccessResult>;
  getAccessStatus(wifiSessionId: string): Promise<GatewayAccessStatus>;
  revokeAccess(request: RevokeAccessRequest): Promise<RevokeAccessResult>;
  updateAccess(request: UpdateAccessRequest): Promise<UpdateAccessResult>;
  /** Optional: providers that can log a still-valid session's device back in (RouterOS). */
  reconnectAccess?(request: ReconnectAccessRequest): Promise<ReconnectAccessResult>;
  /** Optional, read-only companion of reconnectAccess. */
  reconnectPrecheck?(request: ReconnectAccessRequest): Promise<ReconnectPrecheck>;
}

/** Validates a provider input and turns validation problems into a non-retryable GatewayError. */
export function parseGatewayInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new GatewayError(
      "GATEWAY_INVALID_REQUEST",
      parsed.error.issues[0]?.message ?? "Invalid gateway request.",
      false
    );
  }
  return parsed.data;
}
