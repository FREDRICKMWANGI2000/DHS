import { GatewayError } from "./gateway.errors";
import { GatewayConfig, parseGatewayConfig } from "./gateway.config";
import { GatewayProvider } from "./gateway.types";
import { SimulatedGatewayProvider } from "./simulated.provider";
import { createRouterOsGatewayProvider } from "./routeros/routeros.provider";
import { RouterOsError } from "./routeros/routeros.errors";

/**
 * Builds the provider for a validated configuration.
 * - simulated → SimulatedGatewayProvider
 * - routeros  → RouterOsGatewayProvider (provisioning only behind ROUTEROS_PROVISIONING_ENABLED +
 *               ROUTEROS_ALLOW_MUTATIONS and a separate account). Missing or unsafe
 *               settings throw GATEWAY_CONFIG_INVALID. There is never a silent fallback to the simulator
 *               (which would falsely look like real access).
 */
export function createGatewayProvider(config: GatewayConfig, env: Record<string, string | undefined> = process.env): GatewayProvider {
  switch (config.mode) {
    case "simulated":
      return new SimulatedGatewayProvider();
    case "routeros":
      try {
        return createRouterOsGatewayProvider(env);
      } catch (err) {
        throw new GatewayError("GATEWAY_CONFIG_INVALID", err instanceof RouterOsError ? err.message : "RouterOS settings are invalid.", false);
      }
  }
}

let defaultProvider: GatewayProvider | null = null;

/**
 * Process-wide provider built from environment settings. Created lazily so a gateway configuration
 * problem only affects gateway features, not sign-in or the rest of the site.
 * Throws GatewayError on invalid or not-yet-implemented configuration.
 */
export function getDefaultGatewayProvider(): GatewayProvider {
  if (!defaultProvider) defaultProvider = createGatewayProvider(parseGatewayConfig());
  return defaultProvider;
}
