import {
  AcornError,
  type AgentClient,
  type AgentHealth,
  type ApplyResult,
  type Artifact,
  type BuildRequest,
  type Builder,
  type DeploymentContext,
  type DeploymentQueue,
  type DeploymentSpec,
  type DeriveInput,
  type DesiredRuntimeState,
  type EdgeProvider,
  type FetchedSource,
  type GitSource,
  type Issue,
  type LogLine,
  type PaasConfigV1,
  type QueuedDeployment,
  type ReconcileReport,
  type ResolveInput,
  type ResolveResult,
  type ResourceStatus,
  type Result,
  type RuntimeAdapter,
  type RuntimeContext,
  type RuntimeResourceRef,
  type SourceFetcher,
  type VerifyResult,
} from "@neotamia/ntacorn-contracts";
import { TEST_ARTIFACT, makeDeploymentSpec, makeEffectiveConfig } from "../factories";

/** Resolves when the signal aborts, rejecting with its reason: simulates a long step. */
export function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

type Behaviour<T> = T | Error | "hang" | ((signal: AbortSignal) => Promise<T>);
async function play<T>(behaviour: Behaviour<T>, signal: AbortSignal): Promise<T> {
  if (behaviour instanceof Error) throw behaviour;
  if (behaviour === "hang") return untilAborted(signal);
  if (typeof behaviour === "function") return (behaviour as (signal: AbortSignal) => Promise<T>)(signal);
  return behaviour;
}

const HEALTHY: ApplyResult & VerifyResult = {
  networksCreated: [],
  edgeAttached: [],
  containers: [],
  healthy: true,
  services: [],
};

/** A report where nothing changed. */
export function emptyReconcileReport(): ReconcileReport {
  return {
    networksCreated: [],
    networksRemoved: [],
    edgeAttached: [],
    edgeDetached: [],
    orphanProjectsRemoved: [],
    errors: [],
  };
}

export interface FakeAgent extends AgentClient {
  deployed: DeploymentSpec[];
  /** What the next deploy calls do. Emits the verify step before answering. */
  behaviour: Behaviour<ApplyResult & VerifyResult>;
  /** Desired states received by reconcile. */
  reconciled: DesiredRuntimeState[];
  /** What the next reconcile calls do. */
  reconcileBehaviour: Behaviour<ReconcileReport>;
}

export function createFakeAgent(behaviour: Behaviour<ApplyResult & VerifyResult> = HEALTHY): FakeAgent {
  const agent: FakeAgent = {
    deployed: [],
    behaviour,
    async deploy(spec: DeploymentSpec, ctx: RuntimeContext) {
      agent.deployed.push(spec);
      ctx.emit({ type: "step", message: "Verifying health", data: { step: "verify" } });
      return play(agent.behaviour, ctx.signal);
    },
    async restart() {},
    async stop() {},
    async remove() {},
    async *logs(): AsyncIterable<LogLine> {},
    async health(): Promise<AgentHealth> {
      return { ok: true, runtime: "docker" };
    },
    reconciled: [],
    reconcileBehaviour: emptyReconcileReport(),
    async reconcile(desired, ctx) {
      agent.reconciled.push(desired);
      return play(agent.reconcileBehaviour, ctx.signal);
    },
  };
  return agent;
}

export interface FakeBuilder extends Builder {
  requests: BuildRequest[];
  behaviour: Behaviour<Artifact>;
}

export function createFakeBuilder(kind: Builder["kind"], behaviour: Behaviour<Artifact> = TEST_ARTIFACT): FakeBuilder {
  const builder: FakeBuilder = {
    kind,
    requests: [],
    behaviour,
    async build(request, ctx) {
      builder.requests.push(request);
      ctx.log.write(`build ${request.deploymentId}`);
      return play(builder.behaviour, ctx.signal);
    },
  };
  return builder;
}

export interface FakeFetcher extends SourceFetcher {
  fetched: GitSource[];
  behaviour: Behaviour<FetchedSource>;
}

export function createFakeFetcher(
  behaviour: Behaviour<FetchedSource> = {
    path: "/tmp/acorn-test/checkout",
    commitSha: "0123456789abcdef0123456789abcdef01234567",
  }
): FakeFetcher {
  const fetcher: FakeFetcher = {
    fetched: [],
    behaviour,
    async fetch(source, ctx) {
      fetcher.fetched.push(source);
      return play(fetcher.behaviour, ctx.signal);
    },
  };
  return fetcher;
}

/** Edge labeler that routes every host to the service port with a single `test.route` label. */
export function createFakeEdge(containerName = "acorn-caddy"): EdgeProvider {
  return {
    kind: "caddy",
    containerName,
    validateRoute: (): Issue[] => [],
    labelsFor: ({ route }) => ({
      ok: true,
      value: { "test.route": `${route.domains.map(domain => domain.host).join(",")}->${route.servicePort}` },
    }),
  };
}

export interface FakeRuntime extends RuntimeAdapter {
  applied: DeploymentSpec[];
  removed: RuntimeResourceRef[];
  reconciled: DesiredRuntimeState[];
}

