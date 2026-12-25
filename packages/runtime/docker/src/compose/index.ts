import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AcornError } from "@neotamia/ntacorn-contracts";
import { DEFAULT_DOCKER_SOCKET } from "../engine";
import { serializeCompose } from "../emitter/serialize";
import type { ComposeFile } from "../emitter/types";

// `docker compose` wrapper (Q4): the runtime applies a project with
// `docker compose -p <runtimeProject> -f - up -d --remove-orphans`, the file on stdin.

export interface ComposeUpInput {
  project: string;
  file: ComposeFile;
  signal: AbortSignal;
  /** Every line Compose prints, stdout and stderr, for deployment events. */
  onOutput?: (line: string) => void;
}

export interface ComposeRunner {
  up(input: ComposeUpInput): Promise<void>;
}

export interface ComposeCliOptions {
  socketPath?: string | undefined;
  /** Directory Compose runs in. A dedicated one keeps a stray `.env` file out of interpolation. */
  workdir: string;
  /** Command prefix, `["docker", "compose"]` by default. */
  command?: string[];
}

const PULL_FAILURE =
  /pull access denied|manifest unknown|manifest for .* not found|repository does not exist|failed to resolve reference|no matching manifest/i;

/**
 * The file goes through `serializeCompose` (lot A): sorted keys, and every `$` written `$$` so that
 * Compose interpolation gives back the emitted values (bcrypt hashes, variables with a `$`).
 */
export function composeDocument(file: ComposeFile): string {
  return serializeCompose(file);
}

async function pipeLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onLine(line);
  }
  pending += decoder.decode();
  if (pending.trim()) onLine(pending);
}

export function createComposeCli(options: ComposeCliOptions): ComposeRunner {
  const socketPath = options.socketPath ?? DEFAULT_DOCKER_SOCKET;
  const command = options.command ?? ["docker", "compose"];
  return {
    async up({ project, file, signal, onOutput }) {
      if (signal.aborted) throw signal.reason;
      const cwd = join(options.workdir, project);
      await mkdir(cwd, { recursive: true });
      const output: string[] = [];
      const collect = (line: string) => {
        output.push(line);
        onOutput?.(line);
      };
      let child: Bun.Subprocess<Blob, "pipe", "pipe">;
      try {
        child = Bun.spawn([...command, "-p", project, "-f", "-", "up", "-d", "--remove-orphans"], {
          cwd,
          // The Engine client and Compose must talk to the same daemon, whatever DOCKER_HOST says.
          env: { ...process.env, DOCKER_HOST: `unix://${socketPath}` },
          stdin: new Blob([composeDocument(file)]),
          stdout: "pipe",
          stderr: "pipe",
          signal,
        });
      } catch {
        throw new AcornError("RUNTIME_UNAVAILABLE", "The docker compose CLI could not be started", { project });
      }
      const [exitCode] = await Promise.all([
        child.exited,
        pipeLines(child.stdout, collect),
        pipeLines(child.stderr, collect),
      ]);
      if (signal.aborted) throw signal.reason;
      if (exitCode === 0) return;
      // The message stays generic: Compose output is reported as events, never in the error.
      if (output.some(line => PULL_FAILURE.test(line)))
        throw new AcornError("IMAGE_PULL_FAILED", `Could not pull an image of ${project}`, { project, exitCode });
      throw new AcornError("RUNTIME_APPLY_FAILED", `docker compose up failed for ${project}`, { project, exitCode });
    },
  };
}
