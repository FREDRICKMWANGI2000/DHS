import { sql } from "drizzle-orm";
import {
  bigint,
  pgTable,
  uuid,
  varchar,
  text,
  integer,
  timestamp,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";
import { users } from "./users";
import { userRoleEnum, verificationTypeEnum } from "./enums";

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 128 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_unique").on(table.tokenHash),
    index("sessions_user_id_expires_idx").on(table.userId, table.expiresAt),
    check(
      "sessions_expires_after_created_chk",
      sql`${table.expiresAt} > ${table.createdAt}`
    ),
  ]
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 128 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("password_reset_tokens_hash_unique").on(table.tokenHash),
    index("password_reset_tokens_user_id_idx").on(table.userId),
    check(
      "password_reset_tokens_expires_chk",
      sql`${table.expiresAt} > ${table.createdAt}`
    ),
  ]
);

export const verificationTokens = pgTable(
  "verification_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: varchar("token_hash", { length: 128 }).notNull(),
    verificationType: verificationTypeEnum("verification_type").notNull(),
    attemptCount: integer("attempt_count").default(0).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("verification_tokens_hash_unique").on(table.tokenHash),
    index("verification_tokens_user_type_idx").on(
      table.userId,
      table.verificationType
    ),
    check(
      "verification_tokens_expires_chk",
      sql`${table.expiresAt} > ${table.createdAt}`
    ),
    check(
      "verification_tokens_attempt_count_non_negative_chk",
      sql`${table.attemptCount} >= 0`
    ),
  ]
);

