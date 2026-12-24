import { sql } from "drizzle-orm";
import { pgTable, uuid, varchar, timestamp, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { wifiSessions } from "./wifi";

/**
 * A Wi-Fi purchase made without a DSH account (captive portal guest checkout).
 *
 * No user row is created for guests: the Wi-Fi session keeps customer_id NULL and this record is the
 * guest's proof of ownership. The browser holds a random capability token in an HttpOnly cookie; only its
 * SHA-256 hash is stored. The token grants read access to this one purchase until it expires.
 * The device (MAC/IP claim) lives on the Wi-Fi session; the payer lives on the payment.
 */
export const guestCheckouts = pgTable(
  "guest_checkouts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    wifiSessionId: uuid("wifi_session_id")
      .notNull()
      .references(() => wifiSessions.id, { onDelete: "restrict" }),
    accessTokenHash: varchar("access_token_hash", { length: 64 }).notNull(),
    // Validated captive-portal context. The login URL host is one of the configured routers; the original
    // URL is only ever offered as a link after real access is granted.
    routerLoginUrl: varchar("router_login_url", { length: 512 }),
    originalUrl: varchar("original_url", { length: 2048 }),
    hotspotIdentity: varchar("hotspot_identity", { length: 64 }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("guest_checkouts_wifi_session_id_unique").on(table.wifiSessionId),
    uniqueIndex("guest_checkouts_access_token_hash_unique").on(table.accessTokenHash),
    index("guest_checkouts_expires_at_idx").on(table.expiresAt),
    check("guest_checkouts_token_hash_chk", sql`${table.accessTokenHash} ~ '^[0-9a-f]{64}$'`),
    check("guest_checkouts_expiry_chk", sql`${table.expiresAt} > ${table.createdAt}`),
  ]
);
