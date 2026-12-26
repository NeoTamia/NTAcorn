import { EngineError } from "@/engine";
import type {
  ContainerCreateBody,
  ContainerInspect,
  ContainerSummary,
  EngineClient,
  EngineFilters,
  Labels,
  LogChunk,
  NetworkInspect,
  VolumeInspect,
} from "@/engine";

// In-memory Docker Engine with the semantics the runtime relies on: unique names, 409 on duplicate
// networks, 403 when removing a network with active endpoints, label and network filters.

export interface FakeContainer {
  Id: string;
  Name: string;
  Image: string;
  Labels: Labels;
  Cmd: string[];
  status: "created" | "running" | "exited" | "restarting";
  health?: "starting" | "healthy" | "unhealthy";
  restartCount: number;
  exitCode: number;
  networks: Set<string>;
  output: LogChunk[];
}

let counter = 0;
const newId = () => `${(++counter).toString(16).padStart(12, "0")}${"f".repeat(52)}`;

function matchesLabels(labels: Labels, wanted: string[] | undefined): boolean {
  return (wanted ?? []).every(entry => {
    const [key, ...rest] = entry.split("=");
    const value = rest.join("=");
    return key !== undefined && (rest.length === 0 ? key in labels : labels[key] === value);
  });
}

export interface FakeEngine extends EngineClient {
  networks: Map<string, { Id: string; Name: string; Labels: Labels }>;
  containers: Map<string, FakeContainer>;
  volumes: Map<string, VolumeInspect & { Labels: Labels }>;
  images: Set<string>;
  /** Labels of an image, which its containers inherit. */
  imageLabels: Map<string, Labels>;
  calls: string[];
  /** Exit code and output of a started container, by command (probes). */
  onStart?: (container: FakeContainer) => { exitCode: number; output?: string } | undefined;
  reachable: boolean;
  addContainer(input: Partial<FakeContainer> & { Name: string }): FakeContainer;
  find(nameOrId: string): FakeContainer | undefined;
}

