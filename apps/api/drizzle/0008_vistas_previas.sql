CREATE TABLE "derivatives" (
	"id" uuid PRIMARY KEY NOT NULL,
	"version_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"cipher_size" bigint NOT NULL,
	"storage_target_id" uuid NOT NULL,
	"storage_path" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "derivatives_kind_check" CHECK ("derivatives"."kind" in ('thumb', 'preview')),
	CONSTRAINT "derivatives_cipher_size_check" CHECK ("derivatives"."cipher_size" > 0)
);
--> statement-breakpoint
ALTER TABLE "derivatives" ADD CONSTRAINT "derivatives_version_id_file_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."file_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derivatives" ADD CONSTRAINT "derivatives_storage_target_id_storage_targets_id_fk" FOREIGN KEY ("storage_target_id") REFERENCES "public"."storage_targets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derivatives" ADD CONSTRAINT "derivatives_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "derivatives_version_kind_key" ON "derivatives" USING btree ("version_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "derivatives_storage_key" ON "derivatives" USING btree ("storage_target_id","storage_path");--> statement-breakpoint
CREATE INDEX "derivatives_storage_target_idx" ON "derivatives" USING btree ("storage_target_id");--> statement-breakpoint
-- Al borrar un derivado (directamente o en cascada desde su versión o su nodo), su objeto se
-- encola para el borrado físico diferido (change 13): ningún camino de borrado lo olvida.
CREATE FUNCTION "fd_derivative_deleted"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "blob_deletions" ("storage_target_id", "object_id") VALUES (OLD."storage_target_id", OLD."id");
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "derivatives_enqueue_deletion" AFTER DELETE ON "derivatives" FOR EACH ROW EXECUTE FUNCTION "fd_derivative_deleted"();
