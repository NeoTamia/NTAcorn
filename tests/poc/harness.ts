// Helpers shared by the M1 (acceptance.ts) and M2 (m2.ts) acceptance scripts: processes, polling,
// the criterion report, the compiled CLI, the sample app repository and HTTPS checks through an edge.
// Nothing here acts on NTAcorn: the scripts drive it through the CLI only.
import { statSync } from "node:fs";
import { chmod, cp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "../..");
export const FIXTURE = join(ROOT, "tests/fixtures/sample-app");
export const LABEL = "re.neotamia.acorn";
export const WHOAMI = "traefik/whoami:v1.11";

// --- Processes ------------------------------------------------------------------------------------

/**
 * deploy/edge/compose.yaml runs the edge's Docker API proxy in the group of the socket (lot J7):
 * every `docker compose` call on it, `down` included, needs DOCKER_GID. Sets it from the local
 * socket unless the caller gave one; the commands below inherit the process environment.
 */
export function ensureDockerGid(socket = "/var/run/docker.sock"): void {
  process.env["DOCKER_GID"] ??= String(statSync(socket).gid);
}

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export async function exec(cmd: string[], options: ExecOptions = {}): Promise<Run> {
  const child = Bun.spawn(cmd, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

export async function must(cmd: string[], options?: ExecOptions): Promise<string> {
  const result = await exec(cmd, options);
  if (result.code !== 0)
    throw new Error(`${cmd.slice(0, 3).join(" ")} exited with ${result.code}: ${result.stderr.trim().slice(-400)}`);
  return result.stdout;
}

/** Best effort: cleanup goes on when one removal fails. */
export const quiet = (cmd: string[], options?: ExecOptions): Promise<string> =>
  exec(cmd, options).then(result => result.stdout);

export const lines = (text: string): string[] => text.split("\n").filter(Boolean);
export const sleep = (ms: number): Promise<void> => Bun.sleep(ms);

export async function eventually<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 60_000,
  intervalMs = 1000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      // Polling: each attempt depends on time passing, sequential on purpose.
      // oxlint-disable-next-line no-await-in-loop
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    // oxlint-disable-next-line no-await-in-loop
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// --- Report ---------------------------------------------------------------------------------------

export type Verdict = "OK" | "KO" | "PARTIAL" | "SKIPPED";

export interface CriterionResult {
  id: number;
  title: string;
  verdict: Verdict;
  evidence: string[];
}

export interface Report {
  readonly results: CriterionResult[];
  /** Runs one criterion: a thrown error is a KO with its message as the last evidence line. */
  criterion(id: number, title: string, body: (evidence: string[]) => Promise<Verdict | void>): Promise<Verdict>;
  passed(): boolean;
  table(): string;
  write(file: string, heading: string): Promise<void>;
}

export function createReport(): Report {
  const results: CriterionResult[] = [];
  const sorted = () => results.toSorted((a, b) => a.id - b.id);
  const table = () =>
    [
      "| # | Criterion | Verdict |",
      "| - | --------- | ------- |",
      ...sorted().map(result => `| ${result.id} | ${result.title} | ${result.verdict} |`),
    ].join("\n");
  return {
    results,
    async criterion(id, title, body) {
      const evidence: string[] = [];
      console.info(`\n[${id}] ${title}`);
      let verdict: Verdict;
      try {
        verdict = (await body(evidence)) ?? "OK";
      } catch (error) {
        verdict = "KO";
        evidence.push(`failure: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (const line of evidence) console.info(`    ${line}`);
      console.info(`    => ${verdict}`);
      results.push({ id, title, verdict, evidence });
      return verdict;
    },
    passed: () => results.every(result => result.verdict === "OK" || result.verdict === "SKIPPED"),
    table,
    async write(file, heading) {
      const details = sorted()
        .map(
          result =>
            `### ${result.id}. ${result.title}: ${result.verdict}\n\n${result.evidence.map(line => `- ${line}`).join("\n")}`
        )
        .join("\n\n");
      await writeFile(file, `# ${heading}, ${new Date().toISOString()}\n\n${table()}\n\n${details}\n`);
      await chmod(file, 0o644);
    },
  };
}

// --- CLI ------------------------------------------------------------------------------------------

export interface Cli {
  /** Runs the compiled CLI with its own HOME: the developer's ~/.acorn is never read or written. */
  acorn(...args: string[]): Promise<string>;
  acornJson<T>(...args: string[]): Promise<T>;
  /** Runs it and returns the outcome, for the commands that must fail. */
  attempt(...args: string[]): Promise<Run>;
}

export async function compileCli(outfile: string, home: string): Promise<Cli> {
  await must(["bun", "build", "apps/cli/src/index.ts", "--compile", "--outfile", outfile]);
  const attempt = (...args: string[]) =>
    exec([outfile, ...args], {
      env: { HOME: home, ACORN_URL: undefined, ACORN_TOKEN: undefined, ACORN_PROJECT: undefined, ACORN_ENV: undefined },
    });
  const acorn = async (...args: string[]) => {
    const result = await attempt(...args);
    if (result.code !== 0) throw new Error(`acorn ${args.join(" ")}: ${result.stderr.trim() || result.stdout.trim()}`);
    return result.stdout;
  };
  return {
    acorn,
    acornJson: async <T>(...args: string[]) => JSON.parse(await acorn("--json", ...args)) as T,
    attempt,
  };
}

// --- Platform -------------------------------------------------------------------------------------

/** The sample app as a Git repository with one commit, as lot D's fixture README describes. */
export async function createSampleRepository(repo: string): Promise<void> {
  await cp(FIXTURE, repo, { recursive: true });
  const git = (...args: string[]) =>
    must(
      [
        "git",
        "-c",
        "user.name=acorn-poc",
        "-c",
        "user.email=poc@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo }
    );
  await git("init", "--quiet", "--initial-branch=main");
  await git("add", "--all");
  await git("commit", "--quiet", "--message", "sample app");
}

/** Waits for `/ready`, then reads the instance id from the `server.started` line of the API log. */
export function waitForApi(apiUrl: string, logPath: string, timeoutMs = 60_000): Promise<string> {
  return eventually(
    "the API",
    async () => {
      const ready = await fetch(`${apiUrl}/ready`).catch(() => undefined);
      if (ready?.status !== 200) return undefined;
      const started = (await readFile(logPath, "utf8"))
        .split("\n")
        .map(line => (line.startsWith("{") ? (JSON.parse(line) as { event?: string; instanceId?: string }) : {}))
        .findLast(entry => entry.event === "server.started");
      return started?.instanceId;
    },
    timeoutMs
  );
}

/** An edge's HTTPS listener on the loopback, and the root certificate of its internal CA. */
export interface EdgeEndpoint {
  port: string;
  caFile: string;
}

/** HTTPS through an edge, checked against its internal CA (no --insecure), with --resolve to loopback. */
export async function httpsVia(
  edge: EdgeEndpoint,
  host: string,
  path = "/"
): Promise<{ status: number; body: string }> {
  const result = await exec([
    "curl",
    "--silent",
    "--show-error",
    "--max-time",
    "10",
    "--cacert",
    edge.caFile,
    "--resolve",
    `${host}:${edge.port}:127.0.0.1`,
    "--write-out",
    "\n%{http_code}",
    `https://${host}:${edge.port}${path}`,
  ]);
  if (result.code !== 0) throw new Error(`curl https://${host}: ${result.stderr.trim()}`);
  const index = result.stdout.lastIndexOf("\n");
  return { status: Number(result.stdout.slice(index + 1)), body: result.stdout.slice(0, index) };
}

export const httpsOkVia = (edge: EdgeEndpoint, host: string, path?: string, timeoutMs?: number) =>
  eventually(
    `HTTPS on ${host}`,
    async () => {
      const response = await httpsVia(edge, host, path);
      return response.status === 200 ? response : undefined;
    },
    timeoutMs
  );
