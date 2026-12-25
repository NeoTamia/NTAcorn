CREATE TABLE "server_join_tokens" (
	"id" uuid PRIMARY KEY,
	"server_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_join_tokens_hash_format" CHECK ("token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "servers" (
	"id" uuid PRIMARY KEY,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"endpoint" text,
	"base_domain" text,
	"certificate_fingerprint" text,
	"certificate_expires_at" timestamp with time zone,
	"agent_version" text,
	"docker_version" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "servers_slug_format" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	CONSTRAINT "servers_kind_valid" CHECK ("kind" in ('local', 'remote')),
	CONSTRAINT "servers_status_valid" CHECK ("status" in ('pending', 'online', 'offline', 'removing')),
	CONSTRAINT "servers_endpoint_valid" CHECK ("endpoint" is null or ("kind" = 'remote' and "endpoint" ~ '^https://')),
	CONSTRAINT "servers_fingerprint_format" CHECK ("certificate_fingerprint" is null or "certificate_fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
-- Written by hand (spec M2-E): the local server, with the fixed id LOCAL_SERVER_ID of the contracts,
-- served by the in-process LocalAgent. It must exist before environments reference it.
INSERT INTO "servers" ("id", "slug", "name", "kind", "status")
  VALUES ('01a2ae56-71d6-7262-ac36-64251b819ed8', 'local', 'Local', 'local', 'online');
--> statement-breakpoint
-- The constant default fills every existing environment with the local server as the column is
-- added, so NOT NULL holds at once; new environments keep landing on the local server by default.
ALTER TABLE "environments" ADD COLUMN "server_id" uuid DEFAULT '01a2ae56-71d6-7262-ac36-64251b819ed8' NOT NULL;--> statement-breakpoint
CREATE INDEX "environments_server_idx" ON "environments" ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "server_join_tokens_hash_key" ON "server_join_tokens" ("token_hash");--> statement-breakpoint
CREATE INDEX "server_join_tokens_server_idx" ON "server_join_tokens" ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "servers_slug_key" ON "servers" ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "servers_one_local" ON "servers" ("kind") WHERE "kind" = 'local';--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_server_id_servers_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "server_join_tokens" ADD CONSTRAINT "server_join_tokens_server_id_servers_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE CASCADE;