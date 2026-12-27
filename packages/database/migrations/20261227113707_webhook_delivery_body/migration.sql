ALTER TABLE "webhook_deliveries" ADD COLUMN "body_sha256" text;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_body_key" ON "webhook_deliveries" ("body_sha256");