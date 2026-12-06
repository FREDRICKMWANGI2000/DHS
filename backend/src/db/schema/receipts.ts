import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  varchar,
  numeric,
  integer,
  timestamp,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";
import { payments } from "./payments";
import { receiptSmsStatusEnum } from "./enums";

/**
 * One e-receipt per successful payment. Amounts and descriptions are snapshots taken when the
 * receipt is issued, so later price or name changes never alter a receipt.
 *
 * The public receipt link carries a random token; only its SHA-256 hash is stored
 * (`access_token_hash`). Re-sending the SMS rotates the token, which retires the old link.
 */
export const receipts = pgTable(
  "receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentId: uuid("payment_id")
      .notNull()
      .references(() => payments.id, { onDelete: "restrict" }),
    receiptNumber: varchar("receipt_number", { length: 32 }).notNull(),
    accessTokenHash: varchar("access_token_hash", { length: 64 }).notNull(),
    description: varchar("description", { length: 200 }).notNull(),
    amount: numeric("amount", { precision: 10, scale: 2 }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("KES"),
    mpesaReceiptNumber: varchar("mpesa_receipt_number", { length: 64 }),
    paidAt: timestamp("paid_at", { withTimezone: true }).notNull(),
    recipientPhone: varchar("recipient_phone", { length: 32 }),
    smsStatus: receiptSmsStatusEnum("sms_status").notNull().default("PENDING"),
    smsAttempts: integer("sms_attempts").notNull().default(0),
    smsProvider: varchar("sms_provider", { length: 64 }),
    smsProviderMessageId: varchar("sms_provider_message_id", { length: 128 }),
    smsErrorCode: varchar("sms_error_code", { length: 64 }),
    smsSentAt: timestamp("sms_sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("receipts_payment_id_unique").on(table.paymentId),
    uniqueIndex("receipts_receipt_number_unique").on(table.receiptNumber),
    uniqueIndex("receipts_access_token_hash_unique").on(table.accessTokenHash),
    index("receipts_sms_status_idx").on(table.smsStatus, table.createdAt),
    check("receipts_amount_positive_chk", sql`${table.amount} > 0`),
    check("receipts_currency_len_chk", sql`char_length(${table.currency}) = 3`),
    check(
      "receipts_access_token_hash_sha256_chk",
      sql`${table.accessTokenHash} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "receipts_receipt_number_format_chk",
      sql`${table.receiptNumber} ~ '^DSH-[0-9]{6}-[0-9A-Z]{6}$'`
    ),
    check(
      "receipts_recipient_phone_normalized_chk",
      sql`${table.recipientPhone} IS NULL OR ${table.recipientPhone} ~ '^\\+[1-9][0-9]{7,14}$'`
    ),
    check("receipts_sms_attempts_nonneg_chk", sql`${table.smsAttempts} >= 0`),
  ]
);
