import { SECRETS_TMPFS_ROOT } from "@neotamia/ntacorn-contracts";
import { projectConfigEngine } from "@neotamia/ntacorn-core";
import {
  createDatabase,
  createDeploymentStore,
  createRepositories,
  createSecretCipher,
  runMigrations,
} from "@neotamia/ntacorn-database";
import { createMemoryBurstGuard, createMemoryNotificationQueue } from "@neotamia/ntacorn-notify";
import { isTmpfs } from "@neotamia/ntacorn-secrets/tmpfs";
import { sql } from "drizzle-orm";
import { createApp } from "./app";
import { reconcileAtStart } from "./agent/reconcile";
import { createServerSupervisor, syncLocalServer } from "./agent/supervisor";
import { createCertificateExpiryJob } from "./certificates/expiry";
import { createApiTokenAuthenticator, createSessionAuthenticator } from "./auth/authenticators";
import { createBetterAuth } from "./auth/better-auth";
import { firstOf } from "./auth/compose";
import { loadAuthSettings } from "./auth/config";
import { createSmtpMailer } from "./auth/mailer";
import { createStaticTokenAuthenticator } from "./auth/static-token";
import { createBackupEngine, type BackupEngine } from "./backups/engine";
import { createBackupScheduler } from "./backups/scheduler";
import { bootstrap } from "./bootstrap";
import { createControlPlane, createDeploymentContextPort } from "./control-plane";
import { loadApiEnv } from "./env";
import { createRedisGitEventQueue } from "./git/queue";
import { createMemoryManifestStateStore, createRedisManifestStateStore } from "./git/states";
import { createGitWorker, type GitWorker } from "./git/worker";
import { createEdgeStatsCollector } from "./observability/collector";
import { loadObservabilitySettings } from "./observability/node";
import { errorFields, log } from "./logger";
import { createRedisNotificationTransport } from "./notifications/queue";
import { createNotificationWorker, type NotificationWorker } from "./notifications/worker";
import { createLocalCancellationChannel, createRedisCancellationChannel } from "./worker/cancellation";
import { createBuildLogRetention } from "./worker/build-logs";
import { createRedisDeploymentQueue } from "./worker/redis-queue";
import { createSecretProviderRegistry } from "./secrets/registry";
import { createDeploymentWorker, type DeploymentWorker } from "./worker/worker";

export type { App } from "./app";

const env = await loadApiEnv();
// M5 (lot AB): retention and forwarders of the local node's logs, edge statistics.
const observability = await loadObservabilitySettings(process.env);
const authSettings = await loadAuthSettings(process.env, { apiPort: env.port });
const { client, db } = createDatabase(env.databaseUrl);
if (!env.adminToken) log("warn", "auth.no_admin_token");
if (authSettings.adminTokenDisabled) log("info", "auth.admin_token_disabled");
if (!authSettings.secret) log("warn", "auth.sign_in_disabled");
if (!authSettings.smtp) log("warn", "auth.no_smtp");
if (!env.secretKey) log("warn", "secrets.no_instance_key");
// M5-A: secret files belong on a tmpfs; a disk keeps them after the deployment is gone.
if (!(await isTmpfs(env.secretsDir ?? SECRETS_TMPFS_ROOT))) log("warn", "secrets.not_tmpfs");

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
let backupEngine: BackupEngine | undefined;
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
  git: {
    credentials: () => repositories.gitApps.credentials("github"),
    externalDeployments: repositories.externalDeployments,
    links: repositories.repositoryLinks,
    apiUrl: env.githubApiUrl,
    webUrl: env.githubWebUrl,
  },
  // M5 (lot AA): providers of the `secrets` step and the frozen snapshots (M5-B).
  secrets: {
    providers: createSecretProviderRegistry({ repositories, hasInstanceKey: env.secretKey !== undefined }),
    snapshots: repositories.deploymentSecrets,
  },
  secretsDir: env.secretsDir,
  // NTA-115: a commit only a pull request holds deploys once a pull request deployment ran it.
  pullRequestCommits: {
    deployed: (projectId, sha) => repositories.pendingTriggers.pullRequestDeployed(projectId, sha),
  },
  observability,
  log,
  // M5 (lot AD): one backup engine for the pipeline (seeds, pre-deployment backups) and the routes.
  backups: ({ agents, bus }) =>
    (backupEngine = createBackupEngine({ repositories, agents, bus, log, backupKey: env.backupKey })),
});
if (!backupEngine) throw new Error("The platform did not build the backup engine");
const backups: BackupEngine = backupEngine;
// Runs a stopped control plane left in flight will never end: they fail as interrupted.
const interrupted = await repositories.backupRuns.failInterrupted();
if (interrupted.length > 0) log("warn", "backup.interrupted", { count: interrupted.length });
const backupScheduler = createBackupScheduler({ engine: backups, intervalMs: env.backupSchedulerMs, log });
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
// NTA-103: the control plane's build logs keep as many revisions as the node logs.
const buildLogs = createBuildLogRetention({
  bus: platform.bus,
  repositories,
  stateDir: env.stateDir,
  keep: platform.logs.store.retention.revisions,
  log,
});
// M5-L (lot AE): daily certificate expiry alerts, as `certificate.expiring` on the bus for lot AC's notifications.
const certificateExpiry = createCertificateExpiryJob({ repositories, bus: platform.bus, log });

