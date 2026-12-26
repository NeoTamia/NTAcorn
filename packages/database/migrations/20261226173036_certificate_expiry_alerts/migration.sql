CREATE TABLE "certificate_expiry_alerts" (
	"domain_id" uuid,
	"not_after" timestamp with time zone,
	"threshold_days" integer,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "certificate_expiry_alerts_pkey" PRIMARY KEY("domain_id","not_after","threshold_days"),
	CONSTRAINT "certificate_expiry_alerts_threshold_positive" CHECK ("threshold_days" > 0)
);
--> statement-breakpoint
ALTER TABLE "certificate_expiry_alerts" ADD CONSTRAINT "certificate_expiry_alerts_domain_id_domain_attachments_id_fkey" FOREIGN KEY ("domain_id") REFERENCES "domain_attachments"("id") ON DELETE CASCADE;