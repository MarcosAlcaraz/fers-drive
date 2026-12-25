CREATE TABLE "usage_metrics" (
	"subject" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"bytes_up" bigint DEFAULT 0 NOT NULL,
	"bytes_down" bigint DEFAULT 0 NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	"limited" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_metrics_subject_hour_pk" PRIMARY KEY("subject","hour")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_active_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "usage_metrics_hour_idx" ON "usage_metrics" USING btree ("hour");