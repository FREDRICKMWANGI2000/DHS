CREATE TYPE "public"."receipt_sms_status" AS ENUM('PENDING', 'SENT', 'FAILED', 'NO_PHONE');--> statement-breakpoint
CREATE TABLE "receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_id" uuid NOT NULL,
	"receipt_number" varchar(32) NOT NULL,
	"access_token_hash" varchar(64) NOT NULL,
	"description" varchar(200) NOT NULL,
	"amount" numeric(10, 2) NOT NULL,
	"currency" varchar(3) DEFAULT 'KES' NOT NULL,
	"mpesa_receipt_number" varchar(64),
	"paid_at" timestamp with time zone NOT NULL,
	"recipient_phone" varchar(32),
	"sms_status" "receipt_sms_status" DEFAULT 'PENDING' NOT NULL,
	"sms_attempts" integer DEFAULT 0 NOT NULL,
	"sms_provider" varchar(64),
	"sms_provider_message_id" varchar(128),
	"sms_error_code" varchar(64),
	"sms_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipts_amount_positive_chk" CHECK ("receipts"."amount" > 0),
	CONSTRAINT "receipts_currency_len_chk" CHECK (char_length("receipts"."currency") = 3),
	CONSTRAINT "receipts_access_token_hash_sha256_chk" CHECK ("receipts"."access_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "receipts_receipt_number_format_chk" CHECK ("receipts"."receipt_number" ~ '^DSH-[0-9]{6}-[0-9A-Z]{6}$'),
	CONSTRAINT "receipts_recipient_phone_normalized_chk" CHECK ("receipts"."recipient_phone" IS NULL OR "receipts"."recipient_phone" ~ '^\+[1-9][0-9]{7,14}$'),
	CONSTRAINT "receipts_sms_attempts_nonneg_chk" CHECK ("receipts"."sms_attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_payment_id_unique" ON "receipts" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_receipt_number_unique" ON "receipts" USING btree ("receipt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "receipts_access_token_hash_unique" ON "receipts" USING btree ("access_token_hash");--> statement-breakpoint
CREATE INDEX "receipts_sms_status_idx" ON "receipts" USING btree ("sms_status","created_at");