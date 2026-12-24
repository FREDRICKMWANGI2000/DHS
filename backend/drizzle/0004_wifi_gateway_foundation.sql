CREATE TYPE "public"."gateway_attempt_status" AS ENUM('PENDING', 'SUCCEEDED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."gateway_operation" AS ENUM('PROVISION', 'REVOKE', 'UPDATE');--> statement-breakpoint
CREATE TABLE "wifi_gateway_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wifi_session_id" uuid NOT NULL,
	"payment_id" uuid,
	"operation" "gateway_operation" NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" "gateway_attempt_status" DEFAULT 'PENDING' NOT NULL,
	"gateway_mode" varchar(32) NOT NULL,
	"simulated" boolean NOT NULL,
	"gateway_reference" varchar(128),
	"error_code" varchar(64),
	"error_message" varchar(500),
	"retryable" boolean,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "wifi_gateway_attempts_attempt_num_positive_chk" CHECK ("wifi_gateway_attempts"."attempt_number" >= 1),
	CONSTRAINT "wifi_gateway_attempts_completed_chk" CHECK (("wifi_gateway_attempts"."status" = 'PENDING' AND "wifi_gateway_attempts"."completed_at" IS NULL) OR ("wifi_gateway_attempts"."status" <> 'PENDING' AND "wifi_gateway_attempts"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD COLUMN "gateway_profile_name" varchar(64);--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD COLUMN "download_limit_kbps" integer;--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD COLUMN "upload_limit_kbps" integer;--> statement-breakpoint
ALTER TABLE "wifi_gateway_attempts" ADD CONSTRAINT "wifi_gateway_attempts_wifi_session_id_wifi_sessions_id_fk" FOREIGN KEY ("wifi_session_id") REFERENCES "public"."wifi_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wifi_gateway_attempts" ADD CONSTRAINT "wifi_gateway_attempts_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "wifi_gateway_attempts_session_op_num_unique" ON "wifi_gateway_attempts" USING btree ("wifi_session_id","operation","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "wifi_gateway_attempts_one_pending_unique" ON "wifi_gateway_attempts" USING btree ("wifi_session_id","operation") WHERE "wifi_gateway_attempts"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "wifi_gateway_attempts_one_provision_success_unique" ON "wifi_gateway_attempts" USING btree ("wifi_session_id") WHERE "wifi_gateway_attempts"."operation" = 'PROVISION' AND "wifi_gateway_attempts"."status" = 'SUCCEEDED';--> statement-breakpoint
CREATE INDEX "wifi_gateway_attempts_status_requested_idx" ON "wifi_gateway_attempts" USING btree ("status","requested_at");--> statement-breakpoint
CREATE INDEX "wifi_gateway_attempts_payment_id_idx" ON "wifi_gateway_attempts" USING btree ("payment_id");--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD CONSTRAINT "wifi_packages_gateway_profile_name_chk" CHECK ("wifi_packages"."gateway_profile_name" IS NULL OR "wifi_packages"."gateway_profile_name" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD CONSTRAINT "wifi_packages_download_limit_positive_chk" CHECK ("wifi_packages"."download_limit_kbps" IS NULL OR "wifi_packages"."download_limit_kbps" > 0);--> statement-breakpoint
ALTER TABLE "wifi_packages" ADD CONSTRAINT "wifi_packages_upload_limit_positive_chk" CHECK ("wifi_packages"."upload_limit_kbps" IS NULL OR "wifi_packages"."upload_limit_kbps" > 0);