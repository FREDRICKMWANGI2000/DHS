import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, timestamp, varchar } from "drizzle-orm/pg-core";

/**
 * Shared rate-limit counters (Stage 6, used only when RATE_LIMIT_STORE=postgres).
 * Holds no personal data: `key` is `<ip|id>:<scope>:<HMAC-SHA-256 hex>`, and the CHECK constraint
 * makes it impossible to store a raw IP address, phone number, email or user id.
 * Rows are disposable: rollback is RATE_LIMIT_STORE=memory, and cleanup removes expired rows.
 */
export const rateLimitBuckets = pgTable(
  "rate_limit_buckets",
  {
    key: varchar("key", { length: 128 }).primaryKey(),
    count: integer("count").notNull(),
    resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("rate_limit_buckets_reset_at_idx").on(table.resetAt),
    check("rate_limit_buckets_count_positive", sql`${table.count} >= 1`),
    check("rate_limit_buckets_key_format", sql`${table.key} ~ '^(ip|id):[a-z0-9_:]{1,56}:[0-9a-f]{64}$'`),
  ]
);
