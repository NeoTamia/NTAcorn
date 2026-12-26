import { DEFAULT_ORGANIZATION_ID } from "@neotamia/ntacorn-contracts";
import { sql } from "drizzle-orm";
import { createDatabase } from "./client";
import { runMigrations } from "./migrations";

export async function createTestDatabase() {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl || !new URL(databaseUrl).pathname.toLowerCase().includes("test")) {
    throw new Error("A safe TEST_DATABASE_URL containing 'test' in its database name is required");
  }
  const database = createDatabase(databaseUrl);
  await runMigrations(databaseUrl);
  await resetTestDatabase(database.db);
  return database;
}

/**
 * Empties every table, children included, and keeps only the local server and the default
 * organization, as the migrations inserted them.
 */
export async function resetTestDatabase(db: ReturnType<typeof createDatabase>["db"]): Promise<void> {
  await db.execute(
    sql`truncate table certificate_expiry_alerts, edge_stats_hourly, manual_certificates, preview_seeds, seed_policies, backup_runs, backup_policies, backup_destinations, notification_rules, notification_channels, deployment_secret_snapshots, secret_provider_bindings, secret_providers, webhook_deliveries, external_deployments, pending_triggers, deploy_triggers, preview_policies, project_git_installations, repository_links, git_installations, git_apps, deployment_events, deployments, domain_attachments, variables, resources, environments, projects, instance_settings, server_join_tokens, audit_events, api_tokens, invitations, project_roles, memberships, auth_passkey, auth_two_factor, auth_verification, auth_account, auth_session, auth_user restart identity cascade`
  );
  await db.execute(sql`delete from servers where kind <> 'local'`);
  await db.execute(sql`update servers set status = 'online', name = 'Local', base_domain = null where kind = 'local'`);
  await db.execute(sql`delete from organizations where id <> ${DEFAULT_ORGANIZATION_ID}`);
  await db.execute(
    sql`update organizations set slug = 'default', name = 'Default' where id = ${DEFAULT_ORGANIZATION_ID}`
  );
}
