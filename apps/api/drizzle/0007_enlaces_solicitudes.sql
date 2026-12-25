CREATE TABLE "file_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"pk_req" "bytea" NOT NULL,
	"owner_key" "bytea" NOT NULL,
	"enc_title" "bytea" NOT NULL,
	"auth_hash" "bytea" NOT NULL,
	"ask_name" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"max_files" integer NOT NULL,
	"max_bytes" bigint NOT NULL,
	"used_files" integer DEFAULT 0 NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_requests_limits_check" CHECK ("file_requests"."max_files" > 0 and "file_requests"."max_bytes" > 0 and "file_requests"."used_files" >= 0 and "file_requests"."used_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"key_epoch" integer NOT NULL,
	"wrapped_nk" "bytea" NOT NULL,
	"owner_copy" "bytea" NOT NULL,
	"auth_hash" "bytea" NOT NULL,
	"pw_salt" "bytea",
	"pw_mem_kib" integer,
	"pw_iters" integer,
	"expires_at" timestamp with time zone,
	"max_downloads" integer,
	"download_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "links_password_check" CHECK (("links"."pw_salt" is null) = ("links"."pw_mem_kib" is null) and ("links"."pw_salt" is null) = ("links"."pw_iters" is null)),
	CONSTRAINT "links_downloads_check" CHECK ("links"."download_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "uploads" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "anon_token_hash" "bytea";--> statement-breakpoint
ALTER TABLE "file_requests" ADD CONSTRAINT "file_requests_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_requests" ADD CONSTRAINT "file_requests_folder_id_nodes_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "links" ADD CONSTRAINT "links_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_requests_folder_id_idx" ON "file_requests" USING btree ("folder_id");--> statement-breakpoint
CREATE INDEX "file_requests_owner_id_idx" ON "file_requests" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "links_node_id_idx" ON "links" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX "links_owner_id_idx" ON "links" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_request_id_file_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."file_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "uploads_request_id_idx" ON "uploads" USING btree ("request_id");--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_actor_check" CHECK (("uploads"."user_id" is null) = ("uploads"."request_id" is not null) and ("uploads"."request_id" is null) = ("uploads"."anon_token_hash" is null));