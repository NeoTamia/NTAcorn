#!/usr/bin/env bun
// M4 acceptance (lot Z, spec M4 4.4 and 4.6): the NTA-73 flow end to end in the browser, on an
// instance installed by install.sh in a throwaway Docker host, with a second node and the fake
// GitHub and OIDC provider. Playwright drives the UI (tests/m4/specs); this script sets the world up,
// answers the specs' requests for GitHub's side and Docker observations, writes the reports and
// removes what it created. See docs/acceptance-m4.md.
//
//   bun run test:acceptance:m4 [--keep] [--skip-checks] [--report <file.md>] [--artifacts <dir>]
//                              [--grep <pattern>] [--hold]
//
// --hold sets the world up and keeps it, with the fakes and the control API, until Ctrl+C, without
// running Playwright: `M4_STATE=<printed path> bun playwright test -c tests/m4/playwright.config.ts`
// then replays criteria against it while the specs are written.
//
// Layout of a run (Compose projects ntacorn-m4*, ports 18680 to 18689, spec M4 4.5):
//
//   machine loopback                  ntacorn-m4 network                  inside `host` (DinD)
//   browser (Playwright) --https--> 127.0.0.1:18680/18681 ------------> acorn-caddy, api, web, ...
//                                                                         installed by install.sh
//   fake GitHub  127.0.0.1:18685  <-- proxy on <gateway>:18685 <------- api (github.m4.test)
//   fake OIDC    127.0.0.1:18686  <-- proxy on <gateway>:18686 <------- api (oidc.m4.test)
//   control API  127.0.0.1:18687 (the specs only)
//   node 2 agent 127.0.0.1:18682 --> node2:7443 <---------------------- api (node2.m4.test)
//   node 2 edge  127.0.0.1:18683/18684                                  inside `node2` (DinD):
//                                                                         deploy/agent/compose.yaml
//
// Only what the run created is removed: the ntacorn-m4 project with its anonymous volumes (which
// hold every object of both Docker hosts), the images it built and its temporary directory.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, check, createReport, eventually, exec, lines, must, quiet, type Run } from "../poc/harness";
import { startControl, startFakes, type Fakes } from "./fakes";
import type { RunState } from "./specs/support/state";

const COMPOSE = join(ROOT, "tests/m4/compose.yaml");
const OVERLAY = "/src/tests/m4/instance.override.yaml";
const AGENT_COMPOSE = "/src/deploy/agent/compose.yaml";
const AGENT_OVERLAY = "/src/tests/m4/agent.override.yaml";
const PLAYWRIGHT_CONFIG = join(ROOT, "tests/m4/playwright.config.ts");

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    keep: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    report: { type: "string" },
    artifacts: { type: "string" },
    grep: { type: "string" },
    hold: { type: "boolean", default: false },
  },
});

const env = process.env;
const PROJECT = env.M4_COMPOSE_PROJECT ?? "ntacorn-m4";
const EDGE_HTTP_PORT = env.M4_EDGE_HTTP_PORT ?? "18680";
const EDGE_HTTPS_PORT = env.M4_EDGE_HTTPS_PORT ?? "18681";
const AGENT_PORT = env.M4_AGENT_PORT ?? "18682";
const NODE_HTTP_PORT = env.M4_NODE_HTTP_PORT ?? "18683";
const NODE_HTTPS_PORT = env.M4_NODE_HTTPS_PORT ?? "18684";
const GITHUB_PORT = Number(env.M4_GITHUB_PORT ?? "18685");
const OIDC_PORT = Number(env.M4_OIDC_PORT ?? "18686");
const CONTROL_PORT = Number(env.M4_CONTROL_PORT ?? "18687");
/** Image registry and tag of the run's images, built from the checkout (never published). */
const REGISTRY = `${PROJECT}.local`;
const VERSION = "m4";
const image = (app: string) => `${REGISTRY}/ntacorn-${app}:${VERSION}`;
const SKIP_BUILD = env.M4_SKIP_BUILD === "1";

