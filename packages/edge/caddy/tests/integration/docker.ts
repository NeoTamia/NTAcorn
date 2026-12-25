import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS } from "@neotamia/ntacorn-contracts";

// Docker and curl helpers for the integration tests. Everything they create carries the run's
// instance label, so that cleanup never touches the objects of another run or another lot.

const available = (command: string[]): boolean => {
  try {
    return Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};

export const dockerAvailable = available(["docker", "info"]) && available(["curl", "--version"]);

export async function docker(...args: string[]): Promise<string> {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${args[0]} exited with ${code}: ${stderr.trim()}`);
  return stdout.trim();
}

export const labelArgs = (labels: Record<string, string>): string[] =>
  Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]);

/** Removes every container (with its anonymous volumes) and network of the run. */
export async function removeInstance(instanceId: string): Promise<void> {
  const filter = `label=${LABELS.instance}=${instanceId}`;
  const containers = (await docker("ps", "-aq", "--filter", filter)).split("\n").filter(Boolean);
  if (containers.length > 0) await docker("rm", "-f", "-v", ...containers);
  const networks = (await docker("network", "ls", "-q", "--filter", filter)).split("\n").filter(Boolean);
  if (networks.length > 0) await docker("network", "rm", ...networks);
}

export interface HttpAnswer {
  status: number;
  body: string;
  location: string;
}

/** `curl --resolve` against the loopback port, trusting only the given CA for HTTPS. */
export async function curl(url: string, port: string, caFile: string): Promise<HttpAnswer> {
  const { hostname, protocol, pathname, search } = new URL(url);
  const target = `${protocol}//${hostname}:${port}${pathname}${search}`;
  const child = Bun.spawn(
    [
      "curl",
      "--silent",
      "--max-time",
      "5",
      "--cacert",
      caFile,
      "--resolve",
      `${hostname}:${port}:127.0.0.1`,
      "--write-out",
      "\n%{http_code} %{redirect_url}",
      target,
    ],
    { stdout: "pipe", stderr: "ignore" }
  );
  const output = await new Response(child.stdout).text();
  await child.exited;
  const separator = output.lastIndexOf("\n");
  const [status = "0", location = ""] = output.slice(separator + 1).split(" ");
  return { status: Number(status), body: output.slice(0, separator), location };
}

export async function waitFor<T>(
  probe: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 60_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!accept(last)) {
    if (Date.now() > deadline) throw new Error(`Timed out, last value: ${JSON.stringify(last)}`);
    // Polling is sequential by nature: each probe waits for the previous one.
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(500);
    // eslint-disable-next-line no-await-in-loop
    last = await probe();
  }
  return last;
}

export function scratchDirectory(): { path: string; write(name: string, content: string): string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), "acorn-edge-it-"));
  return {
    path,
    write(name, content) {
      const file = join(path, name);
      writeFileSync(file, content);
      return file;
    },
    remove: () => rmSync(path, { recursive: true, force: true }),
  };
}
