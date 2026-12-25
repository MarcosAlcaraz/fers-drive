CREATE TABLE "storage_orphans" (
	"storage_target_id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "storage_orphans_storage_target_id_object_id_pk" PRIMARY KEY("storage_target_id","object_id")
);
--> statement-breakpoint
ALTER TABLE "blob_deletions" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "blob_deletions" ADD COLUMN "defer_ms" integer;--> statement-breakpoint
ALTER TABLE "storage_orphans" ADD CONSTRAINT "storage_orphans_storage_target_id_storage_targets_id_fk" FOREIGN KEY ("storage_target_id") REFERENCES "public"."storage_targets"("id") ON DELETE cascade ON UPDATE no action;