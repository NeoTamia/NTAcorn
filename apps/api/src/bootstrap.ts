import { join } from "node:path";
import { createRemoteAgent } from "@neotamia/ntacorn-agent-client";
import { createBackupTransferRunner } from "@neotamia/ntacorn-backup/transfer";
import { createDockerfileBuilder } from "@neotamia/ntacorn-build-dockerfile";
import { createImageBuilder } from "@neotamia/ntacorn-build-image";
import {
  DEFAULT_AGENT_REATTACH_TIMEOUT_MS,
  LOCAL_SERVER_ID,
  LOCAL_SERVER_SLUG,
  type AgentClient,
  type AgentRegistry,
  type Builder,
  type CertificateAuthority,
  type DeploymentSpec,
  type DeploymentStore,
  type EdgeProvider,
  type ExternalDeploymentStore,
  type GitAppCredentials,
  type PreviewSeeder,
  type RepositoryLink,
  type RuntimeAdapter,
  type RuntimeContext,
  type SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import {
  createDeploymentPipeline,
  createEventBus,
  createRegistry,
  type DeploymentContextPort,
  type DeploymentPipeline,
  type EventBus,
  type PipelineDependencies,
  type PipelineSecrets,
  type Registry,
  type WorkspacePort,
} from "@neotamia/ntacorn-core";
import { createCaddyEdge, createCertificateProber } from "@neotamia/ntacorn-edge-caddy";
import { createManualCertificateInstaller } from "@neotamia/ntacorn-edge-caddy/certificates";
import { createCaddyLabelCheck } from "@neotamia/ntacorn-edge-caddy/labels-check";
import { createGitCliFetcher } from "@neotamia/ntacorn-git-cli";
import { createComposeEmitter, createDockerRuntime, createDockerTerminals } from "@neotamia/ntacorn-runtime-docker";
import type { NodeLogs } from "@neotamia/ntacorn-logs";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import { createSecretFileStore } from "@neotamia/ntacorn-secrets/tmpfs";
import { createOpensslCertificateAuthority, mtlsFetch } from "@neotamia/ntacorn-transport-mtls";
import { createLocalAgent, type CertificateProbe } from "./agent/local";
import { createAgentRegistry, type AgentDirectory, type RemoteAgentFactory, type ServerAgents } from "./agent/registry";
import { createControlPlaneIdentity, createRemoteAgentFactory, lazyCertificateAuthority } from "./agent/remote";
import { createGitCredentialPort, createGitHubIntegration, type GitHubIntegration } from "./git/github";
import type { Logger } from "./logger";
import { createLocalNodeLogs, localAgentLogs, type ObservabilitySettings } from "./observability/node";
import { createFileWorkspace } from "./worker/workspace";

// Composition root of the control plane (NTA-9). This is the only place that knows the concrete
// plugins: core sees ports, packages never import each other's implementations. The M2 agent has its
// own bootstrap.

export interface PlatformOptions {
  instanceId: string;
  /** ACORN_STATE_DIR. */
  stateDir: string;
  dockerSocket?: string | undefined;
  edgeContainer?: string | undefined;
  /** Test only: lets the git fetcher clone file:// repositories (ACORN_GIT_ALLOW_FILE_URLS). */
  allowFileGitUrls?: boolean | undefined;
  store: DeploymentStore;
  context: DeploymentContextPort;
  workspace?: WorkspacePort | undefined;
  bus?: EventBus | undefined;
  leaseMs?: number | undefined;
  /**
   * Servers and the server of each environment (M2), read by the agent registry. Default: only the
   * local server, which every environment uses.
   */
  directory?: AgentDirectory | undefined;
  /** ACORN_LOCAL_AGENT. Default true. */
  localAgent?: boolean | undefined;
  /** ACORN_CA_DIR. Default `<stateDir>/ca`. */
  caDir?: string | undefined;
  /** ACORN_AGENT_REATTACH_TIMEOUT. */
  reattachTimeoutMs?: number | undefined;
  /** Tests: the CA and the remote agents. Default openssl and the mTLS RemoteAgent. */
  certificateAuthority?: CertificateAuthority | undefined;
  createRemote?: RemoteAgentFactory | undefined;
  /**
   * ACORN_EDGE_PROBE_ADDRESS: HTTPS listener of the local edge for certificate probes. Default
   * `<edgeContainer>:443`, its address on the platform network.
   */
  edgeProbeAddress?: { host: string; port: number } | undefined;
  /** Tests: the TLS probe of the local edge. Default lot K's prober on `edgeProbeAddress`. */
  probeCertificates?: CertificateProbe | undefined;
  /** M3: the GitHub App. Without it, no App is ever configured and linked sources clone without a token. */
  git?: PlatformGitOptions | undefined;
  /** M5 (lot AB): file logs, forwarders and edge statistics of the local node. Default: no forwarder, no statistics. */
  observability?: ObservabilitySettings | undefined;
  log?: Logger | undefined;
  /**
   * M5 (lot AA): the secret providers and the frozen snapshots of the `secrets` step. Without it
   * the step is skipped and a spec with secrets is refused by the runtime.
   */
  secrets?: PipelineSecrets | undefined;
  /** ACORN_SECRETS_DIR: the local server's tmpfs of secret files (M5-A). Default /run/acorn/secrets. */
  secretsDir?: string | undefined;
  /**
   * NTA-115: the commits a pull request deployment of a project ran. Without it, a commit that no
   * branch or tag holds deploys from a pull request deployment only.
   */
  pullRequestCommits?: PipelineDependencies["pullRequestCommits"];
  /**
   * M5 (lot AD): the backups of the pipeline, built on the platform's agents and bus: the `seed`
   * step of previews and the backup before a production deployment. Absent: neither runs.
   */
  backups?: ((platform: { agents: AgentRegistry; bus: EventBus }) => PlatformBackups) | undefined;
}

/** What the pipeline takes from the backups (lot AD). */
export interface PlatformBackups {
  seeder: PreviewSeeder;
  /** Runs before every apply; throws to fail the deployment before the runtime changes. */
  beforeDeploy(spec: DeploymentSpec, ctx: RuntimeContext): Promise<void>;
}

/** The agents of the pipeline: each deploy runs the backups' hook first (lot AD). */
export function agentsWithBackups(agents: AgentRegistry, backups: PlatformBackups): AgentRegistry {
  return {
    forServer: serverId => withBeforeDeploy(agents.forServer(serverId), backups),
    forEnvironment: async environmentId => withBeforeDeploy(await agents.forEnvironment(environmentId), backups),
  };
}

/** The agent with the backups' hook before each deploy; every other call goes through unchanged. */
function withBeforeDeploy(agent: AgentClient, backups: PlatformBackups): AgentClient {
  const deploy: AgentClient["deploy"] = async (spec, ctx) => {
    await backups.beforeDeploy(spec, ctx);
    return agent.deploy(spec, ctx);
  };
  return new Proxy(agent, {
    get: (target, property, receiver) => (property === "deploy" ? deploy : Reflect.get(target, property, receiver)),
  });
}

/** What the GitHub integration reads from the database (M3). */
export interface PlatformGitOptions {
  /** Decrypted App secrets (M3-C), for the client only. */
  credentials: () => Promise<GitAppCredentials | null>;
  /** Where the reporter records the GitHub deployments. */
  externalDeployments: ExternalDeploymentStore;
  /** Repository links, for the clone credential of a deployment. */
  links: { findById(linkId: string): Promise<RepositoryLink | null> };
  /** ACORN_GITHUB_API_URL and ACORN_GITHUB_WEB_URL: the fake GitHub in tests, an Enterprise Server... */
  apiUrl?: string | undefined;
  webUrl?: string | undefined;
}

export interface Platform {
  bus: EventBus;
  runtimes: Registry<RuntimeAdapter>;
  edges: Registry<EdgeProvider>;
  builders: Registry<Builder>;
  fetchers: Registry<SourceFetcher>;
  /** LocalAgent of the local server, built even when ACORN_LOCAL_AGENT=false keeps it out of the registry. */
  agent: AgentClient;
  /** Agent of each server; the pipeline resolves the environment's through it (M2). */
  agents: ServerAgents;
  /** Instance CA (M2-C), created on first use in `caDir`. */
  certificateAuthority: CertificateAuthority;
  /** GitHub provider, Deployments reporter and App setup (lot P, M3). */
  git: GitHubIntegration;
  pipeline: DeploymentPipeline;
  /** M5 (lot AD): what `options.backups` built, absent without it. */
  backups?: PlatformBackups | undefined;
  /** M5 (lot AB): the local node's logs; `close` at shutdown. */
  logs: NodeLogs;
}

/** Directory of an API without servers: everything is on the local server. */
const LOCAL_ONLY: AgentDirectory = {
  servers: {
    async get(serverId) {
      if (serverId !== LOCAL_SERVER_ID) return null;
      const now = new Date();
      return {
        id: LOCAL_SERVER_ID,
        slug: LOCAL_SERVER_SLUG,
        name: "Local",
        kind: "local",
        status: "online",
        createdAt: now,
        updatedAt: now,
      };
    },
  },
  environments: { findById: async () => ({ serverId: LOCAL_SERVER_ID }) as never },
};

export function bootstrap(options: PlatformOptions): Platform {
  const bus = options.bus ?? createEventBus();

  const edges = createRegistry<EdgeProvider>("edges");
  edges.register("caddy", createCaddyEdge({ containerName: options.edgeContainer }));

  const runtimes = createRegistry<RuntimeAdapter>("runtimes");
  // M5-E (lot AB): what the local runtime applies is captured into the node's file logs.
  const logs = createLocalNodeLogs({
    stateDir: options.stateDir,
    runtime: createDockerRuntime({
      socketPath: options.dockerSocket,
      edge: edges.get("caddy"),
      emitter: createComposeEmitter(),
      instanceId: options.instanceId,
      stateDir: options.stateDir,
      // I25: the local reconcile and removals only touch the local server's objects, so a remote
      // agent running on the same daemon is left alone.
      serverId: LOCAL_SERVER_ID,
      // M5-A and M5-D: the LocalAgent writes secret files to this host's tmpfs, like an agent.
      secretFiles: createSecretFileStore({ root: options.secretsDir }),
      redactor: createRedactor,
      // NTA-119: custom edge labels go through the edge's `caddy validate` before Compose.
      edgeLabelCheck: createCaddyLabelCheck({
        socketPath: options.dockerSocket,
        edgeContainer: edges.get("caddy").containerName,
      }),
    }),
    edgeContainer: edges.get("caddy").containerName,
    dockerSocket: options.dockerSocket,
    settings: options.observability,
    log: options.log,
  });
  runtimes.register("docker", logs.runtime);

  const builders = createRegistry<Builder>("builders");
  builders.register("image", createImageBuilder());
  builders.register("dockerfile", createDockerfileBuilder({ stateDir: options.stateDir }));

  const fetchers = createRegistry<SourceFetcher>("fetchers");
  fetchers.register("git", createGitCliFetcher({ allowFileUrls: options.allowFileGitUrls }));

  const probeAddress = options.edgeProbeAddress ?? { host: edges.get("caddy").containerName, port: 443 };
  const prober = createCertificateProber(probeAddress);
  const agent = createLocalAgent(runtimes.get("docker"), {
    builders,
    probeCertificates: options.probeCertificates ?? (hosts => prober.probe(hosts)),
    // M4-E: the browser terminal of the local server, on the same Docker engine.
    openTerminal: createDockerTerminals({
      socketPath: options.dockerSocket,
      instanceId: options.instanceId,
      serverId: LOCAL_SERVER_ID,
    }).open,
    // M5 (lot AD): backups, restores and preview seeds of the local server, on its engine.
    // The sidecars talk to the engine the runtime drives, whatever DOCKER_HOST says.
    transferBackup: createBackupTransferRunner({
      sidecars: { docker: options.dockerSocket ? ["docker", "--host", `unix://${options.dockerSocket}`] : ["docker"] },
    }),
    logs: localAgentLogs(logs),
    // M5-L (lot AE): manual certificates go into the local acorn-caddy through the Docker API.
    manualCertificates: createManualCertificateInstaller({
      socketPath: options.dockerSocket,
      edgeContainer: edges.get("caddy").containerName,
    }),
  });
  const certificateAuthority =
    options.certificateAuthority ??
    lazyCertificateAuthority(() =>
      createOpensslCertificateAuthority({ dir: options.caDir ?? join(options.stateDir, "ca") })
    );
  // Remote servers: the RemoteAgent of lot L over its pinned mTLS fetch, with the control plane identity.
  const createRemote =
    options.createRemote ??
    createRemoteAgentFactory({
      identity: createControlPlaneIdentity({ ca: certificateAuthority, instanceId: options.instanceId }),
      reattachTimeoutMs: options.reattachTimeoutMs ?? DEFAULT_AGENT_REATTACH_TIMEOUT_MS,
      mtlsFetch,
      createRemoteAgent,
    });
  const agents = createAgentRegistry({
    local: options.localAgent === false ? undefined : agent,
    directory: options.directory ?? LOCAL_ONLY,
    createRemote,
  });
  // M3: one GitHub client for webhooks, clone tokens, CI states and the Deployments API.
  const git = createGitHubIntegration({
    credentials: options.git?.credentials ?? (async () => null),
    store: options.git?.externalDeployments ?? {
      linkForDeployment: async () => null,
      find: async () => null,
      save: async () => {
        throw new Error("The Git integration has no database");
      },
    },
    apiUrl: options.git?.apiUrl,
    webUrl: options.git?.webUrl,
  });
  // M5 (lot AD): previews are seeded and production deployments may back up first.
  const backups = options.backups?.({ agents, bus });
  const pipelineAgents = backups ? agentsWithBackups(agents, backups) : agents;
  const pipeline = createDeploymentPipeline({
    store: options.store,
    context: options.context,
    agents: pipelineAgents,
    fetcher: fetchers.get("git"),
    // A linked repository clones with a short-lived installation token (spec M3 3).
    credentials: options.git ? createGitCredentialPort(git.provider, options.git.links) : undefined,
    workspace: options.workspace ?? createFileWorkspace(options.stateDir),
    bus,
    leaseMs: options.leaseMs,
    ...(backups ? { seeder: backups.seeder } : {}),
    // M5 (lot AA): resolves the secrets at apply time and freezes them with the revision (M5-B).
    secrets: options.secrets,
    pullRequestCommits: options.pullRequestCommits,
  });

  return {
    bus,
    runtimes,
    edges,
    builders,
    fetchers,
    agent,
    agents,
    certificateAuthority,
    git,
    pipeline,
    logs,
    backups,
  };
}
