#!/usr/bin/env bun
// M2 acceptance (lot O, spec M2 6.3 and 6.5): replays the nine M2 criteria on two Docker hosts, the
// local engine (server `local`) and a second node simulated by Docker-in-Docker, driving NTAcorn only
// through the compiled `acorn` CLI. Docker, curl and openssl observe the result: they act on NTAcorn
// only where a criterion says so (stopping the agent, detaching an edge by hand, calling the agent
// without the control plane's certificate). See docs/multi-node.md.
//
//   bun run test:acceptance:m2 [--keep] [--skip-checks] [--report <file.md>]
//
// Layout of a run (ports and names reserved to lot O, spec M2 6.4):
//
//   host engine                                   node 2 (docker:dind, Compose project ntacorn-m2-node2)
//   ntacorn-m2: postgres 55510, redis 56430       ntacorn-agent (deploy/agent/compose.yaml):
//   ntacorn-m2-edge (deploy/edge/compose.yaml):     acorn-agent (image built from docker/Dockerfile)
//     acorn-caddy-m2 18564/18565, acorn-platform-m2   published 127.0.0.1:18561
//   API on the host, 127.0.0.1:18560                acorn-caddy, published 127.0.0.1:18562/18563
//     `--mTLS--> https://127.0.0.1:18561            `-- GET /agents/ca, POST /agents/join, once, through the
//   join relay <node gateway>:18560 <-----------------  relay (the node cannot reach the host loopback)
//
// Everything the run creates carries the label of a fresh NTAcorn instance, belongs to one of the
// two Compose projects or lives in node 2, and is removed at the end unless --keep is given.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  LABEL,
  ROOT,
  WHOAMI,
  check,
  compileCli,
  createReport,
  createSampleRepository,
  ensureDockerGid,
  eventually,
  exec,
  httpsOkVia,
  lines,
  must,
  quiet,
  sleep,
  waitForApi,
  type Cli,
  type EdgeEndpoint,
  type Run,
} from "./harness";

// The edge of deploy/edge/compose.yaml runs its Docker API proxy in the socket's group.
ensureDockerGid();

const CONTROL_PLANE_COMPOSE = join(ROOT, "tests/poc/m2/compose.yaml");
const EDGE_COMPOSE = join(ROOT, "deploy/edge/compose.yaml");
const NODE_COMPOSE = join(ROOT, "tests/poc/m2/node2.compose.yaml");
const AGENT_COMPOSE = join(ROOT, "deploy/agent/compose.yaml");
const AGENT_OVERRIDE = join(ROOT, "tests/poc/m2/agent.override.yaml");

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    keep: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    report: { type: "string" },
  },
});

const env = process.env;
const POSTGRES_PORT = env.M2_POSTGRES_PORT ?? "55510";
const REDIS_PORT = env.M2_REDIS_PORT ?? "56430";
const API_PORT = env.M2_API_PORT ?? "18560";
const AGENT_PORT = env.M2_AGENT_PORT ?? "18561";
const NODE_HTTP_PORT = env.M2_NODE_HTTP_PORT ?? "18562";
const NODE_HTTPS_PORT = env.M2_NODE_HTTPS_PORT ?? "18563";
const EDGE_HTTP_PORT = env.M2_EDGE_HTTP_PORT ?? "18564";
const EDGE_HTTPS_PORT = env.M2_EDGE_HTTPS_PORT ?? "18565";
const EDGE_CONTAINER = env.M2_EDGE_CONTAINER ?? "acorn-caddy-m2";
const PLATFORM_NETWORK = env.M2_PLATFORM_NETWORK ?? "acorn-platform-m2";
const CONTROL_PLANE_PROJECT = env.M2_COMPOSE_PROJECT ?? "ntacorn-m2";
/** The edge of the local server: deploy/edge/compose.yaml as shipped, in its own Compose project. */
const EDGE_PROJECT = env.M2_EDGE_COMPOSE_PROJECT ?? `${CONTROL_PLANE_PROJECT}-edge`;
const NODE_PROJECT = env.M2_NODE_COMPOSE_PROJECT ?? "ntacorn-m2-node2";
const NODE_CONTAINER = env.M2_NODE_CONTAINER ?? "ntacorn-m2-node2";
// Images of the run, named after the control plane project so that parallel runs never share a tag.
// Giving M2_AGENT_IMAGE or M2_CADDY_IMAGE reuses an existing image: the run then neither builds nor
// removes it.
const AGENT_IMAGE = env.M2_AGENT_IMAGE ?? `${CONTROL_PLANE_PROJECT}/agent:local`;
const CADDY_IMAGE = env.M2_CADDY_IMAGE ?? `${CONTROL_PLANE_PROJECT}/acorn-caddy:local`;
const BASE_DOMAIN = "ntacorn.localhost";
const NODE_SLUG = "node-2";
// M2-F: the platform hostnames of the node's environments use their own base domain.
const NODE_BASE_DOMAIN = `${NODE_SLUG}.${BASE_DOMAIN}`;
const NODE_EDGE = "acorn-caddy";
const NODE_AGENT = "acorn-agent";
/** Compose project of deploy/agent/compose.yaml inside node 2, as on a real node. */
const AGENT_PROJECT = "ntacorn-agent";
/** AGENT_JOIN_PATH of the contracts: with CA_PATH, the only control plane routes a node calls (M2-A). */
const JOIN_PATH = "/api/v1/agents/join";
/** AGENT_CA_PATH (NTA-112): the agent compares the instance CA with ACORN_CA_FINGERPRINT first. */
const CA_PATH = "/api/v1/agents/ca";
const AGENT_ENDPOINT = `https://127.0.0.1:${AGENT_PORT}`;
const HEARTBEAT_MS = env.M2_HEARTBEAT_MS ?? "5000";
/** Criterion 5: offline within 60 s of the agent stopping. */
const OFFLINE_LIMIT_MS = 60_000;

const docker = (...args: string[]) => must(["docker", ...args]);
const report = createReport();

// --- Run state ------------------------------------------------------------------------------------

const scratch = await mkdtemp(join(tmpdir(), "ntacorn-m2-"));
const home = join(scratch, "home");
const stateDir = join(scratch, "state");
const caDir = join(scratch, "ca");
const pkiDir = join(scratch, "pki");
const tokenFile = join(scratch, "admin-token");
/** The join token, written at the same path on node 2 for ACORN_JOIN_TOKEN_FILE (NTA-88). */
const joinTokenFile = join(scratch, "join-token");
const repo = join(scratch, "sample-app");
const socketDir = join(scratch, "node2");
const nodeSocket = join(socketDir, "docker.sock");
const localEdge: EdgeEndpoint = { port: EDGE_HTTPS_PORT, caFile: join(scratch, "local-root.crt") };
const nodeEdge: EdgeEndpoint = { port: NODE_HTTPS_PORT, caFile: join(scratch, "node2-root.crt") };
const apiUrl = `http://127.0.0.1:${API_PORT}`;
const secretKey = randomBytes(32).toString("hex");
let cli: Cli | undefined;
let api: Bun.Subprocess | undefined;
let apiStarts = 0;
let relay: Bun.Server<undefined> | undefined;
let gateway = "";
let instanceId: string | undefined;
const builtImages: string[] = [];
let controlPlaneStarted = false;
let edgeStarted = false;
let nodeStarted = false;

