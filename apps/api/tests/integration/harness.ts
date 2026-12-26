import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import {
  AcornError,
  EVENT_NAMES,
  type AgentClient,
  type AcornEvent,
  type Authenticator,
  type Builder,
  type CertificateAuthority,
  type EventName,
  type RemoveVolumesPolicy,
  type RuntimeResourceRef,
  type Server,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import {
  createDeploymentPipeline,
  createEventBus,
  type ConfigEngine,
  type GitCredentialPort,
  type PipelineSecrets,
  type WorkspacePort,
} from "@neotamia/ntacorn-core";
import {
  createDeploymentStore,
  createRepositories,
  createSecretCipher,
  parseSecretKey,
  type Repositories,
} from "@neotamia/ntacorn-database";
import { createTestDatabase } from "@neotamia/ntacorn-database/test-support";
import {
  createFakeAgent,
  createFakeCertificateAuthority,
  createFakeBuilder,
  createFakeConfigEngine,
  createFakeFetcher,
  createFakeWorkspace,
  type FakeAgent,
} from "@neotamia/ntacorn-test-utils";
import { createAgentRegistry, type RemoteAgentConnection, type RemoteAgentFactory } from "@/agent/registry";
import { createServerSupervisor } from "@/agent/supervisor";
import { createApp } from "@/app";
import { createBackupEngine } from "@/backups/engine";
import { agentsWithBackups } from "@/bootstrap";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { createControlPlane, createDeploymentContextPort, type GitDependencies } from "@/control-plane";
import { createRedisGitEventQueue } from "@/git/queue";
import { createMemoryManifestStateStore } from "@/git/states";
import type { Logger } from "@/logger";
import type { NotificationDependencies } from "@/notifications/service";
import { createRedisCancellationChannel } from "@/worker/cancellation";
import { createRedisDeploymentQueue } from "@/worker/redis-queue";
import { createDeploymentWorker } from "@/worker/worker";

export const TOKEN = "integration-token-".padEnd(48, "x");
/** Test-only key, never used outside these tests. */
export const SECRET_KEY = "11".repeat(32);

export function redisUrl(): string {
  const url = process.env.TEST_REDIS_URL;
  if (!url) throw new Error("TEST_REDIS_URL is required for the API integration tests");
  return url;
}

const quiet = () => undefined;
let counter = 0;
/**
 * Fake agent of a remote server: `down` makes every call fail as an unreachable agent would, and the
 * certificate renewal installs what it is given.
 */
export interface FakeRemoteAgent
  // The fake agent leaves the renewal optional, as the port does; a remote connection has it.
  extends Omit<FakeAgent, "createCertificateCsr" | "installCertificate">, RemoteAgentConnection {
  down: boolean;
  /** Servers the registry built a connection for (endpoint and pinned fingerprint). */
  connections: Server[];
  installed: string[];
  /** A fingerprint the agent reports instead of the installed certificate's (L4). */
  reportedFingerprint?: string | undefined;
  /** Connections the registry closed (renewal, removal). */
  closed: number;
}

export function createFakeRemoteAgent(): FakeRemoteAgent {
  const agent = createFakeAgent();
  const unreachable = () => {
    if (remote.down) throw new AcornError("AGENT_UNREACHABLE", "The agent does not answer");
  };
  const health = agent.health.bind(agent);
  const reconcile = agent.reconcile.bind(agent);
  const probe = agent.probeCertificates.bind(agent);
  const remote: FakeRemoteAgent = Object.assign(agent, {
    down: false,
    connections: [] as Server[],
    installed: [] as string[],
    closed: 0,
    async health() {
      unreachable();
      return { ...(await health()), agentVersion: "0.1.0-test", dockerVersion: "29.0.0" };
    },
    async reconcile(...args: Parameters<FakeAgent["reconcile"]>) {
      unreachable();
      return reconcile(...args);
    },
    async probeCertificates(hosts: string[]) {
      unreachable();
      return probe(hosts);
    },
    async createCertificateCsr() {
      unreachable();
      return { csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nrenewal\n-----END CERTIFICATE REQUEST-----\n" };
    },
    async installCertificate(certificatePem: string) {
      unreachable();
      remote.installed.push(certificatePem);
      return {
        fingerprint: remote.reportedFingerprint ?? new Bun.CryptoHasher("sha256").update(certificatePem).digest("hex"),
        notAfter: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      };
    },
    close() {
      remote.closed += 1;
    },
  });
  return remote;
}

/** Unique slug per call, so tests share one database without resetting it. */
export const slug = (base: string) => `${base}-${(counter += 1)}-${Math.random().toString(36).slice(2, 6)}`;

export interface HarnessOptions {
  /** The dockerfile builder (git resources). Default: answers at once. */
  builder?: Builder | undefined;
  concurrency?: number | undefined;
  leaseMs?: number | undefined;
  /** Default: the fake configuration engine of test-utils. */
  config?: ConfigEngine | undefined;
  /** Default: the fake CA of test-utils. */
  certificateAuthority?: CertificateAuthority | undefined;
  /** Default: the fake remote agents of `remoteAgent`. */
  createRemote?: ((context: { instanceId: string; ca: CertificateAuthority }) => RemoteAgentFactory) | undefined;
  /** Default: the fake fetcher of test-utils. */
  fetcher?: SourceFetcher | undefined;
  /** Default: the fake workspace of test-utils. */
  workspace?: ((stateDir: string) => WorkspacePort) | undefined;
  /** Default: quiet. */
  log?: Logger | undefined;
  /** M4: who calls the API. Default: the administrator token (TOKEN) only. */
  authenticator?: Authenticator | undefined;
  /** M5 (lot AA): the secrets step of the pipeline. Default: none, the step is skipped. */
  secrets?: ((repositories: Repositories) => PipelineSecrets) | undefined;
  /** The agent of the local server, for the instance. Default: the fake agent (`agent`). */
  localAgent?: ((instanceId: string) => AgentClient) | undefined;
  /** M3: the Git provider and what goes with it; the harness adds the webhook queue and the states. */
  git?:
    | ((repositories: Repositories) => Omit<GitDependencies, "events" | "states"> & { credentials?: GitCredentialPort })
    | undefined;
  /**
   * M5 (lot AD): the backup engine of index.ts, for the pipeline's seed step and pre-deployment
   * backups and for the routes. Transfers go to `agent.transferBackup`, which the test sets.
   */
  backups?: { key?: Uint8Array | undefined } | undefined;
  /** M5 (lot AC): the notification queue and burst guard. Default: the bus is not followed for notifications. */
  notifications?: NotificationDependencies | undefined;
}

/**
 * The API on PostgreSQL and Redis, with the real repositories, store, context port, queue, worker
 * and pipeline. Only the runtime side (agent, builders, fetcher, configuration engine unless given)
 * is faked.
 */
export async function createHarness(options: HarnessOptions = {}) {
  const database = await createTestDatabase();
  const repositories = createRepositories(database.db, { cipher: createSecretCipher(parseSecretKey(SECRET_KEY)) });
  const instance = await repositories.instance.ensure({ baseDomain: "ntacorn.localhost" });
  const store = createDeploymentStore(database.db);
  const context = createDeploymentContextPort(repositories);
  const prefix = `acorn-test-${crypto.randomUUID()}`;
  const queue = createRedisDeploymentQueue(redisUrl(), { prefix, pollMs: 50 });
  const cancellations = createRedisCancellationChannel(redisUrl(), { prefix });
  const removed: { ref: RuntimeResourceRef; volumes: RemoveVolumesPolicy }[] = [];
  const builder = options.builder ?? createFakeBuilder("dockerfile");
  // Like the LocalAgent, the fake agent builds with the dockerfile and image builders.
  const agent = createFakeAgent(undefined, { builders: { dockerfile: builder, image: createFakeBuilder("image") } });
  agent.remove = async (ref, removal) => {
    removed.push({ ref, volumes: removal.volumes });
  };
  const config = options.config ?? createFakeConfigEngine();
  const bus = createEventBus();
  const events: AcornEvent[] = [];
  for (const name of EVENT_NAMES)
    bus.on(name as EventName, payload => {
      events.push({ name, payload } as AcornEvent);
    });
  /** The fake CA, unless the test brings its own (then `certificateAuthority`). */
  const fakeCa = createFakeCertificateAuthority();
  const ca = options.certificateAuthority ?? fakeCa;
  /** Fake agents of the remote servers, by server id. */
  const remotes = new Map<string, FakeRemoteAgent>();
  const remoteAgent = (serverId: string): FakeRemoteAgent => {
    let remote = remotes.get(serverId);
    if (!remote) {
      remote = createFakeRemoteAgent();
      remotes.set(serverId, remote);
    }
    return remote;
  };
  const agents = createAgentRegistry({
    local: options.localAgent?.(instance.instanceId) ?? agent,
    directory: repositories,
    createRemote:
      options.createRemote?.({ instanceId: instance.instanceId, ca }) ??
      (server => {
        const remote = remoteAgent(server.id);
        remote.connections.push(server);
        return remote;
      }),
  });
  const supervisor = createServerSupervisor({
    repositories,
    agents,
    instanceId: instance.instanceId,
    certificateAuthority: ca,
    bus,
    heartbeatMs: 60_000,
    heartbeatTimeoutMs: 500,
    activationProbeDelaysMs: [],
    joinCheckDelayMs: 10,
    log: quiet,
  });
  const stateDir = mkdtempSync(join(tmpdir(), "acorn-api-"));
  const log = options.log ?? quiet;
  const gitOptions = options.git?.(repositories);
  const gitEvents = gitOptions ? createRedisGitEventQueue(redisUrl(), { prefix, pollMs: 50 }) : undefined;
  const backups = options.backups
    ? createBackupEngine({ repositories, agents, bus, log, backupKey: options.backups.key, pollMs: 20 })
    : undefined;
  const pipeline = createDeploymentPipeline({
    store,
    context,
    agents: backups ? agentsWithBackups(agents, backups) : agents,
    ...(backups ? { seeder: backups.seeder } : {}),
    fetcher: options.fetcher ?? createFakeFetcher(),
    credentials: gitOptions?.credentials,
    workspace: options.workspace?.(stateDir) ?? createFakeWorkspace(),
    config,
    bus,
    leaseMs: options.leaseMs,
    secrets: options.secrets?.(repositories),
    // NTA-115, as index.ts wires it.
    pullRequestCommits: {
      deployed: (projectId, commitSha) => repositories.pendingTriggers.pullRequestDeployed(projectId, commitSha),
    },
  });
  const controlPlane = createControlPlane({
    repositories,
    store,
    context,
    agents,
    certificateAuthority: ca,
    publicUrl: "https://acorn.example.test",
    reservedHosts: ["acorn.example.test", "app.acorn.example.test"],
    onServerJoined: server => supervisor.joined(server),
    queue,
    cancellations,
    config,
    stateDir,
    bus,
    log,
    deletionPollMs: 20,
    ...(gitOptions ? { git: { ...gitOptions, events: gitEvents, states: createMemoryManifestStateStore() } } : {}),
    notifications: options.notifications,
    ...(backups ? { backups: { key: options.backups?.key, engine: backups } } : {}),
  });
  const app = createApp({
    corsOrigins: [],
    isDatabaseReady: async () => true,
    authenticator: options.authenticator ?? createStaticTokenAuthenticator(TOKEN),
    controlPlane,
  });
  const worker = createDeploymentWorker({
    pipeline,
    store,
    queue,
    cancellations,
    concurrency: options.concurrency ?? 2,
    requeueDelayMs: 50,
    log: quiet,
  });

  /** Calls API v1 as the administrator. The body is what JSON.parse returns: tests assert it field by field. */
  async function api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: ReturnType<typeof JSON.parse> }> {
    const response = await app.handle(
      new Request(`http://localhost/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  /** Runs the queued webhook events through the trigger engine, as the Git worker does. */
  async function processGitEvents(): Promise<void> {
    if (!gitEvents) return;
    const signal = new AbortController().signal;
    for (
      let job = await gitEvents.next({ signal, timeoutMs: 100 });
      job;
      job = await gitEvents.next({ signal, timeoutMs: 100 })
    )
      for (const event of job.events) await controlPlane.git.engine.handle(event);
    await controlPlane.idle();
  }

  return {
    backups,
    database,
    repositories,
    gitEvents,
    processGitEvents,
    instance,
    store,
    context,
    pipeline,
    queue,
    cancellations,
    agent,
    agents,
    ca: fakeCa,
    certificateAuthority: ca,
    bus,
    events,
    remoteAgent,
    supervisor,
    removed,
    stateDir,
    controlPlane,
    worker,
    app,
    api,
    async close() {
      await supervisor.stop();
      await worker.stop({ timeoutMs: 2_000 });
      await controlPlane.idle();
      await backups?.idle();
      const redis = new RedisClient(redisUrl());
      await redis.del(`${prefix}:deployments:ready`, `${prefix}:deployments:delayed`, `${prefix}:git:events`);
      redis.close();
      queue.close();
      gitEvents?.close();
      controlPlane.close();
      cancellations.close();
      await database.client.end();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

/** Polls until `check` holds. */
export async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition not met in time");
    await Bun.sleep(20);
  }
}

export const WHOAMI = {
  type: "application",
  source: { kind: "image", image: "traefik/whoami" },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
} as const;

export const GIT_APP = {
  type: "application",
  source: { kind: "git", repository: { url: "https://example.invalid/shop.git" }, build: { type: "dockerfile" } },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
} as const;

/** A project, its production environment and one resource, through the API. */
export async function seed(h: Harness, spec: object = WHOAMI) {
  const project = await h.api("POST", "/projects", { slug: slug("shop"), name: "Shop" });
  const environments = await h.api("GET", `/projects/${project.body.id}/environments`);
  const environment = environments.body.items[0];
  const resource = await h.api("POST", `/environments/${environment.id}/resources`, {
    slug: "web",
    name: "Web",
    spec,
  });
  if (resource.status !== 201) throw new Error(`Seeding failed: ${JSON.stringify(resource.body)}`);
  return { project: project.body, environment, resource: resource.body };
}
