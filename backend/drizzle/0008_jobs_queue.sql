CREATE TYPE "public"."job_status" AS ENUM('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED_RETRYABLE', 'DEAD', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue" varchar(64) NOT NULL,
	"kind" varchar(64) NOT NULL,
	"payload_version" smallint DEFAULT 1 NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "job_status" DEFAULT 'QUEUED' NOT NULL,
	"priority" smallint DEFAULT 100 NOT NULL,
	"run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 8 NOT NULL,
	"release_count" integer DEFAULT 0 NOT NULL,
	"lease_token" uuid,
	"lease_owner" varchar(80),
	"lease_expires_at" timestamp with time zone,
	"last_lease_owner" varchar(80),
	"dedupe_key" varchar(200),
	"last_error_code" varchar(64),
	"last_error_message" varchar(300),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "jobs_queue_format" CHECK ("jobs"."queue" ~ '^[a-z0-9_.]{1,64}$'),
	CONSTRAINT "jobs_kind_format" CHECK ("jobs"."kind" ~ '^[a-z0-9_.]{1,64}$'),
	CONSTRAINT "jobs_payload_version_positive" CHECK ("jobs"."payload_version" >= 1),
	CONSTRAINT "jobs_payload_object_size" CHECK (jsonb_typeof("jobs"."payload") = 'object' AND octet_length("jobs"."payload"::text) <= 8192),
	CONSTRAINT "jobs_priority_range" CHECK ("jobs"."priority" BETWEEN 0 AND 1000),
	CONSTRAINT "jobs_max_attempts_range" CHECK ("jobs"."max_attempts" BETWEEN 1 AND 25),
	CONSTRAINT "jobs_release_count_nonnegative" CHECK ("jobs"."release_count" >= 0),
	CONSTRAINT "jobs_error_code_format" CHECK ("jobs"."last_error_code" IS NULL OR "jobs"."last_error_code" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
	CONSTRAINT "jobs_attempts_bounds" CHECK ("jobs"."attempts" >= 0 AND "jobs"."attempts" <= "jobs"."max_attempts"),
	CONSTRAINT "jobs_running_has_lease" CHECK ("jobs"."status" <> 'RUNNING' OR ("jobs"."lease_token" IS NOT NULL AND "jobs"."lease_owner" IS NOT NULL AND "jobs"."lease_expires_at" IS NOT NULL)),
	CONSTRAINT "jobs_idle_has_no_lease" CHECK ("jobs"."status" = 'RUNNING' OR ("jobs"."lease_token" IS NULL AND "jobs"."lease_owner" IS NULL AND "jobs"."lease_expires_at" IS NULL)),
	CONSTRAINT "jobs_terminal_has_completed_at" CHECK (("jobs"."status" IN ('SUCCEEDED','DEAD','CANCELLED')) = ("jobs"."completed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_dedupe_unique" ON "jobs" USING btree ("dedupe_key") WHERE "jobs"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "jobs_due_idx" ON "jobs" USING btree ("queue","priority","run_at") WHERE "jobs"."status" IN ('QUEUED','FAILED_RETRYABLE');--> statement-breakpoint
CREATE INDEX "jobs_lease_idx" ON "jobs" USING btree ("lease_expires_at") WHERE "jobs"."status" = 'RUNNING';--> statement-breakpoint
CREATE INDEX "jobs_purge_idx" ON "jobs" USING btree ("completed_at") WHERE "jobs"."status" IN ('SUCCEEDED','DEAD','CANCELLED');