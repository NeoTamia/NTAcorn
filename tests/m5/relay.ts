// A TCP relay for the M5 acceptance (tests/m5/run.ts). The outside services listen on the machine's
// loopback (Docker publishes Vault and the S3 server there only; the HTTP fakes bind 127.0.0.1); the
// installed API runs in a container of the Docker-in-Docker host, whose loopback is its own. Each
// service is therefore relayed on the gateway of the Compose network, at the same port, and the API
// reaches it by a `*.m5.test` name (tests/m5/instance.override.yaml). Bytes go through unchanged.
//
// Unlike tests/m4/forward.ts, writes keep what the socket did not take and resend it on `drain`: a
// backup streams megabytes to the S3 server, more than one write accepts.
import type { Socket, TCPSocketListener } from "bun";

interface Side {
  socket?: Socket<Pipe> | undefined;
  /** Bytes waiting for this side to accept them. */
  queue: Uint8Array[];
  ended: boolean;
}

interface Pipe {
  client: Side;
  upstream: Side;
}

function flush(side: Side): void {
  const socket = side.socket;
  if (!socket) return;
  while (side.queue.length > 0) {
    const chunk = side.queue[0] as Uint8Array;
    const written = socket.write(chunk);
    if (written < chunk.byteLength) {
      side.queue[0] = chunk.subarray(Math.max(0, written));
      return;
    }
    side.queue.shift();
  }
  if (side.ended) socket.end();
}

function send(side: Side, chunk: Uint8Array): void {
  side.queue.push(new Uint8Array(chunk));
  flush(side);
}

function finish(side: Side): void {
  side.ended = true;
  flush(side);
}

export interface Relay {
  readonly address: string;
  stop(): void;
}

/** Relays `listen` to `target`; throws when the address is taken. */
export function relay(listen: { hostname: string; port: number }, target: { hostname: string; port: number }): Relay {
  const server: TCPSocketListener<Pipe> = Bun.listen<Pipe>({
    hostname: listen.hostname,
    port: listen.port,
    socket: {
      open(client) {
        const pipe: Pipe = {
          client: { socket: client, queue: [], ended: false },
          upstream: { queue: [], ended: false },
        };
        client.data = pipe;
        Bun.connect<Pipe>({
          hostname: target.hostname,
          port: target.port,
          data: pipe,
          socket: {
            open(upstream) {
              pipe.upstream.socket = upstream;
              flush(pipe.upstream);
            },
            data: (_upstream, chunk) => send(pipe.client, chunk),
            drain: () => flush(pipe.upstream),
            end: () => finish(pipe.client),
            close: () => finish(pipe.client),
            error: () => finish(pipe.client),
          },
        }).catch(() => client.end());
      },
      data: (client, chunk) => send(client.data.upstream, chunk),
      drain: client => flush(client.data.client),
      end: client => finish(client.data.upstream),
      close: client => finish(client.data.upstream),
      error: client => finish(client.data.upstream),
    },
  });
  return {
    address: `${listen.hostname}:${listen.port}`,
    stop: () => server.stop(true),
  };
}
