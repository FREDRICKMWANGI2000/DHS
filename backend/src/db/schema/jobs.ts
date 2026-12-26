import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/** Job states (Stage 5, spec 6.4). Terminal: SUCCEEDED, DEAD, CANCELLED. */
export const jobStatusEnum = pgEnum("job_status", [
  "QUEUED",
  "RUNNING",
  "SUCCEEDED",
  "FAILED_RETRYABLE",
  "DEAD",
  "CANCELLED",
]);

/**
 * PostgreSQL job queue. Execution is at-least-once: the lease token lets only the current claimant
 * record a result, and every handler must be idempotent. Payloads hold ids only (validated by the
 * registry), never secrets or personal data.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    queue: varchar("queue", { length: 64 }).notNull(),
    kind: varchar("kind", { length: 64 }).notNull(),
    payloadVersion: smallint("payload_version").notNull().default(1),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    status: jobStatusEnum("status").notNull().default("QUEUED"),
    priority: smallint("priority").notNull().default(100),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(8),
    releaseCount: integer("release_count").notNull().default(0),
    leaseToken: uuid("lease_token"),
    leaseOwner: varchar("lease_owner", { length: 80 }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastLeaseOwner: varchar("last_lease_owner", { length: 80 }),
    dedupeKey: varchar("dedupe_key", { length: 200 }),
    lastErrorCode: varchar("last_error_code", { length: 64 }),
    lastErrorMessage: varchar("last_error_message", { length: 300 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("jobs_dedupe_unique").on(t.dedupeKey).where(sql`${t.dedupeKey} IS NOT NULL`),
    index("jobs_due_idx").on(t.queue, t.priority, t.runAt).where(sql`${t.status} IN ('QUEUED','FAILED_RETRYABLE')`),
    index("jobs_lease_idx").on(t.leaseExpiresAt).where(sql`${t.status} = 'RUNNING'`),
    index("jobs_purge_idx").on(t.completedAt).where(sql`${t.status} IN ('SUCCEEDED','DEAD','CANCELLED')`),
    check("jobs_queue_format", sql`${t.queue} ~ '^[a-z0-9_.]{1,64}$'`),
    check("jobs_kind_format", sql`${t.kind} ~ '^[a-z0-9_.]{1,64}$'`),
    check("jobs_payload_version_positive", sql`${t.payloadVersion} >= 1`),
    check("jobs_payload_object_size", sql`jsonb_typeof(${t.payload}) = 'object' AND octet_length(${t.payload}::text) <= 8192`),
    check("jobs_priority_range", sql`${t.priority} BETWEEN 0 AND 1000`),
    check("jobs_max_attempts_range", sql`${t.maxAttempts} BETWEEN 1 AND 25`),
    check("jobs_release_count_nonnegative", sql`${t.releaseCount} >= 0`),
    check("jobs_error_code_format", sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{1,63}$'`),
    check("jobs_attempts_bounds", sql`${t.attempts} >= 0 AND ${t.attempts} <= ${t.maxAttempts}`),
    check(
      "jobs_running_has_lease",
      sql`${t.status} <> 'RUNNING' OR (${t.leaseToken} IS NOT NULL AND ${t.leaseOwner} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)`
    ),
    check(
      "jobs_idle_has_no_lease",
      sql`${t.status} = 'RUNNING' OR (${t.leaseToken} IS NULL AND ${t.leaseOwner} IS NULL AND ${t.leaseExpiresAt} IS NULL)`
    ),
    check(
      "jobs_terminal_has_completed_at",
      sql`(${t.status} IN ('SUCCEEDED','DEAD','CANCELLED')) = (${t.completedAt} IS NOT NULL)`
    ),
  ]
);

export type JobRow = typeof jobs.$inferSelect;
