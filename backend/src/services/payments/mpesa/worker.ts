import { inspectMpesaConfig } from "./mpesa.config";
import { PaymentFlowDeps } from "./payment.deps";
import { runActivationSweep, runReconciliationCycle } from "./reconciliation.service";

/**
 * In-process trigger for the database-backed reconciler. The timer only decides WHEN to look; all
 * state (what is due, leases, results) is in PostgreSQL, so a restart loses nothing and several
 * backend instances can run this at once (rows are claimed with FOR UPDATE SKIP LOCKED).
 */
export interface PaymentWorkerStatus {
  running: boolean;
  intervalMs: number;
  lastRunAt: string | null;
  lastError: string | null;
}

const status: PaymentWorkerStatus = { running: false, intervalMs: 0, lastRunAt: null, lastError: null };
let timer: NodeJS.Timeout | null = null;
let busy = false;

export function getPaymentWorkerStatus(): PaymentWorkerStatus {
  return { ...status };
}

export async function runPaymentWorkerOnce(deps: PaymentFlowDeps = {}): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    if (inspectMpesaConfig().config || deps.client) await runReconciliationCycle(deps);
    await runActivationSweep(deps);
    // Session expiry runs in the separate Wi-Fi lifecycle worker (services/gateway/lifecycle.worker.ts).
    status.lastError = null;
  } catch (err) {
    status.lastError = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
    console.error(`[mpesa] worker pass failed: ${status.lastError}`);
  } finally {
    status.lastRunAt = new Date().toISOString();
    busy = false;
  }
}

export function startPaymentWorker(intervalMs = Number(process.env.MPESA_RECONCILE_INTERVAL_MS || 15_000)): void {
  if (timer) return;
  const ms = Number.isInteger(intervalMs) && intervalMs >= 5_000 ? intervalMs : 15_000;
  const { status: cfg } = inspectMpesaConfig();
  if (cfg.configured) {
    console.log(`==> [@dsh/backend] M-Pesa sandbox reconciler running every ${ms / 1000}s`);
  } else {
    const issues = [...cfg.missing.map((m) => `missing ${m}`), ...cfg.problems];
    console.log(`==> [@dsh/backend] M-Pesa checkout disabled (${issues.length} configuration issue${issues.length === 1 ? "" : "s"}): ${issues.join("; ")}`);
  }
  status.running = true;
  status.intervalMs = ms;
  timer = setInterval(() => void runPaymentWorkerOnce(), ms);
  timer.unref();
}

export function stopPaymentWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  status.running = false;
}