export function createFakeRuntime(): FakeRuntime {
  const runtime: FakeRuntime = {
    kind: "docker",
    applied: [],
    removed: [],
    reconciled: [],
    capabilities: () => ({ strategies: ["recreate"], resourceTypes: ["application", "container"], secrets: false }),
    async apply(spec) {
      runtime.applied.push(spec);
      return { networksCreated: spec.networks.map(network => network.name), edgeAttached: [], containers: [] };
    },
    async verify(spec) {
      return { healthy: true, services: spec.services.map(service => ({ service: service.key, healthy: true })) };
    },
    async status() {
      return { state: "running", services: [] };
    },
    async restart() {},
    async stop() {},
    async remove(ref) {
      runtime.removed.push(ref);
    },
    async *logs(): AsyncIterable<LogLine> {},
    async reconcile(desired) {
      runtime.reconciled.push(desired);
      return emptyReconcileReport();
    },
  };
  return runtime;
}

export interface MemoryQueue extends DeploymentQueue {
  readonly entries: QueuedDeployment[];
}

export function createMemoryQueue(): MemoryQueue {
  const entries: QueuedDeployment[] = [];
  const waiters: ((entry: QueuedDeployment) => void)[] = [];
  const push = (entry: QueuedDeployment) => {
    const waiter = waiters.shift();
    if (waiter) waiter(entry);
    else entries.push(entry);
  };
  return {
    entries,
    async enqueue(entry) {
      push(entry);
    },
    async requeue(entry, delayMs = 0) {
      setTimeout(() => push(entry), delayMs);
    },
    next({ signal, timeoutMs }) {
      const ready = entries.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise(resolve => {
        const waiter = (entry: QueuedDeployment) => {
          clearTimeout(timer);
          resolve(entry);
        };
        const done = () => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        };
        const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs);
        signal.addEventListener("abort", done, { once: true });
        waiters.push(waiter);
      });
    },
  };
}

export interface FakeContextPort {
  contexts: Map<string, DeploymentContext>;
  statuses: Map<string, ResourceStatus[]>;
  load(resourceId: string): Promise<DeploymentContext>;
  setResourceStatus(resourceId: string, status: ResourceStatus): Promise<void>;
}

export function createFakeContextPort(...contexts: DeploymentContext[]): FakeContextPort {
  const port: FakeContextPort = {
    contexts: new Map(contexts.map(context => [context.resource.id, context])),
    statuses: new Map(),
    async load(resourceId) {
      const context = port.contexts.get(resourceId);
      if (!context) throw new AcornError("RESOURCE_NOT_FOUND", `Resource ${resourceId} not found`);
      return structuredClone(context);
    },
    async setResourceStatus(resourceId, status) {
      port.statuses.set(resourceId, [...(port.statuses.get(resourceId) ?? []), status]);
    },
  };
  return port;
}

export interface FakeWorkspace {
  paasYaml: string | null;
  logs: Map<string, string[]>;
  cleaned: string[];
  workdir(deploymentId: string): string;
  readPaasYaml(source: FetchedSource): Promise<string | null>;
  buildLog(deploymentId: string): { write(line: string): void };
  cleanup(deploymentId: string): Promise<void>;
}

export function createFakeWorkspace(paasYaml: string | null = null): FakeWorkspace {
  const workspace: FakeWorkspace = {
    paasYaml,
    logs: new Map(),
    cleaned: [],
    workdir: deploymentId => `/tmp/acorn-test/builds/${deploymentId}`,
    readPaasYaml: async () => workspace.paasYaml,
    buildLog: deploymentId => ({
      write(line) {
        workspace.logs.set(deploymentId, [...(workspace.logs.get(deploymentId) ?? []), line]);
      },
    }),
    async cleanup(deploymentId) {
      workspace.cleaned.push(deploymentId);
    },
  };
  return workspace;
}

/**
 * Configuration engine without merge rules, for pipeline tests while project-config (lot E) is a
 * stub. Structurally matches core's ConfigEngine.
 */
export function createFakeConfigEngine() {
  return {
    parsePaasYaml(text: string): Result<PaasConfigV1, Issue[]> {
      const value = Bun.YAML.parse(text) as PaasConfigV1 | null;
      return value && value.version === 1
        ? { ok: true, value }
        : { ok: false, error: [{ path: "/version", code: "INVALID_PAAS_CONFIG", message: "version must be 1" }] };
    },
    resolve(input: ResolveInput): ResolveResult {
      const config = makeEffectiveConfig(input);
      const healthCheck = input.paas?.services?.[input.resource.slug]?.healthCheck;
      if (healthCheck && "source" in config.resource) config.resource = { ...config.resource, healthCheck } as never;
      return { config, warnings: [] };
    },
    derive: (input: DeriveInput): DeploymentSpec => makeDeploymentSpec(input),
    hash: (spec: DeploymentSpec): string => new Bun.CryptoHasher("sha256").update(JSON.stringify(spec)).digest("hex"),
  };
}