const WEB_HOST = "acorn.m4.localhost";
const API_HOST = `api.${WEB_HOST}`;
const WEB_URL = `https://${WEB_HOST}:${EDGE_HTTPS_PORT}`;
const API_URL = `https://${API_HOST}:${EDGE_HTTPS_PORT}`;
/**
 * Names the browser (through --host-resolver-rules) and the API container (through host entries)
 * both resolve; *.localhost would not do, since Bun maps it to the loopback in any container.
 */
const GITHUB_HOST = "github.m4.test";
const OIDC_HOST = "oidc.m4.test";
const NODE2_HOST = "node2.m4.test";
const OIDC_CLIENT_ID = "ntacorn-m4";
const OIDC_CLIENT_SECRET = randomBytes(24).toString("base64url");

const report = createReport();
const scratch = await mkdtemp(join(tmpdir(), "ntacorn-m4-"));
await chmod(scratch, 0o755);
const artifacts = resolve(flags.artifacts ?? join(scratch, "evidence"));
const caFile = join(scratch, "caddy-root.crt");
const stateFile = join(scratch, "state.json");
const gitSource = join(scratch, "git");
const secrets: string[] = [OIDC_CLIENT_SECRET];
let fakes: Fakes | undefined;
let control: ReturnType<typeof startControl> | undefined;
let hostsStarted = false;
const built: string[] = [];

const redact = (text: string) =>
  [...secrets, ...(fakes?.github.secrets() ?? [])].reduce(
    (result, secret) => (secret ? result.replaceAll(secret, "<secret>") : result),
    text.replaceAll(/token=[0-9a-f]{64}/g, "token=<secret>")
  );

// --- Docker hosts ---------------------------------------------------------------------------------

const composeEnv = {
  M4_COMPOSE_PROJECT: PROJECT,
  M4_RUN_DIR: scratch,
  M4_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
  M4_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
  M4_AGENT_PORT: AGENT_PORT,
  M4_NODE_HTTP_PORT: NODE_HTTP_PORT,
  M4_NODE_HTTPS_PORT: NODE_HTTPS_PORT,
};
const dc = (...args: string[]) => ["docker", "compose", "-p", PROJECT, "-f", COMPOSE, ...args];

/** A command in one of the two Docker hosts, as root, with variables. */
function inHost(service: "host" | "node2", command: string[], variables: Record<string, string> = {}): Promise<Run> {
  const flagsOf = Object.entries(variables).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  return exec(dc("exec", "-T", ...flagsOf, service, ...command), { env: composeEnv });
}
async function mustInHost(
  service: "host" | "node2",
  command: string[],
  variables?: Record<string, string>
): Promise<string> {
  const result = await inHost(service, command, variables);
  if (result.code !== 0)
    throw new Error(
      `${service}: ${command.slice(0, 3).join(" ")} exited ${result.code}: ${redact(result.stderr.trim().slice(-600))}`
    );
  return result.stdout;
}

async function buildImages(): Promise<void> {
  const targets: [string, string[]][] = [
    ["api", ["-f", "docker/Dockerfile", "--target", "api", "."]],
    ["web", ["-f", "docker/Dockerfile", "--target", "web", "."]],
    ["agent", ["-f", "docker/Dockerfile", "--target", "agent", "."]],
    ["caddy", ["deploy/caddy"]],
  ];
  for (const [app, args] of targets) {
    if (SKIP_BUILD) {
      check(
        // oxlint-disable-next-line no-await-in-loop -- one image after the other
        (await exec(["docker", "image", "inspect", image(app)])).code === 0,
        `M4_SKIP_BUILD: ${image(app)} is missing`
      );
      continue;
    }
    console.info(`Building ${image(app)}`);
    // Sequential: the builds share BuildKit's cache and the machine's CPUs.
    // oxlint-disable-next-line no-await-in-loop
    await must(["docker", "build", "--quiet", "-t", image(app), ...args]);
    built.push(image(app));
  }
}

async function loadImages(service: "host" | "node2", apps: string[]): Promise<void> {
  const references = apps.map(image).join(" ");
  await must([
    "sh",
    "-c",
    `docker save ${references} | docker compose -p ${PROJECT} -f ${COMPOSE} exec -T ${service} docker load`,
  ]).catch(error => {
    throw new Error(`loading ${references} into ${service}: ${String(error)}`);
  });
}

