import { Request, Response, Router } from "express";
import { and, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { jobs } from "../db/schema";
import { requirePermission } from "../middleware/authorize";
import { getSafeClientIp } from "../middleware/rate-limit";
import { DbExecutor, recordSecurityAudit } from "../services/auth/audit.service";
import { createDefaultJobRegistry } from "../services/jobs/runtime";
import type { JobStatus } from "../services/jobs/types";
import { sendError, sendSuccess } from "../utils/api-response";

const JOB_STATUSES = ["QUEUED", "RUNNING", "SUCCEEDED", "FAILED_RETRYABLE", "DEAD", "CANCELLED"] as const;
const NAME = /^[a-z0-9_.]{1,64}$/;

/**
 * The ONLY fields the admin API returns (spec 6.7, J-D8). Never payload, dedupe_key, lease_token,
 * lease_owner or exception text. Every response goes through toAdminJobView, so an extra column a
 * store might return can't leak.
 */
export interface AdminJobView {
  id: string;
  queue: string;
  kind: string;
  payloadVersion: number;
  status: JobStatus;
  priority: number;
  runAt: string | null;
  attempts: number;
  maxAttempts: number;
  releaseCount: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastLeaseOwner: string | null;
  leaseHeld: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return v;
  return null;
}

export function toAdminJobView(row: Record<string, unknown>): AdminJobView {
  return {
    id: String(row.id),
    queue: String(row.queue),
    kind: String(row.kind),
    payloadVersion: Number(row.payloadVersion),
    status: row.status as JobStatus,
    priority: Number(row.priority),
    runAt: iso(row.runAt),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.maxAttempts),
    releaseCount: Number(row.releaseCount),
    lastErrorCode: (row.lastErrorCode as string | null) ?? null,
    lastErrorMessage: (row.lastErrorMessage as string | null) ?? null,
    lastLeaseOwner: (row.lastLeaseOwner as string | null) ?? null,
    leaseHeld: Boolean(row.leaseHeld),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
  };
}

export interface JobListFilters {
  page: number;
  pageSize: number;
  status?: JobStatus;
  queue?: string;
  kind?: string;
}

export interface JobsSummary {
  counts: Array<{ queue: string; status: JobStatus; count: number }>;
  oldestDueAgeMs: number | null;
  deadLast24h: number;
  unknownKindVersions: Array<{ kind: string; payloadVersion: number; count: number }>;
  highReleaseCount: number;
}

export interface AdminActionContext {
  actorUserId: string;
  reason: string;
  ipAddress: string | null;
}

export type AdminActionResult = "ok" | "not_found" | "invalid_state";

export interface AdminJobsStore {
  list(filters: JobListFilters): Promise<{ items: Record<string, unknown>[]; total: number }>;
  summary(knownKindVersions: string[]): Promise<JobsSummary>;
  /** DEAD -> QUEUED, attempts reset to 0 (J-D9); audited in the same transaction. */
  retry(id: string, ctx: AdminActionContext): Promise<AdminActionResult>;
  /** QUEUED / FAILED_RETRYABLE -> CANCELLED; audited in the same transaction. */
  cancel(id: string, ctx: AdminActionContext): Promise<AdminActionResult>;
}

const viewColumns = {
  id: jobs.id,
  queue: jobs.queue,
  kind: jobs.kind,
  payloadVersion: jobs.payloadVersion,
  status: jobs.status,
  priority: jobs.priority,
  runAt: jobs.runAt,
  attempts: jobs.attempts,
  maxAttempts: jobs.maxAttempts,
  releaseCount: jobs.releaseCount,
  lastErrorCode: jobs.lastErrorCode,
  lastErrorMessage: jobs.lastErrorMessage,
  lastLeaseOwner: jobs.lastLeaseOwner,
  leaseHeld: sql<boolean>`(${jobs.leaseToken} IS NOT NULL)`,
  createdAt: jobs.createdAt,
  updatedAt: jobs.updatedAt,
  startedAt: jobs.startedAt,
  completedAt: jobs.completedAt,
};