// M5-G (lot AB): hourly statistics of every server's edge, read from its agent each minute.
const edgeStats = createEdgeStatsCollector({
  servers: repositories.servers,
  edgeStats: repositories.edgeStats,
  agents: platform.agents,
  log,
});

// Redis dispatches deployment ids (Q2). Without it the API still serves the catalog, but refuses
// new deployments until REDIS_URL is set.
const queue = env.redisUrl ? createRedisDeploymentQueue(env.redisUrl) : undefined;
const cancellations = env.redisUrl ? createRedisCancellationChannel(env.redisUrl) : createLocalCancellationChannel();
if (!queue) log("warn", "queue.disabled");
// M3: webhooks go through their own Redis list; the manifest states live in Redis, else in memory.
const gitEvents = env.redisUrl ? createRedisGitEventQueue(env.redisUrl) : undefined;
const manifestStates = env.redisUrl ? createRedisManifestStateStore(env.redisUrl) : createMemoryManifestStateStore();
// M5 (lot AC): notifications go through their own Redis queue and burst guard; without Redis, through
// memory, which holds for this process only.
const notificationTransport = env.redisUrl ? createRedisNotificationTransport(env.redisUrl) : undefined;
const notificationQueue = notificationTransport?.queue ?? createMemoryNotificationQueue();
const notifications = {
  queue: notificationQueue,
  guard: notificationTransport?.guard ?? createMemoryBurstGuard(),
  dedupWindowMs: env.notificationDedupWindowMs,
};

// M4 (lot U): Better Auth on the auth_ tables, only with its secret; the administrator token works
// without it (M1 acceptance, bootstrap of an instance).
const { secret } = authSettings;
const betterAuth = secret
  ? createBetterAuth({ db, repositories, settings: { ...authSettings, secret }, log })
  : undefined;

const controlPlane = createControlPlane({
  repositories,
  store,
  context,
  agents: platform.agents,
  certificateAuthority: platform.certificateAuthority,
  publicUrl: env.publicUrl,
  edgeHttpsPort: env.edgeHttpsPort,
  reservedHosts: [env.publicUrl, authSettings.baseUrl, authSettings.webUrl, ...env.corsOrigins]
    .map(url => (typeof url === "string" ? URL.parse(url)?.hostname.toLowerCase() : undefined))
    .filter((host): host is string => Boolean(host)),
  onServerJoined: server => supervisor.joined(server),
  queue,
  cancellations,
  config: projectConfigEngine,
  stateDir: env.stateDir,
  bus: platform.bus,
  log,
  backups: { key: env.backupKey, engine: backups },
  certificateExpiry,
  git: {
    provider: platform.git.provider,
    reporter: platform.git.reporter,
    setup: platform.git.setup,
    events: gitEvents,
    states: manifestStates,
    webUrl: env.githubWebUrl,
  },
  auth: {
    betterAuth,
    settings: authSettings,
    mailer: authSettings.smtp ? createSmtpMailer(authSettings.smtp) : undefined,
  },
  notifications,
});

const app = createApp({
  corsOrigins: env.corsOrigins,
  // M4 (spec M4 3): the Better Auth session and the personal API tokens come before the static
  // administrator token, which stays a bootstrap means and can be turned off (M4-C).
  authenticator: firstOf(
    ...(betterAuth
      ? [createSessionAuthenticator({ auth: betterAuth, repositories, trustedOrigins: authSettings.trustedOrigins })]
      : []),
    createApiTokenAuthenticator({ repositories, log }),
    ...(authSettings.adminTokenDisabled ? [] : [createStaticTokenAuthenticator(env.adminToken)])
  ),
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
let gitWorker: GitWorker | undefined;
let notificationWorker: NotificationWorker | undefined;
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
  // Webhooks, the CI poll and the preview sweeper: once deployments can be taken.
  if (gitEvents && !stopping) {
    const engine = controlPlane.git.engine;
    gitWorker = createGitWorker({
      queue: gitEvents,
      handle: event => engine.handle(event),
      pollCi: () => engine.pollCi(),
      sweepPreviews: () => controlPlane.previews.sweep(),
      purgeDeliveries: () => repositories.webhookDeliveries.purge(),
      sweepMs: env.previewSweepMs,
      log,
    });
    gitWorker.start();
  }
  // Notifications are sent apart from the deployments: a slow channel never holds a deployment.
  if (!stopping) {
    notificationWorker = createNotificationWorker({
      repositories,
      queue: notificationQueue,
      retryBaseMs: env.notificationRetryBaseMs,
      log,
    });
    notificationWorker.start();
  }
  // Heartbeat, certificate probes and renewal: after the start-up reconcile, like the worker.
  if (!stopping) supervisor.start();
  // M5-I: scheduled backups, once the agents are reconciled.
  if (!stopping) backupScheduler.start();
  if (!stopping) edgeStats.start();
  if (!stopping) certificateExpiry.start();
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
    await backupScheduler.stop();
    await edgeStats.stop();
    await certificateExpiry.stop();
    await gitWorker?.stop();
    await worker?.stop({ timeoutMs: 15_000 });
    await controlPlane.idle();
    await backups.idle();
    buildLogs.stop();
    await buildLogs.idle();
    controlPlane.close();
    await platform.logs.close();
    await notificationWorker?.stop();
    notificationQueue.close();
    queue?.close();
    gitEvents?.close();
    manifestStates.close();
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
