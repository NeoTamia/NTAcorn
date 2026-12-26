#!/usr/bin/env bun
// M5 acceptance (lot AF, spec M5 3.3 and 3.5): the criteria of the five M5 epics, on an instance
// installed by install.sh in a throwaway Docker host, with a real Vault in dev mode, the S3 test
// server, the fakes of Infisical, Loki, OTLP, Apprise, Pushover and GitHub. NTAcorn is driven through
// its compiled CLI with the owner's personal API token, and read back through its API and its UI;
// the services, Docker in the host and curl through the edge observe the result. Criterion 8 replays
// the M1 to M4 acceptances. See docs/acceptance-m5.md.
//
//   bun run test:acceptance:m5 [--keep] [--skip-checks] [--report <file.md>] [--artifacts <dir>]
//                              [--only <n,n...>]
//
// Layout of a run (Compose project ntacorn-m5, ports 18760 to 18769, spec M5 3.4):
//
//   machine loopback                      ntacorn-m5 network               inside `host` (DinD)
//   CLI, curl, browser --https--> 127.0.0.1:18760/18761 ----------------> acorn-caddy, api, web,
//                                                                          postgres, redis
//   Vault, S3, fakes 127.0.0.1:18762-18769 <-- relays on <gateway> <----- api (*.m5.test names)
//
// Only what the run created is removed: the ntacorn-m5 project with its anonymous volumes (which
// hold every object of the Docker host), the Vault and S3 containers, the images it built and its
// temporary directory.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "@playwright/test";
import {
  ROOT,
  check,
  compileCli,
  createReport,
  eventually,
  exec,
  must,
  quiet,
  type Cli,
  type Run,
  type Verdict,
} from "../poc/harness";
import { BUSYBOX, CRITERIA, POSTGRES_18, type World } from "./criteria";
import { nonRegression } from "./non-regression";
import { DEFAULT_PORTS, startServices, urlOf, type Ports, type Services } from "./services";

const COMPOSE = join(ROOT, "tests/m5/compose.yaml");
const OVERLAY = "/src/tests/m5/instance.override.yaml";
const INSTALL_DIR = "/opt/acorn";

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    keep: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    report: { type: "string" },
    artifacts: { type: "string" },
    only: { type: "string" },
  },
});

const env = process.env;
const PROJECT = env.M5_COMPOSE_PROJECT ?? "ntacorn-m5";
const EDGE_HTTP_PORT = env.M5_EDGE_HTTP_PORT ?? "18760";
const EDGE_HTTPS_PORT = env.M5_EDGE_HTTPS_PORT ?? "18761";
const PORTS: Ports = Object.fromEntries(
  Object.entries(DEFAULT_PORTS).map(([service, port]) => [
    service,
    Number(env[`M5_${service.toUpperCase()}_PORT`] ?? port),
  ])
) as unknown as Ports;
/** Image registry and tag of the run's images, built from the checkout (never published). */
const REGISTRY = `${PROJECT}.local`;
const VERSION = "m5";
const image = (app: string) => `${REGISTRY}/ntacorn-${app}:${VERSION}`;
const APP_IMAGE = `${REGISTRY}/m5-app:${VERSION}`;
/**
 * An image resource is always pulled (lot D pins its digest), so the app goes to a registry in the
 * host, as on a real server: registry 3.0.0 on the host's loopback, which its engine reaches.
 */
const REGISTRY_IMAGE = "registry:3.0.0@sha256:6c5666b861f3505b116bb9aa9b25175e71210414bd010d92035ff64018f9457e";
const PUSHED_APP_IMAGE = `localhost:5000/m5-app:${VERSION}`;
const SKIP_BUILD = env.M5_SKIP_BUILD === "1";

const WEB_HOST = "acorn.m5.localhost";
const API_HOST = `api.${WEB_HOST}`;
const WEB_URL = `https://${WEB_HOST}:${EDGE_HTTPS_PORT}`;
const API_URL = `https://${API_HOST}:${EDGE_HTTPS_PORT}`;

const selected = flags.only ? new Set(flags.only.split(",").map(Number)) : undefined;
const wanted = (id: number) => selected === undefined || selected.has(id);

