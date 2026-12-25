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

/** Empties every table, children included, and keeps only the local server, as the migration inserted it. */
export async function resetTestDatabase(db: ReturnType<typeof createDatabase>["db"]): Promise<void> {
  await db.execute(
    sql`truncate table webhook_deliveries, external_deployments, pending_triggers, deploy_triggers, preview_policies, repository_links, git_installations, git_apps, deployment_events, deployments, domain_attachments, variables, resources, environments, projects, instance_settings, server_join_tokens restart identity cascade`
  );
  await db.execute(sql`delete from servers where kind <> 'local'`);
  await db.execute(sql`update servers set status = 'online', name = 'Local', base_domain = null where kind = 'local'`);
}