export const userInvitations = pgTable(
  "user_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: varchar("email", { length: 255 }).notNull(),
    phoneNumber: varchar("phone_number", { length: 32 }),
    firstName: varchar("first_name", { length: 100 }).notNull(),
    lastName: varchar("last_name", { length: 100 }).notNull(),
    invitedRole: userRoleEnum("invited_role").notNull(),
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    invitedByUserId: uuid("invited_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    acceptedUserId: uuid("accepted_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    deliveryStatus: varchar("delivery_status", { length: 16 })
      .default("PENDING")
      .notNull(),
    providerAcceptedAt: timestamp("provider_accepted_at", {
      withTimezone: true,
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_invitations_token_hash_unique").on(table.tokenHash),
    uniqueIndex("user_invitations_active_email_unique")
      .on(table.email)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    uniqueIndex("user_invitations_active_phone_unique")
      .on(table.phoneNumber)
      .where(
        sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL AND ${table.phoneNumber} IS NOT NULL`
      ),
    uniqueIndex("user_invitations_accepted_user_id_unique")
      .on(table.acceptedUserId)
      .where(sql`${table.acceptedUserId} IS NOT NULL`),
    index("user_invitations_email_created_idx").on(
      table.email,
      table.createdAt
    ),
    index("user_invitations_invited_by_idx").on(table.invitedByUserId),
    index("user_invitations_expires_at_idx")
      .on(table.expiresAt)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
    check(
      "user_invitations_email_normalized_chk",
      sql`${table.email} = lower(trim(${table.email})) AND char_length(${table.email}) >= 3`
    ),
    check(
      "user_invitations_phone_normalized_chk",
      sql`${table.phoneNumber} IS NULL OR (${table.phoneNumber} = trim(${table.phoneNumber}) AND ${table.phoneNumber} ~ '^\\+[1-9][0-9]{7,14}$')`
    ),
    check(
      "user_invitations_first_name_not_blank_chk",
      sql`char_length(trim(${table.firstName})) >= 1`
    ),
    check(
      "user_invitations_last_name_not_blank_chk",
      sql`char_length(trim(${table.lastName})) >= 1`
    ),
    check(
      "user_invitations_role_privileged_chk",
      sql`${table.invitedRole} IN ('STAFF', 'ADMIN', 'SUPER_ADMIN')`
    ),
    check(
      "user_invitations_token_hash_sha256_chk",
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "user_invitations_delivery_status_chk",
      sql`${table.deliveryStatus} IN ('PENDING', 'SENT', 'FAILED')`
    ),
    check(
      "user_invitations_delivery_consistency_chk",
      sql`(
        ${table.deliveryStatus} = 'SENT'
        AND ${table.providerAcceptedAt} IS NOT NULL
        AND ${table.providerAcceptedAt} >= ${table.createdAt}
        AND ${table.providerAcceptedAt} <= ${table.expiresAt}
        AND (${table.revokedAt} IS NULL OR ${table.revokedAt} >= ${table.providerAcceptedAt})
      ) OR (
        ${table.deliveryStatus} = 'PENDING'
        AND ${table.providerAcceptedAt} IS NULL
      ) OR (
        ${table.deliveryStatus} = 'FAILED'
        AND ${table.providerAcceptedAt} IS NULL
        AND ${table.revokedAt} IS NOT NULL
      )`
    ),
    check(
      "user_invitations_accept_requires_delivery_chk",
      sql`${table.acceptedAt} IS NULL OR (
        ${table.deliveryStatus} = 'SENT'
        AND ${table.providerAcceptedAt} IS NOT NULL
        AND ${table.acceptedAt} >= ${table.providerAcceptedAt}
        AND ${table.acceptedAt} <= ${table.expiresAt}
      )`
    ),
    check(
      "user_invitations_expires_window_chk",
      sql`${table.expiresAt} > ${table.createdAt} AND ${table.expiresAt} <= ${table.createdAt} + interval '48 hours'`
    ),
    check(
      "user_invitations_state_exclusivity_chk",
      sql`(${table.acceptedAt} IS NULL OR ${table.revokedAt} IS NULL) AND (${table.acceptedAt} IS NULL OR ${table.acceptedAt} >= ${table.createdAt}) AND (${table.revokedAt} IS NULL OR ${table.revokedAt} >= ${table.createdAt})`
    ),
    check(
      "user_invitations_acceptance_consistency_chk",
      sql`(${table.acceptedAt} IS NULL AND ${table.acceptedUserId} IS NULL) OR (${table.acceptedAt} IS NOT NULL AND ${table.acceptedUserId} IS NOT NULL)`
    ),
  ]
);

export const userInvitationOutbox = pgTable(
  "user_invitation_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    invitationId: uuid("invitation_id")
      .notNull()
      .references(() => userInvitations.id, { onDelete: "cascade" }),
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    emailTemplateVersion: varchar("email_template_version", { length: 32 })
      .default("invitation_v1")
      .notNull(),
    status: varchar("status", { length: 16 }).default("PENDING").notNull(),
    encryptedTokenCiphertext: text("encrypted_token_ciphertext"),
    encryptionIv: varchar("encryption_iv", { length: 24 }),
    encryptionAuthTag: varchar("encryption_auth_tag", { length: 32 }),
    encryptionKeyVersion: varchar("encryption_key_version", { length: 16 }),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(5).notNull(),
    leaseGeneration: bigint("lease_generation", { mode: "number" })
      .default(0)
      .notNull(),
    leaseToken: uuid("lease_token"),
    firstAttemptAt: timestamp("first_attempt_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    providerMessageId: varchar("provider_message_id", { length: 128 }),
    lastErrorCode: varchar("last_error_code", { length: 64 }),
    lastErrorMessage: varchar("last_error_message", { length: 255 }),
    providerAcceptedAt: timestamp("provider_accepted_at", {
      withTimezone: true,
    }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    payloadScrubbedAt: timestamp("payload_scrubbed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_invitation_outbox_invitation_id_unique").on(
      table.invitationId
    ),
    uniqueIndex("user_invitation_outbox_idempotency_key_unique").on(
      table.idempotencyKey
    ),
    index("user_invitation_outbox_dispatch_queue_idx")
      .on(table.status, table.nextAttemptAt)
      .where(sql`${table.status} IN ('PENDING', 'PROCESSING')`),
    check(
      "user_invitation_outbox_status_chk",
      sql`${table.status} IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED')`
    ),
    check(
      "user_invitation_outbox_template_version_chk",
      sql`${table.emailTemplateVersion} ~ '^invitation_v[1-9][0-9]*$'`
    ),
    check(
      "user_invitation_outbox_attempts_bounds_chk",
      sql`${table.attemptCount} >= 0 AND ${table.maxAttempts} >= 1 AND ${table.maxAttempts} <= 10 AND ${table.attemptCount} <= ${table.maxAttempts}`
    ),
    check(
      "user_invitation_outbox_first_attempt_consistency_chk",
      sql`(
        ${table.attemptCount} = 0
        AND ${table.firstAttemptAt} IS NULL
        AND ${table.leaseGeneration} = 0
      ) OR (
        ${table.attemptCount} >= 1
        AND ${table.firstAttemptAt} IS NOT NULL
        AND ${table.firstAttemptAt} >= ${table.createdAt}
        AND ${table.leaseGeneration} >= ${table.attemptCount}
      )`
    ),
    check(
      "user_invitation_outbox_processing_lease_chk",
      sql`(
        ${table.status} = 'PROCESSING'
        AND ${table.lockedUntil} IS NOT NULL
        AND ${table.leaseToken} IS NOT NULL
        AND ${table.leaseGeneration} >= 1
      ) OR (
        ${table.status} <> 'PROCESSING'
        AND ${table.lockedUntil} IS NULL
        AND ${table.leaseToken} IS NULL
        AND ${table.leaseGeneration} >= 0
      )`
    ),
    check(
      "user_invitation_outbox_terminal_timestamps_chk",
      sql`(
        ${table.status} = 'SENT'
        AND ${table.providerAcceptedAt} IS NOT NULL
        AND ${table.providerAcceptedAt} >= ${table.createdAt}
        AND ${table.failedAt} IS NULL
      ) OR (
        ${table.status} = 'FAILED'
        AND ${table.failedAt} IS NOT NULL
        AND ${table.failedAt} >= ${table.createdAt}
        AND ${table.providerAcceptedAt} IS NULL
      ) OR (
        ${table.status} IN ('PENDING', 'PROCESSING', 'CANCELLED')
        AND ${table.providerAcceptedAt} IS NULL
        AND ${table.failedAt} IS NULL
      )`
    ),
    check(
      "user_invitation_outbox_payload_lifecycle_chk",
      sql`(
        ${table.status} IN ('PENDING', 'PROCESSING')
        AND ${table.encryptedTokenCiphertext} IS NOT NULL
        AND length(trim(${table.encryptedTokenCiphertext})) > 0
        AND ${table.encryptionIv} IS NOT NULL
        AND ${table.encryptionIv} ~ '^[0-9a-f]{24}$'
        AND ${table.encryptionAuthTag} IS NOT NULL
        AND ${table.encryptionAuthTag} ~ '^[0-9a-f]{32}$'
        AND ${table.encryptionKeyVersion} IS NOT NULL
        AND ${table.encryptionKeyVersion} ~ '^v[1-9][0-9]*$'
        AND ${table.payloadScrubbedAt} IS NULL
      ) OR (
        ${table.status} IN ('SENT', 'FAILED', 'CANCELLED')
        AND ${table.encryptedTokenCiphertext} IS NULL
        AND ${table.encryptionIv} IS NULL
        AND ${table.encryptionAuthTag} IS NULL
        AND ${table.encryptionKeyVersion} IS NULL
        AND ${table.payloadScrubbedAt} IS NOT NULL
        AND ${table.payloadScrubbedAt} >= ${table.createdAt}
      )`
    ),
  ]
);
