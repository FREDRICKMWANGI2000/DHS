import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  numeric,
  integer,
  jsonb,
  timestamp,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";
import { wifiSessions } from "./wifi";
import { serviceOrders } from "./orders";
import { mpesaRequestStateEnum, payerRelationshipEnum, paymentProviderEnum, paymentStatusEnum } from "./enums";

export const payments = pgTable(
  "payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    reference: varchar("reference", { length: 64 }).notNull(),
    wifiSessionId: uuid("wifi_session_id").references(() => wifiSessions.id, {
      onDelete: "restrict",
    }),
    serviceOrderId: uuid("service_order_id").references(
      () => serviceOrders.id,
      { onDelete: "restrict" }
    ),
    provider: paymentProviderEnum("provider").notNull().default("MPESA"),
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("KES"),
    status: paymentStatusEnum("status").notNull().default("PENDING"),
    // Client-generated key for one checkout attempt; a repeated request with the same key returns this payment.
    clientRequestId: uuid("client_request_id"),
    // The payer can differ from the person/device receiving the service. The Wi-Fi recipient's contact
    // number stays on wifi_sessions.phone_number; the M-Pesa payer's number is recorded here.
    payerRelationship: payerRelationshipEnum("payer_relationship").notNull().default("SELF"),
    payerPhoneNumber: varchar("payer_phone_number", { length: 32 }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("payments_reference_unique").on(table.reference),
    uniqueIndex("payments_wifi_session_id_unique").on(table.wifiSessionId),
    uniqueIndex("payments_service_order_id_unique").on(table.serviceOrderId),
    uniqueIndex("payments_client_request_id_unique").on(table.clientRequestId),
    index("payments_status_created_idx").on(table.status, table.createdAt),
    check(
      "payments_target_xor_chk",
      sql`(${table.wifiSessionId} IS NOT NULL AND ${table.serviceOrderId} IS NULL) OR (${table.wifiSessionId} IS NULL AND ${table.serviceOrderId} IS NOT NULL)`
    ),
    check("payments_amount_positive_chk", sql`${table.amount} > 0`),
    check(
      "payments_payer_phone_normalized_chk",
      sql`${table.payerPhoneNumber} IS NULL OR ${table.payerPhoneNumber} ~ '^\\+[1-9][0-9]{7,14}$'`
    ),
    check(
      "payments_currency_len_chk",
      sql`char_length(${table.currency}) = 3`
    ),
  ]
);

export const paymentAttempts = pgTable(
  "payment_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "restrict" }),
    attemptNumber: integer("attempt_number").notNull(),
    merchantRequestId: varchar("merchant_request_id", { length: 128 }),
    checkoutRequestId: varchar("checkout_request_id", { length: 128 }),
    mpesaReceiptNumber: varchar("mpesa_receipt_number", { length: 64 }),
    resultCode: varchar("result_code", { length: 32 }),
    resultDescription: text("result_description"),
    status: paymentStatusEnum("status").notNull().default("PENDING"),
    // Safaricom request lifecycle and durable reconciliation state (see mpesaRequestStateEnum).
    requestState: mpesaRequestStateEnum("request_state").notNull().default("SUBMITTING"),
    // E.164 number the prompt was sent to, used to cross-check callback data.
    phoneNumber: varchar("phone_number", { length: 32 }),
    // When the reconciler should next confirm this attempt with STK Query (NULL = not scheduled).
    nextCheckAt: timestamp("next_check_at", { withTimezone: true }),
    checkCount: integer("check_count").notNull().default(0),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastErrorCode: varchar("last_error_code", { length: 64 }),
    // Set when the outcome is ambiguous or conflicting; automatic processing stops until a person resolves it.
    needsReview: boolean("needs_review").notNull().default(false),
    reviewReason: varchar("review_reason", { length: 200 }),
    initiatedAt: timestamp("initiated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("payment_attempts_payment_attempt_num_unique").on(
      table.paymentId,
      table.attemptNumber
    ),
    uniqueIndex("payment_attempts_merchant_request_id_unique").on(
      table.merchantRequestId
    ),
    uniqueIndex("payment_attempts_checkout_request_id_unique").on(
      table.checkoutRequestId
    ),
    uniqueIndex("payment_attempts_mpesa_receipt_unique").on(
      table.mpesaReceiptNumber
    ),
    index("payment_attempts_payment_id_idx").on(table.paymentId),
    index("payment_attempts_due_check_idx")
      .on(table.nextCheckAt)
      .where(sql`${table.status} = 'PENDING' AND ${table.nextCheckAt} IS NOT NULL`),
    check(
      "payment_attempts_phone_normalized_chk",
      sql`${table.phoneNumber} IS NULL OR ${table.phoneNumber} ~ '^\\+[1-9][0-9]{7,14}$'`
    ),
    check("payment_attempts_check_count_chk", sql`${table.checkCount} >= 0`),
    check(
      "payment_attempts_attempt_num_positive_chk",
      sql`${table.attemptNumber} >= 1`
    ),
  ]
);

export const paymentCallbackEvents = pgTable(
  "payment_callback_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentAttemptId: uuid("payment_attempt_id")
      .notNull()
      .references(() => paymentAttempts.id, { onDelete: "restrict" }),
    idempotencyKey: varchar("idempotency_key", { length: 160 }).notNull(),
    providerEventId: varchar("provider_event_id", { length: 128 }),
    outcome: varchar("outcome", { length: 64 }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    safeMetadata: jsonb("safe_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (table) => [
    uniqueIndex("payment_callback_events_idempotency_key_unique").on(
      table.idempotencyKey
    ),
    uniqueIndex("payment_callback_events_provider_event_id_unique").on(
      table.providerEventId
    ),
    index("payment_callback_events_attempt_id_idx").on(table.paymentAttemptId),
  ]
);
