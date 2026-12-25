// Node checks of `GET /v1/health`: the Docker engine answers (and its version), the edge container
// runs. Two read-only Engine API calls over the Unix socket, each with a short budget.

export interface NodeHealth {
  dockerReachable: boolean;
  dockerVersion?: string | undefined;
  edgeRunning: boolean;
}

export type NodeHealthProbe = () => Promise<NodeHealth>;

const DEFAULT_SOCKET = "/var/run/docker.sock";
const TIMEOUT_MS = 3000;

async function engineGet(socketPath: string, path: string): Promise<unknown> {
  const response = await fetch(`http://docker${path}`, { unix: socketPath, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Engine API answered ${response.status}`);
  return response.json();
}

export function createNodeHealthProbe(options: {
  socketPath?: string | undefined;
  edgeContainer: string;
}): NodeHealthProbe {
  const socketPath = options.socketPath ?? DEFAULT_SOCKET;
  return async () => {
    const [version, edge] = await Promise.allSettled([
      engineGet(socketPath, "/version"),
      engineGet(socketPath, `/containers/${encodeURIComponent(options.edgeContainer)}/json`),
    ]);
    const dockerVersion = version.status === "fulfilled" ? (version.value as { Version?: unknown }).Version : undefined;
    const running =
      edge.status === "fulfilled" ? (edge.value as { State?: { Running?: unknown } }).State?.Running : false;
    return {
      dockerReachable: version.status === "fulfilled",
      ...(typeof dockerVersion === "string" ? { dockerVersion: dockerVersion.slice(0, 100) } : {}),
      edgeRunning: running === true,
    };
  };
}
