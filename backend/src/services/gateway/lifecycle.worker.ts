import { expireDueWifiSessions, GatewayServiceDeps, runReconnectSweep, runRouterCleanupSweep } from "./provisioning.service";

/**
 * Wi-Fi session lifecycle worker, independent of the payment worker.
 *
 * Each pass, in order:
 *  1. expire: ACTIVE sessions with expires_at <= now are ended in DSH (wall-clock; never extended,
 *     however late the pass runs) and their router access is removed;
 *  2. cleanup: ended sessions whose router entries could not be removed earlier are retried with backoff;
 *  3. reconnect: valid ACTIVE sessions are checked on the router (read-only); devices back on the hotspot
 *     are logged in again (only when provisioning is enabled).
 *
 * Reliability: a recovery pass runs immediately at startup (covers downtime), passes never overlap in
 * one process, and every step is idempotent and row-locked so several instances can run at once. All
 * state lives in PostgreSQL (session status, wifi_gateway_attempts), so a crash or restart loses nothing.
 * A misconfigured or unreachable gateway never stops step 1: sessions are still ended in DSH and the
 * router cleanup is retried later.
 */
export interface WifiLifecycleWorkerStatus {
  running: boolean;
  intervalMs: number;
  passes: number;
  lastRunAt: string | null;
  lastDurationMs: number | null;
  lastExpired: number;
  lastCleanupPending: number;
  lastReconnected: number;
  lastError: string | null;
}

const status: WifiLifecycleWorkerStatus = { running: false, intervalMs: 0, passes: 0, lastRunAt: null, lastDurationMs: null, lastExpired: 0, lastCleanupPending: 0, lastReconnected: 0, lastError: null };
let timer: NodeJS.Timeout | null = null;
let busy: Promise<WifiLifecycleWorkerStatus> | null = null;

export function getWifiLifecycleWorkerStatus(): WifiLifecycleWorkerStatus {
  return { ...status };
}

async function pass(deps: GatewayServiceDeps): Promise<WifiLifecycleWorkerStatus> {
  const started = Date.now();
  const errors: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      errors.push(`${name}: ${err instanceof Error ? err.message.slice(0, 120) : "error"}`);
      return fallback;
    }
  };
  const expired = await step("expire", () => expireDueWifiSessions(deps), []);
  const cleanup = await step("cleanup", () => runRouterCleanupSweep(deps), []);
  const reconnect = await step("reconnect", () => runReconnectSweep(deps), []);
  status.passes += 1;
  status.lastExpired = expired.filter((r) => r.result.outcome !== "SKIPPED").length;
  status.lastCleanupPending = [...expired.filter((r) => r.result.outcome === "CLEANUP_PENDING"), ...cleanup.filter((c) => c.outcome === "PENDING" || c.outcome === "ERROR")].length;
  status.lastReconnected = reconnect.filter((r) => r.outcome === "RECONNECTED").length;
  status.lastError = errors.length ? errors.join("; ") : null;
  status.lastRunAt = new Date().toISOString();
  status.lastDurationMs = Date.now() - started;
  if (status.lastError) console.error(`[wifi] lifecycle pass problem: ${status.lastError}`);
  return { ...status };
}

/** Runs one pass now. If a pass is already running in this process, waits for it instead of overlapping. */
export function runWifiLifecycleOnce(deps: GatewayServiceDeps = {}): Promise<WifiLifecycleWorkerStatus> {
  if (busy) return busy;
  busy = pass(deps).finally(() => {
    busy = null;
  });
  return busy;
}

export function startWifiLifecycleWorker(intervalMs = Number(process.env.WIFI_LIFECYCLE_INTERVAL_MS || 30_000)): void {
  if (timer) return;
  const ms = Number.isInteger(intervalMs) && intervalMs >= 5_000 ? intervalMs : 30_000;
  status.running = true;
  status.intervalMs = ms;
  // Recovery pass at startup: anything that expired while the backend was down is ended now.
  void runWifiLifecycleOnce();
  timer = setInterval(() => void runWifiLifecycleOnce(), ms);
  timer.unref();
  console.log(`==> [@dsh/backend] Wi-Fi lifecycle worker running every ${ms / 1000}s (expiry, router cleanup, reconnection)`);
}

export function stopWifiLifecycleWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  status.running = false;
}
