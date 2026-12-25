CREATE TABLE "blob_hashes" (
	"object_id" uuid PRIMARY KEY NOT NULL,
	"sha256" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "blob_replicas" (
	"object_id" uuid NOT NULL,
	"storage_target_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"size" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blob_replicas_object_id_storage_target_id_pk" PRIMARY KEY("object_id","storage_target_id"),
	CONSTRAINT "blob_replicas_kind_check" CHECK ("blob_replicas"."kind" in ('version', 'derivative')),
	CONSTRAINT "blob_replicas_size_check" CHECK ("blob_replicas"."size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "storage_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"params" jsonb NOT NULL,
	"cursor" uuid,
	"inflight" jsonb,
	"stats" jsonb NOT NULL,
	"error_code" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "storage_jobs_kind_check" CHECK ("storage_jobs"."kind" in ('apply', 'rebalance', 'verify')),
	CONSTRAINT "storage_jobs_status_check" CHECK ("storage_jobs"."status" in ('running', 'waiting', 'cancelled', 'done', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "storage_targets" ADD COLUMN "pool_member" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "storage_targets" ADD COLUMN "last_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "storage_targets" ADD COLUMN "last_verify" jsonb;--> statement-breakpoint
ALTER TABLE "blob_replicas" ADD CONSTRAINT "blob_replicas_storage_target_id_storage_targets_id_fk" FOREIGN KEY ("storage_target_id") REFERENCES "public"."storage_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "storage_jobs" ADD CONSTRAINT "storage_jobs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blob_replicas_target_idx" ON "blob_replicas" USING btree ("storage_target_id");--> statement-breakpoint
CREATE INDEX "storage_jobs_created_idx" ON "storage_jobs" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "storage_jobs_one_active_key" ON "storage_jobs" USING btree ((true)) WHERE "storage_jobs"."status" in ('running', 'waiting');--> statement-breakpoint
CREATE OR REPLACE FUNCTION "fd_derivative_deleted"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "blob_deletions" ("storage_target_id", "object_id") VALUES (OLD."storage_target_id", OLD."id");
  INSERT INTO "blob_deletions" ("storage_target_id", "object_id")
    SELECT "storage_target_id", "object_id" FROM "blob_replicas" WHERE "object_id" = OLD."id";
  DELETE FROM "blob_replicas" WHERE "object_id" = OLD."id";
  DELETE FROM "blob_hashes" WHERE "object_id" = OLD."id";
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE FUNCTION "fd_version_deleted"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "blob_deletions" ("storage_target_id", "object_id")
    SELECT "storage_target_id", "object_id" FROM "blob_replicas" WHERE "object_id" = OLD."id";
  DELETE FROM "blob_replicas" WHERE "object_id" = OLD."id";
  DELETE FROM "blob_hashes" WHERE "object_id" = OLD."id";
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "file_versions_drop_replicas" AFTER DELETE ON "file_versions" FOR EACH ROW EXECUTE FUNCTION "fd_version_deleted"();
