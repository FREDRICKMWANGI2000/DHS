CREATE TYPE "public"."device_identity_status" AS ENUM('NOT_PROVIDED', 'CLAIMED', 'VERIFIED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."payer_relationship" AS ENUM('SELF', 'OTHER');--> statement-breakpoint
CREATE TABLE "guest_checkouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wifi_session_id" uuid NOT NULL,
	"access_token_hash" varchar(64) NOT NULL,
	"router_login_url" varchar(512),
	"original_url" varchar(2048),
	"hotspot_identity" varchar(64),
	"expires_at" timestamp with time zone NOT NULL,
	"last_accessed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guest_checkouts_token_hash_chk" CHECK ("guest_checkouts"."access_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "guest_checkouts_expiry_chk" CHECK ("guest_checkouts"."expires_at" > "guest_checkouts"."created_at")
);
--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD COLUMN "device_identity_status" "device_identity_status" DEFAULT 'NOT_PROVIDED' NOT NULL;--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD COLUMN "device_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD COLUMN "device_verified_by" varchar(32);--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD COLUMN "device_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD COLUMN "device_check_code" varchar(64);--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "payer_relationship" "payer_relationship" DEFAULT 'SELF' NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "payer_phone_number" varchar(32);--> statement-breakpoint
ALTER TABLE "guest_checkouts" ADD CONSTRAINT "guest_checkouts_wifi_session_id_wifi_sessions_id_fk" FOREIGN KEY ("wifi_session_id") REFERENCES "public"."wifi_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guest_checkouts_wifi_session_id_unique" ON "guest_checkouts" USING btree ("wifi_session_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guest_checkouts_access_token_hash_unique" ON "guest_checkouts" USING btree ("access_token_hash");--> statement-breakpoint
CREATE INDEX "guest_checkouts_expires_at_idx" ON "guest_checkouts" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "wifi_sessions_one_active_per_mac_unique" ON "wifi_sessions" USING btree ("client_mac") WHERE "wifi_sessions"."status" = 'ACTIVE' AND "wifi_sessions"."client_mac" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD CONSTRAINT "wifi_sessions_device_identity_chk" CHECK (("wifi_sessions"."client_mac" IS NULL) = ("wifi_sessions"."device_identity_status" = 'NOT_PROVIDED'));--> statement-breakpoint
ALTER TABLE "wifi_sessions" ADD CONSTRAINT "wifi_sessions_device_verified_chk" CHECK (("wifi_sessions"."device_identity_status" = 'VERIFIED') = ("wifi_sessions"."device_verified_at" IS NOT NULL AND "wifi_sessions"."device_verified_by" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_payer_phone_normalized_chk" CHECK ("payments"."payer_phone_number" IS NULL OR "payments"."payer_phone_number" ~ '^\+[1-9][0-9]{7,14}$');--> statement-breakpoint
-- Hand-written: once a Wi-Fi session has a device MAC, it can never be changed to another device, so a
-- payment can't be moved to a different device after checkout starts. (NULL -> MAC is still allowed.)
CREATE FUNCTION "wifi_sessions_device_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.client_mac IS NOT NULL AND NEW.client_mac IS DISTINCT FROM OLD.client_mac THEN
    RAISE EXCEPTION 'wifi_sessions.client_mac cannot change once set' USING ERRCODE = 'check_violation', CONSTRAINT = 'wifi_sessions_device_immutable';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "wifi_sessions_device_immutable_trg" BEFORE UPDATE OF client_mac ON "wifi_sessions" FOR EACH ROW EXECUTE FUNCTION "wifi_sessions_device_immutable"();
