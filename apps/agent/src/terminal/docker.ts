import { connect, type Socket } from "node:net";
import {
  AcornError,
  LABELS,
  isOnServer,
  type RuntimeResourceRef,
  type TerminalChannel,
  type TerminalOpenOptions,
  type TerminalSize,
} from "@neotamia/ntacorn-contracts";
import { createByteQueue } from "./queue";

// Interactive `docker exec` through the Engine API (M4-E): create an exec with a TTY in a running
// container of the resource, then hijack the connection of `POST /exec/:id/start` (Upgrade: tcp):
// with a TTY the stream is the raw terminal, both ways. Resizes go to `POST /exec/:id/resize`.
//
// Kept identical to apps/api/src/terminal/docker.ts (the LocalAgent's): the engine client of
// packages/runtime/docker is internal to that package and has no hijacked stream.

const DEFAULT_SOCKET = "/var/run/docker.sock";
const COMPOSE_SERVICE_LABEL = "com.docker.compose.service";
/** Probe containers of packages/runtime/docker carry this label; never a terminal target. */
const PROBE_LABEL = "re.neotamia.acorn.probe";
/** bash when the image has it, else sh (busybox, alpine). */
const SHELL = ["/bin/sh", "-c", "if command -v bash >/dev/null 2>&1; then exec bash; fi; exec sh"];
const HEADER_LIMIT = 16_384;

export interface DockerTerminalOptions {
  socketPath?: string | undefined;
  instanceId: string;
  /** The server this runtime serves (I25): only its containers are reachable. */
  serverId: string;
  /** Command of the exec. Default SHELL. */
  command?: readonly string[] | undefined;
}

interface ContainerSummary {
  Id: string;
  Labels?: Record<string, string> | null;
  State?: string;
}

export type OpenTerminal = (ref: RuntimeResourceRef, options: TerminalOpenOptions) => Promise<TerminalChannel>;

const unavailable = (what: string) => new AcornError("RUNTIME_UNAVAILABLE", `Docker refused to ${what}`);

