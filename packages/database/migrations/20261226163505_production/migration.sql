CREATE TABLE "backup_destinations" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"location" text NOT NULL,
	"settings" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backup_destinations_kind_valid" CHECK ("kind" in ('local', 's3')),
	CONSTRAINT "backup_destinations_settings_encrypted" CHECK ("settings" like 'enc:v1:%')
);
--> statement-breakpoint
CREATE TABLE "backup_policies" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"source" jsonb NOT NULL,
	"destination_id" uuid NOT NULL,
	"schedule" text NOT NULL,
	"retention" jsonb NOT NULL,
	"encrypt" boolean DEFAULT false NOT NULL,
	"pre_deploy" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "backup_policies_source_valid" CHECK ("source"->>'kind' in ('volume', 'postgres')),
	CONSTRAINT "backup_policies_schedule_length" CHECK (length("schedule") between 1 and 128)
);
--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" uuid PRIMARY KEY,
	"policy_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text NOT NULL,
	"key" text,
	"size_bytes" bigint,
	"duration_ms" integer,
	"encrypted" boolean DEFAULT false NOT NULL,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "backup_runs_status_valid" CHECK ("status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "backup_runs_trigger_valid" CHECK ("trigger" in ('schedule', 'manual', 'pre_deploy')),
	CONSTRAINT "backup_runs_size_positive" CHECK ("size_bytes" is null or "size_bytes" >= 0),
	CONSTRAINT "backup_runs_succeeded_has_key" CHECK ("status" <> 'succeeded' or "key" is not null)
);
--> statement-breakpoint
CREATE TABLE "deployment_secret_snapshots" (
	"deployment_id" uuid,
	"key" text,
	"ref" jsonb NOT NULL,
	"version" text NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deployment_secret_snapshots_pkey" PRIMARY KEY("deployment_id","key"),
	CONSTRAINT "deployment_secret_snapshots_value_encrypted" CHECK ("value" like 'enc:v1:%'),
	CONSTRAINT "deployment_secret_snapshots_version_length" CHECK (length("version") between 1 and 128)
);
--> statement-breakpoint
CREATE TABLE "edge_stats_hourly" (
	"server_id" uuid,
	"host" text,
	"hour" timestamp with time zone,
	"requests" bigint DEFAULT 0 NOT NULL,
	"status_2xx" bigint DEFAULT 0 NOT NULL,
	"status_3xx" bigint DEFAULT 0 NOT NULL,
	"status_4xx" bigint DEFAULT 0 NOT NULL,
	"status_5xx" bigint DEFAULT 0 NOT NULL,
	"bytes_out" bigint DEFAULT 0 NOT NULL,
	"p95_ms" double precision,
	CONSTRAINT "edge_stats_hourly_pkey" PRIMARY KEY("server_id","host","hour"),
	CONSTRAINT "edge_stats_hourly_hour_aligned" CHECK (extract(epoch from "hour")::bigint % 3600 = 0),
	CONSTRAINT "edge_stats_hourly_counts_positive" CHECK ("requests" >= 0 and "status_2xx" >= 0 and "status_3xx" >= 0 and "status_4xx" >= 0 and "status_5xx" >= 0 and "bytes_out" >= 0)
);
--> statement-breakpoint
CREATE TABLE "manual_certificates" (
	"id" uuid PRIMARY KEY,
	"domain_id" uuid NOT NULL,
	"hosts" text[] NOT NULL,
	"subject" text NOT NULL,
	"issuer" text NOT NULL,
	"not_before" timestamp with time zone NOT NULL,
	"not_after" timestamp with time zone NOT NULL,
	"fingerprint" text NOT NULL,
	"certificate_pem" text NOT NULL,
	"key_pem" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manual_certificates_key_encrypted" CHECK ("key_pem" like 'enc:v1:%'),
	CONSTRAINT "manual_certificates_fingerprint_format" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "manual_certificates_dates" CHECK ("not_before" < "not_after"),
	CONSTRAINT "manual_certificates_hosts_present" CHECK (cardinality("hosts") > 0)
);
--> statement-breakpoint
CREATE TABLE "notification_channels" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"settings" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_channels_kind_valid" CHECK ("kind" in ('apprise', 'pushover')),
	CONSTRAINT "notification_channels_settings_encrypted" CHECK ("settings" like 'enc:v1:%')
);
--> statement-breakpoint
CREATE TABLE "notification_rules" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"project_id" uuid,
	"channel_id" uuid NOT NULL,
	"events" text[] NOT NULL,
	"filter" jsonb DEFAULT '{}' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_rules_events_valid" CHECK (cardinality("events") > 0 and "events" <@ array['deployment.started', 'deployment.succeeded', 'deployment.failed', 'preview.ready', 'backup.failed', 'agent.disconnected', 'certificate.expiring']::text[])
);
--> statement-breakpoint
CREATE TABLE "secret_provider_bindings" (
	"id" uuid PRIMARY KEY,
	"provider_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid,
	"scope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_provider_bindings_scope_key" UNIQUE NULLS NOT DISTINCT("provider_id","project_id","environment_id")
);
--> statement-breakpoint
CREATE TABLE "secret_providers" (
	"id" uuid PRIMARY KEY,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"endpoint" text,
	"settings" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secret_providers_kind_valid" CHECK ("kind" in ('builtin', 'infisical', 'doppler', 'vault')),
	CONSTRAINT "secret_providers_name_length" CHECK (length("name") between 1 and 100),
	CONSTRAINT "secret_providers_settings_encrypted" CHECK ("settings" like 'enc:v1:%')
);
--> statement-breakpoint
CREATE TABLE "seed_policies" (
	"project_id" uuid PRIMARY KEY,
	"resource_slug" text NOT NULL,
	"source" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seed_policies_resource_slug_format" CHECK ("resource_slug" ~ '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$'),
	CONSTRAINT "seed_policies_source_valid" CHECK ("source"->>'kind' in ('s3', 'prod-snapshot'))
);
--> statement-breakpoint
ALTER TABLE "variables" ADD COLUMN "secret_ref" jsonb;--> statement-breakpoint
ALTER TABLE "variables" ADD COLUMN "mount_path" text;--> statement-breakpoint
CREATE UNIQUE INDEX "backup_destinations_org_name_key" ON "backup_destinations" ("org_id","name");--> statement-breakpoint
CREATE INDEX "backup_policies_resource_idx" ON "backup_policies" ("resource_id");--> statement-breakpoint
CREATE INDEX "backup_policies_due_idx" ON "backup_policies" ("next_run_at") WHERE "enabled";--> statement-breakpoint
CREATE INDEX "backup_runs_policy_idx" ON "backup_runs" ("policy_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "backup_runs_one_in_flight_per_policy" ON "backup_runs" ("policy_id") WHERE "status" in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "edge_stats_hourly_host_idx" ON "edge_stats_hourly" ("host","hour");--> statement-breakpoint
CREATE UNIQUE INDEX "manual_certificates_domain_key" ON "manual_certificates" ("domain_id");--> statement-breakpoint
CREATE INDEX "manual_certificates_expiry_idx" ON "manual_certificates" ("not_after");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_channels_org_name_key" ON "notification_channels" ("org_id","name");--> statement-breakpoint
CREATE INDEX "notification_rules_org_idx" ON "notification_rules" ("org_id");--> statement-breakpoint
CREATE INDEX "notification_rules_project_idx" ON "notification_rules" ("project_id");--> statement-breakpoint
CREATE INDEX "secret_provider_bindings_project_idx" ON "secret_provider_bindings" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "secret_providers_org_name_key" ON "secret_providers" ("org_id","name");--> statement-breakpoint
ALTER TABLE "backup_destinations" ADD CONSTRAINT "backup_destinations_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD CONSTRAINT "backup_policies_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_policies" ADD CONSTRAINT "backup_policies_destination_id_backup_destinations_id_fkey" FOREIGN KEY ("destination_id") REFERENCES "backup_destinations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_policy_id_backup_policies_id_fkey" FOREIGN KEY ("policy_id") REFERENCES "backup_policies"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deployment_secret_snapshots" ADD CONSTRAINT "deployment_secret_snapshots_deployment_id_deployments_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "edge_stats_hourly" ADD CONSTRAINT "edge_stats_hourly_server_id_servers_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "manual_certificates" ADD CONSTRAINT "manual_certificates_domain_id_domain_attachments_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "domain_attachments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_channels" ADD CONSTRAINT "notification_channels_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_channel_id_notification_channels_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "notification_channels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secret_provider_bindings" ADD CONSTRAINT "secret_provider_bindings_provider_id_secret_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "secret_providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secret_provider_bindings" ADD CONSTRAINT "secret_provider_bindings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secret_provider_bindings" ADD CONSTRAINT "secret_provider_bindings_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secret_providers" ADD CONSTRAINT "secret_providers_org_id_organizations_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "seed_policies" ADD CONSTRAINT "seed_policies_project_id_preview_policies_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "preview_policies"("project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_secret_ref_secret" CHECK ("secret_ref" is null or ("is_secret" and "value" = '' and jsonb_typeof("secret_ref") = 'object'));--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_mount_path_secret" CHECK ("mount_path" is null or ("is_secret" and "mount_path" ~ '^/'));--> statement-breakpoint
CREATE FUNCTION "deployment_secret_snapshots_frozen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'The secret snapshot of deployment % is immutable', OLD."deployment_id"
    USING ERRCODE = 'check_violation', CONSTRAINT = 'deployment_secret_snapshots_immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "deployment_secret_snapshots_frozen" BEFORE UPDATE ON "deployment_secret_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "deployment_secret_snapshots_frozen"();
