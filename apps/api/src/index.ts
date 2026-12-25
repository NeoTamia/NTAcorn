import { projectConfigEngine } from "@neotamia/ntacorn-core";
import {
  createDatabase,
  createDeploymentStore,
  createRepositories,
  createSecretCipher,
  runMigrations,
} from "@neotamia/ntacorn-database";
import { sql } from "drizzle-orm";
import { createApp } from "./app";
import { reconcileAtStart } from "./agent/reconcile";
import { createServerSupervisor, syncLocalServer } from "./agent/supervisor";
import { createStaticTokenAuthenticator } from "./auth/static-token";
import { bootstrap } from "./bootstrap";
import { createControlPlane, createDeploymentContextPort } from "./control-plane";
import { loadApiEnv } from "./env";
import { errorFields, log } from "./logger";
import { createLocalCancellationChannel, createRedisCancellationChannel } from "./worker/cancellation";
import { createRedisDeploymentQueue } from "./worker/redis-queue";
import { createDeploymentWorker, type DeploymentWorker } from "./worker/worker";

export type { App } from "./app";

const env = await loadApiEnv();
const { client, db } = createDatabase(env.databaseUrl);
if (!env.adminToken) log("warn", "auth.no_admin_token");
if (!env.secretKey) log("warn", "secrets.no_instance_key");

try {
  log("info", "migrations.started");
  await runMigrations(env.databaseUrl);
  log("info", "migrations.completed");
} catch (error) {
  log("error", "startup.failed", errorFields(error));
  await client.end();
  process.exit(1);
}

const repositories = createRepositories(db, {
  cipher: env.secretKey ? createSecretCipher(env.secretKey) : undefined,
});
const instance = await repositories.instance.ensure({ baseDomain: env.baseDomain });
const store = createDeploymentStore(db);
const context = createDeploymentContextPort(repositories);
if (env.allowFileGitUrls) log("warn", "git.file_urls_allowed");
const platform = bootstrap({
  instanceId: instance.instanceId,
  stateDir: env.stateDir,
  edgeContainer: env.edgeContainer,
  allowFileGitUrls: env.allowFileGitUrls,
  store,
  context,
  directory: repositories,
  localAgent: env.localAgent,
  caDir: env.caDir,
  reattachTimeoutMs: env.reattachTimeoutMs,
  edgeProbeAddress: env.edgeProbeAddress,
});
if (!env.localAgent) log("warn", "agent.local_disabled");
await syncLocalServer(repositories.servers, env.localAgent);
for (const server of await repositories.servers.list()) platform.agents.remember(server);
const supervisor = createServerSupervisor({
  repositories,
  agents: platform.agents,
  instanceId: instance.instanceId,
  certificateAuthority: platform.certificateAuthority,
  bus: platform.bus,
  heartbeatMs: env.heartbeatMs,
  log,
});

// Redis dispatches deployment ids (Q2). Without it the API still serves the catalog, but refuses
// new deployments until REDIS_URL is set.
const queue = env.redisUrl ? createRedisDeploymentQueue(env.redisUrl) : undefined;
const cancellations = env.redisUrl ? createRedisCancellationChannel(env.redisUrl) : createLocalCancellationChannel();
if (!queue) log("warn", "queue.disabled");

const controlPlane = createControlPlane({
  repositories,
  store,
  context,
  agents: platform.agents,
  certificateAuthority: platform.certificateAuthority,
  publicUrl: env.publicUrl,
  onServerJoined: server => supervisor.joined(server),
  queue,
  cancellations,
  config: projectConfigEngine,
  stateDir: env.stateDir,
  bus: platform.bus,
  log,
});

const app = createApp({
  corsOrigins: env.corsOrigins,
  authenticator: createStaticTokenAuthenticator(env.adminToken),
  controlPlane,
  isDatabaseReady: async () => {
    try {
      await db.execute(sql`select 1`);
      return true;
    } catch {
      return false;
    }
  },
});

let worker: DeploymentWorker | undefined;
const starting = new AbortController();
let stopping = false;
// Registered before the start-up reconcile, which may take a while: a signal stops it too.
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
try {
  // Elysia 2 compiles routes asynchronously and calls back only once the server is listening.
  app.listen({ hostname: env.host, port: env.port }, () =>
    log("info", "server.started", { host: env.host, port: env.port, instanceId: instance.instanceId })
  );
  // Before the worker takes deployments: a project it starts applying would look orphan to a
  // reconcile that read the desired state earlier. A reconcile failure is logged, never fatal.
  await reconcileAtStart({
    pipeline: platform.pipeline,
    repositories,
    agents: platform.agents,
    instanceId: instance.instanceId,
    signal: starting.signal,
  });
  if (queue && !stopping) {
    worker = createDeploymentWorker({
      pipeline: platform.pipeline,
      store,
      queue,
      cancellations,
      concurrency: env.deployConcurrency,
    });
    await worker.start();
  }
  // Heartbeat, certificate probes and renewal: after the start-up reconcile, like the worker.
  if (!stopping) supervisor.start();
} catch (error) {
  log("error", "startup.failed", errorFields(error));
  await client.end();
  process.exit(1);
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  starting.abort();
  const deadline = setTimeout(() => process.exit(1), 25_000);
  deadline.unref();
  try {
    await app.stop();
    await supervisor.stop();
    await worker?.stop({ timeoutMs: 15_000 });
    queue?.close();
    cancellations.close();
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
