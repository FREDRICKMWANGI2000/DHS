import { app } from "./app";
import { env } from "./config/env";
import { closePool, pool } from "./db/client";
import { rateLimitRuntime } from "./middleware/rate-limit";
import { RateLimitTableMissingError } from "./services/rate-limit/postgres-store";
import { rateLimitFailureReason } from "./services/rate-limit/resilient-store";
import { startPaymentWorker, stopPaymentWorker } from "./services/payments/mpesa/worker";
import { startWifiLifecycleWorker, stopWifiLifecycleWorker } from "./services/gateway/lifecycle.worker";
import { recordSecurityAudit } from "./services/auth/audit.service";
import { JobsTableMissingError, jobFailureReason } from "./services/jobs/errors";
import { createJobRuntime } from "./services/jobs/runtime";
import type { TransactionalPool } from "./services/jobs/types";

// Stage 5 job queue: JOB_RUNNER_ENABLED=false (default) creates nothing and connects nowhere.
const jobRuntime = createJobRuntime({
  enabled: env.jobRunnerEnabled,
  concurrency: env.jobRunnerConcurrency,
  leaseMs: env.jobLeaseMs,
  pollMaxMs: env.jobPollMaxMs,
  connectionString: () => env.databaseUrl,
  appPool: () => pool as unknown as TransactionalPool,
  onDead: async (job) => {
    await recordSecurityAudit({ action: "jobs.dead", entityType: "job", entityId: job.id, metadata: { kind: job.kind, errorCode: job.code } });
  },
});

async function main(): Promise<void> {
  // RATE_LIMIT_STORE=postgres: refuse to start if the rate-limit table is missing (memory mode: no-op).
  try {
    await rateLimitRuntime.ready();
  } catch (err) {
    // Our own configuration errors are safe to print; database errors are reduced to a reason code.
    const safe = err instanceof RateLimitTableMissingError || (err instanceof Error && err.message.includes("RATE_LIMIT_"));
    console.error(`==> [@dsh/backend] Startup refused: ${safe ? (err as Error).message : `rate-limit store check failed (${rateLimitFailureReason(err)})`}`);
    process.exit(1);
  }

  // JOB_RUNNER_ENABLED=true: refuse to start if the jobs table is missing (disabled: no-op).
  try {
    await jobRuntime.ready();
  } catch (err) {
    console.error(`==> [@dsh/backend] Startup refused: ${err instanceof JobsTableMissingError ? err.message : `job queue check failed (${jobFailureReason(err)})`}`);
    process.exit(1);
  }

  const server = app.listen(env.port, () => {
    console.log(`==> [@dsh/backend] Express server listening on http://localhost:${env.port}`);
    console.log(`==> [@dsh/backend] Health endpoints: /api/v1/health & /api/v1/health/db`);
    // Confirms pending M-Pesa payments with STK Query and retries gateway activation (state in PostgreSQL).
    startPaymentWorker();
    // Ends expired Wi-Fi passes (wall clock), retries router cleanup and reconnects returning devices.
    startWifiLifecycleWorker();
    // Background job queue (only when JOB_RUNNER_ENABLED=true).
    jobRuntime.start();
  });

  async function shutdown(signal: string): Promise<void> {
    console.log(`\n==> [@dsh/backend] Received ${signal}. Shutting down gracefully...`);
    stopPaymentWorker();
    stopWifiLifecycleWorker();
    // Stop claiming, wait for handlers, release unfinished jobs, close the queue's pool.
    await jobRuntime.shutdown();
    server.close(async () => {
      await rateLimitRuntime.shutdown();
      await closePool();
      console.log("==> [@dsh/backend] HTTP server and PostgreSQL pool closed.");
      process.exit(0);
    });
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main();
