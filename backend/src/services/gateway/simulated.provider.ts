import crypto from "node:crypto";
import { GatewayError } from "./gateway.errors";
import {
  GatewayAccessStatus,
  GatewayAvailability,
  GatewayProvider,
  parseGatewayInput,
  provisionAccessRequestSchema,
  ProvisionAccessRequest,
  ProvisionAccessResult,
  revokeAccessRequestSchema,
  RevokeAccessRequest,
  RevokeAccessResult,
  updateAccessRequestSchema,
  UpdateAccessRequest,
  UpdateAccessResult,
  wifiSessionIdSchema,
} from "./gateway.types";

/**
 * SIMULATED network gateway for development and automated tests.
 *
 * - It never contacts a router. A "successful activation" here only means DSH's own workflow ran;
 *   it is NOT proof that any customer has real internet access.
 * - State lives in memory and is lost when the backend restarts. Durable history is kept by the
 *   provisioning service in `wifi_gateway_attempts`.
 * - Failure injection (`setAvailable`, `failNext`) exists only on this class for tests. No HTTP
 *   route exposes it, so customers cannot change gateway behaviour.
 */

type SimOperation = "provision" | "status" | "revoke" | "update" | "availability";

interface SimAccessRecord {
  wifiSessionId: string;
  gatewayReference: string;
  hotspotUsername: string;
  macAddress: string;
  clientIp: string | null;
  gatewayProfileName: string;
  downloadLimitKbps: number | null;
  uploadLimitKbps: number | null;
  activatedAt: Date;
  expiresAt: Date;
  state: "ACTIVE" | "REVOKED" | "EXPIRED";
}

/** Diagnostic event without personal data (no MAC or IP addresses). */
export interface SimulatedGatewayEvent {
  at: Date;
  operation: SimOperation;
  wifiSessionId: string | null;
  outcome: "ok" | "noop" | "error";
  errorCode?: string;
}

export interface SimulatedGatewayOptions {
  now?: () => Date;
}

const MAX_EVENTS = 50;

export const SIMULATED_GATEWAY_NOTICE =
  "Simulated gateway: no router is contacted and no real internet access is granted. State is kept in memory and lost on restart.";

/** Deterministic, stable identifiers derived from the DSH session ID. */
export function simulatedGatewayReference(wifiSessionId: string): string {
  return `sim-${crypto.createHash("sha256").update(`dsh-sim:${wifiSessionId}`).digest("hex").slice(0, 24)}`;
}
function simulatedHotspotUsername(wifiSessionId: string): string {
  return `dsh-${wifiSessionId.replace(/-/g, "").slice(0, 12)}`;
}

export class SimulatedGatewayProvider implements GatewayProvider {
  readonly mode = "simulated" as const;
  readonly simulated = true as const;

  private readonly records = new Map<string, SimAccessRecord>();
  private readonly events: SimulatedGatewayEvent[] = [];
  private readonly injectedFailures: Array<{ operation: SimOperation; error: GatewayError }> = [];
  private available = true;
  private readonly now: () => Date;