const report = createReport();
const scratch = await mkdtemp(join(tmpdir(), "ntacorn-m5-"));
await chmod(scratch, 0o755);
const artifacts = resolve(flags.artifacts ?? join(scratch, "evidence"));
const caFile = join(scratch, "caddy-root.crt");
const gitSource = join(scratch, "git");
const secrets: string[] = [];
let services: Services | undefined;
let hostStarted = false;
let browser: Browser | undefined;
const built: string[] = [];

const redact = (text: string) =>
  [...secrets, ...(services?.secrets() ?? [])].reduce(
    (result, secret) => (secret && secret.length >= 6 ? result.replaceAll(secret, "<secret>") : result),
    text.replaceAll(/token=[0-9a-f]{64}/g, "token=<secret>")
  );

// --- Docker host ----------------------------------------------------------------------------------

const composeEnv = {
  M5_COMPOSE_PROJECT: PROJECT,
  M5_RUN_DIR: scratch,
  M5_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
  M5_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
};
const dc = (...args: string[]) => ["docker", "compose", "-p", PROJECT, "-f", COMPOSE, ...args];

/** A command in the Docker host, as root, with variables. */
function inHost(command: string[], variables: Record<string, string> = {}): Promise<Run> {
  const flagsOf = Object.entries(variables).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  return exec(dc("exec", "-T", ...flagsOf, "host", ...command), { env: composeEnv });
}
async function mustInHost(command: string[], variables?: Record<string, string>): Promise<string> {
  const result = await inHost(command, variables);
  if (result.code !== 0)
    throw new Error(
      `host: ${command.slice(0, 3).join(" ")} exited ${result.code}: ${redact(result.stderr.trim().slice(-600))}`
    );
  return result.stdout;
}

/** `docker compose` on the installed project, with the test overlay (OVERLAY). */
const installed = (...args: string[]) => [
  "docker",
  "compose",
  "--project-directory",
  INSTALL_DIR,
  "-f",
  `${INSTALL_DIR}/compose.yaml`,
  "-f",
  OVERLAY,
  "--env-file",
  `${INSTALL_DIR}/.env`,
  ...args,
];

async function buildImages(): Promise<void> {
  const targets: [string, string, string[]][] = [
    ["api", image("api"), ["-f", "docker/Dockerfile", "--target", "api", "."]],
    ["web", image("web"), ["-f", "docker/Dockerfile", "--target", "web", "."]],
    ["caddy", image("caddy"), ["deploy/caddy"]],
    ["app", APP_IMAGE, ["tests/m5/app"]],
  ];
  for (const [, reference, args] of targets) {
    if (SKIP_BUILD) {
      check(
        // oxlint-disable-next-line no-await-in-loop -- one image after the other
        (await exec(["docker", "image", "inspect", reference])).code === 0,
        `M5_SKIP_BUILD: ${reference} is missing`
      );
      continue;
    }
    console.info(`Building ${reference}`);
    // Sequential: the builds share BuildKit's cache and the machine's CPUs.
    // oxlint-disable-next-line no-await-in-loop
    await must(["docker", "build", "--quiet", "-t", reference, ...args]);
    built.push(reference);
  }
}

async function loadImages(references: string[]): Promise<void> {
  await must([
    "sh",
    "-c",
    `docker save ${references.join(" ")} | docker compose -p ${PROJECT} -f ${COMPOSE} exec -T host docker load`,
  ]).catch(error => {
    throw new Error(`loading ${references.join(" ")} into the host: ${String(error)}`);
  });
}

/**
 * Pulls, in the host, every public image the run needs (the instance's PostgreSQL and Redis, the
 * registry, lot AD's busybox, a postgres 18 database, the app's base image), each up to four times:
 * a reset connection to Docker Hub then never fails install.sh or a criterion. A reference that
 * drifts from the code only loses its head start.
 */