/** PostgreSQL implementation on the application database (admin traffic only). */
export function createDrizzleAdminJobsStore(executor: DbExecutor): AdminJobsStore {
  async function transition(
    id: string,
    ctx: AdminActionContext,
    action: "jobs.retry" | "jobs.cancel",
    allowed: JobStatus[]
  ): Promise<AdminActionResult> {
    return executor.transaction(async (tx) => {
      const [current] = await tx
        .select({ kind: jobs.kind, status: jobs.status, attempts: jobs.attempts })
        .from(jobs)
        .where(eq(jobs.id, id))
        .for("update");
      if (!current) return "not_found";
      if (!allowed.includes(current.status)) return "invalid_state";
      const fence = and(eq(jobs.id, id), inArray(jobs.status, allowed));
      const updated =
        action === "jobs.retry"
          ? await tx
              .update(jobs)
              .set({ status: "QUEUED", attempts: 0, runAt: sql`now()`, completedAt: null, updatedAt: sql`now()` })
              .where(fence)
              .returning({ id: jobs.id })
          : await tx
              .update(jobs)
              .set({ status: "CANCELLED", completedAt: sql`now()`, updatedAt: sql`now()` })
              .where(fence)
              .returning({ id: jobs.id });
      if (updated.length !== 1) return "invalid_state";
      await recordSecurityAudit(
        {
          actorUserId: ctx.actorUserId,
          action,
          entityType: "job",
          entityId: id,
          metadata: { kind: current.kind, previousStatus: current.status, previousAttempts: current.attempts, reason: ctx.reason },
          ipAddress: ctx.ipAddress,
        },
        tx as unknown as DbExecutor
      );
      return "ok";
    });
  }

  return {
    async list(f) {
      const conds: SQL[] = [];
      if (f.status) conds.push(eq(jobs.status, f.status));
      if (f.queue) conds.push(eq(jobs.queue, f.queue));
      if (f.kind) conds.push(eq(jobs.kind, f.kind));
      const where = conds.length ? and(...conds) : undefined;
      const items = await executor
        .select(viewColumns)
        .from(jobs)
        .where(where)
        .orderBy(desc(jobs.createdAt))
        .limit(f.pageSize)
        .offset((f.page - 1) * f.pageSize);
      const [{ total }] = await executor.select({ total: count() }).from(jobs).where(where);
      return { items: items as Record<string, unknown>[], total: Number(total) };
    },

    async summary(known) {
      const counts = await executor.execute<{ queue: string; status: JobStatus; count: number }>(
        sql`SELECT queue, status, count(*)::int AS count FROM jobs GROUP BY queue, status ORDER BY queue, status`
      );
      const oldest = await executor.execute<{ ms: string | null }>(
        sql`SELECT floor(EXTRACT(EPOCH FROM (now() - min(run_at))) * 1000)::bigint AS ms FROM jobs
             WHERE status IN ('QUEUED','FAILED_RETRYABLE') AND run_at <= now()`
      );
      const dead = await executor.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM jobs WHERE status = 'DEAD' AND completed_at > now() - interval '24 hours'`
      );
      const knownArray = known.length
        ? sql`ARRAY[${sql.join(known.map((k) => sql`${k}`), sql`, `)}]::text[]`
        : sql`ARRAY[]::text[]`;
      const unknown = await executor.execute<{ kind: string; payload_version: number; count: number }>(
        sql`SELECT kind, payload_version, count(*)::int AS count FROM jobs
             WHERE status IN ('QUEUED','FAILED_RETRYABLE')
               AND NOT ((kind || ':' || payload_version) = ANY(${knownArray}))
             GROUP BY kind, payload_version ORDER BY kind, payload_version`
      );
      const released = await executor.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM jobs WHERE release_count > 5`
      );
      return {
        counts: counts.rows.map((r) => ({ queue: r.queue, status: r.status, count: Number(r.count) })),
        oldestDueAgeMs: oldest.rows[0]?.ms == null ? null : Number(oldest.rows[0].ms),
        deadLast24h: Number(dead.rows[0]?.n ?? 0),
        unknownKindVersions: unknown.rows.map((r) => ({ kind: r.kind, payloadVersion: Number(r.payload_version), count: Number(r.count) })),
        highReleaseCount: Number(released.rows[0]?.n ?? 0),
      };
    },

    retry: (id, ctx) => transition(id, ctx, "jobs.retry", ["DEAD"]),
    cancel: (id, ctx) => transition(id, ctx, "jobs.cancel", ["QUEUED", "FAILED_RETRYABLE"]),
  };
}

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(JOB_STATUSES).optional(),
  queue: z.string().regex(NAME).optional(),
  kind: z.string().regex(NAME).optional(),
});

