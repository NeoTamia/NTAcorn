export type { App } from "./app";
import { createDatabase, runMigrations } from "@neotamia/ntacorn-database";
import { sql } from "drizzle-orm";
import { createApp } from "./app";
import { createStaticTokenAuthenticator } from "./auth/static-token";
import { loadApiEnv } from "./env";
import { log } from "./logger";

const env = await loadApiEnv();
const { client, db } = createDatabase(env.databaseUrl);
if (!env.adminToken) log("warn", "auth.no_admin_token");
// The worker and the composition root (bootstrap.ts) are started by lot F once the instance settings
// repository provides the instanceId.
const app = createApp({
  corsOrigins: env.corsOrigins,
  authenticator: createStaticTokenAuthenticator(env.adminToken),
  isDatabaseReady: async () => {
    try {
      await db.execute(sql`select 1`);
      return true;
    } catch {
      return false;
    }
  },
});

try {
  log("info", "migrations.started");
  await runMigrations(env.databaseUrl);
  log("info", "migrations.completed");
  // Elysia 2 compiles routes asynchronously and calls back only once the server is listening.
  app.listen({ hostname: env.host, port: env.port }, () =>
    log("info", "server.started", { host: env.host, port: env.port })
  );
} catch (error) {
  log("error", "startup.failed", {
    errorType: error instanceof Error ? error.name : "UnknownError",
  });
  await client.end();
  process.exit(1);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 25_000);
  deadline.unref();
  try {
    await app.stop();
    await client.end({ timeout: 5 });
    log("info", "server.stopped");
  } catch {
    log("error", "shutdown.failed");
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
  // `bun --watch` keeps the process alive after its event loop drains.
  process.exit();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
