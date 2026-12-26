CREATE TABLE "preview_seeds" (
	"environment_id" uuid PRIMARY KEY,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "preview_seeds_status_valid" CHECK ("status" in ('seeding', 'seeded', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "preview_seeds" ADD CONSTRAINT "preview_seeds_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;