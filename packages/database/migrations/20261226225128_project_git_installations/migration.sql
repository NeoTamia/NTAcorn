CREATE TABLE "project_git_installations" (
	"project_id" uuid,
	"installation_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_git_installations_pkey" PRIMARY KEY("project_id","installation_id")
);
--> statement-breakpoint
CREATE INDEX "project_git_installations_installation_idx" ON "project_git_installations" ("installation_id");--> statement-breakpoint
ALTER TABLE "project_git_installations" ADD CONSTRAINT "project_git_installations_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_git_installations" ADD CONSTRAINT "project_git_installations_installation_fkey" FOREIGN KEY ("installation_id") REFERENCES "git_installations"("installation_id") ON DELETE CASCADE;