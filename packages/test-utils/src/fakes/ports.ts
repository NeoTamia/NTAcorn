import {
  AcornError,
  LOCAL_SERVER_ID,
  secretRefsOf,
  type AgentBuildContext,
  type AgentClient,
  type AgentRegistry,
  type AgentHealth,
  type ApplyResult,
  type Artifact,
  type BuildRequest,
  type Builder,
  type CertificateAuthority,
  type CertificateProbeResult,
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

export interface FakeAgentOptions {
  /**
   * Builders the fake agent builds with, by build type, like the LocalAgent. A type without a
   * builder answers TEST_ARTIFACT.
   */
  builders?: Partial<Record<Builder["kind"], Builder>> | undefined;
}

export interface FakeAgent extends AgentClient {
  deployed: DeploymentSpec[];
  /** What the next deploy calls do. Emits the verify step before answering. */
  behaviour: Behaviour<ApplyResult & VerifyResult>;
  /** Desired states received by reconcile. */
  reconciled: DesiredRuntimeState[];
  /** What the next reconcile calls do. */
  reconcileBehaviour: Behaviour<ReconcileReport>;
  /** Build requests received, with the credential the caller passed (tests only). */
  builds: { request: BuildRequest; credential?: string | undefined }[];
  /** Hosts of every probeCertificates call. */
  probed: string[][];
  /** Answers of probeCertificates by host. A host without an entry is `pending`. */
  certificates: Map<string, Omit<CertificateProbeResult, "host" | "checkedAt">>;
  /**
   * M5: the secret values each deploy received through `ctx.resolveSecret`, by deployment id then
   * mount key (tests only: a real agent never keeps them past the tmpfs).
   */
  secrets: Map<string, Record<string, string>>;
}

export function createFakeAgent(
  behaviour: Behaviour<ApplyResult & VerifyResult> = HEALTHY,
  options: FakeAgentOptions = {}
): FakeAgent {
  const agent: FakeAgent = {
    deployed: [],
    behaviour,
    async deploy(spec: DeploymentSpec, ctx: RuntimeContext) {
      agent.deployed.push(spec);
      if (ctx.resolveSecret) {
        const values: Record<string, string> = {};
        for (const { key, ref } of secretRefsOf(spec)) values[key] = await ctx.resolveSecret.resolve(ref);
        agent.secrets.set(spec.deploymentId, values);
      }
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
    builds: [],
    async build(request: BuildRequest, ctx: AgentBuildContext): Promise<Artifact> {
      agent.builds.push({ request, credential: ctx.credential });
      const builder = options.builders?.[request.build.type as Builder["kind"]];
      if (builder) return builder.build(request, { signal: ctx.signal, log: ctx.log });
      ctx.log.write(`build ${request.deploymentId}`);
      return play(TEST_ARTIFACT, ctx.signal);
    },
    probed: [],
    certificates: new Map(),
    secrets: new Map(),
    async probeCertificates(hosts) {
      agent.probed.push(hosts);
      const checkedAt = new Date().toISOString();
      return hosts.map(host => ({ state: "pending", ...agent.certificates.get(host), host, checkedAt }));
    },
  };
  return agent;
}

export interface FakeAgentRegistry extends AgentRegistry {
  /** Agents by server id. The local server has the agent given at creation. */
  agents: Map<string, AgentClient>;
  /** Server of each environment; an environment without an entry is on the local server. */
  environments: Map<string, string>;
  /** Servers whose agent throws AGENT_UNREACHABLE (I24). */
  offline: Set<string>;
  /** Server ids resolved by forServer and forEnvironment, in order. */
  resolved: string[];
}

/** Every environment on the local server by default, served by `local`. */
export function createFakeAgentRegistry(local: AgentClient = createFakeAgent()): FakeAgentRegistry {
  const registry: FakeAgentRegistry = {
    agents: new Map([[LOCAL_SERVER_ID, local]]),
    environments: new Map(),
    offline: new Set(),
    resolved: [],
    forServer(serverId) {
      registry.resolved.push(serverId);
      const agent = registry.agents.get(serverId);
      if (!agent) throw new AcornError("SERVER_NOT_FOUND", `Server ${serverId} not found`);
      if (registry.offline.has(serverId)) throw new AcornError("AGENT_UNREACHABLE", `Server ${serverId} is offline`);
      return agent;
    },
    async forEnvironment(environmentId) {
      return registry.forServer(registry.environments.get(environmentId) ?? LOCAL_SERVER_ID);
    },
  };
  return registry;
}

export interface FakeCertificateAuthority extends CertificateAuthority {
  /** Subjects of issueClient and signCsr calls, in order. */
  issued: { subject: string; sans: string[]; days?: number | undefined }[];
}

const fakePem = (label: string, body: string) => `-----BEGIN ${label}-----\n${btoa(body)}\n-----END ${label}-----\n`;

/** A CSR the fake CA accepts. */
export const fakeCsrPem = (subject: string): string => fakePem("CERTIFICATE REQUEST", subject);

/**
 * Deterministic CA without cryptography: PEMs wrap a readable body and the fingerprint is the
 * SHA-256 of the PEM text. For tests of the join and renewal flows only, never for TLS.
 */
export function createFakeCertificateAuthority(): FakeCertificateAuthority {
  let serial = 0;
  /** The expiry of each certificate signed, `days` from its signature. */
  const expiries = new Map<string, Date>();
  const ca: FakeCertificateAuthority = {
    issued: [],
    async ensure() {
      return { caCertificatePem: fakePem("CERTIFICATE", "fake-ca") };
    },
    async issueClient(subject) {
      ca.issued.push({ subject, sans: [] });
      serial += 1;
      return {
        certificatePem: fakePem("CERTIFICATE", `client:${subject}:${serial}`),
        keyPem: fakePem("PRIVATE KEY", `key:${subject}:${serial}`),
      };
    },
    async signCsr(csrPem, { subject, sans, days }) {
      if (!csrPem.includes("CERTIFICATE REQUEST"))
        throw new AcornError("VALIDATION_ERROR", "The CSR is not a PEM certificate request");
      ca.issued.push({ subject, sans, days });
      serial += 1;
      const certificatePem = fakePem("CERTIFICATE", `server:${subject}:${sans.join(",")}:${days}:${serial}`);
      expiries.set(certificatePem, new Date(Date.now() + days * 86_400_000));
      return certificatePem;
    },
    fingerprint: certificatePem => new Bun.CryptoHasher("sha256").update(certificatePem).digest("hex"),
    notAfter(certificatePem) {
      const expiry = expiries.get(certificatePem);
      if (!expiry) throw new AcornError("VALIDATION_ERROR", "This fake CA did not sign the certificate");
      return expiry;
    },
  };
  return ca;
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
  /** The credential of each fetch, in order (M3). */
  credentials: ({ username: string; token: string } | undefined)[];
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
    credentials: [],
    behaviour,
    async fetch(source, ctx) {
      fetcher.fetched.push(source);
      fetcher.credentials.push(ctx.credential);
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
