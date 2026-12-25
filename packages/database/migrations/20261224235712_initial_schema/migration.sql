CREATE TABLE "deployment_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "deployment_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"deployment_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"data" jsonb
);
--> statement-breakpoint
CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text NOT NULL,
	"triggered_by" text NOT NULL,
	"source_ref" jsonb NOT NULL,
	"artifact" jsonb,
	"effective_config" jsonb,
	"spec" jsonb,
	"spec_hash" text,
	"rollback_of" uuid,
	"error" jsonb,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"activated_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "deployments_resource_revision_key" UNIQUE("resource_id","revision"),
	CONSTRAINT "deployments_status_valid" CHECK ("status" in ('queued', 'preparing', 'building', 'starting', 'verifying', 'active', 'failed', 'cancelled', 'superseded', 'stopped')),
	CONSTRAINT "deployments_trigger_valid" CHECK ("trigger" in ('manual', 'cli', 'api', 'redeploy', 'rollback', 'git_push', 'pull_request')),
	CONSTRAINT "deployments_snapshot_before_start" CHECK ("status" in ('queued', 'preparing', 'building', 'failed', 'cancelled') or ("spec" is not null and "spec_hash" is not null))
);
--> statement-breakpoint
CREATE TABLE "domain_attachments" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"host" text NOT NULL,
	"origin" text NOT NULL,
	"tls_strategy" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"redirect_to" text,
	"redirect_permanent" boolean DEFAULT true NOT NULL,
	"manual_certificate_ref" text,
	"cert_status" text DEFAULT 'pending' NOT NULL,
	"cert_issuer" text,
	"cert_not_before" timestamp with time zone,
	"cert_not_after" timestamp with time zone,
	"cert_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "domain_attachments_host_lowercase" CHECK ("host" = lower("host")),
	CONSTRAINT "domain_attachments_origin_valid" CHECK ("origin" in ('platform', 'custom')),
	CONSTRAINT "domain_attachments_tls_valid" CHECK ("tls_strategy" is null or "tls_strategy" in ('auto_http01', 'auto_dns01', 'wildcard_dns01', 'manual', 'off', 'platform_only')),
	CONSTRAINT "domain_attachments_no_self_redirect" CHECK ("redirect_to" is null or "redirect_to" <> "host"),
	CONSTRAINT "domain_attachments_cert_status_valid" CHECK ("cert_status" in ('pending', 'valid', 'expired', 'error'))
);
--> statement-breakpoint
CREATE TABLE "environments" (
	"id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"defaults" jsonb DEFAULT '{}' NOT NULL,
	"preview" jsonb,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "environments_project_slug_key" UNIQUE("project_id","slug"),
	CONSTRAINT "environments_slug_format" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	CONSTRAINT "environments_kind_valid" CHECK ("kind" in ('permanent', 'preview')),
	CONSTRAINT "environments_status_valid" CHECK ("status" in ('active', 'deleting')),
	CONSTRAINT "environments_preview_consistent" CHECK (("kind" = 'preview') = ("preview" is not null))
);
--> statement-breakpoint
CREATE TABLE "instance_settings" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"instance_id" uuid NOT NULL,
	"base_domain" text NOT NULL,
	"preview_domain" text,
	"defaults" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "instance_settings_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"defaults" jsonb DEFAULT '{}' NOT NULL,
	"source" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_slug_format" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	CONSTRAINT "projects_status_valid" CHECK ("status" in ('active', 'deleting'))
);
--> statement-breakpoint
CREATE TABLE "resources" (
	"id" uuid PRIMARY KEY,
	"environment_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'idle' NOT NULL,
	"spec" jsonb NOT NULL,
	"spec_version" integer DEFAULT 1 NOT NULL,
	"last_revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resources_environment_slug_key" UNIQUE("environment_id","slug"),
	CONSTRAINT "resources_slug_format" CHECK ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	CONSTRAINT "resources_type_valid" CHECK ("type" in ('application', 'database', 'cache', 'worker', 'cron', 'container')),
	CONSTRAINT "resources_spec_type_matches" CHECK ("spec" ->> 'type' = "type"),
	CONSTRAINT "resources_status_valid" CHECK ("status" in ('idle', 'deploying', 'running', 'failed', 'stopped', 'deleting'))
);
--> statement-breakpoint
CREATE TABLE "variables" (
	"id" uuid PRIMARY KEY,
	"environment_id" uuid NOT NULL,
	"resource_id" uuid,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"is_secret" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "variables_scope_key" UNIQUE NULLS NOT DISTINCT("environment_id","resource_id","key"),
	CONSTRAINT "variables_key_format" CHECK ("key" ~ '^[A-Za-z_][A-Za-z0-9_]*$'),
	CONSTRAINT "variables_key_not_reserved" CHECK ("key" !~ '^ACORN_')
);
--> statement-breakpoint
CREATE INDEX "deployment_events_deployment_idx" ON "deployment_events" ("deployment_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_one_active_per_resource" ON "deployments" ("resource_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_one_in_flight_per_resource" ON "deployments" ("resource_id") WHERE "status" in ('preparing', 'building', 'starting', 'verifying');--> statement-breakpoint
CREATE INDEX "deployments_queue_idx" ON "deployments" ("queued_at","id") WHERE "status" = 'queued';--> statement-breakpoint
CREATE INDEX "deployments_resource_history_idx" ON "deployments" ("resource_id","revision" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "domain_attachments_host_key" ON "domain_attachments" ("host");--> statement-breakpoint
CREATE UNIQUE INDEX "domain_attachments_one_primary" ON "domain_attachments" ("resource_id") WHERE "is_primary";--> statement-breakpoint
CREATE UNIQUE INDEX "projects_slug_key" ON "projects" ("slug");--> statement-breakpoint
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_deployment_id_deployments_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_rollback_of_fkey" FOREIGN KEY ("rollback_of") REFERENCES "deployments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "domain_attachments" ADD CONSTRAINT "domain_attachments_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "environments" ADD CONSTRAINT "environments_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
-- I6, written by hand: drizzle-kit does not generate triggers. Once written, the frozen snapshot of
-- a deployment (spec, spec_hash, effective_config, artifact) never changes. The repository has no
-- method that rewrites these columns; this trigger also rejects a direct UPDATE.
CREATE FUNCTION "deployments_freeze_snapshot"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD."spec" IS NOT NULL AND NEW."spec" IS DISTINCT FROM OLD."spec")
    OR (OLD."spec_hash" IS NOT NULL AND NEW."spec_hash" IS DISTINCT FROM OLD."spec_hash")
    OR (OLD."effective_config" IS NOT NULL AND NEW."effective_config" IS DISTINCT FROM OLD."effective_config")
    OR (OLD."artifact" IS NOT NULL AND NEW."artifact" IS DISTINCT FROM OLD."artifact") THEN
    RAISE EXCEPTION 'The snapshot of deployment % is immutable', OLD."id"
      USING ERRCODE = 'check_violation', CONSTRAINT = 'deployments_snapshot_immutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "deployments_freeze_snapshot" BEFORE UPDATE ON "deployments"
  FOR EACH ROW EXECUTE FUNCTION "deployments_freeze_snapshot"();
