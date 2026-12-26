import { join } from "node:path";
import {
  AcornError,
  LABELS,
  PLATFORM_NETWORK,
  acornLabels,
  deliveredSecrets,
  isManagedBy,
  runtimeProjectName,
  hex,
  withServerLabels,
  withServerState,
  type ConfigEmitter,
  type DeliveredSecret,
  type DeploymentSecretFiles,
  type DeploymentSpec,
  type Issue,
  type DesiredRuntimeState,
  type EmittedSecrets,
  type EdgeProvider,
  type LogLine,
  type ReconcileReport,
  type RuntimeAdapter,
  type RuntimeContext,
  type RuntimeEvent,
  type RuntimeResourceRef,
  type RuntimeStatus,
  type ServiceSpec,
  type VerifyResult,
} from "@neotamia/ntacorn-contracts";
import { createComposeCli, type ComposeRunner } from "../compose";
import { createEngineClient, engineStep, splitTimestamp, type EngineClient, type Labels } from "../engine";
import type { ComposeFile } from "../emitter/types";
import { createNetworkManager } from "../network";
import {
  PROBE_LABEL,
  createProbeRunner,
  healthTiming,
  waitDockerHealth,
  waitProbeHealth,
  waitRunning,
  type ProbeRunner,
  type ServiceHealth,
} from "../probe";
import {
  COMPOSE_PROJECT_LABEL,
  assertInstance,
  labelFilter,
  managedContainers,
  projectOf,
  mergeStreams,
  networksOf,
  ownerOf,
  projectContainers,
  serviceOf,
} from "./support";

// Lot B: Docker RuntimeAdapter (NTA-23, NTA-80). Transport agnostic: the M2 agent reuses it as is.

export interface DockerRuntimeOptions {
  /** Default /var/run/docker.sock. */
  socketPath?: string | undefined;
  edge: EdgeProvider;
  emitter: ConfigEmitter<ComposeFile>;
  instanceId: string;
  /** ACORN_STATE_DIR. Compose runs in `<stateDir>/runtime/<runtimeProject>`. */
  stateDir: string;
  /**
   * Server this runtime runs for (M2, I25). The runtime then puts the server label on everything it
   * creates, and only lists, reconciles and removes the objects of its instance and of this server;
   * for the local server, objects without a server label stay its own (isOnServer). Specs, desired
   * states and references naming another server are refused. Without it, every object of the
   * instance is the runtime's own, as in M1.
   */
  serverId?: string | undefined;
  /** How long a service without health check must keep running to be healthy. Default 10s. */
  startupDelayMs?: number | undefined;
  /** Image of the http and tcp probes, pinned by digest. */
  probeImage?: string | undefined;
  /** Replaces the Engine API client (tests). */
  engine?: EngineClient | undefined;
  /** Replaces the `docker compose` CLI wrapper (tests). */
  compose?: ComposeRunner | undefined;
  /** Replaces the probe container runner (tests). */
  probes?: ProbeRunner | undefined;
  /**
   * M5-A: the node's tmpfs of secret files (`createSecretFileStore` of @neotamia/ntacorn-secrets).
   * Without it, a spec with a `file` secret is refused; `env` secrets still go into the environment.
   */
  secretFiles?: DeploymentSecretFiles | undefined;
  /**
   * M5-D: the redactor of a deployment's secret values (`createRedactor`), applied to the events of
   * apply and verify and to the container logs. Without it, nothing is redacted.
   */
  redactor?: ((values: readonly string[]) => LineRedactor) | undefined;
  /**
   * NTA-119: checks the edge labels of a service with custom labels against the edge's Caddy
   * (`createCaddyLabelCheck` of @neotamia/ntacorn-edge-caddy/labels-check) before Compose starts
   * it, so that a label Caddy cannot load never freezes the edge of every tenant. Without it,
   * custom labels are only checked by the label generator.
   */
  edgeLabelCheck?: ((labels: Readonly<Record<string, string>>) => Promise<Issue[]>) | undefined;
}

export interface LineRedactor {
  redact(line: string): string;
}

const IDENTITY: LineRedactor = { redact: line => line };

