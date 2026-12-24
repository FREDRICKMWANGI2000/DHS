CREATE TYPE "public"."mpesa_request_state" AS ENUM('SUBMITTING', 'ACCEPTED', 'SUBMIT_UNCERTAIN', 'REJECTED');--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "request_state" "mpesa_request_state" DEFAULT 'SUBMITTING' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "phone_number" varchar(32);--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "check_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "last_error_code" varchar(64);--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "review_reason" varchar(200);--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "client_request_id" uuid;--> statement-breakpoint
CREATE INDEX "payment_attempts_due_check_idx" ON "payment_attempts" USING btree ("next_check_at") WHERE "payment_attempts"."status" = 'PENDING' AND "payment_attempts"."next_check_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_client_request_id_unique" ON "payments" USING btree ("client_request_id");--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_phone_normalized_chk" CHECK ("payment_attempts"."phone_number" IS NULL OR "payment_attempts"."phone_number" ~ '^\+[1-9][0-9]{7,14}$');--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_check_count_chk" CHECK ("payment_attempts"."check_count" >= 0);