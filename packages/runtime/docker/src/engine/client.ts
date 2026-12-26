import { AcornError } from "@neotamia/ntacorn-contracts";
import { readLogStream } from "./logs";
import type {
  ContainerCreateBody,
  ContainerInspect,
  ContainerLogsOptions,
  ContainerSummary,
  EngineClient,
  EngineFilters,
  EngineVersion,
  ImageInspect,
  LogChunk,
  NetworkCreateBody,
  NetworkInspect,
  VolumeInspect,
} from "./types";

// Minimal Docker Engine API client over the Unix socket, with Bun's `fetch({ unix })`. Requests are
// unversioned so the daemon answers with its own API version; nothing here depends on how the
// runtime is reached (in-process in M1, behind the agent in M2).

export const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const MAX_REASON = 300;

/** Engine API answer outside 2xx. `reason` is the daemon message, kept for error details only. */
export class EngineError extends Error {
  override readonly name = "EngineError";
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly reason: string
  ) {
    super(`Docker engine refused ${operation} (HTTP ${status})`);
  }
}

export interface EngineClientOptions {
  socketPath?: string | undefined;
}

type Query = Record<string, string | number | boolean | undefined>;
interface RequestOptions {
  query?: Query;
  body?: unknown;
  signal?: AbortSignal | undefined;
}

function encodeQuery(query: Query | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.set(key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

const filtersQuery = (filters: EngineFilters | undefined): string | undefined =>
  filters && Object.keys(filters).length > 0 ? JSON.stringify(filters) : undefined;

async function reasonOf(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message.slice(0, MAX_REASON);
  } catch {
    // Not JSON: keep the raw text, truncated.
  }
  return text.slice(0, MAX_REASON);
}

/** Null when the Engine answers 404 (missing object). */
async function orNull<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) return null;
    throw error;
  }
}

export function createEngineClient(options: EngineClientOptions = {}): EngineClient {
  const socketPath = options.socketPath ?? DEFAULT_DOCKER_SOCKET;

  async function send(method: string, path: string, operation: string, init: RequestOptions = {}): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`http://docker${path}${encodeQuery(init.query)}`, {
        method,
        unix: socketPath,
        headers: init.body === undefined ? undefined : { "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      });
    } catch {
      if (init.signal?.aborted) throw init.signal.reason;
      throw new AcornError("RUNTIME_UNAVAILABLE", "The Docker engine is unreachable", { socketPath, operation });
    }
    if (!response.ok) throw new EngineError(operation, response.status, await reasonOf(response));
    return response;
  }

  async function json<T>(method: string, path: string, operation: string, init?: RequestOptions): Promise<T> {
    const response = await send(method, path, operation, init);
    return (await response.json()) as T;
  }

  async function empty(method: string, path: string, operation: string, init?: RequestOptions): Promise<void> {
    const response = await send(method, path, operation, init);
    await response.arrayBuffer();
  }

  const id = encodeURIComponent;

  return {
    async ping(signal) {
      await empty("GET", "/_ping", "ping", { signal });
    },
    version: () => json<EngineVersion>("GET", "/version", "version"),

    listNetworks: filters =>
      json<NetworkInspect[]>("GET", "/networks", "network list", { query: { filters: filtersQuery(filters) } }),
    inspectNetwork: name => orNull(json<NetworkInspect>("GET", `/networks/${id(name)}`, "network inspect")),
    createNetwork: (body: NetworkCreateBody) =>
      json<{ Id: string }>("POST", "/networks/create", "network create", { body }),
    removeNetwork: name => empty("DELETE", `/networks/${id(name)}`, "network remove"),
    connectNetwork: (network, container) =>
      empty("POST", `/networks/${id(network)}/connect`, "network connect", { body: { Container: container } }),
    disconnectNetwork: (network, container) =>
      empty("POST", `/networks/${id(network)}/disconnect`, "network disconnect", {
        body: { Container: container, Force: false },
      }),

    async listVolumes(filters) {
      const body = await json<{ Volumes: VolumeInspect[] | null }>("GET", "/volumes", "volume list", {
        query: { filters: filtersQuery(filters) },
      });
      return body.Volumes ?? [];
    },
    inspectVolume: name => orNull(json<VolumeInspect>("GET", `/volumes/${id(name)}`, "volume inspect")),
    createVolume: body => json<VolumeInspect>("POST", "/volumes/create", "volume create", { body }),
    removeVolume: name => empty("DELETE", `/volumes/${id(name)}`, "volume remove"),

    listContainers: (listOptions = {}) =>
      json<ContainerSummary[]>("GET", "/containers/json", "container list", {
        query: { all: listOptions.all ?? false, filters: filtersQuery(listOptions.filters) },
      }),
    inspectContainer: container =>
      orNull(json<ContainerInspect>("GET", `/containers/${id(container)}/json`, "container inspect")),
    createContainer: (name, body: ContainerCreateBody) =>
      json<{ Id: string }>("POST", "/containers/create", "container create", { query: { name }, body }),
    startContainer: container => empty("POST", `/containers/${id(container)}/start`, "container start"),
    stopContainer: container => empty("POST", `/containers/${id(container)}/stop`, "container stop"),
    restartContainer: container => empty("POST", `/containers/${id(container)}/restart`, "container restart"),
    removeContainer: (container, removeOptions = {}) =>
      empty("DELETE", `/containers/${id(container)}`, "container remove", {
        query: { force: removeOptions.force ?? false },
      }),
    waitContainer: (container, signal) =>
      json<{ StatusCode: number }>("POST", `/containers/${id(container)}/wait`, "container wait", { signal }),

    async *containerLogs(container, logOptions: ContainerLogsOptions, signal): AsyncGenerator<LogChunk> {
      const inspect = await json<ContainerInspect>("GET", `/containers/${id(container)}/json`, "container inspect");
      const response = await send("GET", `/containers/${id(container)}/logs`, "container logs", {
        query: {
          follow: logOptions.follow ?? false,
          stdout: logOptions.stdout ?? true,
          stderr: logOptions.stderr ?? true,
          timestamps: logOptions.timestamps ?? false,
          tail: logOptions.tail === undefined ? "all" : logOptions.tail,
          since: logOptions.since,
        },
        signal,
      });
      if (!response.body) return;
      yield* readLogStream(response.body, inspect.Config.Tty === true);
    },

    inspectImage: ref => orNull(json<ImageInspect>("GET", `/images/${ref}/json`, "image inspect")),
    async pullImage(ref, signal) {
      // The Engine answers 200 and reports pull failures inside the JSON progress stream.
      const response = await send("POST", "/images/create", "image pull", { query: { fromImage: ref }, signal });
      const text = await response.text();
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let message: { error?: unknown };
        try {
          message = JSON.parse(line) as typeof message;
        } catch {
          continue;
        }
        if (typeof message.error === "string")
          throw new EngineError("image pull", 500, message.error.slice(0, MAX_REASON));
      }
    },
  };
}