interface Network {
  gateway: string;
  host: string;
  node2: string;
}

async function networkFacts(): Promise<Network> {
  const gateway = (await mustInHost("host", ["sh", "-c", "ip route | awk '/^default/ {print $3; exit}'"])).trim();
  const addressOf = async (service: string) =>
    (await mustInHost(service as "host", ["sh", "-c", "ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1"]))
      .trim()
      .split("\n")[0] ?? "";
  const network = { gateway, host: await addressOf("host"), node2: await addressOf("node2") };
  check(network.gateway && network.host && network.node2, `incomplete network facts ${JSON.stringify(network)}`);
  return network;
}

// --- The fake GitHub's repositories inside the host -----------------------------------------------

let gitRoot = "";

/**
 * The fake GitHub clones over file://: its repositories must sit at the same path in the API
 * container, owned by the API's user (git refuses another owner's repository, and the CI runner's
 * uid is not 1000). The run copies them into the host after each change GitHub would make.
 */
async function syncGit(): Promise<void> {
  const inner = gitRoot.slice(gitSource.length);
  await mustInHost("host", [
    "sh",
    "-c",
    `mkdir -p '${gitRoot}' && cp -a '/m4/git${inner}/.' '${gitRoot}/' && chown -R 1000:1000 '${gitRoot}'`,
  ]);
}

// --- Install --------------------------------------------------------------------------------------

async function install(network: Network): Promise<string> {
  console.info(`Running install.sh in the throwaway host (${WEB_URL})`);
  const result = await inHost("host", ["sh", "/src/install.sh", "--yes", "--version", VERSION], {
    ACORN_URL: WEB_URL,
    ACORN_ACME_EMAIL: "ops@example.com",
    ACORN_IMAGE_REGISTRY: REGISTRY,
    ACORN_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
    ACORN_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  await writeFile(join(artifacts, "install.log"), redact(output));
  check(result.code === 0, `install.sh failed: ${redact(output.trim().split("\n").slice(-15).join("\n"))}`);
  const link = new RegExp(`${WEB_URL.replaceAll(".", "\\.")}/auth/bootstrap#token=[0-9a-f]{64}`).exec(output)?.[0];
  check(link, "install.sh printed no bootstrap link");
  secrets.push(link.slice(link.indexOf("token=") + 6));

  console.info("Applying the test overlay (fakes, file:// clones, sign-in providers)");
  await mustInHost(
    "host",
    [
      "docker",
      "compose",
      "--project-directory",
      "/opt/acorn",
      "-f",
      "/opt/acorn/compose.yaml",
      "-f",
      OVERLAY,
      "--env-file",
      "/opt/acorn/.env",
      "up",
      "-d",
      "--wait",
      "--wait-timeout",
      "180",
    ],
    {
      M4_GITHUB_URL: `http://${GITHUB_HOST}:${GITHUB_PORT}`,
      M4_GITHUB_HOST: GITHUB_HOST,
      M4_OIDC_ISSUER: `http://${OIDC_HOST}:${OIDC_PORT}`,
      M4_OIDC_HOST: OIDC_HOST,
      M4_OIDC_CLIENT_ID: OIDC_CLIENT_ID,
      M4_OIDC_CLIENT_SECRET: OIDC_CLIENT_SECRET,
      M4_GATEWAY: network.gateway,
      M4_NODE2_HOST: NODE2_HOST,
      M4_NODE2_ADDRESS: network.node2,
      M4_GIT_ROOT: gitRoot,
    }
  );
  return link;
}

async function fetchCa(): Promise<string> {
  return eventually(
    "the edge's internal CA",
    async () => {
      const result = await inHost("host", [
        "docker",
        "exec",
        "acorn-caddy",
        "cat",
        "/data/caddy/pki/authorities/local/root.crt",
      ]);
      return result.code === 0 && result.stdout.includes("BEGIN CERTIFICATE") ? result.stdout : undefined;
    },
    120_000,
    2000
  );
}

/**
 * Deliveries of the fake GitHub reach the API through the edge: they trust its internal CA, and each
 * opens its own connection, since the edge closes idle ones between two criteria and Bun's fetch
 * would reuse a closed socket (ECONNRESET).
 */
function trustEdge(ca: string): void {
  const plain = globalThis.fetch;
  const patched = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(API_URL) && !url.startsWith(WEB_URL)) return plain(input, init);
    const headers = new Headers(init?.headers);
    headers.set("connection", "close");
    return plain(input, { ...init, headers, keepalive: false, tls: { ca } });
  };
  globalThis.fetch = Object.assign(patched, { preconnect: plain.preconnect }) as typeof fetch;
}

