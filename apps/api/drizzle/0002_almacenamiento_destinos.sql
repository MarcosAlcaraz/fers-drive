CREATE SEQUENCE "public"."node_change_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "blob_deletions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"storage_target_id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "file_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"node_id" uuid NOT NULL,
	"blob_id" uuid NOT NULL,
	"wrapped_cvk" "bytea" NOT NULL,
	"enc_vmeta" "bytea" NOT NULL,
	"format_version" smallint DEFAULT 1 NOT NULL,
	"content_alg" smallint DEFAULT 1 NOT NULL,
	"chunk_log2" smallint DEFAULT 20 NOT NULL,
	"cipher_size" bigint NOT NULL,
	"storage_target_id" uuid NOT NULL,
	"storage_path" text NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "file_versions_status_check" CHECK ("file_versions"."status" in ('uploading', 'complete')),
	CONSTRAINT "file_versions_cipher_size_check" CHECK ("file_versions"."cipher_size" >= 0)
);
--> statement-breakpoint
CREATE TABLE "node_tombstones" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"change_seq" bigint DEFAULT nextval('node_change_seq') NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stars" (
	"user_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stars_user_id_node_id_pk" PRIMARY KEY("user_id","node_id")
);
--> statement-breakpoint
CREATE TABLE "storage_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"root_path" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"min_free_bytes" bigint,
	"capacity_bytes" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_targets_status_check" CHECK ("storage_targets"."status" in ('active', 'read_only', 'retired')),
	CONSTRAINT "storage_targets_min_free_check" CHECK ("storage_targets"."min_free_bytes" is null or "storage_targets"."min_free_bytes" >= 0),
	CONSTRAINT "storage_targets_capacity_check" CHECK ("storage_targets"."capacity_bytes" is null or "storage_targets"."capacity_bytes" > 0)
);
--> statement-breakpoint
DROP INDEX "nodes_owner_id_idx";--> statement-breakpoint
ALTER TABLE "nodes" ALTER COLUMN "change_seq" SET DEFAULT nextval('node_change_seq');--> statement-breakpoint
UPDATE "nodes" SET "change_seq" = nextval('node_change_seq') WHERE "change_seq" = 0;--> statement-breakpoint
ALTER TABLE "blob_deletions" ADD CONSTRAINT "blob_deletions_storage_target_id_storage_targets_id_fk" FOREIGN KEY ("storage_target_id") REFERENCES "public"."storage_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_storage_target_id_storage_targets_id_fk" FOREIGN KEY ("storage_target_id") REFERENCES "public"."storage_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "node_tombstones" ADD CONSTRAINT "node_tombstones_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stars" ADD CONSTRAINT "stars_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stars" ADD CONSTRAINT "stars_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blob_deletions_target_idx" ON "blob_deletions" USING btree ("storage_target_id");--> statement-breakpoint
CREATE INDEX "file_versions_node_id_idx" ON "file_versions" USING btree ("node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "file_versions_storage_key" ON "file_versions" USING btree ("storage_target_id","storage_path");--> statement-breakpoint
CREATE INDEX "node_tombstones_owner_seq_idx" ON "node_tombstones" USING btree ("owner_id","change_seq");--> statement-breakpoint
CREATE INDEX "stars_node_id_idx" ON "stars" USING btree ("node_id");--> statement-breakpoint
CREATE UNIQUE INDEX "storage_targets_root_path_key" ON "storage_targets" USING btree ("root_path");--> statement-breakpoint
CREATE INDEX "nodes_owner_seq_idx" ON "nodes" USING btree ("owner_id","change_seq");--> statement-breakpoint
CREATE INDEX "nodes_trashed_idx" ON "nodes" USING btree ("owner_id") WHERE "nodes"."trashed_at" is not null;--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_root_shape_check" CHECK (("nodes"."wrap_kind" = 'master') = ("nodes"."parent_id" is null));--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_not_own_parent_check" CHECK ("nodes"."parent_id" is null or "nodes"."parent_id" <> "nodes"."id");--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_root_is_folder_check" CHECK ("nodes"."parent_id" is not null or "nodes"."type" = 'folder');--> statement-breakpoint
ALTER TABLE "nodes" ADD CONSTRAINT "nodes_cipher_bytes_check" CHECK ("nodes"."cipher_bytes" >= 0);