async function prePull(): Promise<void> {
  const compose = await Bun.file(join(ROOT, "compose.production.yaml")).text();
  const pinned = [...compose.matchAll(/^\s+image: (\S+@sha256:[0-9a-f]{64})$/gm)]
    .map(match => match[1] ?? "")
    // The optional apprise-api service (profile notifications) is not started.
    .filter(reference => reference && !reference.startsWith("caronc/"));
  const base = /^FROM (\S+)/m.exec(await Bun.file(join(ROOT, "tests/m5/app/Dockerfile")).text())?.[1];
  const references = [...pinned, REGISTRY_IMAGE, BUSYBOX, POSTGRES_18, ...(base ? [base] : [])];
  for (const reference of references) {
    let pulled: Run | undefined;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      // One pull after the other, retried after a pause.
      // oxlint-disable-next-line no-await-in-loop
      pulled = await inHost(["docker", "pull", "--quiet", reference]);
      if (pulled.code === 0) break;
      // oxlint-disable-next-line no-await-in-loop
      await Bun.sleep(5000 * attempt);
    }
    check(pulled?.code === 0, `the host could not pull ${reference}: ${pulled?.stderr.trim().slice(-300)}`);
  }
}

/** Pushes the app image to a registry in the host, where image resources pull it from. */
async function publishApp(): Promise<void> {
  await mustInHost([
    "docker",
    "run",
    "--detach",
    "--name",
    "m5-registry",
    "--publish",
    "127.0.0.1:5000:5000",
    REGISTRY_IMAGE,
  ]);
  await mustInHost(["docker", "tag", APP_IMAGE, PUSHED_APP_IMAGE]);
  await eventually("the app image in the host's registry", async () => {
    const pushed = await inHost(["docker", "push", PUSHED_APP_IMAGE]);
    return pushed.code === 0 ? true : undefined;
  });
}

async function gatewayOf(): Promise<string> {
  const gateway = (await mustInHost(["sh", "-c", "ip route | awk '/^default/ {print $3; exit}'"])).trim();
  check(/^\d+\.\d+\.\d+\.\d+$/.test(gateway), `no gateway in the host (${gateway})`);
  return gateway;
}

// --- The fake GitHub's repositories inside the host -----------------------------------------------

let gitRoot = "";

/**
 * The fake GitHub clones over file://: its repositories must sit at the same path in the API
 * container, owned by the API's user (git refuses another owner's repository). The run copies them
 * into the host after each change GitHub would make (as the M4 acceptance does).
 */
async function syncGit(): Promise<void> {
  const inner = gitRoot.slice(gitSource.length);
  await mustInHost([
    "sh",
    "-c",
    `mkdir -p '${gitRoot}' && cp -a '/m5/git${inner}/.' '${gitRoot}/' && chown -R 1000:1000 '${gitRoot}'`,
  ]);
}

// --- Install --------------------------------------------------------------------------------------