// --- Node 2 ---------------------------------------------------------------------------------------

/**
 * What the operator does on node 2 with the join command the UI shows: the variables of the command,
 * then deploy/agent/compose.yaml as shipped, with the test overlay (CA trust and the forwarder).
 */
async function joinNode2(command: string, network: Network): Promise<string> {
  const variables: Record<string, string> = {};
  for (const match of command.matchAll(/\b([A-Z][A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g)) {
    const [, key, raw] = match;
    if (key && raw) variables[key] = raw.replace(/^["']|["']$/g, "");
  }
  check(variables.ACORN_CONTROL_PLANE_URL, "the join command names no ACORN_CONTROL_PLANE_URL");
  check(variables.ACORN_JOIN_TOKEN || variables.ACORN_JOIN_TOKEN_FILE, "the join command carries no join token");
  if (variables.ACORN_JOIN_TOKEN) secrets.push(variables.ACORN_JOIN_TOKEN);
  const gid = (await mustInHost("node2", ["stat", "-c", "%g", "/var/run/docker.sock"])).trim();
  const controlPlane = new URL(variables.ACORN_CONTROL_PLANE_URL);
  await mustInHost("node2", ["docker", "compose", "-f", AGENT_COMPOSE, "-f", AGENT_OVERLAY, "up", "-d", "--no-build"], {
    ...variables,
    DOCKER_GID: gid,
    // What the operator fills in: the address the control plane calls, and the bind address.
    ACORN_AGENT_ENDPOINT: `https://${NODE2_HOST}:7443`,
    ACORN_BIND_ADDRESS: "0.0.0.0",
    ACORN_AGENT_IMAGE: image("agent"),
    ACORN_CADDY_IMAGE: image("caddy"),
    M4_CONTROL_PLANE_PORT: controlPlane.port || "443",
    M4_INSTANCE_ADDRESS: network.host,
  });
  return `deploy/agent/compose.yaml started on node 2 with ${Object.keys(variables).toSorted().join(", ")}`;
}

// --- Playwright -----------------------------------------------------------------------------------

interface PlaywrightResult {
  title: string;
  status: string;
  annotations: { type: string; description?: string }[];
  error?: string;
  attachments: string[];
}

function playwrightResults(json: unknown): PlaywrightResult[] {
  const results: PlaywrightResult[] = [];
  interface Spec {
    title: string;
    tests: {
      annotations: { type: string; description?: string }[];
      results: { status: string; error?: { message?: string }; attachments?: { path?: string }[] }[];
      status: string;
    }[];
  }
  interface Suite {
    specs?: Spec[];
    suites?: Suite[];
  }
  const walk = (suite: Suite) => {
    for (const spec of suite.specs ?? [])
      for (const test of spec.tests) {
        const last = test.results.at(-1);
        results.push({
          title: spec.title,
          status: last?.status ?? "skipped",
          annotations: test.annotations,
          error: last?.error?.message,
          attachments: (last?.attachments ?? []).map(item => item.path ?? "").filter(Boolean),
        });
      }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of (json as { suites?: Suite[] }).suites ?? []) walk(suite);
  return results;
}

async function runPlaywright(): Promise<void> {
  const args = ["bun", "playwright", "test", "-c", PLAYWRIGHT_CONFIG];
  if (flags.grep) args.push("--grep", flags.grep);
  const child = Bun.spawn(args, {
    cwd: ROOT,
    env: { ...env, M4_STATE: stateFile },
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  console.info(`Playwright exited with ${code}`);
  const resultsFile = join(artifacts, "results.json");
  check(await Bun.file(resultsFile).exists(), "Playwright wrote no results.json");
  const results = playwrightResults(JSON.parse(await readFile(resultsFile, "utf8")));
  for (const result of results) {
    const match = /^\[(\d+)\]\s+(.*)$/.exec(result.title);
    if (!match) continue;
    const id = Number(match[1]);
    const evidenceFile = join(artifacts, `criterion-${id}.evidence`);
    // The report keeps the criteria in order: one after the other.
    // oxlint-disable-next-line no-await-in-loop
    const recorded = (await Bun.file(evidenceFile).exists()) ? lines(await readFile(evidenceFile, "utf8")) : [];
    // oxlint-disable-next-line no-await-in-loop
    await report.criterion(id, match[2] ?? result.title, async evidence => {
      evidence.push(...recorded.map(redact));
      const partial = result.annotations.filter(item => item.type === "partial");
      for (const item of partial) evidence.push(`partial: ${item.description ?? ""}`);
      // Steps replayed after net::ERR_NETWORK_CHANGED (tests/m4/specs/support/network.ts).
      for (const item of result.annotations.filter(entry => entry.type === "retry"))
        evidence.push(`retried: ${item.description ?? ""}`);
      for (const item of result.annotations.filter(entry => entry.type === "skip" || entry.type === "fixme"))
        evidence.push(`skipped: ${item.description ?? ""}`);
      const screenshots = result.attachments.filter(path => /\.(png|zip)$/.test(path));
      if (screenshots.length)
        evidence.push(`artifacts: ${screenshots.map(path => path.replace(`${artifacts}/`, "")).join(", ")}`);
      if (result.status === "passed") return partial.length ? "PARTIAL" : "OK";
      if (result.status === "skipped") return "SKIPPED";
      // Playwright colours its messages: the escape sequences are removed on purpose.
      // oxlint-disable-next-line no-control-regex
      const message = (result.error ?? result.status).replaceAll(/\u001b\[[0-9;]*m/g, "");
      throw new Error(redact(message.split("\n")[0] ?? ""));
    });
  }
}

// --- Criterion 9 ----------------------------------------------------------------------------------

/**
 * Non-regression: the M1 acceptance in full (its own `bun run check` and the integration tests),
 * then the M2 and M3 acceptances with --skip-checks, each with its report kept in the evidence. They
 * run in the Compose projects <project>-m1*, -m2* and -m3*, on ports chosen for lot Z
 * (docs/acceptance-m4.md), so that they never meet the M1 to M3 lots' own runs.
 */
async function nonRegression(): Promise<void> {
  await report.criterion(
    9,
    "Non-regression: the M1, M2 and M3 acceptances, bun run check and the integration tests",
    async evidence => {
      if (flags["skip-checks"]) {
        evidence.push("--skip-checks: CI runs bun run check and the M1, M2 and M3 acceptances in their own jobs");
        return "SKIPPED";
      }
      const short = PROJECT.replace(/^ntacorn-/, "");
      const m1Caddy = `${PROJECT}-m1/acorn-caddy:local`;
      const runs: [string, string[], Record<string, string>][] = [
        [
          "M1",
          ["bun", "run", "test:acceptance", "--report", join(artifacts, "m1-report.md")],
          {
            POC_COMPOSE_PROJECT: `${PROJECT}-m1`,
            POC_EDGE_COMPOSE_PROJECT: `${PROJECT}-m1-edge`,
            POC_POSTGRES_PORT: env.M4_M1_POSTGRES_PORT ?? "55581",
            POC_REDIS_PORT: env.M4_M1_REDIS_PORT ?? "56501",
            POC_API_PORT: env.M4_M1_API_PORT ?? "18744",
            ACORN_EDGE_CONTAINER: `acorn-caddy-${short}-m1`,
            ACORN_EDGE_HTTP_PORT: env.M4_M1_EDGE_HTTP_PORT ?? "18753",
            ACORN_EDGE_HTTPS_PORT: env.M4_M1_EDGE_HTTPS_PORT ?? "18754",
            ACORN_PLATFORM_NETWORK: `acorn-platform-${short}-m1`,
            ACORN_CADDY_IMAGE: m1Caddy,
          },
        ],
        [
          "M2",
          ["bun", "run", "test:acceptance:m2", "--skip-checks", "--report", join(artifacts, "m2-report.md")],
          {
            M2_COMPOSE_PROJECT: `${PROJECT}-m2`,
            M2_EDGE_COMPOSE_PROJECT: `${PROJECT}-m2-edge`,
            M2_NODE_COMPOSE_PROJECT: `${PROJECT}-m2-node2`,
            M2_NODE_CONTAINER: `${PROJECT}-m2-node2`,
            M2_POSTGRES_PORT: env.M4_M2_POSTGRES_PORT ?? "18745",
            M2_REDIS_PORT: env.M4_M2_REDIS_PORT ?? "18746",
            M2_API_PORT: env.M4_M2_API_PORT ?? "18747",
            M2_AGENT_PORT: env.M4_M2_AGENT_PORT ?? "18748",
            M2_NODE_HTTP_PORT: env.M4_M2_NODE_HTTP_PORT ?? "18749",
            M2_NODE_HTTPS_PORT: env.M4_M2_NODE_HTTPS_PORT ?? "18750",
            M2_EDGE_HTTP_PORT: env.M4_M2_EDGE_HTTP_PORT ?? "18751",
            M2_EDGE_HTTPS_PORT: env.M4_M2_EDGE_HTTPS_PORT ?? "18752",
            M2_EDGE_CONTAINER: `acorn-caddy-${short}-m2`,
            M2_PLATFORM_NETWORK: `acorn-platform-${short}-m2`,
          },
        ],
        [
          "M3",
          ["bun", "run", "test:acceptance:m3", "--skip-checks", "--report", join(artifacts, "m3-report.md")],
          {
            M3_COMPOSE_PROJECT: `${PROJECT}-m3`,
            M3_POSTGRES_PORT: env.M4_M3_POSTGRES_PORT ?? "55580",
            M3_REDIS_PORT: env.M4_M3_REDIS_PORT ?? "56500",
            M3_API_PORT: env.M4_M3_API_PORT ?? "18740",
            M3_GITHUB_PORT: env.M4_M3_GITHUB_PORT ?? "18741",
            M3_EDGE_HTTP_PORT: env.M4_M3_EDGE_HTTP_PORT ?? "18742",
            M3_EDGE_HTTPS_PORT: env.M4_M3_EDGE_HTTPS_PORT ?? "18743",
            M3_EDGE_CONTAINER: `acorn-caddy-${short}-m3`,
            M3_PLATFORM_NETWORK: `acorn-platform-${short}-m3`,
          },
        ],
      ];
      const failures: string[] = [];
      for (const [name, command, runEnv] of runs) {
        const started = Date.now();
        console.info(`\n[9] ${command.join(" ")}`);
        // Sequential: they drive Turbo over the whole repository and Docker.
        // oxlint-disable-next-line no-await-in-loop
        const result = await exec(command, { env: runEnv });
        // oxlint-disable-next-line no-await-in-loop
        await writeFile(join(artifacts, `criterion-9-${name}.log`), redact(`${result.stdout}\n${result.stderr}`));
        for (const row of lines(result.stdout).filter(line => /^\| \d /.test(line))) evidence.push(`${name} ${row}`);
        const seconds = Math.round((Date.now() - started) / 1000);
        if (result.code === 0) evidence.push(`${command.slice(1, 3).join(" ")}: exit 0 in ${seconds} s`);
        else
          failures.push(
            `${command.slice(1, 3).join(" ")} exited ${result.code} (report ${name.toLowerCase()}-report.md)`
          );
      }
      // The M1 acceptance builds its edge image under this name and leaves it.
      await quiet(["docker", "image", "rm", m1Caddy]);
      check(failures.length === 0, failures.join("; "));
    }
  );
}

// --- Main -----------------------------------------------------------------------------------------

async function startWorld(): Promise<void> {
  await mkdir(artifacts, { recursive: true });
  await mkdir(gitSource, { recursive: true });
  await buildImages();

  console.info(`Starting the throwaway Docker hosts (${PROJECT})`);
  hostsStarted = true;
  await must(dc("up", "-d", "--wait", "--wait-timeout", "180"), { env: composeEnv });
  await loadImages("host", ["api", "web", "caddy"]);
  await loadImages("node2", ["agent", "caddy"]);
  const network = await networkFacts();
  console.info(`Network: gateway ${network.gateway}, host ${network.host}, node2 ${network.node2}`);

  // The fake GitHub keeps its repositories under TMPDIR: the run's directory, mounted in the host.
  const tmp = env.TMPDIR;
  process.env.TMPDIR = gitSource;
  fakes = await startFakes({
    addresses: ["127.0.0.1", network.gateway],
    github: { host: GITHUB_HOST, port: GITHUB_PORT },
    oidc: { host: OIDC_HOST, port: OIDC_PORT, clientId: OIDC_CLIENT_ID, clientSecret: OIDC_CLIENT_SECRET },
  });
  if (tmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = tmp;
  const [entry] = await readdir(gitSource);
  check(entry, "the fake GitHub created no repository directory");
  gitRoot = join(gitSource, entry);
  await syncGit();

  const bootstrapUrl = await install(network);
  const ca = await fetchCa();
  await writeFile(caFile, ca);
  trustEdge(ca);
  await eventually(
    "the API through the edge",
    async () => ((await fetch(`${API_URL}/ready`).catch(() => undefined))?.status === 200 ? true : undefined),
    180_000,
    2000
  );

  const github = fakes.github;
  const { fake, repository } = github;
  const deliver = async (event: string, payload: unknown) => {
    const { deliveryId, response } = await fake.deliver(event, payload);
    return { deliveryId, status: response.status, body: await response.text() };
  };
  // GitHub's side, as the M3 driver does it, except that each change reaches the host's copy of the
  // repository before its webhook leaves: the API may fetch as soon as it gets the delivery.
  control = startControl(CONTROL_PORT, {
    "github.repository": async () => ({
      fullName: repository.fullName,
      id: repository.id,
      cloneUrl: repository.cloneUrl,
    }),
    "github.app": async () => (fake.app ? { id: fake.app.id, slug: fake.app.slug, name: fake.app.name } : null),
    "github.install": async () => github.install(),
    /** A commit on a branch, its CI reported pending (as a workflow starting), then the `push`. */
    "github.push": async args => {
      const branch = String(args.branch);
      const before = await fake.resolve(repository.fullName, branch).catch(() => "0".repeat(40));
      const sha = await fake.commit(repository.fullName, {
        branch,
        files: args.files as Record<string, string>,
        message: String(args.message),
      });
      await syncGit();
      fake.setCheckRun(repository.fullName, sha, { name: "build", status: "in_progress", conclusion: null });
      fake.setStatus(repository.fullName, sha, { context: "ci/test", state: "pending" });
      const delivered = await deliver(
        "push",
        fake.payloads.push(repository.fullName, { ref: `refs/heads/${branch}`, before, after: sha })
      );
      return { sha, ...delivered };
    },
    "github.ci": async args => github.ci(String(args.sha), args.outcome as "pending" | "success" | "failure"),
    /** GitHub keeps each pull request head at refs/pull/<n>/head: written, copied, then announced. */
    "github.pullRequest": async args => {
      const input = args as {
        action: "opened" | "synchronize" | "reopened" | "closed";
        number: number;
        headRef: string;
        headSha: string;
      };
      await must(["git", "-C", repository.dir, "update-ref", `refs/pull/${input.number}/head`, input.headSha], {
        env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      await syncGit();
      return deliver("pull_request", fake.payloads.pullRequest(repository.fullName, input));
    },
    "github.deployments": async args =>
      github.deployments(args.environment === undefined ? undefined : String(args.environment)).map(deployment => ({
        id: deployment.id,
        environment: deployment.environment,
        sha: deployment.sha,
        transient: deployment.transientEnvironment,
        payload: deployment.payload,
        states: github.statesOf(deployment),
        environmentUrl: deployment.statuses.toSorted((a, b) => b.id - a.id).find(status => status.environmentUrl)
          ?.environmentUrl,
      })),
    "oidc.signInAs": async args => {
      fakes?.oidc.signInAs(args as unknown as Parameters<FakesOidc["signInAs"]>[0]);
    },
    "oidc.authorizations": async () => fakes?.oidc.authorizations.map(item => item.endpoint) ?? [],
    "node2.join": async args => joinNode2(String(args.command), network),
    /** `docker ...` in one of the hosts, for observations: never NTAcorn's own state. */
    docker: async args => {
      const service = args.host === "node2" ? "node2" : "host";
      const result = await inHost(service, ["docker", ...(args.args as string[])]);
      return { code: result.code, stdout: redact(result.stdout), stderr: redact(result.stderr) };
    },
  });

  const state: RunState = {
    webUrl: WEB_URL,
    apiUrl: API_URL,
    baseDomain: `apps.${WEB_HOST}`,
    edgeHttpsPort: Number(EDGE_HTTPS_PORT),
    bootstrapUrl,
    controlUrl: `http://127.0.0.1:${CONTROL_PORT}`,
    artifacts,
    sharedFile: join(scratch, "shared.json"),
    githubUrl: `http://${GITHUB_HOST}:${GITHUB_PORT}`,
    oidcIssuer: `http://${OIDC_HOST}:${OIDC_PORT}`,
    node2: { host: NODE2_HOST, httpsPort: Number(NODE_HTTPS_PORT) },
  };
  await writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}

type FakesOidc = Fakes["oidc"];

async function cleanup(): Promise<void> {
  await control?.stop(true);
  await fakes?.stop();
  if (flags.keep) {
    console.info(
      `\nKept: docker compose -p ${PROJECT} -f ${COMPOSE} exec host sh (or node2), run directory ${scratch}`
    );
    return;
  }
  if (hostsStarted) await quiet(dc("down", "--volumes", "--remove-orphans"), { env: composeEnv });
  if (built.length) await quiet(["docker", "image", "rm", ...built]);
  // The evidence stays when it was asked for in another directory (--artifacts).
  await rm(scratch, { recursive: true, force: true });
}

let setupFailed = false;
// Interrupted (Ctrl+C, a CI cancellation): the hosts and images go all the same, unless --keep.
if (!flags.hold)
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => void cleanup().finally(() => process.exit(130)));
try {
  await startWorld();
  if (flags.hold) {
    console.info(`\nHolding the world: M4_STATE=${stateFile} (Ctrl+C to clean up)`);
    await new Promise<void>(done => {
      process.once("SIGINT", () => done());
      process.once("SIGTERM", () => done());
    });
  } else await runPlaywright();
} catch (error) {
  setupFailed = true;
  console.error(`Acceptance run failed: ${redact(error instanceof Error ? error.message : String(error))}`);
} finally {
  await cleanup().catch(error => console.error(`cleanup: ${String(error)}`));
}
if (!setupFailed && !flags.grep && !flags.hold) await nonRegression();
const criteria = new Set(report.results.map(result => result.id));
const complete = flags.grep ? criteria.size > 0 : criteria.size === 9;
console.info(`\nM4 acceptance\n\n${report.table()}`);
if (flags.report) await report.write(flags.report, "M4 acceptance");
if (!artifacts.startsWith(scratch) || flags.keep) {
  await mkdir(artifacts, { recursive: true });
  for (const result of report.results) {
    const body = `# Criterion ${result.id}: ${result.title}\n\nVerdict: **${result.verdict}**\n\n${result.evidence.map(line => `- ${line}`).join("\n")}\n`;
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(join(artifacts, `criterion-${result.id}.md`), body);
  }
  console.info(`Evidence: ${artifacts}`);
}
if (flags.hold) process.exit(setupFailed ? 1 : 0);
process.exit(!setupFailed && complete && report.passed() ? 0 : 1);