export function createDockerTerminals(options: DockerTerminalOptions): { open: OpenTerminal } {
  const socketPath = options.socketPath ?? DEFAULT_SOCKET;
  const command = [...(options.command ?? SHELL)];

  async function engine(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
    try {
      return await fetch(`http://docker${path}`, {
        method: init.method ?? "GET",
        unix: socketPath,
        ...(init.body === undefined
          ? {}
          : { body: JSON.stringify(init.body), headers: { "content-type": "application/json" } }),
      });
    } catch {
      throw new AcornError("RUNTIME_UNAVAILABLE", "The Docker engine cannot be reached");
    }
  }

  /** A running container of the resource on this server, by service name. */
  async function findContainer(ref: RuntimeResourceRef, service: string | undefined): Promise<string> {
    if (ref.instanceId !== options.instanceId)
      throw new AcornError("VALIDATION_ERROR", "The resource reference belongs to another NTAcorn instance");
    const label = [
      `${LABELS.managed}=true`,
      `${LABELS.instance}=${options.instanceId}`,
      `${LABELS.resource}=${ref.resourceId}`,
      ...(service ? [`${COMPOSE_SERVICE_LABEL}=${service}`] : []),
    ];
    const filters = encodeURIComponent(JSON.stringify({ label, status: ["running"] }));
    const response = await engine(`/containers/json?filters=${filters}`);
    if (!response.ok) throw unavailable("list the containers");
    const containers = (await response.json()) as ContainerSummary[];
    const candidates = containers
      .filter(item => isOnServer(item.Labels ?? undefined, options.serverId) && !item.Labels?.[PROBE_LABEL])
      .toSorted((a, b) =>
        (a.Labels?.[COMPOSE_SERVICE_LABEL] ?? "").localeCompare(b.Labels?.[COMPOSE_SERVICE_LABEL] ?? "")
      );
    const first = candidates[0];
    if (!first)
      throw new AcornError(
        "RESOURCE_NOT_RUNNING",
        service ? `No running container of service ${service}` : "The resource has no running container"
      );
    return first.Id;
  }

  async function createExec(containerId: string, size: TerminalSize): Promise<string> {
    const response = await engine(`/containers/${encodeURIComponent(containerId)}/exec`, {
      method: "POST",
      body: {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Env: ["TERM=xterm-256color"],
        ConsoleSize: [size.rows, size.cols],
        Cmd: command,
      },
    });
    if (response.status === 404 || response.status === 409)
      throw new AcornError("RESOURCE_NOT_RUNNING", "The container stopped before the terminal opened");
    if (!response.ok) throw unavailable("create the exec");
    const { Id } = (await response.json()) as { Id: string };
    return Id;
  }

  /** `POST /exec/:id/start`, hijacked: the socket carries the TTY once the headers are read. */
  function startExec(execId: string): Promise<{ socket: Socket; head: Uint8Array }> {
    return new Promise((resolve, reject) => {
      const socket = connect({ path: socketPath });
      const body = JSON.stringify({ Detach: false, Tty: true });
      let buffered = Buffer.alloc(0);
      const fail = (error: AcornError) => {
        socket.destroy();
        reject(error);
      };
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffered.length > HEADER_LIMIT) fail(unavailable("start the exec"));
          return;
        }
        socket.off("data", onData);
        socket.off("error", onError);
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(buffered.subarray(0, end).toString("latin1"))?.[1];
        // 101 with the Upgrade header; daemons that ignore it answer 200 and stream all the same.
        if (status !== "101" && status !== "200") return fail(unavailable("start the exec"));
        resolve({ socket, head: new Uint8Array(buffered.subarray(end + 4)) });
      };
      const onError = () => fail(new AcornError("RUNTIME_UNAVAILABLE", "The Docker engine cannot be reached"));
      socket.on("data", onData);
      socket.once("error", onError);
      socket.once("connect", () =>
        socket.write(
          `POST /exec/${encodeURIComponent(execId)}/start HTTP/1.1\r\nHost: docker\r\n` +
            `Content-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        )
      );
    });
  }

  async function resize(execId: string, size: TerminalSize): Promise<void> {
    const response = await engine(`/exec/${encodeURIComponent(execId)}/resize?h=${size.rows}&w=${size.cols}`, {
      method: "POST",
    });
    // A process that just exited has no TTY to resize: not an error for the caller.
    if (!response.ok && response.status !== 404 && response.status !== 409) throw unavailable("resize the terminal");
    await response.body?.cancel();
  }

  async function exitCodeOf(execId: string): Promise<number | undefined> {
    try {
      const response = await engine(`/exec/${encodeURIComponent(execId)}/json`);
      if (!response.ok) return undefined;
      const inspect = (await response.json()) as { ExitCode?: number | null; Running?: boolean };
      return inspect.Running || typeof inspect.ExitCode !== "number" ? undefined : inspect.ExitCode;
    } catch {
      return undefined;
    }
  }

  return {
    async open(ref, openOptions) {
      const containerId = await findContainer(ref, openOptions.service);
      const execId = await createExec(containerId, openOptions.size);
      const { socket, head } = await startExec(execId);
      const output = createByteQueue();
      if (head.length > 0) output.push(head);

      let resolveExit: (value: { exitCode?: number | undefined }) => void = () => undefined;
      const exited = new Promise<{ exitCode?: number | undefined }>(resolve => (resolveExit = resolve));
      let ended = false;
      socket.on("data", (chunk: Buffer) => output.push(new Uint8Array(chunk)));
      socket.once("close", () => {
        ended = true;
        output.end();
        void exitCodeOf(execId).then(exitCode => resolveExit(exitCode === undefined ? {} : { exitCode }));
      });
      socket.on("error", () => socket.destroy());
      // Older daemons ignore ConsoleSize: size the TTY once it exists.
      void resize(execId, openOptions.size).catch(() => undefined);

      return {
        output,
        exited,
        write: data =>
          new Promise<void>((resolve, reject) => {
            if (ended) return reject(new AcornError("RESOURCE_NOT_RUNNING", "The terminal process has exited"));
            socket.write(data, error => (error ? reject(unavailable("write to the terminal")) : resolve()));
          }),
        resize: size => (ended ? Promise.resolve() : resize(execId, size)),
        async close() {
          if (ended) return;
          // End of input hangs the shell up; the TTY goes with the connection.
          socket.end();
          setTimeout(() => socket.destroy(), 1000).unref();
          await exited;
        },
      };
    },
  };
}
