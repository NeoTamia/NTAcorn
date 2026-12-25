-- M3 "Git and previews" (foundation S5): the GitHub App of the instance, its installations, the
-- repository of a resource, deploy triggers, preview policies, the CI gate, the GitHub deployments
-- and the webhook deliveries (I31). Secret columns only accept `enc:v1:` ciphertexts (M3-C).
CREATE TABLE "deploy_triggers" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"pattern" text NOT NULL,
	"environment_id" uuid NOT NULL,
	"require_ci_pass" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deploy_triggers_resource_pattern_key" UNIQUE("resource_id","kind","pattern"),
	CONSTRAINT "deploy_triggers_kind_valid" CHECK ("kind" in ('branch', 'tag')),
	CONSTRAINT "deploy_triggers_pattern_length" CHECK (length("pattern") between 1 and 255)
);
--> statement-breakpoint
CREATE TABLE "external_deployments" (
	"deployment_id" uuid,
	"provider" text,
	"external_id" text NOT NULL,
	"environment_name" text NOT NULL,
	"last_state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "external_deployments_pkey" PRIMARY KEY("deployment_id","provider"),
	CONSTRAINT "external_deployments_provider_valid" CHECK ("provider" in ('github')),
	CONSTRAINT "external_deployments_state_valid" CHECK ("last_state" in ('queued', 'pending', 'in_progress', 'success', 'failure', 'error', 'inactive'))
);
--> statement-breakpoint
CREATE TABLE "git_apps" (
	"id" uuid PRIMARY KEY,
	"provider" text NOT NULL,
	"app_id" bigint NOT NULL,
	"slug" text NOT NULL,
	"html_url" text NOT NULL,
	"client_id" text NOT NULL,
	"owner_login" text,
	"private_key" text NOT NULL,
	"webhook_secret" text NOT NULL,
	"client_secret" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_apps_provider_valid" CHECK ("provider" in ('github')),
	CONSTRAINT "git_apps_secrets_encrypted" CHECK ("private_key" like 'enc:v1:%' and "webhook_secret" like 'enc:v1:%' and "client_secret" like 'enc:v1:%')
);
--> statement-breakpoint
CREATE TABLE "git_installations" (
	"id" uuid PRIMARY KEY,
	"git_app_id" uuid NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_login" text NOT NULL,
	"account_type" text NOT NULL,
	"suspended_at" timestamp with time zone,
	"repositories" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_installations_account_type_valid" CHECK ("account_type" in ('User', 'Organization'))
);
--> statement-breakpoint
CREATE TABLE "pending_triggers" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"trigger_id" uuid,
	"environment_id" uuid,
	"pr_number" integer,
	"commit_sha" text NOT NULL,
	"ref" text NOT NULL,
	"reason" text NOT NULL,
	"waiting_for" text DEFAULT 'ci' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pending_triggers_reason_valid" CHECK ("reason" in ('push', 'tag', 'pull_request')),
	CONSTRAINT "pending_triggers_waiting_for_valid" CHECK ("waiting_for" in ('ci', 'approval')),
	CONSTRAINT "pending_triggers_commit_format" CHECK ("commit_sha" ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
	CONSTRAINT "pending_triggers_target" CHECK (("environment_id" is null) <> ("pr_number" is null)),
	CONSTRAINT "pending_triggers_pr_reason" CHECK (("pr_number" is not null) = ("reason" = 'pull_request'))
);
--> statement-breakpoint
CREATE TABLE "preview_policies" (
	"project_id" uuid PRIMARY KEY,
	"enabled" boolean DEFAULT false NOT NULL,
	"template_environment_id" uuid,
	"ttl" text DEFAULT '168h' NOT NULL,
	"basic_auth" text,
	"require_ci_pass" boolean DEFAULT true NOT NULL,
	"max_concurrent" integer DEFAULT 10 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preview_policies_ttl_format" CHECK ("ttl" ~ '^[0-9]+(ms|s|m|h)$'),
	CONSTRAINT "preview_policies_max_concurrent_range" CHECK ("max_concurrent" between 1 and 100),
	CONSTRAINT "preview_policies_basic_auth_encrypted" CHECK ("basic_auth" is null or "basic_auth" like 'enc:v1:%')
);
--> statement-breakpoint
CREATE TABLE "repository_links" (
	"id" uuid PRIMARY KEY,
	"resource_id" uuid NOT NULL,
	"installation_id" bigint NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"repo_id" bigint NOT NULL,
	"default_branch" text NOT NULL,
	"path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"delivery_id" text PRIMARY KEY,
	"provider" text NOT NULL,
	"event" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_deliveries_provider_valid" CHECK ("provider" in ('github'))
);
--> statement-breakpoint
-- Reviewed by hand (spec M3 2): existing variables take the `default` profile; the scope key now
-- includes the profile, so a `preview` variable may share the key of a `default` one.
ALTER TABLE "variables" ADD COLUMN "profile" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "variables" DROP CONSTRAINT "variables_scope_key";--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_scope_key" UNIQUE NULLS NOT DISTINCT("environment_id","resource_id","profile","key");--> statement-breakpoint
CREATE UNIQUE INDEX "git_apps_provider_key" ON "git_apps" ("provider");--> statement-breakpoint
CREATE UNIQUE INDEX "git_installations_installation_key" ON "git_installations" ("installation_id");--> statement-breakpoint
CREATE INDEX "git_installations_app_idx" ON "git_installations" ("git_app_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_triggers_resource_ref_key" ON "pending_triggers" ("resource_id","ref");--> statement-breakpoint
CREATE INDEX "pending_triggers_commit_idx" ON "pending_triggers" ("commit_sha");--> statement-breakpoint
CREATE INDEX "pending_triggers_expiry_idx" ON "pending_triggers" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "repository_links_resource_key" ON "repository_links" ("resource_id");--> statement-breakpoint
CREATE INDEX "repository_links_repo_idx" ON "repository_links" ("repo_id");--> statement-breakpoint
CREATE INDEX "repository_links_installation_idx" ON "repository_links" ("installation_id");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_received_idx" ON "webhook_deliveries" ("received_at");--> statement-breakpoint
ALTER TABLE "deploy_triggers" ADD CONSTRAINT "deploy_triggers_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deploy_triggers" ADD CONSTRAINT "deploy_triggers_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "external_deployments" ADD CONSTRAINT "external_deployments_deployment_id_deployments_id_fkey" FOREIGN KEY ("deployment_id") REFERENCES "deployments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_installations" ADD CONSTRAINT "git_installations_git_app_id_git_apps_id_fkey" FOREIGN KEY ("git_app_id") REFERENCES "git_apps"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_trigger_id_deploy_triggers_id_fkey" FOREIGN KEY ("trigger_id") REFERENCES "deploy_triggers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pending_triggers" ADD CONSTRAINT "pending_triggers_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "preview_policies" ADD CONSTRAINT "preview_policies_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "preview_policies" ADD CONSTRAINT "preview_policies_template_environment_id_environments_id_fkey" FOREIGN KEY ("template_environment_id") REFERENCES "environments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "repository_links" ADD CONSTRAINT "repository_links_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repository_links" ADD CONSTRAINT "repository_links_installation_fkey" FOREIGN KEY ("installation_id") REFERENCES "git_installations"("installation_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "variables" ADD CONSTRAINT "variables_profile_valid" CHECK ("profile" in ('default', 'preview'));--> statement-breakpoint
-- The `git_tag` trigger of M3 joins the allowed deployment triggers.
ALTER TABLE "deployments" DROP CONSTRAINT "deployments_trigger_valid", ADD CONSTRAINT "deployments_trigger_valid" CHECK ("trigger" in ('manual', 'cli', 'api', 'redeploy', 'rollback', 'git_push', 'pull_request', 'git_tag'));