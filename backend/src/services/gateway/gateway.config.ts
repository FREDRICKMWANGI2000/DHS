import { GatewayError } from "./gateway.errors";
import { GATEWAY_MODES, GatewayMode } from "./gateway.types";
import { RouterOsError } from "./routeros/routeros.errors";
import { RouterOsConfigSummary, summarizeRouterOsConfig } from "./routeros/routeros.config";

export type { RouterOsConfigSummary } from "./routeros/routeros.config";

/**
 * Gateway selection.
 *
 * Canonical setting: `GATEWAY_MODE=simulated | routeros`.
 * Legacy setting `GATEWAY_SIMULATED=true|false` is still honoured when GATEWAY_MODE is absent
 * (true → simulated, false → routeros). If both are set they must agree; a contradiction is a
 * configuration error rather than a guess. In production one of them must be set explicitly.
 *
 * RouterOS mode additionally requires ROUTEROS_ENABLED=true; its settings are validated by
 * `routeros/routeros.config.ts` (API-SSL only, private management address, never the admin account).
 */

export type GatewayConfigSource = "GATEWAY_MODE" | "GATEWAY_SIMULATED" | "default";

export interface GatewayConfig {
  mode: GatewayMode;
  source: GatewayConfigSource;
  /** Present only in routeros mode. */
  routeros?: RouterOsConfigSummary;
}

type Env = Record<string, string | undefined>;

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseBooleanFlag(name: string, raw: string): boolean {
  const v = raw.toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new GatewayError("GATEWAY_CONFIG_INVALID", `${name} must be "true" or "false".`, false);
}

function resolveMode(env: Env): { mode: GatewayMode; source: GatewayConfigSource } {
  const rawMode = blankToUndefined(env.GATEWAY_MODE)?.toLowerCase();
  const rawLegacy = blankToUndefined(env.GATEWAY_SIMULATED);
  const legacyMode =
    rawLegacy === undefined ? undefined : parseBooleanFlag("GATEWAY_SIMULATED", rawLegacy) ? "simulated" : "routeros";

  if (rawMode !== undefined) {
    if (!(GATEWAY_MODES as readonly string[]).includes(rawMode)) {
      throw new GatewayError(
        "GATEWAY_CONFIG_INVALID",
        `GATEWAY_MODE must be one of: ${GATEWAY_MODES.join(", ")}.`,
        false
      );
    }
    if (legacyMode !== undefined && legacyMode !== rawMode) {
      throw new GatewayError(
        "GATEWAY_CONFIG_INVALID",
        "GATEWAY_MODE and the legacy GATEWAY_SIMULATED setting contradict each other. Remove GATEWAY_SIMULATED.",
        false
      );
    }
    return { mode: rawMode as GatewayMode, source: "GATEWAY_MODE" };
  }

  if (legacyMode !== undefined) return { mode: legacyMode, source: "GATEWAY_SIMULATED" };

  if (env.NODE_ENV === "production") {
    throw new GatewayError(
      "GATEWAY_CONFIG_INVALID",
      "GATEWAY_MODE must be set explicitly in production.",
      false
    );
  }
  return { mode: "simulated", source: "default" };
}

function parseRouterOsSummary(env: Env): RouterOsConfigSummary {
  let summary: RouterOsConfigSummary;
  try {
    summary = summarizeRouterOsConfig(env);
  } catch (err) {
    throw new GatewayError("GATEWAY_CONFIG_INVALID", err instanceof RouterOsError ? err.message : "RouterOS settings are invalid.", false);
  }
  if (!summary.enabled) {
    throw new GatewayError("GATEWAY_CONFIG_INVALID", "GATEWAY_MODE=routeros requires ROUTEROS_ENABLED=true. The simulated gateway remains the default.", false);
  }
  return summary;
}

/** Reads and validates gateway settings. Throws GatewayError("GATEWAY_CONFIG_INVALID") on bad input. */
export function parseGatewayConfig(env: Env = process.env): GatewayConfig {
  const { mode, source } = resolveMode(env);
  if (mode === "routeros") return { mode, source, routeros: parseRouterOsSummary(env) };
  return { mode, source };
}
