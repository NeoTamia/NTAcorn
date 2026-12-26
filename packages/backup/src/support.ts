import { AcornError, type BackupContext, type ErrorCode } from "@neotamia/ntacorn-contracts";

/** How the sources reach Docker on the node: the CLI of the image, like the runtime (M5-I). */
export interface SidecarOptions {
  /** Command prefix of the Docker CLI. Default `["docker"]`. */
  docker?: string[] | undefined;
  /**
   * Sidecar images. Default BACKUP_SIDECAR_IMAGES, and for postgres the image the database itself
   * runs (its own major, already on the node).
   */
  images?: { busybox?: string | undefined; postgres?: ((major: string) => string) | undefined } | undefined;
}

/** Label of every sidecar container, valued with the instance id, so a leftover is recognizable. */
export const SIDECAR_LABEL = "re.neotamia.acorn.backup";

const STDERR_LINES = 20;
const LINE_MAX_LENGTH = 2000;

/** What a failure of a sidecar becomes: a stable code and a safe message, the raw output in the log. */
export interface SidecarFailure {
  code: ErrorCode;
  message: string;
}

interface SidecarCall {
  docker: string[];
  /** Arguments after `docker run --rm --name <name> --label ...`. */
  run: string[];
  /** Variables given to the Docker CLI (`-e NAME` without a value reads them from there). */
  env?: Record<string, string> | undefined;
  instanceId: string;
  ctx: BackupContext;
  failure: SidecarFailure;
}

/** Runs a short Docker command to completion; its output goes nowhere but the result. */
export async function docker(
  command: string[],
  args: string[],
  signal?: AbortSignal
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([...command, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Throws the call's failure when Docker refused or the command failed. */
export async function dockerOrFail(
  command: string[],
  args: string[],
  failure: SidecarFailure,
  signal?: AbortSignal
): Promise<string> {
  const result = await docker(command, args, signal);
  if (signal?.aborted) throw signal.reason;
  if (result.exitCode !== 0) throw new AcornError(failure.code, failure.message);
  return result.stdout;
}

function sidecarName(): string {
  return `acorn-backup-${Bun.randomUUIDv7().slice(-12)}`;
}

/** Forwards stderr to the log line by line and keeps the last lines for diagnostics. */
async function drainStderr(stream: ReadableStream<Uint8Array>, ctx: BackupContext): Promise<string[]> {
  const tail: string[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  const push = (line: string) => {
    if (line.trim() === "") return;
    const text = line.slice(0, LINE_MAX_LENGTH);
    ctx.log.write(text);
    tail.push(text);
    if (tail.length > STDERR_LINES) tail.shift();
  };
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) push(line);
  }
  push(pending + decoder.decode());
  return tail;
}

function spawnSidecar(call: SidecarCall, stdin: "pipe" | "ignore") {
  const name = sidecarName();
  const args = [
    ...call.docker,
    "run",
    "--rm",
    ...(stdin === "pipe" ? ["--interactive"] : []),
    "--name",
    name,
    "--label",
    `${SIDECAR_LABEL}=${call.instanceId}`,
    ...call.run,
  ];
  const child = Bun.spawn(args, {
    stdin,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...call.env },
  });
  // Killing the CLI may leave the container running: remove it by name as well.
  let removed = false;
  const remove = async () => {
    if (removed) return;
    removed = true;
    child.kill();
    await docker(call.docker, ["rm", "--force", name]).catch(() => undefined);
  };
  const onAbort = () => void remove();
  call.ctx.signal.addEventListener("abort", onAbort, { once: true });
  const stderr = drainStderr(child.stderr, call.ctx);
  return {
    child,
    stderr,
    remove,
    detach: () => call.ctx.signal.removeEventListener("abort", onAbort),
  };
}

function failed(call: SidecarCall, exitCode: number): AcornError {
  if (call.ctx.signal.aborted) return new AcornError("CANCELLED", "The backup transfer was cancelled");
  return new AcornError(call.failure.code, call.failure.message, { exitCode });
}

/**
 * A sidecar whose stdout is the stream: `docker run --rm` with the given arguments. Fails with the
 * call's failure when the container exits non-zero, after the last chunk.
 */
export async function* sidecarOutput(call: SidecarCall): AsyncGenerator<Uint8Array> {
  if (call.ctx.signal.aborted) throw call.ctx.signal.reason;
  const sidecar = spawnSidecar(call, "ignore");
  let completed = false;
  try {
    for await (const chunk of sidecar.child.stdout) yield chunk;
    const exitCode = await sidecar.child.exited;
    await sidecar.stderr;
    if (exitCode !== 0) throw failed(call, exitCode);
    completed = true;
  } finally {
    sidecar.detach();
    // The consumer stopped early or failed: the container must not keep running.
    if (!completed) await sidecar.remove();
  }
}

/** A sidecar reading the stream on its stdin. Fails with the call's failure on a non-zero exit. */
export async function sidecarInput(call: SidecarCall, input: AsyncIterable<Uint8Array>): Promise<void> {
  if (call.ctx.signal.aborted) throw call.ctx.signal.reason;
  const sidecar = spawnSidecar(call, "pipe");
  const stdin = sidecar.child.stdin;
  if (!stdin) throw new AcornError("INTERNAL_ERROR", "The sidecar has no standard input");
  let completed = false;
  try {
    try {
      for await (const chunk of input) {
        if (sidecar.child.exitCode !== null) break;
        stdin.write(chunk);
        await stdin.flush();
      }
    } finally {
      await Promise.resolve(stdin.end()).catch(() => undefined);
    }
    const exitCode = await sidecar.child.exited;
    await sidecar.stderr;
    if (exitCode !== 0) throw failed(call, exitCode);
    completed = true;
  } finally {
    sidecar.detach();
    if (!completed) await sidecar.remove();
  }
}

/** Concatenates a stream (tests, small objects). */
export async function collect(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
