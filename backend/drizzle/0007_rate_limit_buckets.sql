CREATE TABLE "rate_limit_buckets" (
	"key" varchar(128) PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"reset_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limit_buckets_count_positive" CHECK ("rate_limit_buckets"."count" >= 1),
	CONSTRAINT "rate_limit_buckets_key_format" CHECK ("rate_limit_buckets"."key" ~ '^(ip|id):[a-z0-9_:]{1,56}:[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "rate_limit_buckets_reset_at_idx" ON "rate_limit_buckets" USING btree ("reset_at");