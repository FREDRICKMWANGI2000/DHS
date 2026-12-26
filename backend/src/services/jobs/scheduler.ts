import type { JobStore } from "./queue.service";
import type { JobRegistry } from "./registry";

/** Daily recurring kinds. Phase 1A ships jobs.purge only (J-D2). */
export const DAILY_JOB_KINDS: ReadonlyArray<string> = ["jobs.purge"];

/**
 * Enqueues each daily kind once per UTC database date. The dedupe key is built in SQL from
 * PostgreSQL now() (ENQUEUE_DAILY_SQL), so every instance and every tick maps to the same key and
 * ON CONFLICT DO NOTHING keeps exactly one row. Returns how many rows were inserted.
 */
export async function runSchedulerTick(store: JobStore, registry: JobRegistry, kinds: ReadonlyArray<string> = DAILY_JOB_KINDS): Promise<number> {
  let inserted = 0;
  for (const kind of kinds) {
    const def = registry.get(kind);
    if (!def) continue;
    const { version, payload } = registry.validate(kind, def.currentVersion, {});
    const created = await store.enqueueDaily({
      queue: def.queue,
      kind,
      version,
      payload,
      priority: def.priority ?? 100,
      maxAttempts: def.maxAttempts,
    });
    if (created) inserted += 1;
  }
  return inserted;
}