/** The Docker engine of node 2, through the socket it exposes on the host. */
const nodeHost = `unix://${nodeSocket}`;
const nodeDocker = (...args: string[]) => must(["docker", "-H", nodeHost, ...args]);
const nodeExec = (...args: string[]) => exec(["docker", "-H", nodeHost, ...args]);

interface Server {
  id: string;
  slug: string;
  kind: "local" | "remote";
  status: string;
  endpoint?: string;
  baseDomain?: string;
  certificateFingerprint?: string;
  certificateExpiresAt?: string;
  agentVersion?: string;
  dockerVersion?: string;
  lastSeenAt?: string;
}
interface Environment {
  id: string;
  slug: string;
  serverId?: string;
}
interface Deployment {
  id: string;
  revision: number;
  status: string;
  error?: { code: string; message: string };
  artifact?: { imageRef: string; imageDigest?: string };
}
interface ResourceStatus {
  resource: { id: string; slug: string; status: string };
  deployments: Deployment[];
}
interface Domain {
  host: string;
  origin: "platform" | "custom";
  certificate: { status: string; issuer?: string; notAfter?: string };
}

const acorn = (...args: string[]): Promise<string> => {
  check(cli, "the CLI is not compiled");
  return cli.acorn(...args);
};
const acornJson = <T>(...args: string[]): Promise<T> => {
  check(cli, "the CLI is not compiled");
  return cli.acornJson<T>(...args);
};
const attempt = (...args: string[]): Promise<Run> => {
  check(cli, "the CLI is not compiled");
  return cli.attempt(...args);
};

const servers = () => acornJson<Server[]>("server", "list");
async function server(slug: string): Promise<Server> {
  const found = (await servers()).find(item => item.slug === slug);
  check(found, `no server ${slug}`);
  return found;
}
const waitForStatus = (slug: string, status: string, timeoutMs: number) =>
  eventually(
    `server ${slug} ${status}`,
    async () => {
      const found = await server(slug);
      return found.status === status ? found : undefined;
    },
    timeoutMs
  );

async function deployWait(scope: string[], resource: string): Promise<Deployment> {
  const deployment = await acornJson<Deployment>(...scope, "deploy", resource, "--wait", "--timeout", "600");
  check(deployment.status === "active", `${resource} revision ${deployment.revision} is ${deployment.status}`);
  return deployment;
}
const statusOf = (scope: string[], resource: string) => acornJson<ResourceStatus>(...scope, "status", resource);

/** Containers carrying a label, on the host engine or on node 2 (I13, I25). */
async function containersWith(on: "host" | "node", label: string, all = false): Promise<string[]> {
  const args = ["ps", "-q", ...(all ? ["-a"] : []), "--filter", `label=${label}`];
  return lines(on === "host" ? await docker(...args) : await nodeDocker(...args));
}

async function networksOf(on: "host" | "node", container: string): Promise<string[]> {
  const args = ["inspect", container, "--format", "{{json .NetworkSettings.Networks}}"];
  const text = on === "host" ? await docker(...args) : await nodeDocker(...args);
  return Object.keys(JSON.parse(text) as Record<string, unknown>);
}

/** Secrets of the run never reach the output: the join token is replaced wherever it could appear. */
let joinToken = "";
const redact = (text: string) => (joinToken ? text.replaceAll(joinToken, "<join token>") : text);

// --- Platform -------------------------------------------------------------------------------------

function apiEnv(): Record<string, string | undefined> {
  return {
    NOOK_URL: undefined,
    NODE_ENV: "production",
    API_HOST: "127.0.0.1",
    API_PORT,
    CORS_ORIGINS: "http://localhost:3000",
    DATABASE_URL: `postgres://app:app@localhost:${POSTGRES_PORT}/app`,
    REDIS_URL: `redis://localhost:${REDIS_PORT}`,
    ACORN_ADMIN_TOKEN: undefined,
    ACORN_ADMIN_TOKEN_FILE: tokenFile,
    ACORN_SECRET_KEY: secretKey,
    ACORN_BASE_DOMAIN: BASE_DOMAIN,
    ACORN_STATE_DIR: stateDir,
    ACORN_CA_DIR: caDir,
    ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
    // The API runs on the host: it probes the local edge where it publishes its HTTPS port.
    ACORN_EDGE_PROBE_ADDRESS: `127.0.0.1:${EDGE_HTTPS_PORT}`,
    // Agents join through the relay, the address node 2 reaches the host at.
    ACORN_PUBLIC_URL: `http://${gateway}:${API_PORT}`,
    ACORN_LOCAL_AGENT: "true",
    // The sample app is served from a local repository (file://), test only.
    ACORN_GIT_ALLOW_FILE_URLS: "true",
    // Shorter than the defaults (15 s, 2 min) so that criterion 5 does not wait: offline after 3
    // missed heartbeats, that is 15 s here and 45 s with the defaults, both under its 60 s.
    ACORN_AGENT_HEARTBEAT_MS: HEARTBEAT_MS,
    ACORN_AGENT_REATTACH_TIMEOUT: "15000",
  };
}

/** Starts the API on the host, as the M1 acceptance does. Each start writes its own log. */
async function startApi(): Promise<string> {
  apiStarts += 1;
  const logPath = join(scratch, `api-${apiStarts}.log`);
  const log = Bun.file(logPath);
  api = Bun.spawn(["bun", "apps/api/src/index.ts"], {
    cwd: ROOT,
    env: { ...env, ...apiEnv() },
    stdout: log,
    stderr: log,
  });
  return waitForApi(apiUrl, logPath);
}

async function stopApi(): Promise<void> {
  if (!api) return;
  api.kill("SIGTERM");
  await Promise.race([api.exited, sleep(30_000)]);
  api = undefined;
}

/**
 * The control plane is on the host loopback, which node 2 cannot reach. The relay listens on the
 * host side of the node's Compose network and forwards the join route and the CA route (NTA-112)
 * only: the agent calls the control plane once, to join (M2-A), and everything else goes from the
 * control plane to the agent.
 */
function startJoinRelay(): Bun.Server<undefined> {
  return Bun.serve({
    hostname: gateway,
    port: Number(API_PORT),
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const ca = request.method === "GET" && pathname === CA_PATH;
      if (!ca && (request.method !== "POST" || pathname !== JOIN_PATH))
        return new Response("Not found\n", { status: 404 });
      const upstream = ca
        ? await fetch(`${apiUrl}${CA_PATH}`)
        : await fetch(`${apiUrl}${JOIN_PATH}`, {
            method: "POST",
            headers: { "content-type": request.headers.get("content-type") ?? "application/json" },
            body: await request.arrayBuffer(),
          });
      return new Response(await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
      });
    },
  });
}

async function ensureImage(image: string, build: string[]): Promise<void> {
  if (image !== (image === AGENT_IMAGE ? env.M2_AGENT_IMAGE : env.M2_CADDY_IMAGE)) {
    console.info(`Building ${image}`);
    await must(["docker", "build", "--quiet", "--tag", image, ...build]);
    builtImages.push(image);
  }
}

function nodeEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    M2_NODE_CONTAINER: NODE_CONTAINER,
    M2_AGENT_PORT: AGENT_PORT,
    M2_NODE_HTTP_PORT: NODE_HTTP_PORT,
    M2_NODE_HTTPS_PORT: NODE_HTTPS_PORT,
    M2_NODE_SOCKET_DIR: socketDir,
    M2_SOCKET_GID: String(process.getgid?.() ?? 0),
    M2_REPO: repo,
    ...extra,
  };
}

/** `docker compose` of deploy/edge/compose.yaml for the local server, on the run's names and ports. */
function edgeCompose(args: string[]): Promise<string> {
  return must(["docker", "compose", "-p", EDGE_PROJECT, "-f", EDGE_COMPOSE, ...args], {
    env: {
      ACORN_CADDY_IMAGE: CADDY_IMAGE,
      ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
      ACORN_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
      ACORN_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
      ACORN_PLATFORM_NETWORK: PLATFORM_NETWORK,
    },
  });
}

/** `docker compose` of deploy/agent/compose.yaml, run against node 2's engine. */
function agentCompose(args: string[], extra: Record<string, string> = {}): Promise<string> {
  return must(["docker", "compose", "-p", AGENT_PROJECT, "-f", AGENT_COMPOSE, "-f", AGENT_OVERRIDE, ...args], {
    env: {
      DOCKER_HOST: nodeHost,
      ACORN_AGENT_IMAGE: AGENT_IMAGE,
      ACORN_CADDY_IMAGE: CADDY_IMAGE,
      // Inside the node every port binds to all its interfaces; node2.compose.yaml publishes them
      // on the host loopback only.
      ACORN_BIND_ADDRESS: "0.0.0.0",
      ACORN_AGENT_PORT: "7443",
      ACORN_EDGE_HTTP_PORT: "80",
      ACORN_EDGE_HTTPS_PORT: "443",
      // The node's socket belongs to the host user's group (node2.compose.yaml, --group).
      DOCKER_GID: String(process.getgid?.() ?? 0),
      ACORN_AGENT_ENDPOINT: AGENT_ENDPOINT,
      M2_REPO: repo,
      ...extra,
    },
  });
}

async function startPlatform(): Promise<void> {
  await Promise.all(
    [
      ["docker", "info", "--format", "{{.ServerVersion}}"],
      ["docker", "compose", "version", "--short"],
      ["git", "--version"],
      ["curl", "--version"],
      ["openssl", "version"],
    ].map(tool => must(tool))
  );
  // A Unix socket path holds at most 107 bytes.
  check(nodeSocket.length < 100, `the temporary directory is too long for a Unix socket: ${nodeSocket}`);

  await Promise.all([home, stateDir, pkiDir].map(dir => mkdir(dir, { recursive: true })));
  // The node's dockerd creates its socket here, as root: the directory stays traversable.
  await mkdir(socketDir, { recursive: true, mode: 0o755 });
  await writeFile(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });

  console.info("Compiling the acorn CLI");
  cli = await compileCli(join(scratch, "acorn"), home);

  await ensureImage(AGENT_IMAGE, ["--file", "docker/Dockerfile", "--target", "agent", "."]);
  await ensureImage(CADDY_IMAGE, ["deploy/caddy"]);
  await createSampleRepository(repo);

  console.info(`Starting PostgreSQL and Redis (Compose project ${CONTROL_PLANE_PROJECT})`);
  controlPlaneStarted = true;
  await must(["docker", "compose", "-p", CONTROL_PLANE_PROJECT, "-f", CONTROL_PLANE_COMPOSE, "up", "-d", "--wait"], {
    env: { M2_POSTGRES_PORT: POSTGRES_PORT, M2_REDIS_PORT: REDIS_PORT },
  });
  console.info(`Starting ${EDGE_CONTAINER} on ${PLATFORM_NETWORK} (deploy/edge/compose.yaml, project ${EDGE_PROJECT})`);
  edgeStarted = true;
  await edgeCompose(["up", "-d", "--no-build", "--pull", "missing", "--wait"]);

  console.info(`Starting node 2 in Docker-in-Docker (Compose project ${NODE_PROJECT})`);
  nodeStarted = true;
  await must(["docker", "compose", "-p", NODE_PROJECT, "-f", NODE_COMPOSE, "up", "-d", "--wait"], { env: nodeEnv() });
  gateway = (
    await docker("inspect", NODE_CONTAINER, "--format", "{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}")
  )
    .trim()
    .split(" ")[0] as string;
  check(gateway, "node 2 has no gateway");

  // The agent clones the URL the control plane cloned: the repository sits at the same path on the
  // node, owned by the agent's user (uid 1000) whatever the host user is.
  await must([
    "docker",
    "exec",
    NODE_CONTAINER,
    "sh",
    "-c",
    'mkdir -p "$1" && cp -a /mnt/sample-app/. "$1" && chown -R 1000:1000 "$1"',
    "sh",
    repo,
  ]);

  // The images the node runs come from the host: the agent and the edge are built from this
  // checkout, and whoami is loaded to spare a registry pull. Everything else the node pulls itself.
  if ((await exec(["docker", "image", "inspect", WHOAMI])).code !== 0) await docker("pull", "--quiet", WHOAMI);
  const archive = join(scratch, "images.tar");
  await docker("save", "--output", archive, AGENT_IMAGE, CADDY_IMAGE, WHOAMI);
  await nodeDocker("load", "--quiet", "--input", archive);
  await rm(archive);

  relay = startJoinRelay();
  console.info(`Starting the API on ${apiUrl} (join relay on http://${gateway}:${API_PORT}${JOIN_PATH})`);
  instanceId = await startApi();
  await acorn("login", "--url", apiUrl, "--token-file", tokenFile);
}

async function cleanup(): Promise<void> {
  await stopApi();
  await relay?.stop(true);
  if (flags.keep) {
    console.info(
      `\n--keep: leaving instance ${instanceId ?? "?"}, the Compose projects ${CONTROL_PLANE_PROJECT}, ` +
        `${EDGE_PROJECT} and ${NODE_PROJECT}, the images ${builtImages.join(", ") || "-"} and ${scratch}.\n` +
        `Node 2: docker -H ${nodeHost} ps`
    );
    return;
  }
  console.info("\nCleaning up");
  // Node 2 holds every remote object: removing it and its anonymous /var/lib/docker volume is enough.
  if (nodeStarted)
    await quiet(
      ["docker", "compose", "-p", NODE_PROJECT, "-f", NODE_COMPOSE, "down", "--volumes", "--remove-orphans"],
      {
        env: nodeEnv(),
      }
    );
  if (instanceId) {
    const filter = `label=${LABEL}.instance=${instanceId}`;
    const containers = lines(await quiet(["docker", "ps", "-aq", "--filter", filter]));
    if (containers.length > 0) await quiet(["docker", "rm", "-f", "-v", ...containers]);
    for (const network of lines(await quiet(["docker", "network", "ls", "-q", "--filter", filter]))) {
      // The edge is attached to managed networks: detach it before removing them.
      // oxlint-disable-next-line no-await-in-loop
      await quiet(["docker", "network", "disconnect", "-f", network, EDGE_CONTAINER]);
      // oxlint-disable-next-line no-await-in-loop
      await quiet(["docker", "network", "rm", network]);
    }
    const volumes = lines(await quiet(["docker", "volume", "ls", "-q", "--filter", filter]));
    if (volumes.length > 0) await quiet(["docker", "volume", "rm", "-f", ...volumes]);
    const images = lines(await quiet(["docker", "image", "ls", "-q", "--filter", filter]));
    if (images.length > 0) await quiet(["docker", "image", "rm", "-f", ...new Set(images)]);
  }
  if (edgeStarted)
    await quiet(["docker", "compose", "-p", EDGE_PROJECT, "-f", EDGE_COMPOSE, "down", "--volumes"], {
      env: {
        ACORN_PLATFORM_NETWORK: PLATFORM_NETWORK,
        ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
        ACORN_CADDY_IMAGE: CADDY_IMAGE,
      },
    });
  if (controlPlaneStarted)
    await quiet([
      "docker",
      "compose",
      "-p",
      CONTROL_PLANE_PROJECT,
      "-f",
      CONTROL_PLANE_COMPOSE,
      "down",
      "--volumes",
      "--remove-orphans",
    ]);
  if (builtImages.length > 0) await quiet(["docker", "image", "rm", ...builtImages]);
  await rm(scratch, { recursive: true, force: true });
}

