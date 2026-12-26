import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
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

/** Removes every container (with its anonymous volumes) and network of the run, the edge's proxy network included. */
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

const EDGE_COMPOSE = join(import.meta.dir, "../../../../../deploy/edge/compose.yaml");
const DOCKER_SOCKET = "/var/run/docker.sock";

interface ComposeService {
  image: string;
  command: string[];
  environment: Record<string, string>;
}

/** The Docker API proxy and the DOCKER_HOST of acorn-caddy, read from deploy/edge/compose.yaml as shipped. */
export async function shippedDockerProxy(): Promise<{ image: string; command: string[]; dockerHost: string }> {
  const compose = Bun.YAML.parse(await Bun.file(EDGE_COMPOSE).text()) as {
    services: Record<string, ComposeService>;
  };
  const proxy = compose.services["acorn-docker-proxy"];
  const caddy = compose.services["acorn-caddy"];
  const dockerHost = caddy?.environment["DOCKER_HOST"];
  if (!proxy || !dockerHost) throw new Error("deploy/edge/compose.yaml has no acorn-docker-proxy");
  return { image: proxy.image, command: proxy.command, dockerHost };
}

/**
 * Creates acorn-caddy behind its read-only Docker API proxy, as deploy/edge/compose.yaml does: an
 * internal network with the proxy (alias acorn-docker-proxy) and acorn-caddy (alias acorn-caddy),
 * and no Docker socket in acorn-caddy. `cleanupLabels` (the run's instance label) go on the network
 * and the proxy; `createArgs` are the other `docker create` arguments of the edge (network, ports,
 * labels, volumes), before the image. The edge is started once the proxy listens.
 */
export async function startProxiedEdge(options: {
  name: string;
  cleanupLabels: Record<string, string>;
  image: string;
  createArgs: string[];
}): Promise<{ proxy: string; network: string }> {
  const shipped = await shippedDockerProxy();
  const network = `${options.name}-docker`;
  const proxy = `${options.name}-docker-proxy`;
  await docker("network", "create", "--internal", ...labelArgs(options.cleanupLabels), network);
  const { gid } = await stat(DOCKER_SOCKET);
  await docker(
    "run",
    "--detach",
    "--name",
    proxy,
    "--network",
    network,
    "--network-alias",
    "acorn-docker-proxy",
    "--user",
    `65534:${gid}`,
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--volume",
    `${DOCKER_SOCKET}:${DOCKER_SOCKET}:ro`,
    ...labelArgs(options.cleanupLabels),
    shipped.image,
    ...shipped.command
  );
  // `docker run --health-cmd` needs a shell, which the image lacks: Compose runs /healthcheck itself.
  await waitFor(
    async () => {
      const logs = Bun.spawn(["docker", "logs", proxy], { stdout: "pipe", stderr: "pipe" });
      return (await new Response(logs.stdout).text()) + (await new Response(logs.stderr).text());
    },
    logs => logs.includes("socket-proxy running and listening")
  );
  await docker(
    "create",
    "--name",
    options.name,
    "--env",
    `DOCKER_HOST=${shipped.dockerHost}`,
    ...options.createArgs,
    options.image
  );
  await docker("network", "connect", "--alias", "acorn-caddy", network, options.name);
  await docker("start", options.name);
  return { proxy, network };
}