const DEFAULT_STARTUP_DELAY_MS = 10_000;

/**
 * Edge labels (caddy-docker-proxy's prefix, `caddy` and `caddy_<n>`). caddy-docker-proxy reads them on
 * every container of the daemon, and a container inherits the labels of its image: only the labels
 * the emitter writes may route (I10, security review).
 */
const EDGE_LABEL = /^caddy(?:$|[._])/;

function foreignEdgeLabels(labels: Labels | null | undefined, emitted: Labels): string[] {
  return Object.entries(labels ?? {})
    .filter(([key, value]) => EDGE_LABEL.test(key) && emitted[key] !== value)
    .map(([key]) => key)
    .toSorted();
}

const edgeLabelConflict = (service: string, keys: string[]) =>
  new AcornError(
    "EDGE_LABEL_CONFLICT",
    `The image of ${service} carries edge labels (${keys.slice(0, 5).join(", ")}): only NTAcorn routes traffic`,
    { service }
  );

const step = (ctx: RuntimeContext, name: string, message: string) =>
  ctx.emit({ type: "step", message, data: { step: name } });

function emptyReport(): ReconcileReport {
  return {
    networksCreated: [],
    networksRemoved: [],
    edgeAttached: [],
    edgeDetached: [],
    orphanProjectsRemoved: [],
    errors: [],
  };
}

function reportError(report: ReconcileReport, error: unknown): void {
  report.errors.push(
    error instanceof AcornError
      ? { code: error.code, message: error.message }
      : { code: "INTERNAL_ERROR", message: "Unexpected reconcile failure" }
  );
}

/** Networks the edge must reach: those of every exposed service. */
function exposedNetworks(spec: DeploymentSpec): string[] {
  const names = new Map(spec.networks.map(network => [network.key, network.name]));
  const exposed = new Set<string>();
  for (const service of spec.services)
    if (service.edge)
      for (const entry of service.networks) {
        const name = names.get(entry.key);
        if (name) exposed.add(name);
      }
  return [...exposed];
}

function scopeFromName(name: string): "environment" | "project" {
  return name.startsWith("acorn-p-") ? "project" : "environment";
}

/** An event with its message and string data redacted (M5-D). */
function redactEvent(event: RuntimeEvent, redactor: LineRedactor): RuntimeEvent {
  return {
    ...event,
    message: redactor.redact(event.message),
    ...(event.data
      ? {
          data: Object.fromEntries(
            Object.entries(event.data).map(([key, value]) => [
              key,
              typeof value === "string" ? redactor.redact(value) : value,
            ])
          ),
        }
      : {}),
  };
}

