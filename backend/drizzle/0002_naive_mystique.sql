CREATE TABLE "user_invitation_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invitation_id" uuid NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"email_template_version" varchar(32) DEFAULT 'invitation_v1' NOT NULL,
	"status" varchar(16) DEFAULT 'PENDING' NOT NULL,
	"encrypted_token_ciphertext" text,
	"encryption_iv" varchar(24),
	"encryption_auth_tag" varchar(32),
	"encryption_key_version" varchar(16),
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"lease_generation" bigint DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"first_attempt_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"provider_message_id" varchar(128),
	"last_error_code" varchar(64),
	"last_error_message" varchar(255),
	"provider_accepted_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"payload_scrubbed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_invitation_outbox_status_chk" CHECK ("user_invitation_outbox"."status" IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED')),
	CONSTRAINT "user_invitation_outbox_template_version_chk" CHECK ("user_invitation_outbox"."email_template_version" ~ '^invitation_v[1-9][0-9]*$'),
	CONSTRAINT "user_invitation_outbox_attempts_bounds_chk" CHECK ("user_invitation_outbox"."attempt_count" >= 0 AND "user_invitation_outbox"."max_attempts" >= 1 AND "user_invitation_outbox"."max_attempts" <= 10 AND "user_invitation_outbox"."attempt_count" <= "user_invitation_outbox"."max_attempts"),
	CONSTRAINT "user_invitation_outbox_first_attempt_consistency_chk" CHECK ((
        "user_invitation_outbox"."attempt_count" = 0
        AND "user_invitation_outbox"."first_attempt_at" IS NULL
        AND "user_invitation_outbox"."lease_generation" = 0
      ) OR (
        "user_invitation_outbox"."attempt_count" >= 1
        AND "user_invitation_outbox"."first_attempt_at" IS NOT NULL
        AND "user_invitation_outbox"."first_attempt_at" >= "user_invitation_outbox"."created_at"
        AND "user_invitation_outbox"."lease_generation" >= "user_invitation_outbox"."attempt_count"
      )),
	CONSTRAINT "user_invitation_outbox_processing_lease_chk" CHECK ((
        "user_invitation_outbox"."status" = 'PROCESSING'
        AND "user_invitation_outbox"."locked_until" IS NOT NULL
        AND "user_invitation_outbox"."lease_token" IS NOT NULL
        AND "user_invitation_outbox"."lease_generation" >= 1
      ) OR (
        "user_invitation_outbox"."status" <> 'PROCESSING'
        AND "user_invitation_outbox"."locked_until" IS NULL
        AND "user_invitation_outbox"."lease_token" IS NULL
        AND "user_invitation_outbox"."lease_generation" >= 0
      )),
	CONSTRAINT "user_invitation_outbox_terminal_timestamps_chk" CHECK ((
        "user_invitation_outbox"."status" = 'SENT'
        AND "user_invitation_outbox"."provider_accepted_at" IS NOT NULL
        AND "user_invitation_outbox"."provider_accepted_at" >= "user_invitation_outbox"."created_at"
        AND "user_invitation_outbox"."failed_at" IS NULL
      ) OR (
        "user_invitation_outbox"."status" = 'FAILED'
        AND "user_invitation_outbox"."failed_at" IS NOT NULL
        AND "user_invitation_outbox"."failed_at" >= "user_invitation_outbox"."created_at"
        AND "user_invitation_outbox"."provider_accepted_at" IS NULL
      ) OR (
        "user_invitation_outbox"."status" IN ('PENDING', 'PROCESSING', 'CANCELLED')
        AND "user_invitation_outbox"."provider_accepted_at" IS NULL
        AND "user_invitation_outbox"."failed_at" IS NULL
      )),
	CONSTRAINT "user_invitation_outbox_payload_lifecycle_chk" CHECK ((
        "user_invitation_outbox"."status" IN ('PENDING', 'PROCESSING')
        AND "user_invitation_outbox"."encrypted_token_ciphertext" IS NOT NULL
        AND length(trim("user_invitation_outbox"."encrypted_token_ciphertext")) > 0
        AND "user_invitation_outbox"."encryption_iv" IS NOT NULL
        AND "user_invitation_outbox"."encryption_iv" ~ '^[0-9a-f]{24}$'
        AND "user_invitation_outbox"."encryption_auth_tag" IS NOT NULL
        AND "user_invitation_outbox"."encryption_auth_tag" ~ '^[0-9a-f]{32}$'
        AND "user_invitation_outbox"."encryption_key_version" IS NOT NULL
        AND "user_invitation_outbox"."encryption_key_version" ~ '^v[1-9][0-9]*$'
        AND "user_invitation_outbox"."payload_scrubbed_at" IS NULL
      ) OR (
        "user_invitation_outbox"."status" IN ('SENT', 'FAILED', 'CANCELLED')
        AND "user_invitation_outbox"."encrypted_token_ciphertext" IS NULL
        AND "user_invitation_outbox"."encryption_iv" IS NULL
        AND "user_invitation_outbox"."encryption_auth_tag" IS NULL
        AND "user_invitation_outbox"."encryption_key_version" IS NULL
        AND "user_invitation_outbox"."payload_scrubbed_at" IS NOT NULL
        AND "user_invitation_outbox"."payload_scrubbed_at" >= "user_invitation_outbox"."created_at"
      ))
);
--> statement-breakpoint
CREATE TABLE "user_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"phone_number" varchar(32),
	"first_name" varchar(100) NOT NULL,
	"last_name" varchar(100) NOT NULL,
	"invited_role" "user_role" NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"invited_by_user_id" uuid NOT NULL,
	"accepted_user_id" uuid,
	"delivery_status" varchar(16) DEFAULT 'PENDING' NOT NULL,
	"provider_accepted_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_invitations_email_normalized_chk" CHECK ("user_invitations"."email" = lower(trim("user_invitations"."email")) AND char_length("user_invitations"."email") >= 3),
	CONSTRAINT "user_invitations_phone_normalized_chk" CHECK ("user_invitations"."phone_number" IS NULL OR ("user_invitations"."phone_number" = trim("user_invitations"."phone_number") AND "user_invitations"."phone_number" ~ '^\+[1-9][0-9]{7,14}$')),
	CONSTRAINT "user_invitations_first_name_not_blank_chk" CHECK (char_length(trim("user_invitations"."first_name")) >= 1),
	CONSTRAINT "user_invitations_last_name_not_blank_chk" CHECK (char_length(trim("user_invitations"."last_name")) >= 1),
	CONSTRAINT "user_invitations_role_privileged_chk" CHECK ("user_invitations"."invited_role" IN ('STAFF', 'ADMIN', 'SUPER_ADMIN')),
	CONSTRAINT "user_invitations_token_hash_sha256_chk" CHECK ("user_invitations"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "user_invitations_delivery_status_chk" CHECK ("user_invitations"."delivery_status" IN ('PENDING', 'SENT', 'FAILED')),
	CONSTRAINT "user_invitations_delivery_consistency_chk" CHECK ((
        "user_invitations"."delivery_status" = 'SENT'
        AND "user_invitations"."provider_accepted_at" IS NOT NULL
        AND "user_invitations"."provider_accepted_at" >= "user_invitations"."created_at"
        AND "user_invitations"."provider_accepted_at" <= "user_invitations"."expires_at"
        AND ("user_invitations"."revoked_at" IS NULL OR "user_invitations"."revoked_at" >= "user_invitations"."provider_accepted_at")
      ) OR (
        "user_invitations"."delivery_status" = 'PENDING'
        AND "user_invitations"."provider_accepted_at" IS NULL
      ) OR (
        "user_invitations"."delivery_status" = 'FAILED'
        AND "user_invitations"."provider_accepted_at" IS NULL
        AND "user_invitations"."revoked_at" IS NOT NULL
      )),
	CONSTRAINT "user_invitations_accept_requires_delivery_chk" CHECK ("user_invitations"."accepted_at" IS NULL OR (
        "user_invitations"."delivery_status" = 'SENT'
        AND "user_invitations"."provider_accepted_at" IS NOT NULL
        AND "user_invitations"."accepted_at" >= "user_invitations"."provider_accepted_at"
        AND "user_invitations"."accepted_at" <= "user_invitations"."expires_at"
      )),
	CONSTRAINT "user_invitations_expires_window_chk" CHECK ("user_invitations"."expires_at" > "user_invitations"."created_at" AND "user_invitations"."expires_at" <= "user_invitations"."created_at" + interval '48 hours'),
	CONSTRAINT "user_invitations_state_exclusivity_chk" CHECK (("user_invitations"."accepted_at" IS NULL OR "user_invitations"."revoked_at" IS NULL) AND ("user_invitations"."accepted_at" IS NULL OR "user_invitations"."accepted_at" >= "user_invitations"."created_at") AND ("user_invitations"."revoked_at" IS NULL OR "user_invitations"."revoked_at" >= "user_invitations"."created_at")),
	CONSTRAINT "user_invitations_acceptance_consistency_chk" CHECK (("user_invitations"."accepted_at" IS NULL AND "user_invitations"."accepted_user_id" IS NULL) OR ("user_invitations"."accepted_at" IS NOT NULL AND "user_invitations"."accepted_user_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "user_invitation_outbox" ADD CONSTRAINT "user_invitation_outbox_invitation_id_user_invitations_id_fk" FOREIGN KEY ("invitation_id") REFERENCES "public"."user_invitations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_invitations" ADD CONSTRAINT "user_invitations_accepted_user_id_users_id_fk" FOREIGN KEY ("accepted_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitation_outbox_invitation_id_unique" ON "user_invitation_outbox" USING btree ("invitation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitation_outbox_idempotency_key_unique" ON "user_invitation_outbox" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "user_invitation_outbox_dispatch_queue_idx" ON "user_invitation_outbox" USING btree ("status","next_attempt_at") WHERE "user_invitation_outbox"."status" IN ('PENDING', 'PROCESSING');--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_token_hash_unique" ON "user_invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_active_email_unique" ON "user_invitations" USING btree ("email") WHERE "user_invitations"."accepted_at" IS NULL AND "user_invitations"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_active_phone_unique" ON "user_invitations" USING btree ("phone_number") WHERE "user_invitations"."accepted_at" IS NULL AND "user_invitations"."revoked_at" IS NULL AND "user_invitations"."phone_number" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "user_invitations_accepted_user_id_unique" ON "user_invitations" USING btree ("accepted_user_id") WHERE "user_invitations"."accepted_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_invitations_email_created_idx" ON "user_invitations" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX "user_invitations_invited_by_idx" ON "user_invitations" USING btree ("invited_by_user_id");--> statement-breakpoint
CREATE INDEX "user_invitations_expires_at_idx" ON "user_invitations" USING btree ("expires_at") WHERE "user_invitations"."accepted_at" IS NULL AND "user_invitations"."revoked_at" IS NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."enforce_user_invitations_state_transition"()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
	IF NEW.id <> OLD.id
	   OR NEW.email <> OLD.email
	   OR NEW.phone_number IS DISTINCT FROM OLD.phone_number
	   OR NEW.first_name <> OLD.first_name
	   OR NEW.last_name <> OLD.last_name
	   OR NEW.invited_role <> OLD.invited_role
	   OR NEW.token_hash <> OLD.token_hash
	   OR NEW.invited_by_user_id <> OLD.invited_by_user_id
	   OR NEW.expires_at <> OLD.expires_at
	   OR NEW.created_at <> OLD.created_at THEN
		RAISE EXCEPTION 'user_invitations immutable identity or expiration fields cannot be modified'
			USING ERRCODE = '23514';
	END IF;

	IF OLD.accepted_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
		RAISE EXCEPTION 'user_invitations terminal state (accepted or revoked) cannot be modified'
			USING ERRCODE = '23514';
	END IF;

	IF OLD.delivery_status = 'SENT' AND NEW.delivery_status <> 'SENT' THEN
		RAISE EXCEPTION 'user_invitations delivery_status SENT cannot regress to %', NEW.delivery_status
			USING ERRCODE = '23514';
	END IF;

	IF OLD.delivery_status = 'SENT' AND NEW.provider_accepted_at IS DISTINCT FROM OLD.provider_accepted_at THEN
		RAISE EXCEPTION 'user_invitations provider_accepted_at cannot be modified after SENT'
			USING ERRCODE = '23514';
	END IF;

	RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER "user_invitations_state_transition_trg"
BEFORE UPDATE ON "public"."user_invitations"
FOR EACH ROW
EXECUTE FUNCTION "public"."enforce_user_invitations_state_transition"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."enforce_user_invitation_outbox_state_transition"()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
	IF NEW.id <> OLD.id
	   OR NEW.invitation_id <> OLD.invitation_id
	   OR NEW.idempotency_key <> OLD.idempotency_key
	   OR NEW.email_template_version <> OLD.email_template_version
	   OR NEW.created_at <> OLD.created_at THEN
		RAISE EXCEPTION 'user_invitation_outbox immutable fields cannot be modified'
			USING ERRCODE = '23514';
	END IF;

	IF OLD.first_attempt_at IS NOT NULL AND NEW.first_attempt_at IS DISTINCT FROM OLD.first_attempt_at THEN
		RAISE EXCEPTION 'user_invitation_outbox first_attempt_at cannot be modified once set'
			USING ERRCODE = '23514';
	END IF;

	IF OLD.status IN ('SENT', 'FAILED', 'CANCELLED') THEN
		RAISE EXCEPTION 'user_invitation_outbox terminal state % cannot transition to %', OLD.status, NEW.status
			USING ERRCODE = '23514';
	END IF;

	IF OLD.status = 'PENDING' AND NEW.status = 'PROCESSING' THEN
		IF NEW.attempt_count <> OLD.attempt_count + 1
		   OR NEW.lease_generation <> OLD.lease_generation + 1 THEN
			RAISE EXCEPTION 'user_invitation_outbox PENDING -> PROCESSING must increment attempt_count and lease_generation by 1'
				USING ERRCODE = '23514';
		END IF;
	ELSIF OLD.status = 'PROCESSING' AND NEW.status IN ('PENDING', 'SENT', 'FAILED', 'CANCELLED') THEN
		IF NEW.attempt_count <> OLD.attempt_count
		   OR NEW.lease_generation <> OLD.lease_generation THEN
			RAISE EXCEPTION 'user_invitation_outbox % -> % must preserve attempt_count and lease_generation', OLD.status, NEW.status
				USING ERRCODE = '23514';
		END IF;
	ELSIF OLD.status = 'PENDING' AND NEW.status = 'CANCELLED' THEN
		IF NEW.attempt_count <> OLD.attempt_count
		   OR NEW.lease_generation <> OLD.lease_generation THEN
			RAISE EXCEPTION 'user_invitation_outbox PENDING -> CANCELLED must preserve attempt_count and lease_generation'
				USING ERRCODE = '23514';
		END IF;
	ELSE
		RAISE EXCEPTION 'user_invitation_outbox illegal state transition from % to %', OLD.status, NEW.status
			USING ERRCODE = '23514';
	END IF;

	RETURN NEW;
END;
$function$;--> statement-breakpoint
CREATE TRIGGER "user_invitation_outbox_state_transition_trg"
BEFORE UPDATE ON "public"."user_invitation_outbox"
FOR EACH ROW
EXECUTE FUNCTION "public"."enforce_user_invitation_outbox_state_transition"();