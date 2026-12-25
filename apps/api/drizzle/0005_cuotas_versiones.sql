ALTER TABLE "users" ADD COLUMN "quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "quota_unlimited" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "file_versions_node_created_idx" ON "file_versions" USING btree ("node_id","created_at" DESC NULLS LAST) WHERE "file_versions"."status" = 'complete';--> statement-breakpoint
CREATE INDEX "nodes_trashed_at_idx" ON "nodes" USING btree ("trashed_at") WHERE "nodes"."trashed_at" is not null;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_quota_check" CHECK (("users"."quota_bytes" is null or "users"."quota_bytes" >= 0) and not ("users"."quota_unlimited" and "users"."quota_bytes" is not null));