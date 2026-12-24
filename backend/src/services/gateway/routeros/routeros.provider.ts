import { GatewayError } from "../gateway.errors";
import {
  GatewayAccessStatus,
  GatewayAvailability,
  GatewayProvider,
  parseGatewayInput,
  ProvisionAccessRequest,
  provisionAccessRequestSchema,
  ProvisionAccessResult,
  ReconnectAccessRequest,
  ReconnectAccessResult,
  ReconnectPrecheck,
  RevokeAccessRequest,
  revokeAccessRequestSchema,
  RevokeAccessResult,
  UpdateAccessRequest,
  UpdateAccessResult,
  wifiSessionIdSchema,
} from "../gateway.types";
import { parsePortalConfig } from "../../portal/portal-context";
import { RouterOsClientDeps, withRouterOsClient } from "./routeros.client";
import { parseRouterOsFeatureFlags, requireRouterOsConfig, requireRouterOsProvisioningConfig, RouterOsConnectionConfig, RouterOsFeatureFlags } from "./routeros.config";
import { RouterOsError } from "./routeros.errors";
import { Ipv4Subnet } from "./routeros.hotspot";
import { RouterOsProvisioner } from "./routeros.provisioning";
import { getRouterIdentity } from "./routeros.service";

export interface RouterOsProviderOptions {
  /** Read-only (`dsh_api`) connection: availability, status, preview, active list. Never writes. */
  readConfig: RouterOsConnectionConfig;
  /** Provisioning-account connection; null while provisioning is disabled or not configured. */
  provisionConfig?: RouterOsConnectionConfig | null;
  /** ROUTEROS_PROVISIONING_ENABLED (with or without ROUTEROS_ALLOW_MUTATIONS). */
  provisioningRequested?: boolean;
  server?: string | null;
  clientSubnets?: readonly Ipv4Subnet[];
  maxIdleSeconds?: number;
  clientDeps?: RouterOsClientDeps;
  now?: () => Date;
  generatePassword?: () => string;
}

/**
 * RouterOS CHR gateway provider.
 *
 * - Availability, status, preview and the active list use the read-only account and can never change
 *   the router (the client refuses writes on that connection).
 * - provision/revoke use the separate provisioning account and only when ROUTEROS_ENABLED,
 *   ROUTEROS_PROVISIONING_ENABLED and ROUTEROS_ALLOW_MUTATIONS are all true. With provisioning enabled
 *   but mutations off, DSH only previews (dry run). Otherwise every access change is refused before
 *   anything is sent.
 */
export class RouterOsGatewayProvider implements GatewayProvider {
  readonly mode = "routeros" as const;
  readonly simulated = false;
  readonly provisioningEnabled: boolean;
  readonly dryRun: boolean;
  private readonly readConfig: RouterOsConnectionConfig;
  private readonly reader: RouterOsProvisioner;
  private readonly writer: RouterOsProvisioner | null;
  private readonly clientDeps: RouterOsClientDeps;

  constructor(configOrOptions: RouterOsConnectionConfig | RouterOsProviderOptions, clientDeps: RouterOsClientDeps = {}) {
    const o: RouterOsProviderOptions = "readConfig" in configOrOptions ? configOrOptions : { readConfig: configOrOptions, clientDeps };
    this.clientDeps = o.clientDeps ?? clientDeps;
    this.readConfig = { ...o.readConfig, allowMutations: false };
    const common = { server: o.server ?? null, clientSubnets: o.clientSubnets ?? [], maxIdleSeconds: o.maxIdleSeconds ?? 300, clientDeps: this.clientDeps, ...(o.now ? { now: o.now } : {}), ...(o.generatePassword ? { generatePassword: o.generatePassword } : {}) };
    this.reader = new RouterOsProvisioner({ ...common, config: this.readConfig });
    const writable = o.provisionConfig?.allowMutations === true;
    this.writer = writable ? new RouterOsProvisioner({ ...common, config: o.provisionConfig! }) : null;
    this.provisioningEnabled = this.writer !== null;
    this.dryRun = !this.provisioningEnabled && o.provisioningRequested === true;
  }