export function createDockerRuntime(options: DockerRuntimeOptions): RuntimeAdapter {
  const { instanceId, edge, emitter, serverId, secretFiles } = options;
  const owns = ownerOf(instanceId, serverId);
  const engine = options.engine ?? createEngineClient({ socketPath: options.socketPath });
  const compose =
    options.compose ?? createComposeCli({ socketPath: options.socketPath, workdir: join(options.stateDir, "runtime") });
  const probes = options.probes ?? createProbeRunner(engine, options.probeImage);
  const networks = createNetworkManager(engine, instanceId, serverId);
  const startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
  const edgeName = edge.containerName;

  async function ping(signal: AbortSignal): Promise<void> {
    await engineStep("RUNTIME_UNAVAILABLE", "The Docker engine is not answering", {}, () => engine.ping(signal));
  }

  function assertServer(actual: string | undefined, what: string): void {
    if (serverId !== undefined && actual !== undefined && actual !== serverId)
      throw new AcornError("VALIDATION_ERROR", `The ${what} belongs to another server`, { serverId: actual });
  }

  /** The spec as this runtime applies it: checked, then stamped with the server label. */
  function prepareSpec(spec: DeploymentSpec): DeploymentSpec {
    checkSpec(spec);
    if (serverId === undefined) return spec;
    for (const labels of [...spec.services, ...spec.networks, ...spec.volumes].map(entry => entry.labels))
      assertServer(labels[LABELS.server], "deployment spec");
    return withServerLabels(spec, serverId);
  }

  function checkRef(ref: RuntimeResourceRef): void {
    assertInstance(instanceId, ref.instanceId, "resource reference");
    assertServer(ref.serverId, "resource reference");
  }

  function checkSpec(spec: DeploymentSpec): void {
    assertInstance(instanceId, spec.instanceId, "deployment spec");
    if (spec.runtimeProject !== runtimeProjectName(spec.resource.id))
      throw new AcornError("VALIDATION_ERROR", "runtimeProject must derive from the resource id");
  }

  const redactorOf = (values: readonly string[]): LineRedactor =>
    values.length > 0 && options.redactor ? options.redactor(values) : IDENTITY;

  /** The context with its events redacted, when the deployment has secrets (M5-D). */
  function redacting(ctx: RuntimeContext, secrets: readonly DeliveredSecret[]): RuntimeContext {
    const redactor = redactorOf(secrets.map(secret => secret.value));
    if (redactor === IDENTITY) return ctx;
    return { ...ctx, emit: event => ctx.emit(redactEvent(event, redactor)) };
  }

  /** M5-D: the values of the last deployment applied per resource, for its logs without a tmpfs read. */
  const applied = new Map<string, { deploymentId: string; values: string[] }>();

  /**
   * M5-A: the secrets of the spec. The deployment's tmpfs directory gets every value, `env` ones
   * included, so the node still redacts its logs after a restart of its process (M5-D); only the
   * `file` targets are mounted. `env` values also go into the Compose file, which reaches Compose on
   * stdin. Without a secrets directory, `env` secrets are still injected but `file` ones refused.
   */
  async function prepareSecrets(
    spec: DeploymentSpec,
    secrets: readonly DeliveredSecret[]
  ): Promise<EmittedSecrets | undefined> {
    if (secrets.length === 0) return undefined;
    const values = Object.fromEntries(secrets.map(secret => [secret.key, secret.value]));
    if (!secretFiles) {
      if (spec.secrets.some(secret => secret.target.kind === "file"))
        throw new AcornError("UNSUPPORTED", "Secret files need a secrets directory on this node");
      return { values, files: {} };
    }
    const files = await secretFiles.write({ deploymentId: spec.deploymentId, resourceId: spec.resource.id }, secrets);
    return { values, files };
  }

  async function ensureVolume(spec: DeploymentSpec, volume: DeploymentSpec["volumes"][number]): Promise<void> {
    const existing = await engineStep(
      "RUNTIME_APPLY_FAILED",
      `Could not inspect volume ${volume.name}`,
      { volume: volume.name },
      () => engine.inspectVolume(volume.name)
    );
    if (existing) {
      if (isManagedBy(existing.Labels ?? undefined, instanceId) && !owns(existing.Labels ?? undefined))
        throw new AcornError("RUNTIME_APPLY_FAILED", `Volume ${volume.name} belongs to another server`, {
          volume: volume.name,
        });
      if (!isManagedBy(existing.Labels ?? undefined, instanceId))
        throw new AcornError(
          "RUNTIME_APPLY_FAILED",
          `Volume ${volume.name} exists but is not managed by this NTAcorn instance`,
          {
            volume: volume.name,
          }
        );
      return;
    }
    const labels: Labels = {
      ...acornLabels({
        instanceId,
        kind: "volume",
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId: spec.resource.id,
        serverId,
      }),
      ...volume.labels,
      [LABELS.volumeRetention]: volume.retention,
      [LABELS.managed]: "true",
      [LABELS.instance]: instanceId,
    };
    await engineStep("RUNTIME_APPLY_FAILED", `Could not create volume ${volume.name}`, { volume: volume.name }, () =>
      engine.createVolume({ Name: volume.name, Labels: labels })
    );
  }

  async function verifyService(
    spec: DeploymentSpec,
    service: ServiceSpec,
    ctx: RuntimeContext
  ): Promise<ServiceHealth> {
    const [container] = await managedContainers(engine, owns, spec.runtimeProject, service.key);
    if (!container) return { healthy: false, message: "no container" };
    const check = service.healthCheck;
    if (!check) return waitRunning(engine, container.Id, startupDelayMs, ctx.signal);
    if (check.type === "command") return waitDockerHealth(engine, container.Id, healthTiming(check), ctx.signal);
    const attachment = service.networks[0];
    const network = spec.networks.find(entry => entry.key === attachment?.key);
    const port =
      check.type === "tcp"
        ? check.port
        : (check.port ??
          service.edge?.servicePort ??
          service.ports.find(entry => entry.protocol === "http")?.containerPort);
    if (!attachment || !network || port === undefined) return { healthy: false, message: "nothing to probe" };
    return waitProbeHealth({
      engine,
      probes,
      containerId: container.Id,
      check,
      network: network.name,
      host: attachment.aliases[0] ?? service.key,
      port,
      labels: acornLabels({
        instanceId,
        kind: "service",
        projectId: spec.project.id,
        environmentId: spec.environment.id,
        resourceId: spec.resource.id,
        deploymentId: spec.deploymentId,
        serverId,
      }),
      signal: ctx.signal,
    });
  }

  async function removeContainers(ids: string[], project: string): Promise<void> {
    for (const id of ids)
      await engineStep("RUNTIME_APPLY_FAILED", `Could not remove a container of ${project}`, { project }, () =>
        engine.removeContainer(id, { force: true })
      );
  }

  return {
    kind: "docker",
    capabilities: () => ({ strategies: ["recreate"], resourceTypes: ["application", "container"], secrets: true }),

    async apply(input, outer) {
      const spec = prepareSpec(input);
      const secrets = await deliveredSecrets(spec, outer.resolveSecret);
      const ctx = redacting(outer, secrets);
      await ping(ctx.signal);
      const project = spec.runtimeProject;

      step(ctx, "networks", "Ensuring networks");
      const networksCreated: string[] = [];
      for (const network of spec.networks)
        if ((await networks.ensure({ name: network.name, labels: network.labels })).created)
          networksCreated.push(network.name);

      step(ctx, "volumes", "Ensuring volumes");
      for (const volume of spec.volumes) await ensureVolume(spec, volume);

      const edgeAttached: string[] = [];
      const exposed = exposedNetworks(spec);
      if (exposed.length > 0) {
        step(ctx, "edge", `Attaching ${edgeName}`);
        await networks.requireEdge(edgeName);
        for (const network of exposed) if (await networks.attach(network, edgeName)) edgeAttached.push(network);
      }

      const before = await projectContainers(engine, project);
      if (before.some(container => !owns(container.Labels ?? undefined)))
        throw new AcornError(
          "RUNTIME_APPLY_FAILED",
          `Compose project ${project} holds containers this instance does not manage`,
          {
            project,
          }
        );
      const previousNetworks = new Set(before.flatMap(networksOf));

      const emitted = await prepareSecrets(spec, secrets);
      const file = emitter.emit(spec, { edge, ...(emitted ? { secrets: emitted } : {}) });
      // An image is refused before it runs when it carries edge labels; the builders pulled or built
      // it on this node, so it is normally present (else the containers are checked below).
      for (const [key, service] of Object.entries(file.services)) {
        const image = await engineStep(
          "RUNTIME_APPLY_FAILED",
          `Could not inspect the image of ${key}`,
          { project },
          () => engine.inspectImage(service.image)
        );
        const inherited = foreignEdgeLabels(image?.Config?.Labels, {});
        if (inherited.length > 0) throw edgeLabelConflict(key, inherited);
      }
      if (options.edgeLabelCheck)
        for (const service of spec.services) {
          if (Object.keys(service.edge?.customLabels ?? {}).length === 0) continue;
          const labels = Object.fromEntries(
            Object.entries(file.services[service.key]?.labels ?? {}).filter(([key]) => EDGE_LABEL.test(key))
          );
          const issues = await options.edgeLabelCheck(labels);
          if (issues.length > 0)
            throw new AcornError(
              "EDGE_LABEL_CONFLICT",
              `The custom labels of ${service.key} cannot be loaded: ${issues[0]?.message ?? "refused by the edge"}`,
              { service: service.key }
            );
        }
      if (ctx.signal.aborted) throw ctx.signal.reason;
      step(ctx, "compose", `Starting ${project}`);
      await compose.up({
        project,
        file,
        signal: ctx.signal,
        onOutput: line => ctx.emit({ type: "log", message: line.slice(0, 1000) }),
      });

      const after = (await projectContainers(engine, project)).filter(container => owns(container.Labels ?? undefined));
      for (const container of after) {
        const key = serviceOf(container);
        const foreign = foreignEdgeLabels(container.Labels, file.services[key]?.labels ?? {});
        if (foreign.length === 0) continue;
        await removeContainers(
          after.map(entry => entry.Id),
          project
        );
        throw edgeLabelConflict(key, foreign);
      }
      const byService = new Map(after.map(container => [serviceOf(container), container]));
      const networkNames = new Map(spec.networks.map(network => [network.key, network.name]));
      for (const service of spec.services) {
        const container = byService.get(service.key);
        if (!container)
          throw new AcornError("RUNTIME_APPLY_FAILED", `Service ${service.key} has no container after apply`, {
            project,
            service: service.key,
          });
        const attached = networksOf(container);
        const missing = service.networks
          .map(entry => networkNames.get(entry.key))
          .filter((name): name is string => name !== undefined && !attached.includes(name));
        if (missing.length > 0)
          throw new AcornError(
            "RUNTIME_APPLY_FAILED",
            `Service ${service.key} is not attached to ${missing.join(", ")}`,
            {
              project,
              service: service.key,
            }
          );
      }

      // Scope migration (NTA-80): the containers now run on the target networks, so the networks
      // they left are released. A run interrupted before this point is completed by the next apply
      // or by reconcile, which releases unused managed networks.
      const target = new Set(spec.networks.map(network => network.name));
      for (const network of previousNetworks)
        if (!target.has(network) && network !== PLATFORM_NETWORK) {
          const released = await networks.release(network, edgeName);
          if (released.removed) step(ctx, "networks", `Removed network ${network}`);
        }

      // M5-A: the previous deployments of the resource are replaced, so their secret files go.
      if (secretFiles) await secretFiles.retain(spec.resource.id, spec.deploymentId);
      applied.set(spec.resource.id, { deploymentId: spec.deploymentId, values: secrets.map(secret => secret.value) });

      return {
        networksCreated,
        edgeAttached,
        containers: spec.services.map(service => ({
          service: service.key,
          containerId: byService.get(service.key)?.Id ?? "",
        })),
      };
    },

    async verify(input, outer): Promise<VerifyResult> {
      const spec = prepareSpec(input);
      const ctx = outer.resolveSecret ? redacting(outer, await deliveredSecrets(spec, outer.resolveSecret)) : outer;
      const services = await Promise.all(
        spec.services.map(async service => {
          const health = await verifyService(spec, service, ctx);
          ctx.emit({
            type: health.healthy ? "log" : "warning",
            message: `${service.key}: ${health.message}`,
            data: { service: service.key, healthy: health.healthy },
          });
          return { service: service.key, healthy: health.healthy, message: health.message };
        })
      );
      return { healthy: services.every(service => service.healthy), services };
    },

    async status(ref): Promise<RuntimeStatus> {
      checkRef(ref);
      const containers = await managedContainers(engine, owns, projectOf(ref));
      if (containers.length === 0) return { state: "missing", services: [] };
      const services: RuntimeStatus["services"] = [];
      for (const container of containers) {
        const inspect = await engine.inspectContainer(container.Id);
        const health = inspect?.State.Health?.Status ?? "none";
        services.push({ service: serviceOf(container), state: inspect?.State.Status ?? container.State, health });
      }
      const running = services.filter(service => service.state === "running");
      let state: RuntimeStatus["state"];
      if (services.some(service => service.state === "restarting" || service.health === "unhealthy"))
        state = "unhealthy";
      else if (running.length === 0)
        state = services.some(service => service.state === "created") ? "starting" : "stopped";
      else if (running.length < services.length) state = "unhealthy";
      else state = running.some(service => service.health === "starting") ? "starting" : "running";
      const labels = containers[0]?.Labels ?? {};
      const revision = Number(labels[LABELS.revision]);
      return {
        state,
        ...(labels[LABELS.deployment] ? { deploymentId: labels[LABELS.deployment] } : {}),
        ...(Number.isInteger(revision) && revision > 0 ? { revision } : {}),
        services,
      };
    },

    async restart(ref) {
      checkRef(ref);
      for (const container of await managedContainers(engine, owns, projectOf(ref)))
        await engineStep(
          "RUNTIME_APPLY_FAILED",
          "Could not restart a container",
          { service: serviceOf(container) },
          () => engine.restartContainer(container.Id)
        );
    },

    async stop(ref) {
      checkRef(ref);
      for (const container of await managedContainers(engine, owns, projectOf(ref)))
        if (container.State === "running" || container.State === "restarting")
          await engineStep(
            "RUNTIME_APPLY_FAILED",
            "Could not stop a container",
            { service: serviceOf(container) },
            () => engine.stopContainer(container.Id)
          );
    },

    async remove(ref, removeOptions) {
      checkRef(ref);
      const project = projectOf(ref);
      const containers = (await projectContainers(engine, project)).filter(container =>
        owns(container.Labels ?? undefined)
      );
      const used = new Set(containers.flatMap(networksOf));
      await removeContainers(
        containers.map(container => container.Id),
        project
      );
      for (const network of used) await networks.release(network, edgeName);
      await secretFiles?.removeResource(ref.resourceId);
      applied.delete(ref.resourceId);

      const prefix = `acorn-v-${hex(ref.resourceId)}-`;
      const volumes = await engineStep(
        "RUNTIME_APPLY_FAILED",
        "Could not list the volumes of the resource",
        { project },
        () => engine.listVolumes({ label: labelFilter(instanceId) })
      );
      for (const volume of volumes) {
        const labels = volume.Labels ?? undefined;
        if (!owns(labels)) continue;
        if (labels?.[LABELS.resource] !== ref.resourceId && !volume.Name.startsWith(prefix)) continue;
        // A volume without retention label is kept: losing data is the worse mistake.
        const disposable = removeOptions.volumes === "delete-all" || labels?.[LABELS.volumeRetention] === "delete";
        if (disposable)
          await engineStep(
            "RUNTIME_APPLY_FAILED",
            `Could not remove volume ${volume.Name}`,
            { volume: volume.Name },
            () => engine.removeVolume(volume.Name)
          );
      }
    },

    async *logs(ref, logOptions): AsyncGenerator<LogLine> {
      checkRef(ref);
      const containers = await managedContainers(engine, owns, projectOf(ref), logOptions.service);
      if (containers.length === 0) return;
      const controller = new AbortController();
      const since = logOptions.since ? Math.floor(Date.parse(logOptions.since) / 1000) : undefined;
      // M5-D: each container's lines are redacted with the secrets of the deployment it runs: the
      // ones this runtime applied, else those of its tmpfs directory (after a restart of the node's
      // process), which holds `env` secrets too.
      const redactors = new Map<string, Promise<LineRedactor>>();
      const redactorFor = (deploymentId: string | undefined): Promise<LineRedactor> => {
        if (!deploymentId || !options.redactor) return Promise.resolve(IDENTITY);
        const known = applied.get(ref.resourceId);
        if (known?.deploymentId === deploymentId) return Promise.resolve(redactorOf(known.values));
        if (!secretFiles) return Promise.resolve(IDENTITY);
        let redactor = redactors.get(deploymentId);
        if (!redactor) {
          redactor = secretFiles.read(deploymentId).then(
            secrets => redactorOf((secrets ?? []).map(secret => secret.value)),
            () => IDENTITY
          );
          redactors.set(deploymentId, redactor);
        }
        return redactor;
      };
      const sources = containers.map(container =>
        (async function* (): AsyncGenerator<LogLine> {
          const service = serviceOf(container);
          const redactor = await redactorFor(container.Labels?.[LABELS.deployment]);
          const chunks = engine.containerLogs(
            container.Id,
            { follow: logOptions.follow ?? false, tail: logOptions.tail, since, timestamps: true },
            controller.signal
          );
          for await (const chunk of chunks) {
            const { at, text } = splitTimestamp(chunk.line);
            yield { at: at ?? new Date().toISOString(), stream: chunk.stream, service, line: redactor.redact(text) };
          }
        })()
      );
      yield* mergeStreams(sources, () => controller.abort());
    },

    async reconcile(input: DesiredRuntimeState, ctx) {
      assertInstance(instanceId, input.instanceId, "desired state");
      assertServer(input.serverId, "desired state");
      const desired = serverId === undefined ? input : withServerState(input, serverId);
      const report = emptyReport();
      await ping(ctx.signal);
      // An incomplete desired state only repairs: what looks orphan may belong to a deployment the
      // control plane could not read, so nothing is removed or detached.
      const partial = desired.partial === true;
      if (partial)
        ctx.emit({ type: "warning", message: "Partial desired state: nothing is removed", data: { step: "orphans" } });

      // 1. Compose projects of this instance that no active deployment wants any more, and probe
      // containers left behind by an interrupted verification (removed even from a partial state).
      step(ctx, "orphans", "Removing orphan projects");
      const wanted = new Set(desired.deployments.map(spec => spec.runtimeProject));
      try {
        const containers = await engineStep("RUNTIME_UNAVAILABLE", "Could not list the managed containers", {}, () =>
          engine.listContainers({ all: true, filters: { label: labelFilter(instanceId) } })
        );
        const orphans = new Map<string, string[]>();
        for (const container of containers) {
          if (!owns(container.Labels ?? undefined)) continue;
          const project = container.Labels?.[COMPOSE_PROJECT_LABEL];
          const key = project ?? (container.Labels?.[PROBE_LABEL] ? "" : undefined);
          if (key === undefined || wanted.has(key) || (partial && key !== "")) continue;
          orphans.set(key, [...(orphans.get(key) ?? []), container.Id]);
        }
        for (const [project, ids] of orphans) {
          if (ctx.signal.aborted) throw ctx.signal.reason;
          try {
            await removeContainers(ids, project || "probes");
            if (project) report.orphanProjectsRemoved.push(project);
          } catch (error) {
            reportError(report, error);
          }
        }
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        reportError(report, error);
      }

      // 2. Desired networks exist, with the edge attached where wanted and only there.
      step(ctx, "networks", "Reconciling networks");
      const specs = new Map(desired.deployments.flatMap(spec => spec.networks.map(network => [network.name, network])));
      const edgeWanted = new Map(desired.networks.map(network => [network.name, network.edge]));
      for (const spec of desired.deployments) for (const name of exposedNetworks(spec)) edgeWanted.set(name, true);
      for (const name of specs.keys()) if (!edgeWanted.has(name)) edgeWanted.set(name, false);
      edgeWanted.delete(PLATFORM_NETWORK);

      let edgeReady = false;
      if ([...edgeWanted.values()].some(Boolean))
        try {
          await networks.requireEdge(edgeName);
          edgeReady = true;
        } catch (error) {
          reportError(report, error);
        }

      for (const [name, wantsEdge] of edgeWanted) {
        if (ctx.signal.aborted) throw ctx.signal.reason;
        try {
          const labels =
            specs.get(name)?.labels ??
            acornLabels({ instanceId, kind: "network", networkScope: scopeFromName(name), serverId });
          if ((await networks.ensure({ name, labels })).created) report.networksCreated.push(name);
          if (wantsEdge && edgeReady && (await networks.attach(name, edgeName))) report.edgeAttached.push(name);
          if (!wantsEdge && !partial && (await networks.detach(name, edgeName))) report.edgeDetached.push(name);
        } catch (error) {
          reportError(report, error);
        }
      }

      // 3. Managed networks nobody wants: released once unused (completes interrupted migrations).
      if (partial) return report;
      try {
        for (const network of await networks.listManaged()) {
          if (edgeWanted.has(network.Name)) continue;
          try {
            const released = await networks.release(network.Name, edgeName);
            if (released.detached) report.edgeDetached.push(network.Name);
            if (released.removed) report.networksRemoved.push(network.Name);
          } catch (error) {
            reportError(report, error);
          }
        }
      } catch (error) {
        reportError(report, error);
      }
      return report;
    },
  };
}