  constructor(options: SimulatedGatewayOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /* ── Test controls (not reachable over HTTP) ─────────────────────────────────────────── */

  setAvailable(available: boolean): void {
    this.available = available;
  }

  /** Makes the next call of `operation` fail with the given error code. */
  failNext(operation: SimOperation, code: GatewayError["code"] = "GATEWAY_REJECTED", retryable = false): void {
    this.injectedFailures.push({
      operation,
      error: new GatewayError(code, `Simulated ${operation} failure (${code}).`, retryable),
    });
  }

  reset(): void {
    this.records.clear();
    this.events.length = 0;
    this.injectedFailures.length = 0;
    this.available = true;
  }

  /** Administrative diagnostics. Contains no MAC/IP addresses and no secrets. */
  describe() {
    return {
      mode: this.mode,
      simulated: this.simulated,
      persistent: false,
      notice: SIMULATED_GATEWAY_NOTICE,
      available: this.available,
      activeAccessCount: [...this.records.values()].filter((r) => this.effectiveState(r) === "ACTIVE").length,
      trackedAccessCount: this.records.size,
      recentEvents: [...this.events],
    };
  }

  /* ── Contract ─────────────────────────────────────────────────────────────────────────── */

  async checkAvailability(): Promise<GatewayAvailability> {
    const started = Date.now();
    this.record("availability", null, this.available ? "ok" : "error", this.available ? undefined : "GATEWAY_UNAVAILABLE");
    return {
      mode: this.mode,
      simulated: this.simulated,
      available: this.available,
      checkedAt: this.now(),
      latencyMs: Date.now() - started,
      detail: this.available ? SIMULATED_GATEWAY_NOTICE : "Simulated gateway is set to unavailable.",
    };
  }

  async provisionAccess(request: ProvisionAccessRequest): Promise<ProvisionAccessResult> {
    const req = this.guard("provision", request.wifiSessionId, () => parseGatewayInput(provisionAccessRequestSchema, request));
    const existing = this.records.get(req.wifiSessionId);

    if (existing) {
      const state = this.effectiveState(existing);
      if (state !== "ACTIVE") {
        return this.fail("provision", req.wifiSessionId, new GatewayError(
          "GATEWAY_REJECTED", `Access for this session is already ${state.toLowerCase()} and cannot be re-provisioned.`, false
        ));
      }
      if (existing.macAddress !== req.macAddress) {
        return this.fail("provision", req.wifiSessionId, new GatewayError(
          "GATEWAY_REJECTED", "Access for this session is already bound to a different device.", false
        ));
      }
      // Idempotent replay: the same session is already provisioned, nothing new is created.
      this.record("provision", req.wifiSessionId, "noop");
      return this.toProvisionResult(existing, false);
    }

    const activatedAt = this.now();
    const record: SimAccessRecord = {
      wifiSessionId: req.wifiSessionId,
      gatewayReference: simulatedGatewayReference(req.wifiSessionId),
      hotspotUsername: simulatedHotspotUsername(req.wifiSessionId),
      macAddress: req.macAddress,
      clientIp: req.clientIp ?? null,
      gatewayProfileName: req.gatewayProfileName,
      downloadLimitKbps: req.downloadLimitKbps,
      uploadLimitKbps: req.uploadLimitKbps,
      activatedAt,
      expiresAt: new Date(activatedAt.getTime() + req.durationMinutes * 60_000),
      state: "ACTIVE",
    };
    this.records.set(req.wifiSessionId, record);
    this.record("provision", req.wifiSessionId, "ok");
    return this.toProvisionResult(record, true);
  }

  async getAccessStatus(wifiSessionId: string): Promise<GatewayAccessStatus> {
    const id = this.guard("status", wifiSessionId, () => parseGatewayInput(wifiSessionIdSchema, wifiSessionId));
    const record = this.records.get(id);
    this.record("status", id, "ok");
    return this.toStatus(id, record);
  }

  async revokeAccess(request: RevokeAccessRequest): Promise<RevokeAccessResult> {
    const req = this.guard("revoke", request.wifiSessionId, () => parseGatewayInput(revokeAccessRequestSchema, request));
    const record = this.records.get(req.wifiSessionId);
    if (!record) {
      this.record("revoke", req.wifiSessionId, "noop");
      return { mode: this.mode, simulated: this.simulated, state: "NOT_FOUND", alreadyInactive: true };
    }
    const current = this.effectiveState(record);
    const alreadyInactive = current !== "ACTIVE";
    // An already expired or revoked entry keeps its state; live access is removed.
    record.state = alreadyInactive ? current : "REVOKED";
    this.record("revoke", req.wifiSessionId, alreadyInactive ? "noop" : "ok");
    return { mode: this.mode, simulated: this.simulated, state: "REVOKED", alreadyInactive };
  }

  async updateAccess(request: UpdateAccessRequest): Promise<UpdateAccessResult> {
    const req = this.guard("update", request.wifiSessionId, () => parseGatewayInput(updateAccessRequestSchema, request));
    const record = this.records.get(req.wifiSessionId);
    if (!record) {
      return this.fail("update", req.wifiSessionId, new GatewayError(
        "GATEWAY_ACCESS_NOT_FOUND", "No gateway access exists for this session.", false
      ));
    }
    if (this.effectiveState(record) !== "ACTIVE") {
      return this.fail("update", req.wifiSessionId, new GatewayError(
        "GATEWAY_REJECTED", "Only active access can be updated.", false
      ));
    }
    if (req.expiresAt !== undefined && req.expiresAt.getTime() <= this.now().getTime()) {
      return this.fail("update", req.wifiSessionId, new GatewayError(
        "GATEWAY_INVALID_REQUEST", "The new expiry must be in the future.", false
      ));
    }
    if (req.gatewayProfileName !== undefined) record.gatewayProfileName = req.gatewayProfileName;
    if (req.downloadLimitKbps !== undefined) record.downloadLimitKbps = req.downloadLimitKbps;
    if (req.uploadLimitKbps !== undefined) record.uploadLimitKbps = req.uploadLimitKbps;
    if (req.expiresAt !== undefined) record.expiresAt = req.expiresAt;
    this.record("update", req.wifiSessionId, "ok");
    return { mode: this.mode, simulated: this.simulated, status: this.toStatus(req.wifiSessionId, record) };
  }

  /* ── Internals ────────────────────────────────────────────────────────────────────────── */

  /** Applies availability, injected failures and input validation, in that order. */
  private guard<T>(operation: SimOperation, wifiSessionId: unknown, parse: () => T): T {
    const sessionLabel = typeof wifiSessionId === "string" ? wifiSessionId : null;
    if (!this.available) {
      this.fail(operation, sessionLabel, new GatewayError("GATEWAY_UNAVAILABLE", "The simulated gateway is unavailable.", true));
    }
    const injectedIndex = this.injectedFailures.findIndex((f) => f.operation === operation);
    if (injectedIndex >= 0) {
      const [injected] = this.injectedFailures.splice(injectedIndex, 1);
      this.fail(operation, sessionLabel, injected.error);
    }
    try {
      return parse();
    } catch (err) {
      return this.fail(operation, sessionLabel, err as GatewayError);
    }
  }

  private fail(operation: SimOperation, wifiSessionId: string | null, error: GatewayError): never {
    this.record(operation, wifiSessionId, "error", error.code);
    throw error;
  }

  private effectiveState(record: SimAccessRecord): SimAccessRecord["state"] {
    if (record.state === "ACTIVE" && record.expiresAt.getTime() <= this.now().getTime()) return "EXPIRED";
    return record.state;
  }

  private toProvisionResult(record: SimAccessRecord, created: boolean): ProvisionAccessResult {
    return {
      mode: this.mode,
      simulated: this.simulated,
      state: "ACTIVE",
      gatewayReference: record.gatewayReference,
      activatedAt: record.activatedAt,
      expiresAt: record.expiresAt,
      created,
    };
  }

  private toStatus(wifiSessionId: string, record: SimAccessRecord | undefined): GatewayAccessStatus {
    return {
      mode: this.mode,
      simulated: this.simulated,
      wifiSessionId,
      state: record ? this.effectiveState(record) : "NOT_FOUND",
      gatewayReference: record?.gatewayReference ?? null,
      gatewayProfileName: record?.gatewayProfileName ?? null,
      downloadLimitKbps: record?.downloadLimitKbps ?? null,
      uploadLimitKbps: record?.uploadLimitKbps ?? null,
      activatedAt: record?.activatedAt ?? null,
      expiresAt: record?.expiresAt ?? null,
    };
  }

  private record(operation: SimOperation, wifiSessionId: string | null, outcome: SimulatedGatewayEvent["outcome"], errorCode?: string) {
    this.events.push({ at: this.now(), operation, wifiSessionId, outcome, ...(errorCode ? { errorCode } : {}) });
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }
}
