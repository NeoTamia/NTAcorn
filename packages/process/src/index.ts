// Public API of @neotamia/ntacorn-process (NTA-81), shared by the builders and the git fetcher.
// Runs a command without a shell, streaming its output line by line. The caller decides what
// reaches the build log; the collected tail only serves to classify a failure, never to build an
// error message.

export interface RunOptions {
  cwd?: string | undefined;
  env: Record<string, string>;
  signal: AbortSignal;
  /** Every output line (stdout and stderr), without its line break. */
  onLine?: ((line: string) => void) | undefined;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  /** Last stderr lines, for classification only. */
  stderrTail: string[];
}

const TAIL_LINES = 40;

async function pump(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<string> {
  const decoder = new TextDecoder();
  let all = "";
  let pending = "";
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true });
    all += text;
    pending += text;
    const lines = pending.split(/\r\n|\r|\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) if (line.length > 0) onLine(line);
  }
  pending += decoder.decode();
  if (pending.length > 0) onLine(pending);
  return all;
}

/** Spawns `cmd`; the signal kills the process. Never throws on a non-zero exit code. */
export async function run(cmd: string[], options: RunOptions): Promise<RunResult> {
  const child = Bun.spawn({
    cmd,
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: options.signal,
  });
  const stderrTail: string[] = [];
  const emit = options.onLine ?? (() => undefined);
  const [stdout] = await Promise.all([
    pump(child.stdout, emit),
    pump(child.stderr, line => {
      emit(line);
      stderrTail.push(line);
      if (stderrTail.length > TAIL_LINES) stderrTail.shift();
    }),
  ]);
  const exitCode = await child.exited;
  return { exitCode, stdout, stderrTail };
}
