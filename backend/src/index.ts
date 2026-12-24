import { app } from "./app";
import { env } from "./config/env";
import { closePool } from "./db/client";
import { startPaymentWorker, stopPaymentWorker } from "./services/payments/mpesa/worker";
import { startWifiLifecycleWorker, stopWifiLifecycleWorker } from "./services/gateway/lifecycle.worker";

const server = app.listen(env.port, () => {
  console.log(`==> [@dsh/backend] Express server listening on http://localhost:${env.port}`);
  console.log(`==> [@dsh/backend] Health endpoints: /api/v1/health & /api/v1/health/db`);
  // Confirms pending M-Pesa payments with STK Query and retries gateway activation (state in PostgreSQL).
  startPaymentWorker();
  // Ends expired Wi-Fi passes (wall clock), retries router cleanup and reconnects returning devices.
  startWifiLifecycleWorker();
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\n==> [@dsh/backend] Received ${signal}. Shutting down gracefully...`);
  stopPaymentWorker();
  stopWifiLifecycleWorker();
  server.close(async () => {
    await closePool();
    console.log("==> [@dsh/backend] HTTP server and PostgreSQL pool closed.");
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