// --- Criteria (spec M2 6.5) -----------------------------------------------------------------------

const staging = ["--project", "shop", "--env", "staging"];
const production = ["--project", "shop"];

/** Reads stdout of a long-running command until a line matches, then stops it. */
async function followUntil(args: string[], needle: string, timeoutMs = 60_000): Promise<string> {
  check(cli, "the CLI is not compiled");
  const child = Bun.spawn([join(scratch, "acorn"), ...args], {
    cwd: ROOT,
    env: { ...env, HOME: home, ACORN_URL: undefined, ACORN_TOKEN: undefined },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  let seen = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      seen += decoder.decode(chunk, { stream: true });
      const found = seen.split("\n").find(line => line.includes(needle));
      if (found) return found.trim();
    }
    throw new Error(`no line with "${needle}" before the stream ended (exit ${await child.exited})`);
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

/** A client certificate for a direct call to the agent: openssl only, signed by `ca` (criterion 2). */
async function clientCertificate(name: string, subject: string, ca: { cert: string; key: string }) {
  const key = join(pkiDir, `${name}.key`);
  const csr = join(pkiDir, `${name}.csr`);
  const cert = join(pkiDir, `${name}.pem`);
  const extensions = join(pkiDir, `${name}.cnf`);
  await writeFile(extensions, "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n");
  await must([
    "openssl",
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    key,
    "-out",
    csr,
    "-subj",
    `/CN=${subject}`,
  ]);
  await must([
    "openssl",
    "x509",
    "-req",
    "-in",
    csr,
    "-CA",
    ca.cert,
    "-CAkey",
    ca.key,
    "-set_serial",
    `0x${randomBytes(8).toString("hex")}`,
    "-days",
    "1",
    "-extfile",
    extensions,
    "-out",
    cert,
  ]);
  return { cert, key };
}

/** GET /v1/health on the agent, straight from the host, with the given client certificate if any. */
async function callAgent(caFile: string, client?: { cert: string; key: string }): Promise<string> {
  const result = await exec([
    "curl",
    "--silent",
    "--show-error",
    "--max-time",
    "10",
    "--cacert",
    caFile,
    ...(client ? ["--cert", client.cert, "--key", client.key] : []),
    "--write-out",
    "%{http_code}",
    "--output",
    "/dev/null",
    `${AGENT_ENDPOINT}/v1/health`,
  ]);
  return result.code === 0 ? `HTTP ${result.stdout.trim()}` : `refused (curl ${result.code}: ${result.stderr.trim()})`;
}

async function platformHost(scope: string[], resource: string, fallbackBase: string): Promise<string> {
  const domains = await acornJson<Domain[]>(...scope, "domain", "list", resource);
  const platform = domains.find(domain => domain.origin === "platform")?.host;
  return platform ?? `${resource}-${scope.at(-1) ?? "production"}-shop.${fallbackBase}`;
}

/** Copies the root certificate of an edge's internal CA, which Caddy writes with its first certificate. */
async function copyEdgeRoot(on: "host" | "node", container: string, file: string): Promise<void> {
  const source = `${container}:/data/caddy/pki/authorities/local/root.crt`;
  await eventually(`the internal CA of ${container}`, async () => {
    const result = await exec(["docker", ...(on === "node" ? ["-H", nodeHost] : []), "cp", source, file]);
    return result.code === 0 ? true : undefined;
  });
}

const gone = async (on: "host" | "node", name: string) =>
  (await exec(["docker", ...(on === "node" ? ["-H", nodeHost] : []), "inspect", name])).code !== 0;
/** How many of `from` are still in `to`. */
const kept = (from: string[], to: string[]) => from.filter(id => to.includes(id)).length;

/** Ids of the running containers of the instance on each engine, to compare across a restart. */
async function runningContainers(): Promise<{ host: string[]; node: string[] }> {
  const label = `${LABEL}.instance=${instanceId}`;
  const [host, node] = await Promise.all([containersWith("host", label), containersWith("node", label)]);
  return { host: host.toSorted(), node: node.toSorted() };
}

async function criteria(): Promise<void> {
  let node2: Server | undefined;
  let local: Server | undefined;

  await report.criterion(
    1,
    "acorn server add node-2 gives a one-time token; the agent joins; server list shows it online",
    async evidence => {
      const created = await acornJson<{
        server: Server;
        joinToken: string;
        joinCommand: string;
        expiresAt: string;
      }>("server", "add", NODE_SLUG, "--name", "Node 2", "--base-domain", NODE_BASE_DOMAIN);
      joinToken = created.joinToken;
      check(created.server.status === "pending", `node-2 is ${created.server.status} before its join`);
      check(created.joinCommand.includes(joinToken), "the join command does not carry the token");
      evidence.push(
        `acorn server add ${NODE_SLUG}: ${created.server.status}, token of ${joinToken.length} characters ` +
          `(not shown) valid until ${created.expiresAt}`
      );
      evidence.push(`join command: ${redact(created.joinCommand)}`);

      // NTA-112: the join command pins the instance CA, as openssl prints its SHA-256.
      const caFingerprint = /ACORN_CA_FINGERPRINT=([0-9a-f]{64})\b/.exec(created.joinCommand)?.[1] ?? "";
      const printed = await must([
        "openssl",
        "x509",
        "-noout",
        "-fingerprint",
        "-sha256",
        "-in",
        join(caDir, "ca.pem"),
      ]);
      check(
        caFingerprint !== "" && printed.replaceAll(":", "").toLowerCase().includes(caFingerprint),
        `the join command pins ${caFingerprint || "no CA"}, openssl gives ${printed.trim()}`
      );
      evidence.push(`join command: ACORN_CA_FINGERPRINT=${caFingerprint.slice(0, 16)}... = openssl x509 -fingerprint`);
      // An agent expecting another CA stops before the token leaves: the token still joins below.
      const otherCa = await nodeExec(
        "run",
        "--rm",
        "--env",
        `ACORN_CONTROL_PLANE_URL=http://${gateway}:${API_PORT}`,
        "--env",
        "ACORN_ALLOW_HTTP_CONTROL_PLANE=true",
        "--env",
        `ACORN_CA_FINGERPRINT=${"0".repeat(64)}`,
        "--env",
        `ACORN_JOIN_TOKEN=${joinToken}`,
        "--env",
        "ACORN_AGENT_ENDPOINT=https://node-2c.invalid:7443",
        "--env",
        "ACORN_AGENT_STATE_DIR=/tmp/acorn",
        AGENT_IMAGE
      );
      const caRefusal = lines(redact(`${otherCa.stdout}\n${otherCa.stderr}`)).find(line =>
        line.includes("AGENT_REJECTED")
      );
      check(otherCa.code !== 0 && caRefusal, `another CA fingerprint: exit ${otherCa.code}, no AGENT_REJECTED`);
      evidence.push(`an agent expecting another CA exits ${otherCa.code} before sending the token: ${caRefusal}`);

      // As on a real node: deploy/agent/compose.yaml with the values of the join command, the token
      // in a file of the node readable by the agent's user (NTA-88). Compose mounts the secret from
      // the node's engine: the file goes in through the socket directory node 2 mounts, then sits at
      // the same path as the host copy. Both go with the run (the host directory, node 2).
      await writeFile(joinTokenFile, `${joinToken}\n`, { mode: 0o600 });
      await writeFile(join(socketDir, "join-token"), `${joinToken}\n`, { mode: 0o600 });
      await docker(
        "exec",
        NODE_CONTAINER,
        "sh",
        "-c",
        'install -o 1000 -g 1000 -m 0400 /run/acorn-node2/join-token "$1" && rm /run/acorn-node2/join-token',
        "sh",
        joinTokenFile
      );
      await agentCompose(["up", "-d", "--no-build", "--pull", "missing"], {
        ACORN_CONTROL_PLANE_URL: `http://${gateway}:${API_PORT}`,
        // The lab API listens on plain HTTP behind the Docker gateway.
        ACORN_ALLOW_HTTP_CONTROL_PLANE: "true",
        ACORN_CA_FINGERPRINT: caFingerprint,
        ACORN_JOIN_TOKEN_FILE: joinTokenFile,
      });
      node2 = await waitForStatus(NODE_SLUG, "online", 120_000);
      check(node2.agentVersion && node2.certificateExpiresAt, "node-2 reports no agent version or certificate");
      check(node2.certificateFingerprint, "node-2 has no pinned certificate fingerprint");
      evidence.push(
        `acorn server list: ${NODE_SLUG} ${node2.status}, agent ${node2.agentVersion}, Docker ${node2.dockerVersion ?? "?"}, ` +
          `certificate until ${node2.certificateExpiresAt}, endpoint ${node2.endpoint ?? "?"}, ` +
          `pinned SHA-256 ${node2.certificateFingerprint.slice(0, 16)}...`
      );
      local = await server("local");
      evidence.push(`local server: ${local.kind}, ${local.status}`);

      const agentEnv = await nodeDocker("inspect", NODE_AGENT, "--format", "{{json .Config.Env}}");
      check(!agentEnv.includes(joinToken), "the join token is in the environment of acorn-agent");
      check(
        agentEnv.includes("ACORN_JOIN_TOKEN_FILE=/run/secrets/acorn_join_token"),
        "acorn-agent did not get the join token as a file"
      );
      evidence.push("docker inspect acorn-agent: ACORN_JOIN_TOKEN_FILE=/run/secrets/acorn_join_token, no token value");
      check(agentEnv.includes(`ACORN_CA_FINGERPRINT=${caFingerprint}`), "acorn-agent did not get the CA fingerprint");
      const agentLogs = await nodeExec("logs", NODE_AGENT);
      check(
        !`${agentLogs.stdout}${agentLogs.stderr}`.includes("agent.ca_not_pinned"),
        "acorn-agent joined without checking the CA"
      );

      const openssl = (await nodeDocker("exec", NODE_AGENT, "openssl", "version")).trim();
      const [major, minor] = (/OpenSSL (\d+)\.(\d+)/.exec(openssl) ?? []).slice(1).map(Number);
      check(major !== undefined && minor !== undefined && major >= 3, `the agent image has ${openssl}`);
      evidence.push(`agent image ${AGENT_IMAGE}: ${openssl} (3.0 or later)`);
      // NTA-89: the Docker CLI comes from Docker's APT repository, not Debian's; lot J9 rebuilds
      // the Compose and Buildx plugins from their release tags.
      const tools = await Promise.all(
        [
          ["docker", "version", "--format", "{{.Client.Version}} (API {{.Client.APIVersion}})"],
          ["docker", "compose", "version", "--short"],
          ["docker", "buildx", "version"],
        ].map(async command => (await nodeDocker("exec", NODE_AGENT, ...command)).trim())
      );
      evidence.push(`agent image: Docker CLI ${tools[0]}, Compose ${tools[1]}, ${tools[2]}`);

      // A second agent with the same token, from a fresh state, as an operator reusing it would.
      const reuse = await nodeExec(
        "run",
        "--rm",
        "--env",
        `ACORN_CONTROL_PLANE_URL=http://${gateway}:${API_PORT}`,
        "--env",
        "ACORN_ALLOW_HTTP_CONTROL_PLANE=true",
        "--env",
        `ACORN_CA_FINGERPRINT=${caFingerprint}`,
        "--env",
        `ACORN_JOIN_TOKEN=${joinToken}`,
        "--env",
        "ACORN_AGENT_ENDPOINT=https://node-2b.invalid:7443",
        "--env",
        "ACORN_AGENT_STATE_DIR=/tmp/acorn",
        AGENT_IMAGE
      );
      const refusal = lines(redact(`${reuse.stdout}\n${reuse.stderr}`)).find(line =>
        line.includes("JOIN_TOKEN_INVALID")
      );
      check(reuse.code !== 0 && refusal, `reusing the token: exit ${reuse.code}, no JOIN_TOKEN_INVALID`);
      evidence.push(`reusing the token: the agent exits ${reuse.code}: ${refusal}`);
    }
  );

  await report.criterion(
    2,
    "The channel is mTLS: a direct call without the control plane's certificate is refused; no SSH",
    async evidence => {
      check(node2 && instanceId, "criterion 1 did not join node-2");
      const instanceCa = { cert: join(caDir, "ca.pem"), key: join(caDir, "ca.key") };
      const none = await callAgent(instanceCa.cert);
      check(none.startsWith("refused"), `without a client certificate: ${none}`);
      evidence.push(`curl ${AGENT_ENDPOINT}/v1/health without a client certificate: ${none}`);

      const rogueCa = { cert: join(pkiDir, "rogue-ca.pem"), key: join(pkiDir, "rogue-ca.key") };
      await must([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=rogue-ca",
        "-keyout",
        rogueCa.key,
        "-out",
        rogueCa.cert,
      ]);
      const subject = `control-plane:${instanceId}`;
      const rogue = await callAgent(instanceCa.cert, await clientCertificate("rogue", subject, rogueCa));
      check(rogue.startsWith("refused"), `with a certificate of another CA: ${rogue}`);
      evidence.push(`with a certificate of another CA, CN ${subject}: ${rogue}`);

      // Controls: the instance CA with another CN reaches the agent but is forbidden (I23); with the
      // control plane's CN it is accepted, so the refusals above come from the chain.
      const otherCn = await callAgent(instanceCa.cert, await clientCertificate("other", "agent:intruder", instanceCa));
      check(otherCn === "HTTP 403", `instance CA, CN agent:intruder: ${otherCn}`);
      const accepted = await callAgent(instanceCa.cert, await clientCertificate("control", subject, instanceCa));
      check(accepted === "HTTP 200", `instance CA, CN ${subject}: ${accepted}`);
      evidence.push(`instance CA with CN agent:intruder: ${otherCn}; with CN ${subject}: ${accepted}`);

      const sshInAgent = (
        await nodeDocker("exec", NODE_AGENT, "sh", "-c", "for b in ssh sshd scp sftp; do command -v $b; done; true")
      ).trim();
      check(sshInAgent === "", `the agent image has ${sshInAgent}`);
      const sshdOnNode = (await docker("exec", NODE_CONTAINER, "sh", "-c", "command -v sshd || true")).trim();
      check(sshdOnNode === "", `node 2 has ${sshdOnNode}`);
      const published = lines(await docker("port", NODE_CONTAINER)).map(line => line.split(" ")[0]);
      check(
        published.every(port => ["7443/tcp", "80/tcp", "443/tcp"].includes(port ?? "")),
        `node 2 publishes ${published.join(", ")}`
      );
      evidence.push(
        `no ssh, sshd, scp nor sftp in the agent image, no sshd on node 2, which publishes only ${published.join(", ")}`
      );
    }
  );

  let stagingEnv: Environment | undefined;
  const ids: { web?: string; api?: string; apiDeployment?: string; webDeployment?: string } = {};
  await report.criterion(
    3,
    "acorn env create staging --server node-2: web (image) and api (Dockerfile built on node 2) over HTTPS",
    async evidence => {
      check(node2 && local, "criterion 1 did not join node-2");
      await acorn("project", "create", "shop");
      // The local server keeps serving production: criterion 6 needs active projects on both servers.
      await acorn(...production, "resource", "create", "web", "--image", WHOAMI, "--port", "80");
      const localWeb = await deployWait(production, "web");
      evidence.push(`production (server local): web revision ${localWeb.revision} ${localWeb.status}`);

      await acorn(...production, "env", "create", "staging", "--server", NODE_SLUG);
      stagingEnv = (await acornJson<Environment[]>(...production, "env", "list")).find(item => item.slug === "staging");
      check(stagingEnv?.serverId === node2.id, `staging is on ${stagingEnv?.serverId ?? "no server"}`);
      evidence.push(`acorn env create staging --server ${NODE_SLUG}: environment ${stagingEnv.id} on ${node2.id}`);

      await acorn(...staging, "resource", "create", "web", "--image", WHOAMI, "--port", "80");
      const web = await deployWait(staging, "web");
      ids.webDeployment = web.id;
      ids.web = (await statusOf(staging, "web")).resource.id;
      evidence.push(`staging web: acorn deploy --wait gives revision ${web.revision} ${web.status}`);

      await acorn(...staging, "resource", "create", "api", "--git", `file://${repo}`, "--port", "3000");
      const apiDeployment = await deployWait(staging, "api");
      ids.apiDeployment = apiDeployment.id;
      ids.api = (await statusOf(staging, "api")).resource.id;
      const imageRef = apiDeployment.artifact?.imageRef ?? "";
      check(imageRef.startsWith("acorn.local/"), `api artifact ${imageRef}`);
      const built = (await nodeDocker("image", "inspect", imageRef, "--format", "{{.Id}}")).trim();
      const onHost = await exec(["docker", "image", "inspect", imageRef]);
      check(onHost.code !== 0, `${imageRef} exists on the local engine`);
      evidence.push(
        `staging api: revision ${apiDeployment.revision} active, ${imageRef} built on node 2 (${built.slice(0, 19)}), absent from the local engine`
      );
      const config = await acornJson<{ config: { resource: { healthCheck?: { type: string; path?: string } } } }>(
        ...staging,
        "config",
        "api"
      );
      const health = config.config.resource.healthCheck;
      check(health?.type === "http" && health.path === "/health", "paas.yaml health check not applied");
      evidence.push(`api health check from paas.yaml: ${health.type} ${health.path}, passed before activation`);

      const webHost = await platformHost(staging, "web", NODE_BASE_DOMAIN);
      const apiHost = await platformHost(staging, "api", NODE_BASE_DOMAIN);
      evidence.push(
        `platform hostnames: ${webHost}, ${apiHost}` +
          (webHost.endsWith(`.${NODE_BASE_DOMAIN}`)
            ? ` (base domain of ${NODE_SLUG}, M2-F)`
            : " (instance base domain)")
      );
      await copyEdgeRoot("node", NODE_EDGE, nodeEdge.caFile);
      const webHttps = await httpsOkVia(nodeEdge, webHost);
      check(webHttps.body.includes("Hostname:"), `${webHost} does not reach whoami`);
      const apiHttps = await httpsOkVia(nodeEdge, apiHost);
      check(apiHttps.body.includes(apiDeployment.id), `${apiHost} does not answer with its deployment id`);
      evidence.push(
        `through the edge of node 2 (127.0.0.1:${NODE_HTTPS_PORT}, its internal CA): ${webHost} HTTP ${webHttps.status}, ` +
          `${apiHost} -> ${apiHttps.body.trim()}`
      );

      const stagingLabel = `${LABEL}.environment=${stagingEnv.id}`;
      const [hostContainers, hostImages, nodeContainers] = await Promise.all([
        containersWith("host", stagingLabel, true),
        docker("image", "ls", "-q", "--filter", `label=${stagingLabel}`).then(lines),
        containersWith("node", stagingLabel),
      ]);
      check(hostContainers.length === 0 && hostImages.length === 0, "staging has objects on the local engine");
      const labelled = await containersWith("node", `${LABEL}.server=${node2.id}`);
      check(nodeContainers.length >= 2 && labelled.length >= nodeContainers.length, "staging containers on node 2");
      evidence.push(
        `local engine: 0 container and 0 image of staging; node 2: ${nodeContainers.length} containers of staging, ` +
          `all labelled ${LABEL}.server=${node2.id}`
      );
    }
  );

  await report.criterion(
    4,
    "Remote logs (build, runtime --follow), restart, stop and delete; delete keeps retain volumes",
    async evidence => {
      check(ids.apiDeployment && stagingEnv, "criterion 3 did not deploy api on node 2");
      const build = await acorn(...staging, "logs", ids.apiDeployment, "--stream", "build");
      const building = lines(build).find(line => line.includes("Building acorn.local/"));
      check(building, "no build log");
      evidence.push(
        `acorn logs ${ids.apiDeployment} --stream build: ${lines(build).length} lines, "${building.trim()}"`
      );
      const runtime = await followUntil(
        [...staging, "logs", ids.apiDeployment, "--follow", "--stream", "runtime"],
        "sample-app listening"
      );
      evidence.push(`acorn logs ${ids.apiDeployment} --follow --stream runtime: "${runtime}"`);

      await acorn(
        ...staging,
        "resource",
        "create",
        "box",
        "--image",
        WHOAMI,
        "--port",
        "80",
        "--volume",
        "keep:/data:retain",
        "--volume",
        "scratch:/cache:delete"
      );
      await deployWait(staging, "box");
      const boxId = (await statusOf(staging, "box")).resource.id;
      const boxLabel = `${LABEL}.resource=${boxId}`;
      const [container] = await containersWith("node", boxLabel);
      check(container, "box has no container on node 2");
      const startedAt = async () =>
        (await nodeDocker("inspect", container, "--format", "{{.State.Running}} {{.State.StartedAt}}")).trim();
      const before = await startedAt();
      await acorn(...staging, "resource", "restart", "box");
      const restarted = await eventually("box to restart", async () => {
        const now = await startedAt();
        return now !== before && now.startsWith("true") ? now : undefined;
      });
      evidence.push(
        `acorn resource restart box: container ${container.slice(0, 12)} on node 2 restarted (${before.split(" ")[1]} -> ${restarted.split(" ")[1]})`
      );

      await acorn(...staging, "resource", "stop", "box");
      await eventually("box to stop", async () => ((await startedAt()).startsWith("false") ? true : undefined));
      const stopped = await eventually("box stopped", async () => {
        const status = (await statusOf(staging, "box")).resource.status;
        return status === "stopped" ? status : undefined;
      });
      evidence.push(`acorn resource stop box: container stopped on node 2, resource ${stopped}`);

      const volumesOf = async () =>
        lines(await nodeDocker("volume", "ls", "--filter", `label=${boxLabel}`, "--format", "{{.Name}}"));
      const volumesBefore = await volumesOf();
      await acorn(...staging, "resource", "delete", "box");
      await eventually("box to be deleted", async () => {
        const { resources } = await acornJson<{ resources: { slug: string }[] }>(...staging, "status");
        const left = await containersWith("node", boxLabel, true);
        return resources.every(item => item.slug !== "box") && left.length === 0 ? true : undefined;
      });
      const left = await volumesOf();
      check(left.length === 1 && left[0]?.endsWith("-keep"), `volumes left: ${left.join(", ")}`);
      evidence.push(
        `acorn resource delete box: no container left on node 2, volumes ${volumesBefore.join(", ")} -> ${left.join(", ")}`
      );
    }
  );

  await report.criterion(
    5,
    "Agent stopped: offline within 60 s, deploys fail with AGENT_UNREACHABLE; restarted: online, edge reattached",
    async evidence => {
      check(node2 && stagingEnv, "criteria 1 and 3 did not run");
      await nodeDocker("stop", NODE_AGENT);
      const stoppedAt = Date.now();
      await waitForStatus(NODE_SLUG, "offline", OFFLINE_LIMIT_MS + 30_000);
      const offlineAfter = Date.now() - stoppedAt;
      check(offlineAfter < OFFLINE_LIMIT_MS, `offline after ${Math.round(offlineAfter / 1000)} s`);
      evidence.push(
        `docker stop ${NODE_AGENT} on node 2: ${NODE_SLUG} offline after ${Math.round(offlineAfter / 1000)} s ` +
          `(heartbeat ${HEARTBEAT_MS} ms, offline after 3 misses)`
      );

      const started = Date.now();
      const failed = await attempt("--json", ...staging, "deploy", "web", "--wait", "--timeout", "120");
      const failedAfter = Math.round((Date.now() - started) / 1000);
      const output = `${failed.stdout}\n${failed.stderr}`;
      check(
        failed.code !== 0 && output.includes("AGENT_UNREACHABLE"),
        `deploy while offline: exit ${failed.code}, ${output.trim().slice(-300)}`
      );
      const failure = failed.stdout.trim().startsWith("{")
        ? (() => {
            const deployment = JSON.parse(failed.stdout) as Deployment;
            return `revision ${deployment.revision} ${deployment.status} (${deployment.error?.code})`;
          })()
        : lines(failed.stderr).find(line => line.includes("AGENT_UNREACHABLE"));
      check(failedAfter < 30, `the deployment took ${failedAfter} s to fail`);
      evidence.push(`acorn deploy web --wait on staging: ${failure}, after ${failedAfter} s`);

      const edgeNetworks = (await networksOf("node", NODE_EDGE)).filter(network => network.startsWith("acorn-"));
      const managed = edgeNetworks.find(network => network !== "acorn-platform");
      check(managed, `the edge of node 2 is on ${edgeNetworks.join(", ")}`);
      await nodeDocker("network", "disconnect", managed, NODE_EDGE);
      check(!(await networksOf("node", NODE_EDGE)).includes(managed), "the edge is still attached");
      evidence.push(`docker network disconnect ${managed} ${NODE_EDGE} on node 2, by hand`);

      const logsSince = new Date().toISOString();
      await nodeDocker("start", NODE_AGENT);
      const restartedAt = Date.now();
      const back = await waitForStatus(NODE_SLUG, "online", 120_000);
      evidence.push(
        `docker start ${NODE_AGENT}: ${NODE_SLUG} ${back.status} after ${Math.round((Date.now() - restartedAt) / 1000)} s`
      );
      const agentLog = await nodeExec("logs", "--since", logsSince, NODE_AGENT);
      const events = lines(redact(`${agentLog.stdout}\n${agentLog.stderr}`))
        .map(line => /"event":"([^"]+)"/.exec(line)?.[1])
        .filter(Boolean);
      check(
        events.includes("agent.identity_loaded") && !events.includes("agent.joined"),
        `agent events: ${events.join(", ")}`
      );
      evidence.push("the agent reused its saved identity (agent.identity_loaded, no join): no new token");

      await eventually(
        "the reconcile to reattach the edge",
        async () => ((await networksOf("node", NODE_EDGE)).includes(managed) ? true : undefined),
        120_000
      );
      const webHost = await platformHost(staging, "web", NODE_BASE_DOMAIN);
      const again = await httpsOkVia(nodeEdge, webHost);
      evidence.push(`the reconcile reattached ${NODE_EDGE} to ${managed}; ${webHost} HTTP ${again.status}`);
    }
  );

  await report.criterion(
    6,
    "Reconcile at API start: active projects of both servers intact, an orphan project of the instance removed",
    async evidence => {
      check(node2 && local && instanceId, "criterion 1 did not run");
      const orphan = (serverId: string, name: string) => [
        "run",
        "--detach",
        "--name",
        name,
        "--label",
        `${LABEL}.managed=true`,
        "--label",
        `${LABEL}.instance=${instanceId}`,
        "--label",
        `${LABEL}.server=${serverId}`,
        "--label",
        `com.docker.compose.project=acorn-r-orphan${randomBytes(4).toString("hex")}`,
        WHOAMI,
      ];
      // Named after the run's project: the host engine may hold another run's orphan.
      const localOrphan = `${CONTROL_PLANE_PROJECT}-orphan-local`;
      const nodeOrphan = `${CONTROL_PLANE_PROJECT}-orphan-node2`;
      await docker(...orphan(local.id, localOrphan));
      await nodeDocker(...orphan(node2.id, nodeOrphan));
      const before = await runningContainers();
      evidence.push(
        `before: ${before.host.length} running containers of the instance on the local engine, ${before.node.length} on node 2, ` +
          "each with one orphan Compose project of the instance (docker run, labelled by hand)"
      );

      await stopApi();
      await startApi();
      evidence.push("API stopped (SIGTERM) and started again on the same database");
      await waitForStatus(NODE_SLUG, "online", 120_000);
      await eventually(
        "the orphans to be removed",
        async () => ((await gone("host", localOrphan)) && (await gone("node", nodeOrphan)) ? true : undefined),
        180_000
      );
      const after = await runningContainers();
      check(
        after.host.length === before.host.length - 1 && kept(before.host, after.host) === after.host.length,
        `local engine: ${before.host.length} -> ${after.host.length} containers`
      );
      check(
        after.node.length === before.node.length - 1 && kept(before.node, after.node) === after.node.length,
        `node 2: ${before.node.length} -> ${after.node.length} containers`
      );
      evidence.push(
        `after: both orphans removed; the ${after.host.length} local and ${after.node.length} node 2 containers are the same (not recreated)`
      );
      const reconciled = lines(await readFile(join(scratch, `api-${apiStarts}.log`), "utf8")).filter(line =>
        line.includes('"runtime.reconciled"')
      );
      if (reconciled.length > 0) evidence.push(`API log: ${reconciled.length} runtime.reconciled lines`);

      await copyEdgeRoot("host", EDGE_CONTAINER, localEdge.caFile);
      const localHost = await platformHost(production, "web", BASE_DOMAIN);
      const localHttps = await httpsOkVia(localEdge, localHost);
      const nodeHost2 = await platformHost(staging, "api", NODE_BASE_DOMAIN);
      const nodeHttps = await httpsOkVia(nodeEdge, nodeHost2);
      evidence.push(
        `${localHost} (local edge) HTTP ${localHttps.status}; ${nodeHost2} (node 2) HTTP ${nodeHttps.status}`
      );
    }
  );

  await report.criterion(
    7,
    "acorn domain list shows the stored status valid, with issuer and expiry (NTA-84)",
    async evidence => {
      for (const [scope, resource, where] of [
        [staging, "web", "node 2"],
        [staging, "api", "node 2"],
        [production, "web", "local"],
      ] as const) {
        // Polled every 5 minutes and after each activation (lot M); sequential to report each one.
        // oxlint-disable-next-line no-await-in-loop
        const domains = await eventually(
          `valid certificates for ${resource} (${where})`,
          async () => {
            const items = await acornJson<Domain[]>(...scope, "domain", "list", resource);
            return items.length > 0 && items.every(item => item.certificate.status === "valid") ? items : undefined;
          },
          360_000,
          5000
        );
        for (const domain of domains) {
          check(domain.certificate.issuer && domain.certificate.notAfter, `${domain.host} has no issuer or expiry`);
          evidence.push(
            `${domain.host} (${where}): ${domain.certificate.status}, issuer "${domain.certificate.issuer}", until ${domain.certificate.notAfter}`
          );
        }
      }
    }
  );

  await report.criterion(8, "Invariants I20 and I21 are refused with their codes", async evidence => {
    const expectRefusal = async (args: string[], code: string) => {
      const result = await attempt(...args);
      const message = lines(result.stderr).find(line => line.includes(code));
      check(result.code !== 0 && message, `acorn ${args.join(" ")}: exit ${result.code}, ${result.stderr.trim()}`);
      evidence.push(`acorn ${args.join(" ")}: ${message.trim()}`);
    };
    // I20: staging has active deployments on node-2.
    await expectRefusal(
      [...production, "env", "update", "staging", "--server", "local"],
      "ENVIRONMENT_HAS_DEPLOYMENTS"
    );
    // I21, when the scope becomes project: shop has environments on two servers.
    await expectRefusal(
      [...production, "project", "update", "--network-scope", "project"],
      "NETWORK_SCOPE_SPANS_SERVERS"
    );
    // I21, when a server changes: solo is in scope project, its environments on the local server.
    const solo = ["--project", "solo"];
    await acorn("project", "create", "solo");
    await acorn(...solo, "project", "update", "--network-scope", "project");
    await acorn(...solo, "env", "create", "qa");
    await expectRefusal([...solo, "env", "update", "qa", "--server", NODE_SLUG], "NETWORK_SCOPE_SPANS_SERVERS");
  });
}

/** Criterion 9, once the M2 platform is gone: the M1 acceptance on the same reserved ports. */
async function nonRegression(): Promise<void> {
  await report.criterion(
    9,
    "Non-regression: bun run test:acceptance (M1, check and integration included)",
    async evidence => {
      if (flags["skip-checks"]) {
        evidence.push(
          "--skip-checks: CI runs bun run check, the integration tests and the M1 acceptance in their own jobs"
        );
        return "SKIPPED";
      }
      const started = Date.now();
      const result = await exec(["bun", "run", "test:acceptance"], {
        env: {
          POC_POSTGRES_PORT: POSTGRES_PORT,
          POC_REDIS_PORT: REDIS_PORT,
          POC_API_PORT: API_PORT,
          POC_COMPOSE_PROJECT: `${CONTROL_PLANE_PROJECT}-poc`,
          POC_EDGE_COMPOSE_PROJECT: EDGE_PROJECT,
          ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
          ACORN_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
          ACORN_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
          ACORN_PLATFORM_NETWORK: PLATFORM_NETWORK,
          // The M1 run builds the edge image: under the run's tag, never the shared acorn-caddy:local.
          ACORN_CADDY_IMAGE: CADDY_IMAGE,
        },
      });
      if (!flags.keep && builtImages.includes(CADDY_IMAGE)) await quiet(["docker", "image", "rm", CADDY_IMAGE]);
      const table = lines(result.stdout).filter(line => /^\| \d /.test(line));
      for (const row of table) evidence.push(`M1 ${row}`);
      check(
        result.code === 0,
        `bun run test:acceptance exited ${result.code}: ${lines(result.stdout).slice(-3).join(" | ")}`
      );
      evidence.push(`bun run test:acceptance: exit 0 in ${Math.round((Date.now() - started) / 1000)} s`);
    }
  );
}

// --- Main -----------------------------------------------------------------------------------------

let exitCode = 1;
try {
  await startPlatform();
  await criteria();
} catch (error) {
  console.error(`Acceptance setup failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  const logPath = join(scratch, `api-${apiStarts}.log`);
  if (apiStarts > 0 && (await Bun.file(logPath).exists()))
    console.error(redact((await readFile(logPath, "utf8")).split("\n").slice(-20).join("\n")));
} finally {
  await cleanup();
}
if (report.results.length === 8) await nonRegression();
exitCode = report.results.length === 9 && report.passed() ? 0 : 1;
console.info(`\nM2 acceptance\n\n${report.table()}`);
if (flags.report) await report.write(flags.report, "M2 acceptance");
process.exit(exitCode);
