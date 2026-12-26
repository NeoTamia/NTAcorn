// Subset of the Docker Engine API objects the runtime reads or sends. Field names follow the Engine
// API (PascalCase) so the shapes stay obvious when compared with the reference documentation.

export type Labels = Record<string, string>;
/** Engine API `filters` query parameter, e.g. `{ label: ["a=b"], name: ["x"] }`. */
export type EngineFilters = Record<string, string[]>;

export interface NetworkInspect {
  Id: string;
  Name: string;
  Driver?: string;
  Labels: Labels | null;
  /** Containers currently connected (running ones only), keyed by container id. */
  Containers?: Record<string, { Name: string }> | null;
}

export interface NetworkCreateBody {
  Name: string;
  Labels: Labels;
  Driver?: string;
  Internal?: boolean;
}

export interface VolumeInspect {
  Name: string;
  Driver?: string;
  Labels: Labels | null;
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Labels: Labels | null;
  NetworkSettings?: { Networks?: Record<string, { NetworkID?: string }> | null } | null;
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  RestartCount?: number;
  Config: { Labels: Labels | null; Tty?: boolean; Image?: string };
  State: {
    Status: string;
    Running: boolean;
    Restarting?: boolean;
    ExitCode?: number;
    Health?: { Status: "starting" | "healthy" | "unhealthy" | "none" } | null;
  };
  NetworkSettings: { Networks: Record<string, { NetworkID?: string; Aliases?: string[] | null }> | null };
}

export interface ContainerCreateBody {
  Image: string;
  Cmd?: string[];
  Labels: Labels;
  HostConfig?: { NetworkMode?: string; AutoRemove?: boolean };
}

export interface ContainerLogsOptions {
  follow?: boolean;
  tail?: number;
  /** Unix seconds. */
  since?: number;
  timestamps?: boolean;
  stdout?: boolean;
  stderr?: boolean;
}

export interface LogChunk {
  stream: "stdout" | "stderr";
  line: string;
}

export interface EngineVersion {
  Version: string;
  ApiVersion: string;
}

/** What the runtime needs from the Docker Engine. Implemented over the Unix socket, faked in tests. */
export interface EngineClient {
  ping(signal?: AbortSignal): Promise<void>;
  version(): Promise<EngineVersion>;

  listNetworks(filters?: EngineFilters): Promise<NetworkInspect[]>;
  /** Null when the network does not exist. */
  inspectNetwork(name: string): Promise<NetworkInspect | null>;
  createNetwork(body: NetworkCreateBody): Promise<{ Id: string }>;
  removeNetwork(name: string): Promise<void>;
  connectNetwork(network: string, container: string): Promise<void>;
  disconnectNetwork(network: string, container: string): Promise<void>;

  listVolumes(filters?: EngineFilters): Promise<VolumeInspect[]>;
  inspectVolume(name: string): Promise<VolumeInspect | null>;
  createVolume(body: { Name: string; Labels: Labels }): Promise<VolumeInspect>;
  removeVolume(name: string): Promise<void>;

  listContainers(options?: { all?: boolean; filters?: EngineFilters }): Promise<ContainerSummary[]>;
  inspectContainer(id: string): Promise<ContainerInspect | null>;
  createContainer(name: string, body: ContainerCreateBody): Promise<{ Id: string }>;
  startContainer(id: string): Promise<void>;
  stopContainer(id: string): Promise<void>;
  restartContainer(id: string): Promise<void>;
  removeContainer(id: string, options?: { force?: boolean }): Promise<void>;
  /** Waits until the container stops and returns its exit code. */
  waitContainer(id: string, signal?: AbortSignal): Promise<{ StatusCode: number }>;
  containerLogs(id: string, options: ContainerLogsOptions, signal?: AbortSignal): AsyncIterable<LogChunk>;

  /** Null when the image is not present locally. */
  inspectImage(ref: string): Promise<ImageInspect | null>;
  pullImage(ref: string, signal?: AbortSignal): Promise<void>;
}

/** What the runtime reads of an image: its id and the labels its containers inherit. */
export interface ImageInspect {
  Id: string;
  Config?: { Labels?: Labels | null } | null;
}
