import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  integer,
  boolean,
  timestamp,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";
import { wifiSessions } from "./wifi";
import { payments } from "./payments";
import { gatewayAttemptStatusEnum, gatewayOperationEnum } from "./enums";

/**
 * Durable record of every network-gateway operation for a Wi-Fi session (provision, revoke, update).
 * Survives restarts, so an interrupted or failed activation is visible and can be retried safely.
 * Payment state stays in `payments`; access state stays in `wifi_sessions.status`.
 */
export const wifiGatewayAttempts = pgTable(
  "wifi_gateway_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    wifiSessionId: uuid("wifi_session_id")
      .notNull()
      .references(() => wifiSessions.id, { onDelete: "restrict" }),
    paymentId: uuid("payment_id").references(() => payments.id, {
      onDelete: "restrict",
    }),
    operation: gatewayOperationEnum("operation").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    status: gatewayAttemptStatusEnum("status").notNull().default("PENDING"),
    // Which gateway handled it ("simulated" or "routeros"); `simulated` is true when no real router was contacted.
    gatewayMode: varchar("gateway_mode", { length: 32 }).notNull(),
    simulated: boolean("simulated").notNull(),
    gatewayReference: varchar("gateway_reference", { length: 128 }),
    errorCode: varchar("error_code", { length: 64 }),
    // Safe, human-readable diagnostics only: never credentials, tokens or payment secrets.
    errorMessage: varchar("error_message", { length: 500 }),
    retryable: boolean("retryable"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("wifi_gateway_attempts_session_op_num_unique").on(
      table.wifiSessionId,
      table.operation,
      table.attemptNumber
    ),
    // At most one in-flight attempt per session and operation (blocks concurrent double provisioning).
    uniqueIndex("wifi_gateway_attempts_one_pending_unique")
      .on(table.wifiSessionId, table.operation)
      .where(sql`${table.status} = 'PENDING'`),
    // At most one successful provisioning per session.
    uniqueIndex("wifi_gateway_attempts_one_provision_success_unique")
      .on(table.wifiSessionId)
      .where(
        sql`${table.operation} = 'PROVISION' AND ${table.status} = 'SUCCEEDED'`
      ),
    index("wifi_gateway_attempts_status_requested_idx").on(
      table.status,
      table.requestedAt
    ),
    index("wifi_gateway_attempts_payment_id_idx").on(table.paymentId),
    check(
      "wifi_gateway_attempts_attempt_num_positive_chk",
      sql`${table.attemptNumber} >= 1`
    ),
    check(
      "wifi_gateway_attempts_completed_chk",
      sql`(${table.status} = 'PENDING' AND ${table.completedAt} IS NULL) OR (${table.status} <> 'PENDING' AND ${table.completedAt} IS NOT NULL)`
    ),
  ]
);