  async checkAvailability(): Promise<GatewayAvailability> {
    const started = Date.now();
    try {
      const identity = await withRouterOsClient(this.readConfig, (client) => getRouterIdentity(client), this.clientDeps);
      const stage = this.provisioningEnabled ? "Provisioning is enabled." : this.dryRun ? "Provisioning is in dry-run (preview only)." : "Provisioning is disabled.";
      return { mode: this.mode, simulated: false, available: true, checkedAt: new Date(), latencyMs: Date.now() - started, detail: `RouterOS ${identity.name ?? "router"} answered over verified API-SSL. ${stage}` };
    } catch (err) {
      const message = err instanceof RouterOsError ? err.message : "The router check failed unexpectedly.";
      return { mode: this.mode, simulated: false, available: false, checkedAt: new Date(), latencyMs: Date.now() - started, detail: message };
    }
  }

  private disabled(): never {
    throw new GatewayError(
      "GATEWAY_CONFIG_INVALID",
      this.dryRun
        ? "RouterOS provisioning is in dry-run mode (ROUTEROS_ALLOW_MUTATIONS is not true). No Wi-Fi access was changed on the router."
        : "RouterOS provisioning is disabled. No Wi-Fi access was changed on the router.",
      false
    );
  }

  async provisionAccess(request: ProvisionAccessRequest): Promise<ProvisionAccessResult> {
    const valid = parseGatewayInput(provisionAccessRequestSchema, request);
    if (!this.writer) this.disabled();
    return this.writer.provision(valid);
  }

  /** Read-only preview of what provisioning would send, plus profile and device readiness. */
  async previewProvisioning(request: ProvisionAccessRequest) {
    const valid = parseGatewayInput(provisionAccessRequestSchema, request);
    return { ...(await this.reader.preview(valid)), provisioningEnabled: this.provisioningEnabled, dryRun: this.dryRun };
  }

  async getAccessStatus(wifiSessionId: string): Promise<GatewayAccessStatus> {
    return this.reader.status(parseGatewayInput(wifiSessionIdSchema, wifiSessionId));
  }

  async revokeAccess(request: RevokeAccessRequest): Promise<RevokeAccessResult> {
    const valid = parseGatewayInput(revokeAccessRequestSchema, request);
    if (!this.writer) this.disabled();
    return this.writer.revoke(valid.wifiSessionId);
  }

  async reconnectAccess(request: ReconnectAccessRequest): Promise<ReconnectAccessResult> {
    if (!this.writer) this.disabled();
    return this.writer.reconnect(request);
  }

  /** Read-only (read account): whether the session's device is connected, ready to reconnect, absent or conflicting. */
  async reconnectPrecheck(request: ReconnectAccessRequest): Promise<ReconnectPrecheck> {
    return this.reader.reconnectPrecheck(request);
  }

  async listDshActiveSessions() {
    return this.reader.listDshActive();
  }

  async updateAccess(_request: UpdateAccessRequest): Promise<UpdateAccessResult> {
    throw new GatewayError("GATEWAY_REJECTED", "Changing a live RouterOS pass is not supported; revoke and provision a new session instead.", false);
  }
}

/** Builds the provider from the environment. Provision credentials existing never enables provisioning by itself. */
export function createRouterOsGatewayProvider(env: Record<string, string | undefined> = process.env, clientDeps: RouterOsClientDeps = {}): RouterOsGatewayProvider {
  const readConfig = requireRouterOsConfig(env);
  const flags: RouterOsFeatureFlags = parseRouterOsFeatureFlags(env);
  const provisionConfig = flags.provisioningEnabled ? requireRouterOsProvisioningConfig(env) : null;
  return new RouterOsGatewayProvider({
    readConfig,
    provisionConfig,
    provisioningRequested: flags.provisioningEnabled,
    server: flags.hotspotServer,
    clientSubnets: parsePortalConfig(env as NodeJS.ProcessEnv).clientSubnets,
    maxIdleSeconds: flags.hostMaxIdleSeconds,
    clientDeps,
  });
}