export function createFakeEngine(): FakeEngine {
  const engine: FakeEngine = {
    networks: new Map(),
    containers: new Map(),
    volumes: new Map(),
    images: new Set(),
    imageLabels: new Map(),
    calls: [],
    reachable: true,

    addContainer(input) {
      const container: FakeContainer = {
        Id: newId(),
        Image: "fake:latest",
        Labels: {},
        Cmd: [],
        status: "running",
        restartCount: 0,
        exitCode: 0,
        networks: new Set(),
        output: [],
        ...input,
      };
      engine.containers.set(container.Id, container);
      return container;
    },
    find(nameOrId) {
      return (
        engine.containers.get(nameOrId) ??
        [...engine.containers.values()].find(container => container.Name === nameOrId)
      );
    },

    async ping() {
      engine.calls.push("ping");
      if (!engine.reachable) throw new EngineError("ping", 500, "down");
    },
    async version() {
      return { Version: "29.0.0-fake", ApiVersion: "1.52" };
    },

    async listNetworks(filters?: EngineFilters) {
      return [...engine.networks.values()]
        .filter(network => matchesLabels(network.Labels, filters?.label))
        .map(network => ({ ...network, Containers: null }));
    },
    async inspectNetwork(name): Promise<NetworkInspect | null> {
      const network = engine.networks.get(name);
      if (!network) return null;
      const attached = [...engine.containers.values()].filter(
        container => container.networks.has(name) && container.status === "running"
      );
      return {
        ...network,
        Containers: Object.fromEntries(attached.map(container => [container.Id, { Name: container.Name }])),
      };
    },
    async createNetwork(body) {
      engine.calls.push(`network create ${body.Name}`);
      if (engine.networks.has(body.Name)) throw new EngineError("network create", 409, "network already exists");
      const network = { Id: newId(), Name: body.Name, Labels: { ...body.Labels } };
      engine.networks.set(body.Name, network);
      return { Id: network.Id };
    },
    async removeNetwork(name) {
      engine.calls.push(`network remove ${name}`);
      if (!engine.networks.has(name)) throw new EngineError("network remove", 404, "no such network");
      const active = [...engine.containers.values()].some(
        container => container.networks.has(name) && container.status === "running"
      );
      if (active) throw new EngineError("network remove", 403, "network has active endpoints");
      engine.networks.delete(name);
      for (const container of engine.containers.values()) container.networks.delete(name);
    },
    async connectNetwork(network, name) {
      engine.calls.push(`network connect ${network} ${name}`);
      const container = engine.find(name);
      if (!engine.networks.has(network) || !container) throw new EngineError("network connect", 404, "not found");
      if (container.networks.has(network)) throw new EngineError("network connect", 403, "endpoint already exists");
      container.networks.add(network);
    },
    async disconnectNetwork(network, name) {
      engine.calls.push(`network disconnect ${network} ${name}`);
      const container = engine.find(name);
      if (!container?.networks.has(network)) throw new EngineError("network disconnect", 404, "not connected");
      container.networks.delete(network);
    },

    async listVolumes(filters) {
      return [...engine.volumes.values()].filter(volume => matchesLabels(volume.Labels, filters?.label));
    },
    async inspectVolume(name) {
      return engine.volumes.get(name) ?? null;
    },
    async createVolume(body) {
      engine.calls.push(`volume create ${body.Name}`);
      const volume = { Name: body.Name, Labels: { ...body.Labels } };
      engine.volumes.set(body.Name, volume);
      return volume;
    },
    async removeVolume(name) {
      engine.calls.push(`volume remove ${name}`);
      if (!engine.volumes.delete(name)) throw new EngineError("volume remove", 404, "no such volume");
    },

    async listContainers(options = {}): Promise<ContainerSummary[]> {
      return [...engine.containers.values()]
        .filter(container => options.all || container.status === "running")
        .filter(container => matchesLabels(container.Labels, options.filters?.label))
        .filter(container => (options.filters?.network ?? []).every(network => container.networks.has(network)))
        .map(container => ({
          Id: container.Id,
          Names: [`/${container.Name}`],
          Image: container.Image,
          State: container.status,
          Labels: container.Labels,
          NetworkSettings: { Networks: Object.fromEntries([...container.networks].map(network => [network, {}])) },
        }));
    },
    async inspectContainer(nameOrId): Promise<ContainerInspect | null> {
      const container = engine.find(nameOrId);
      if (!container) return null;
      return {
        Id: container.Id,
        Name: `/${container.Name}`,
        RestartCount: container.restartCount,
        Config: { Labels: container.Labels, Tty: false, Image: container.Image },
        State: {
          Status: container.status,
          Running: container.status === "running",
          Restarting: container.status === "restarting",
          ExitCode: container.exitCode,
          Health: container.health ? { Status: container.health } : null,
        },
        NetworkSettings: { Networks: Object.fromEntries([...container.networks].map(network => [network, {}])) },
      };
    },
    async createContainer(name, body: ContainerCreateBody) {
      engine.calls.push(`container create ${name}`);
      if (engine.find(name)) throw new EngineError("container create", 409, "name in use");
      const network = body.HostConfig?.NetworkMode;
      if (network && !engine.networks.has(network)) throw new EngineError("container create", 404, "no such network");
      const container = engine.addContainer({
        Name: name,
        Image: body.Image,
        Labels: { ...body.Labels },
        Cmd: body.Cmd ?? [],
        status: "created",
        networks: new Set(network ? [network] : []),
      });
      return { Id: container.Id };
    },
    async startContainer(id) {
      const container = engine.find(id);
      if (!container) throw new EngineError("container start", 404, "no such container");
      const outcome = engine.onStart?.(container);
      if (outcome) {
        container.status = "exited";
        container.exitCode = outcome.exitCode;
        container.output = (outcome.output ?? "")
          .split("\n")
          .filter(Boolean)
          .map(line => ({ stream: "stderr", line }));
      } else container.status = "running";
    },
    async stopContainer(id) {
      engine.calls.push(`container stop ${id}`);
      const container = engine.find(id);
      if (!container) throw new EngineError("container stop", 404, "no such container");
      container.status = "exited";
    },
    async restartContainer(id) {
      engine.calls.push(`container restart ${id}`);
      const container = engine.find(id);
      if (!container) throw new EngineError("container restart", 404, "no such container");
      container.status = "running";
    },
    async removeContainer(id) {
      const container = engine.find(id);
      if (!container) throw new EngineError("container remove", 404, "no such container");
      engine.calls.push(`container remove ${container.Name}`);
      engine.containers.delete(container.Id);
    },
    async waitContainer(id) {
      return { StatusCode: engine.find(id)?.exitCode ?? 0 };
    },
    async *containerLogs(id) {
      yield* engine.find(id)?.output ?? [];
    },

    async inspectImage(ref) {
      if (!engine.images.has(ref)) return null;
      const labels = engine.imageLabels.get(ref);
      return labels ? { Id: ref, Config: { Labels: labels } } : { Id: ref };
    },
    async pullImage(ref) {
      engine.calls.push(`image pull ${ref}`);
      engine.images.add(ref);
    },
  };
  return engine;
}