async function install(gateway: string): Promise<string> {
  console.info(`Running install.sh in the throwaway host (${WEB_URL})`);
  const result = await inHost(["sh", "/src/install.sh", "--yes", "--version", VERSION], {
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
  const token = link.slice(link.indexOf("token=") + 6);
  secrets.push(token);

  console.info("Applying the test overlay (outside services, log forwarders, file:// clones)");
  await mustInHost(installed("up", "-d", "--wait", "--wait-timeout", "180"), overlayEnv(gateway));
  return token;
}

const overlayEnv = (gateway: string) => ({
  M5_GATEWAY: gateway,
  M5_GITHUB_URL: urlOf("github", PORTS),
  M5_GIT_ROOT: gitRoot,
});

async function fetchCa(): Promise<string> {
  return eventually(
    "the edge's internal CA",
    async () => {
      const result = await inHost([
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
 * Calls to the instance trust the edge's internal CA, and each opens its own connection: the edge
 * closes idle ones between two criteria and Bun's fetch would reuse a closed socket (ECONNRESET).
 * The fake GitHub's deliveries go through this fetch too.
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

const waitForApi = () =>
  eventually(
    "the API through the edge",
    async () => ((await fetch(`${API_URL}/ready`).catch(() => undefined))?.status === 200 ? true : undefined),
    180_000,
    2000
  );

// --- The owner, its browser session and its API token ---------------------------------------------

interface Owner {
  page: Page;
  token: string;
}

/**
 * The owner is created through the bootstrap link's API (POST /bootstrap, what the bootstrap page
 * posts), signs in on the login page, and creates a personal API token for the CLI with its session.
 */
async function signInOwner(bootstrapToken: string): Promise<Owner> {
  const email = "owner@m5.example.com";
  const password = randomBytes(18).toString("base64url");
  secrets.push(password);
  const created = await fetch(`${API_URL}/api/v1/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: WEB_URL },
    body: JSON.stringify({ token: bootstrapToken, email, name: "M5 Owner", password }),
  });
  check(created.ok, `POST /bootstrap answered ${created.status}: ${redact(await created.text())}`);

  browser = await chromium.launch();
  const context = await browser.newContext({ baseURL: WEB_URL, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto("/auth/login");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  try {
    await page.getByRole("button", { name: /^Account menu/ }).waitFor({ timeout: 60_000 });
  } catch (error) {
    await page.screenshot({ path: join(artifacts, "sign-in-failed.png"), fullPage: true });
    const text = (await page.locator("body").innerText()).replaceAll(/\s+/g, " ").slice(0, 400);
    throw new Error(`the owner is not signed in at ${page.url()}: ${text}`, { cause: error });
  }

  const answer = await page.request.post(`${API_URL}/api/v1/tokens`, {
    data: { name: "m5-acceptance", scopes: ["*"] },
  });
  check(answer.ok(), `POST /tokens answered ${answer.status()}`);
  const token = ((await answer.json()) as { secret: string }).secret;
  secrets.push(token);
  return { page, token };
}

// --- World ----------------------------------------------------------------------------------------

async function startWorld(): Promise<World> {
  await mkdir(artifacts, { recursive: true });
  await mkdir(gitSource, { recursive: true });
  await buildImages();

  console.info(`Starting the throwaway Docker host (${PROJECT})`);
  hostStarted = true;
  await must(dc("up", "-d", "--wait", "--wait-timeout", "180"), { env: composeEnv });
  await loadImages([image("api"), image("web"), image("caddy"), APP_IMAGE]);
  console.info("Pulling the public images in the host");
  await prePull();
  await publishApp();
  const gateway = await gatewayOf();
  console.info(`Gateway of ${PROJECT}: ${gateway}`);

  console.info("Starting Vault, the S3 server and the fakes");
  services = await startServices({ ports: PORTS, gateway, gitDir: gitSource });
  const [entry] = await readdir(gitSource);
  check(entry, "the fake GitHub created no repository directory");
  gitRoot = join(gitSource, entry);
  await syncGit();
  // M5-F: every runtime line of the local server goes to the fake Loki and the fake OTLP collector.
  await writeFile(
    join(scratch, "log-forward.json"),
    JSON.stringify([
      { kind: "loki", url: urlOf("loki", PORTS), labels: { run: "ntacorn-m5" } },
      { kind: "otlp", url: urlOf("otlp", PORTS) },
    ]),
    { mode: 0o644 }
  );

  const bootstrapToken = await install(gateway);
  const ca = await fetchCa();
  await writeFile(caFile, ca);
  trustEdge(ca);
  await waitForApi();

  await eventually(
    "the web app through the edge",
    async () => ((await fetch(`${WEB_URL}/auth/login`).catch(() => undefined))?.status === 200 ? true : undefined),
    180_000,
    2000
  );
  const owner = await signInOwner(bootstrapToken);
  // The compiled CLI trusts the edge's CA through NODE_EXTRA_CA_CERTS (it inherits the environment).
  process.env.NODE_EXTRA_CA_CERTS = caFile;
  const home = join(scratch, "home");
  await mkdir(home, { recursive: true });
  const cli: Cli = await compileCli(join(scratch, "acorn"), home);
  const tokenFile = join(scratch, "owner-token");
  await writeFile(tokenFile, owner.token, { mode: 0o600 });
  await cli.acorn("login", "--url", API_URL, "--token-file", tokenFile);

  const transcript: string[] = [];
  const attempt = async (...args: string[]): Promise<Run> => {
    const result = await cli.attempt(...args);
    transcript.push(result.stdout, result.stderr);
    return result;
  };
  const acorn = async (...args: string[]): Promise<string> => {
    const result = await attempt(...args);
    if (result.code !== 0)
      throw new Error(`acorn ${args.join(" ")}: ${redact(result.stderr.trim() || result.stdout.trim())}`);
    return result.stdout;
  };
  const apiCall = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${API_URL}/api/v1${path}`, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${owner.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    transcript.push(text);
    let parsed: unknown = text;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {}
    return { status: response.status, body: parsed };
  };

  const world: World = {
    apiUrl: API_URL,
    webUrl: WEB_URL,
    baseDomain: `apps.${WEB_HOST}`,
    edge: { port: EDGE_HTTPS_PORT, caFile },
    appImage: PUSHED_APP_IMAGE,
    scratch,
    artifacts,
    services,
    page: owner.page,
    transcript,
    acorn,
    acornJson: async <T>(...args: string[]) => JSON.parse(await acorn("--json", ...args)) as T,
    attempt,
    api: async <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
      const answer = await apiCall(method, path, body, headers);
      check(answer.status < 300, `${method} ${path}: ${answer.status} ${redact(JSON.stringify(answer.body) ?? "")}`);
      return answer.body as T;
    },
    apiCall,
    inHost,
    mustInHost,
    async apiContainer() {
      const id = (await mustInHost(installed("ps", "-q", "api"), overlayEnv(gateway))).trim();
      check(id, "the api service has no container");
      return id;
    },
    async restartApi() {
      await mustInHost(installed("restart", "api"), overlayEnv(gateway));
      await waitForApi();
    },
    syncGit,
    redact,
    secret: value => void secrets.push(value),
  };
  return world;
}

async function cleanup(): Promise<void> {
  await browser?.close().catch(() => undefined);
  if (flags.keep) {
    await services?.stop();
    console.info(`\nKept: docker compose -p ${PROJECT} -f ${COMPOSE} exec host sh, run directory ${scratch}`);
    return;
  }
  await services?.stop();
  if (hostStarted) await quiet(dc("down", "--volumes", "--remove-orphans"), { env: composeEnv });
  if (built.length) await quiet(["docker", "image", "rm", ...built]);
  // The evidence stays when it was asked for in another directory (--artifacts).
  await rm(scratch, { recursive: true, force: true });
}

// --- Main -----------------------------------------------------------------------------------------

let setupFailed = false;
// Interrupted (Ctrl+C, a CI cancellation): the host, the containers and the images go all the same.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void cleanup().finally(() => process.exit(130)));
const worldCriteria = CRITERIA.filter(criterion => wanted(criterion.id));
try {
  if (worldCriteria.length > 0) {
    const world = await startWorld();
    for (const criterion of worldCriteria) {
      const started = Date.now();
      // One after the other: they share the instance and its event stream.
      // oxlint-disable-next-line no-await-in-loop
      await report.criterion(criterion.id, criterion.title, async (evidence): Promise<Verdict | void> => {
        try {
          return await criterion.run(world, evidence);
        } finally {
          evidence.push(`took ${Math.round((Date.now() - started) / 1000)} s`);
          for (let index = 0; index < evidence.length; index += 1) evidence[index] = redact(evidence[index] ?? "");
        }
      });
    }
  }
} catch (error) {
  setupFailed = true;
  console.error(`Acceptance run failed: ${redact(error instanceof Error ? error.message : String(error))}`);
} finally {
  await cleanup().catch(error => console.error(`cleanup: ${String(error)}`));
}
if (!setupFailed && wanted(8))
  await nonRegression(report, { skipChecks: flags["skip-checks"], artifacts, project: PROJECT });
const expected = [1, 2, 3, 4, 5, 6, 7, 8].filter(wanted);
const complete = expected.every(id => report.results.some(result => result.id === id));
console.info(`\nM5 acceptance\n\n${report.table()}`);
if (flags.report) await report.write(flags.report, "M5 acceptance");
if (!artifacts.startsWith(scratch) || flags.keep) {
  await mkdir(artifacts, { recursive: true });
  for (const result of report.results) {
    const body = `# Criterion ${result.id}: ${result.title}\n\nVerdict: **${result.verdict}**\n\n${result.evidence.map(line => `- ${line}`).join("\n")}\n`;
    // oxlint-disable-next-line no-await-in-loop
    await writeFile(join(artifacts, `criterion-${result.id}.md`), body);
  }
  console.info(`Evidence: ${artifacts}`);
}
process.exit(!setupFailed && complete && report.passed() ? 0 : 1);
