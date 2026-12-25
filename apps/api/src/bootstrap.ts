import { createDockerfileBuilder } from "@neotamia/ntacorn-build-dockerfile";
import { createImageBuilder } from "@neotamia/ntacorn-build-image";
import type {
  AgentClient,
  AgentRegistry,
  Builder,
  DeploymentStore,
  EdgeProvider,
  RuntimeAdapter,
  SourceFetcher,
} from "@neotamia/ntacorn-contracts";
import {
  createDeploymentPipeline,
  createEventBus,
  createRegistry,
  type DeploymentContextPort,
  type DeploymentPipeline,
  type EventBus,
  type Registry,
  type WorkspacePort,
} from "@neotamia/ntacorn-core";
import { createCaddyEdge } from "@neotamia/ntacorn-edge-caddy";
import { createGitCliFetcher } from "@neotamia/ntacorn-git-cli";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { createLocalAgent } from "./agent/local";
import { createLocalAgentRegistry } from "./agent/registry";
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
}

export interface Platform {
  bus: EventBus;
  runtimes: Registry<RuntimeAdapter>;
  edges: Registry<EdgeProvider>;
  builders: Registry<Builder>;
  fetchers: Registry<SourceFetcher>;
  /** LocalAgent of the local server. */
  agent: AgentClient;
  /** Agent of each server; the pipeline resolves the environment's through it (M2). */
  agents: AgentRegistry;
  pipeline: DeploymentPipeline;
}

export function bootstrap(options: PlatformOptions): Platform {
  const bus = options.bus ?? createEventBus();

  const edges = createRegistry<EdgeProvider>("edges");
  edges.register("caddy", createCaddyEdge({ containerName: options.edgeContainer }));

  const runtimes = createRegistry<RuntimeAdapter>("runtimes");
  runtimes.register(
    "docker",
    createDockerRuntime({
      socketPath: options.dockerSocket,
      edge: edges.get("caddy"),
      emitter: createComposeEmitter(),
      instanceId: options.instanceId,
      stateDir: options.stateDir,
    })
  );

  const builders = createRegistry<Builder>("builders");
  builders.register("image", createImageBuilder());
  builders.register("dockerfile", createDockerfileBuilder({ stateDir: options.stateDir }));

  const fetchers = createRegistry<SourceFetcher>("fetchers");
  fetchers.register("git", createGitCliFetcher({ allowFileUrls: options.allowFileGitUrls }));

  const agent = createLocalAgent(runtimes.get("docker"), { builders });
  const agents = createLocalAgentRegistry(agent);
  const pipeline = createDeploymentPipeline({
    store: options.store,
    context: options.context,
    agents,
    fetcher: fetchers.get("git"),
    workspace: options.workspace ?? createFileWorkspace(options.stateDir),
    bus,
    leaseMs: options.leaseMs,
  });

  return { bus, runtimes, edges, builders, fetchers, agent, agents, pipeline };
}
