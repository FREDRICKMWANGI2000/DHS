/**
 * npm run routeros:check
 *
 * Real, read-only smoke test of the RouterOS CHR over API-SSL, using the backend's own settings
 * (.env.local). It connects, verifies the TLS certificate against the configured CA and router IP,
 * logs in as the dedicated API user and reads identity, version, resources, licence, interfaces and
 * IP addresses. It never changes anything on the router and never prints the password.
 *
 * Exit code 0 = connected and verified; 1 = anything else.
 */
import "../src/config/env";
import { checkRouterOsHealth, RouterOsHealth, summarizeRouterOsConfig } from "../src/services/gateway";

const HINTS: Partial<Record<RouterOsHealth["status"], string>> = {
  DISABLED: "Set ROUTEROS_ENABLED=true in .env.local to allow DSH to contact the router.",
  NOT_CONFIGURED: "Check ROUTEROS_HOST, ROUTEROS_USERNAME, ROUTEROS_PASSWORD and ROUTEROS_CA_CERT_PATH (see docs/ROUTEROS_API.md).",
  UNREACHABLE: "Is the dsh-chr VM running and dsh-mgmt up? Try: ping 10.99.0.10. Is api-ssl enabled on port 8729?",
  TIMEOUT: "The router didn't answer in time. Check the VM, the API-SSL service and its allowed address (10.99.0.1/32).",
  TLS_ERROR: "Certificate problem: ROUTEROS_CA_CERT_PATH must be the DSH CHR Lab Root CA, and the router certificate must have SAN IP:<ROUTEROS_HOST> and be valid now.",
  AUTH_FAILED: "The router refused the login: check the dsh_api user, its password, its group policies (api, read) and its allowed address (10.99.0.1/32).",
};

function line(label: string, value: unknown) {
  console.log(`  ${label.padEnd(22)} ${value ?? "-"}`);
}

async function main() {
  let summary;
  try {
    summary = summarizeRouterOsConfig();
  } catch (err) {
    console.error(`✗ RouterOS settings are invalid: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log("RouterOS API-SSL check (read-only)\n");
  console.log("Settings");
  line("ROUTEROS_ENABLED", summary.enabled);
  line("router address", summary.hostConfigured ? "configured" : "missing");
  line("port", summary.port);
  line("username", summary.usernameConfigured ? "configured" : "missing");
  line("password", summary.passwordConfigured ? "configured (hidden)" : "missing");
  line("CA certificate", summary.caCertificateConfigured ? "configured" : "missing");
  line("certificate checks", "always on");
  console.log("");

  const h = await checkRouterOsHealth();
  const ok = h.status === "CONNECTED";
  console.log(`${ok ? "✓" : "✗"} Status: ${h.status}${h.latencyMs !== null ? ` (${h.latencyMs} ms)` : ""}`);
  line("router", h.connection.host ? `${h.connection.host}:${h.connection.port} (api-ssl)` : "-");
  if (h.error) line("error", `${h.error.code}: ${h.error.message}`);

  console.log("\nTLS");
  line("verified", h.tls.verified);
  if (h.tls.failure) line("failure", h.tls.failure);
  line("protocol", h.tls.protocol);
  line("cipher", h.tls.cipher);
  line("certificate", h.tls.certificateSubject);
  line("issuer", h.tls.certificateIssuer);
  line("subjectAltName", h.tls.certificateSubjectAltName);
  line("valid until", h.tls.certificateValidTo);

  if (h.router) {
    console.log("\nRouter");
    line("identity", h.router.identity);
    line("RouterOS version", h.router.version);
    line("uptime", h.router.uptime);
    line("architecture", h.router.architecture);
    line("board", h.router.boardName);
    line("licence level", h.router.licenseLevel);
    line("CPU load", h.router.cpuLoadPercent !== null ? `${h.router.cpuLoadPercent}%` : null);
    if (h.router.totalMemoryBytes) line("memory free", `${Math.round((h.router.freeMemoryBytes ?? 0) / 1048576)} / ${Math.round(h.router.totalMemoryBytes / 1048576)} MiB`);
  }
  if (h.interfaces) {
    console.log("\nInterfaces");
    for (const i of h.interfaces) line(i.name, `${i.type ?? "?"}  ${i.disabled ? "disabled" : i.running ? "running" : "not running"}${i.mtu ? `  mtu ${i.mtu}` : ""}`);
  }
  if (h.addresses) {
    console.log("\nIPv4 addresses");
    if (h.addresses.length === 0) line("(none)", "");
    for (const a of h.addresses) line(a.address, `${a.interface ?? "?"}${a.dynamic ? "  dynamic" : ""}${a.disabled ? "  disabled" : ""}`);
  }

  console.log(`\nFeatures: device verification ${h.features.deviceVerification}, provisioning requested ${h.features.provisioningRequested}, mutations allowed ${h.features.mutationsAllowed}${h.features.dryRun ? " (dry run)" : ""}.`);
  console.log(`This check is read-only. Provisioning enabled: ${h.provisioningEnabled}. Nothing was changed on the router.`);
  if (!ok && HINTS[h.status]) console.log(`\nHint: ${HINTS[h.status]}`);
  process.exit(ok ? 0 : 1);
}

main().catch(() => {
  console.error("✗ The RouterOS check failed unexpectedly.");
  process.exit(1);
});