const reasonSchema = z.object({ reason: z.string().trim().min(10).max(500) }).strict();
const idSchema = z.string().uuid();

export interface AdminJobsRouterOptions {
  executor?: DbExecutor;
  store?: AdminJobsStore;
  knownKindVersions?: () => string[];
}

export function createAdminJobsRouter(options: AdminJobsRouterOptions = {}): Router {
  const executor = options.executor ?? db;
  const store = options.store ?? createDrizzleAdminJobsStore(executor);
  const known = options.knownKindVersions ?? (() => createDefaultJobRegistry().knownKindVersions());
  const router = Router();

  /** GET /api/v1/admin/jobs (jobs:read): paged, filter by status, queue, kind. */
  router.get("/", requirePermission("jobs:read", executor), async (req: Request, res: Response): Promise<void> => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      sendError(res, 400, "VALIDATION_ERROR", "Invalid job list filters.");
      return;
    }
    try {
      const { items, total } = await store.list(parsed.data);
      sendSuccess(res, 200, {
        items: items.map(toAdminJobView),
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
        total,
      });
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  });

  /** GET /api/v1/admin/jobs/summary (jobs:read). */
  router.get("/summary", requirePermission("jobs:read", executor), async (_req: Request, res: Response): Promise<void> => {
    try {
      sendSuccess(res, 200, await store.summary(known()));
    } catch {
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  });

  function action(kind: "retry" | "cancel") {
    return async (req: Request, res: Response): Promise<void> => {
      const id = idSchema.safeParse(req.params.id);
      if (!id.success) {
        sendError(res, 404, "NOT_FOUND", "Job not found.");
        return;
      }
      const body = reasonSchema.safeParse(req.body ?? {});
      if (!body.success) {
        sendError(res, 400, "VALIDATION_ERROR", "A reason of 10 to 500 characters is required.");
        return;
      }
      try {
        const ctx = { actorUserId: req.auth!.user.id, reason: body.data.reason, ipAddress: getSafeClientIp(req) };
        const result = kind === "retry" ? await store.retry(id.data, ctx) : await store.cancel(id.data, ctx);
        if (result === "not_found") {
          sendError(res, 404, "NOT_FOUND", "Job not found.");
          return;
        }
        if (result === "invalid_state") {
          sendError(
            res,
            409,
            "INVALID_JOB_STATE",
            kind === "retry" ? "Only DEAD jobs can be retried." : "Only QUEUED or FAILED_RETRYABLE jobs can be cancelled."
          );
          return;
        }
        sendSuccess(res, 200, { id: id.data, action: kind });
      } catch {
        sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
      }
    };
  }

  /** POST /api/v1/admin/jobs/:id/retry (jobs:manage): DEAD only, reason required, audited. */
  router.post("/:id/retry", requirePermission("jobs:manage", executor), action("retry"));
  /** POST /api/v1/admin/jobs/:id/cancel (jobs:manage): QUEUED or FAILED_RETRYABLE only, audited. */
  router.post("/:id/cancel", requirePermission("jobs:manage", executor), action("cancel"));

  return router;
}
