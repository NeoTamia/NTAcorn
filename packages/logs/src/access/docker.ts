// The output of one container through the Docker Engine API (`GET /containers/<name>/logs`), for
// the edge's access log: acorn-caddy writes it on stdout, so neither a shared volume nor a file
// tail is needed, on the API's node as on an agent's. Without a TTY the Engine multiplexes stdout
// and stderr in frames of an 8-byte header (stream, 3 zero bytes, big-endian size) and a payload.

export interface FollowContainerOptions {
  /** ACORN_DOCKER_SOCKET. Default /var/run/docker.sock. */
  socketPath?: string | undefined;
  container: string;
  /** Seconds since the epoch; lines from that second on. */
  sinceSeconds?: number | undefined;
  /** Only this stream. Default stdout. */
  stream?: "stdout" | "stderr" | undefined;
  signal: AbortSignal;
}

export interface ContainerOutputLine {
  /** RFC 3339 timestamp of the Engine, nanoseconds included. */
  at: string;
  text: string;
}

const HEADER_SIZE = 8;
const DEFAULT_SOCKET = "/var/run/docker.sock";

/** Lines of the container's output, followed until it stops or `signal` aborts. Throws on an Engine refusal. */
export async function* followContainerOutput(options: FollowContainerOptions): AsyncGenerator<ContainerOutputLine> {
  const stream = options.stream ?? "stdout";
  const query = new URLSearchParams({
    follow: "1",
    timestamps: "1",
    stdout: stream === "stdout" ? "1" : "0",
    stderr: stream === "stderr" ? "1" : "0",
    ...(options.sinceSeconds === undefined ? {} : { since: String(Math.max(0, Math.floor(options.sinceSeconds))) }),
  });
  const response = await fetch(`http://docker/containers/${encodeURIComponent(options.container)}/logs?${query}`, {
    unix: options.socketPath ?? DEFAULT_SOCKET,
    signal: options.signal,
    // A follow stays silent as long as nobody calls the edge: Bun's idle timeout would cut it.
    timeout: false,
  } as RequestInit);
  if (!response.ok || !response.body) {
    await response.arrayBuffer().catch(() => undefined);
    throw new Error(`Docker answered HTTP ${response.status} for the logs of ${options.container}`);
  }
  const decoder = new TextDecoder();
  let pending = "";
  let buffer = new Uint8Array(0);
  let framed: boolean | undefined;
  const lines = function* (bytes: Uint8Array): Generator<ContainerOutputLine> {
    pending += decoder.decode(bytes, { stream: true });
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    for (const part of parts) {
      const text = part.replace(/\r$/, "");
      const space = text.indexOf(" ");
      if (space > 0) yield { at: text.slice(0, space), text: text.slice(space + 1) };
    }
  };
  for await (const chunk of response.body) {
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    buffer = joined;
    // A TTY container sends raw text; a multiplexed stream starts with a header (stream 0 to 2).
    if (framed === undefined && buffer.length >= HEADER_SIZE)
      framed = (buffer[0] ?? 9) <= 2 && buffer[1] === 0 && buffer[2] === 0 && buffer[3] === 0;
    if (framed === undefined) continue;
    if (!framed) {
      yield* lines(buffer);
      buffer = new Uint8Array(0);
      continue;
    }
    while (buffer.length >= HEADER_SIZE) {
      const size = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(4);
      if (buffer.length < HEADER_SIZE + size) break;
      yield* lines(buffer.subarray(HEADER_SIZE, HEADER_SIZE + size));
      buffer = buffer.slice(HEADER_SIZE + size);
    }
  }
}
