#!/usr/bin/env bun
// M3 acceptance (lot S, spec M3 6.3 and 6.5): replays the nine M3 criteria against the fake GitHub
// of S5, driving NTAcorn only through the compiled `acorn` CLI. GitHub's side (App creation,
// installation, pushes, tags, pull requests, CI results) goes through the fake GitHub, which signs
// and delivers the webhooks GitHub would send. Docker, curl, psql and the fake GitHub's records
// observe the result. See docs/git.md.
//
//   bun run test:acceptance:m3 [--keep] [--skip-checks] [--report <file.md>]
//
// Layout of a run (ports and names reserved to lot S, spec M3 6.4):
//
//   ntacorn-m3: postgres 55540, redis 56460
//   ntacorn-m3-edge (deploy/edge/compose.yaml): acorn-caddy-m3 18612/18613, network acorn-platform-m3
//   API on the host, 127.0.0.1:18610  <-- signed webhooks --  fake GitHub, 127.0.0.1:18611, in this
//                                     -- REST, manifest -->  process; repositories cloned over file://
//
// Criterion 9 replays the M1 acceptance (bun run check and the integration tests included) on its
// reserved ports and the same edge, then the M2 acceptance in Compose projects prefixed
// `ntacorn-m3-m2` on ports 18620 to 18627 (the M3_M2_* variables override them).
//
// Everything the run creates carries the label of a fresh NTAcorn instance, belongs to one of its
// Compose projects or lives in its temporary directory, and is removed at the end unless --keep.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  LABEL,
  ROOT,
  check,
  compileCli,
  createReport,
  ensureDockerGid,
  eventually,
  exec,
  lines,
  must,
  quiet,
  sleep,
  waitForApi,
  type Cli,
  type EdgeEndpoint,
  type Run,
} from "./harness";
import { REPOSITORY, accepted, startGitHub, type GitHubDriver } from "./m3/github";

// The edge of deploy/edge/compose.yaml runs its Docker API proxy in the socket's group.
ensureDockerGid();

const CONTROL_PLANE_COMPOSE = join(ROOT, "tests/poc/m3/compose.yaml");
const EDGE_COMPOSE = join(ROOT, "deploy/edge/compose.yaml");

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    keep: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    report: { type: "string" },
  },
});

const env = process.env;
const POSTGRES_PORT = env.M3_POSTGRES_PORT ?? "55540";
const REDIS_PORT = env.M3_REDIS_PORT ?? "56460";
const API_PORT = env.M3_API_PORT ?? "18610";
const GITHUB_PORT = env.M3_GITHUB_PORT ?? "18611";
const EDGE_HTTP_PORT = env.M3_EDGE_HTTP_PORT ?? "18612";
const EDGE_HTTPS_PORT = env.M3_EDGE_HTTPS_PORT ?? "18613";
const EDGE_CONTAINER = env.M3_EDGE_CONTAINER ?? "acorn-caddy-m3";
const PLATFORM_NETWORK = env.M3_PLATFORM_NETWORK ?? "acorn-platform-m3";
const CONTROL_PLANE_PROJECT = env.M3_COMPOSE_PROJECT ?? "ntacorn-m3";
const EDGE_PROJECT = env.M3_EDGE_COMPOSE_PROJECT ?? `${CONTROL_PLANE_PROJECT}-edge`;
/** Built from deploy/caddy under the run's name; M3_CADDY_IMAGE reuses an image, never removed. */
const CADDY_IMAGE = env.M3_CADDY_IMAGE ?? `${CONTROL_PLANE_PROJECT}/acorn-caddy:local`;
const BASE_DOMAIN = "ntacorn.localhost";
/** Criterion 8: the preview TTL of the sweeper test, and how often the API sweeps. */
const SHORT_TTL = env.M3_PREVIEW_TTL ?? "30s";
const SWEEP_MS = env.M3_PREVIEW_SWEEP_MS ?? "5000";
/** How long "nothing happens" is observed: several webhook round trips, under the 60 s CI poll. */
const QUIET_MS = Number(env.M3_QUIET_MS ?? "10000");

const docker = (...args: string[]) => must(["docker", ...args]);
const report = createReport();

// --- Run state ------------------------------------------------------------------------------------

const scratch = await mkdtemp(join(tmpdir(), "ntacorn-m3-"));
const home = join(scratch, "home");
const stateDir = join(scratch, "state");
const tokenFile = join(scratch, "admin-token");
const passwordFile = join(scratch, "preview-password");
const apiLog = join(scratch, "api.log");
const edge: EdgeEndpoint = { port: EDGE_HTTPS_PORT, caFile: join(scratch, "caddy-root.crt") };
const apiUrl = `http://127.0.0.1:${API_PORT}`;
const adminToken = randomBytes(32).toString("hex");
const secretKey = randomBytes(32).toString("hex");
const previewUser = "preview";
const previewPassword = randomBytes(18).toString("base64url");
let cli: Cli | undefined;
let api: Bun.Subprocess | undefined;
let github: GitHubDriver | undefined;
let instanceId: string | undefined;
let controlPlaneStarted = false;
let edgeStarted = false;
let builtCaddy = false;

/** Every CLI and API answer of the run, scanned for secrets at the end (criterion 1). */
const transcript: string[] = [];

interface Environment {
  id: string;
  slug: string;
  kind: string;
}
interface Deployment {
  id: string;
  revision: number;
  status: string;
  trigger: string;
  sourceRef: { kind: string; url?: string; ref?: string; commitSha?: string };
  error?: { code: string; message: string };
}
interface ResourceStatus {
  resource: { id: string; slug: string; status: string; environmentId: string };
  deployments: Deployment[];
}
interface Preview {
  pullRequest: number;
  state: string;
  slug: string;
  environmentId?: string;
  headSha: string;
  fork: boolean;
  url?: string;
  expiresAt?: string;
}
interface GitApp {
  appId: number;
  slug: string;
  clientId: string;
}
interface Trigger {
  id: string;
  kind: string;
  pattern: string;
  environmentId: string;
  requireCiPass: boolean;
  enabled: boolean;
}

const attempt = async (...args: string[]): Promise<Run> => {
  check(cli, "the CLI is not compiled");
  const result = await cli.attempt(...args);
  transcript.push(result.stdout, result.stderr);
  return result;
};
const acorn = async (...args: string[]): Promise<string> => {
  const result = await attempt(...args);
  if (result.code !== 0) throw new Error(`acorn ${args.join(" ")}: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout;
};
const acornJson = async <T>(...args: string[]): Promise<T> => JSON.parse(await acorn("--json", ...args)) as T;

/** The structured lines of the API log named `event` (NTA-94). */
async function apiLogEvents(event: string): Promise<Record<string, unknown>[]> {
  return lines(await readFile(apiLog, "utf8")).flatMap(line => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      return parsed.event === event ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

/** A direct API read with the admin token, for the secrets check. */
async function apiGet(path: string): Promise<unknown> {
  const response = await fetch(`${apiUrl}/api/v1${path}`, { headers: { authorization: `Bearer ${adminToken}` } });
  const text = await response.text();
  transcript.push(text);
  check(response.ok, `GET ${path}: ${response.status}`);
  return JSON.parse(text) as unknown;
}

function driver(): GitHubDriver {
  check(github, "the fake GitHub is not started");
  return github;
}

const production = ["--project", "shop"];
const inEnv = (slug: string) => ["--project", "shop", "--env", slug];
const statusOf = (scope: string[], resource: string) => acornJson<ResourceStatus>(...scope, "status", resource);
const environments = () => acornJson<Environment[]>(...production, "env", "list");
const previews = () => acornJson<Preview[]>(...production, "preview", "list");

async function deployWait(scope: string[], resource: string): Promise<Deployment> {
  const deployment = await acornJson<Deployment>(...scope, "deploy", resource, "--wait", "--timeout", "600");
  check(deployment.status === "active", `${resource} revision ${deployment.revision} is ${deployment.status}`);
  return deployment;
}

/** Waits for a deployment of a resource that `match` accepts, then for it to end. */
async function settledDeployment(
  scope: string[],
  resource: string,
  match: (deployment: Deployment) => boolean,
  what: string,
  timeoutMs = 600_000
): Promise<Deployment> {
  return eventually(
    what,
    async () => {
      const found = (await statusOf(scope, resource)).deployments.find(match);
      if (!found) return undefined;
      if (["failed", "cancelled"].includes(found.status))
        throw new Error(`revision ${found.revision} is ${found.status}: ${found.error?.message ?? "no error"}`);
      return found.status === "active" ? found : undefined;
    },
    timeoutMs,
    2000
  );
}

/** Asserts that nothing new shows up for QUIET_MS: the revisions of a resource stay as they were. */
async function staysQuiet(scope: string[], resource: string, what: string): Promise<number> {
  const before = (await statusOf(scope, resource)).deployments.length;
  await sleep(QUIET_MS);
  const after = (await statusOf(scope, resource)).deployments.length;
  check(after === before, `${what}: ${after - before} new deployment(s)`);
  return before;
}

const withLabel = async (kind: "ps" | "network" | "volume", label: string): Promise<string[]> => {
  const filter = ["--filter", `label=${LABEL}.${label}`];
  if (kind === "ps") return lines(await docker("ps", "-aq", ...filter));
  return lines(await docker(kind, "ls", "-q", ...filter));
};

async function containerEnv(resourceId: string): Promise<string[]> {
  const [container] = lines(await docker("ps", "-q", "--filter", `label=${LABEL}.resource=${resourceId}`));
  check(container, `resource ${resourceId} has no running container`);
  return lines(await docker("inspect", container, "--format", "{{range .Config.Env}}{{println .}}{{end}}"));
}

/** HTTPS through the edge, checked against its internal CA, optionally with basic auth. */
async function https(host: string, credentials?: string): Promise<{ status: number; body: string }> {
  if (!(await Bun.file(edge.caFile).exists()))
    await docker("cp", `${EDGE_CONTAINER}:/data/caddy/pki/authorities/local/root.crt`, edge.caFile);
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
    ...(credentials ? ["--header", `authorization: Basic ${Buffer.from(credentials).toString("base64")}`] : []),
    "--write-out",
    "\n%{http_code}",
    `https://${host}:${edge.port}/`,
  ]);
  if (result.code !== 0) throw new Error(`curl https://${host}: ${result.stderr.trim()}`);
  const index = result.stdout.lastIndexOf("\n");
  return { status: Number(result.stdout.slice(index + 1)), body: result.stdout.slice(0, index) };
}

const httpsAnswers = (host: string, status: number, credentials?: string) =>
  eventually(
    `HTTPS ${status} on ${host}`,
    async () => {
      const response = await https(host, credentials);
      return response.status === status ? response : undefined;
    },
    90_000,
    2000
  );

/** The GitHub deployment that mirrors an NTAcorn deployment: the reporter names it in the payload. */
const mirrors = (external: { payload: unknown }, deploymentId: string) =>
  (external.payload as { deploymentId?: unknown } | null)?.deploymentId === deploymentId;

const platformHost = (resource: string, environment: string) => `${resource}-${environment}-shop.${BASE_DOMAIN}`;
const hostOf = (url: string | undefined) => (url ? new URL(url).hostname : undefined);

// --- Platform -------------------------------------------------------------------------------------

/**
 * The API on the host, pointed at the fake GitHub. ACORN_PUBLIC_URL is the origin GitHub reaches the
 * instance at: the manifest's webhook and redirect URLs derive from it.
 */
function apiEnv(): Record<string, string | undefined> {
  const githubUrl = `http://127.0.0.1:${GITHUB_PORT}`;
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
    ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
    ACORN_EDGE_PROBE_ADDRESS: `127.0.0.1:${EDGE_HTTPS_PORT}`,
    ACORN_PUBLIC_URL: apiUrl,
    // The fake GitHub serves the REST API and the web pages on one origin, and its repositories
    // are cloned over file://, test only.
    ACORN_GITHUB_API_URL: githubUrl,
    ACORN_GITHUB_WEB_URL: githubUrl,
    ACORN_GIT_ALLOW_FILE_URLS: "true",
    // Criterion 8 waits for the TTL sweeper: a short period instead of the default.
    ACORN_PREVIEW_SWEEP_MS: SWEEP_MS,
  };
}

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

const controlPlaneCompose = (args: string[]) =>
  must(["docker", "compose", "-p", CONTROL_PLANE_PROJECT, "-f", CONTROL_PLANE_COMPOSE, ...args], {
    env: { M3_POSTGRES_PORT: POSTGRES_PORT, M3_REDIS_PORT: REDIS_PORT },
  });

/** A query on the run's PostgreSQL, through psql in its container: values only, one row per line. */
async function sql(query: string): Promise<string[]> {
  const container = (await controlPlaneCompose(["ps", "-q", "postgres"])).trim();
  return lines(
    await docker("exec", container, "psql", "-U", "app", "-d", "app", "-p", POSTGRES_PORT, "-At", "-c", query)
  );
}

async function startPlatform(): Promise<void> {
  await Promise.all(
    [
      ["docker", "info", "--format", "{{.ServerVersion}}"],
      ["docker", "compose", "version", "--short"],
      ["git", "--version"],
      ["curl", "--version"],
    ].map(tool => must(tool))
  );
  await Promise.all([home, stateDir].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(tokenFile, `${adminToken}\n`, { mode: 0o600 });
  await writeFile(passwordFile, `${previewPassword}\n`, { mode: 0o600 });

  console.info("Compiling the acorn CLI");
  cli = await compileCli(join(scratch, "acorn"), home);

  console.info(`Starting PostgreSQL and Redis (Compose project ${CONTROL_PLANE_PROJECT})`);
  controlPlaneStarted = true;
  await controlPlaneCompose(["up", "-d", "--wait"]);

  if (!env.M3_CADDY_IMAGE) {
    console.info(`Building ${CADDY_IMAGE}`);
    await must(["docker", "build", "--quiet", "--tag", CADDY_IMAGE, "deploy/caddy"]);
    builtCaddy = true;
  }
  console.info(`Starting ${EDGE_CONTAINER} on ${PLATFORM_NETWORK} (deploy/edge/compose.yaml, project ${EDGE_PROJECT})`);
  edgeStarted = true;
  await edgeCompose(["up", "-d", "--no-build", "--pull", "missing", "--wait"]);

  console.info(`Starting the fake GitHub on 127.0.0.1:${GITHUB_PORT} with ${REPOSITORY}`);
  github = await startGitHub(Number(GITHUB_PORT));

  console.info(`Starting the API on ${apiUrl}`);
  api = Bun.spawn(["bun", "apps/api/src/index.ts"], {
    cwd: ROOT,
    env: { ...env, ...apiEnv() },
    stdout: Bun.file(apiLog),
    stderr: Bun.file(apiLog),
  });
  instanceId = await waitForApi(apiUrl, apiLog);
  await acorn("login", "--url", apiUrl, "--token-file", tokenFile);
}

async function stopApi(): Promise<void> {
  if (!api) return;
  api.kill("SIGTERM");
  await Promise.race([api.exited, sleep(30_000)]);
  api = undefined;
}

/** Everything but the edge, which criterion 9 reuses for the M1 run. */
async function cleanupInstance(): Promise<void> {
  await stopApi();
  if (flags.keep) {
    console.info(
      `\n--keep: leaving instance ${instanceId ?? "?"}, the Compose projects ${CONTROL_PLANE_PROJECT} and ` +
        `${EDGE_PROJECT}, the fake GitHub's repositories and ${scratch}`
    );
    return;
  }
  await github?.stop();
  console.info("\nCleaning up");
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
}

async function cleanupEdge(): Promise<void> {
  if (flags.keep) return;
  if (edgeStarted)
    await quiet(["docker", "compose", "-p", EDGE_PROJECT, "-f", EDGE_COMPOSE, "down", "--volumes"], {
      env: { ACORN_PLATFORM_NETWORK: PLATFORM_NETWORK, ACORN_EDGE_CONTAINER: EDGE_CONTAINER },
    });
  if (builtCaddy) await quiet(["docker", "image", "rm", CADDY_IMAGE]);
  await rm(scratch, { recursive: true, force: true });
}

// --- Criteria (spec M3 6.5) -----------------------------------------------------------------------

/** Ids shared between criteria. */
const state = {
  productionId: "",
  apiId: "",
  /** Head of main once criterion 3 deployed it. */
  mainSha: "",
  /** Delivery of the push of criterion 3, redelivered by criterion 7. */
  pushDelivery: "",
};

async function criteria(): Promise<void> {
  const gh = driver();

  await report.criterion(
    1,
    "The App is configured through the manifest flow; its key and secrets are encrypted, never returned",
    async evidence => {
      const setup = await acornJson<{ url: string; state: string; page: string; manifest: { name: string } }>(
        "git",
        "app",
        "setup",
        "--name",
        "NTAcorn M3 acceptance"
      );
      evidence.push(`acorn git app setup: manifest "${setup.manifest.name}", page ${setup.page}`);
      const { callback, status } = await gh.submitManifestPage(setup.page);
      check(callback.origin === apiUrl, `GitHub redirected to ${callback.origin}, not to the API`);
      check(status < 400, `the API callback answered ${status}`);
      evidence.push(`fake GitHub created the App and redirected to ${callback.pathname} (HTTP ${status})`);
      const { app } = await acornJson<{ app: GitApp }>("git", "app", "show");
      check(app.appId === gh.fake.app?.id, `acorn git app show: App ${app.appId}, fake GitHub ${gh.fake.app?.id}`);
      evidence.push(`acorn git app show: App ${app.appId} (${app.slug}), client ${app.clientId}`);

      accepted(await gh.install(), "installation");
      const repos = await eventually("the installation to reach the API", async () => {
        const rows = await acornJson<{ fullName: string; installationId: number }[]>("git", "repos");
        return rows.some(row => row.fullName === REPOSITORY) ? rows : undefined;
      });
      const shown = await acornJson<{ installations: { accountLogin: string; installationId: number }[] }>(
        "git",
        "app",
        "show"
      );
      check(
        shown.installations.some(item => item.accountLogin === "acme"),
        "acorn git app show lists no installation"
      );
      evidence.push(
        `installation delivered (202); acorn git app show: ${shown.installations.map(item => `${item.accountLogin} ${item.installationId}`).join(", ")}; acorn git repos: ${repos.map(row => row.fullName).join(", ")}`
      );

      const [row] = await sql("select private_key, webhook_secret, client_secret from git_apps");
      const stored = (row ?? "").split("|");
      check(stored.length === 3, "no App row in git_apps");
      check(
        stored.every(value => value.startsWith("enc:v1:")),
        "git_apps holds a secret that is not an enc:v1 ciphertext"
      );
      const clear = gh.secrets();
      check(!clear.some(secret => (row ?? "").includes(secret)), "git_apps holds a clear secret");
      evidence.push("git_apps: private_key, webhook_secret and client_secret are enc:v1 ciphertexts");
      // The answers and logs of the whole run are scanned at its end (see scanSecrets).
    }
  );

  await report.criterion(
    2,
    "sample-app is linked to the resource api; trigger branch main to production with requireCiPass",
    async evidence => {
      await acorn("project", "create", "shop");
      const template = (await environments()).find(item => item.slug === "production");
      check(template, "shop has no production environment");
      state.productionId = template.id;
      // The resource first builds from the repository URL, then the link gives it the App's
      // short-lived clone credential. The retain volume shows that previews delete theirs (I33).
      await acorn(
        ...production,
        "resource",
        "create",
        "api",
        "--git",
        gh.repository.cloneUrl,
        "--port",
        "3000",
        "--volume",
        "data:/data:retain"
      );
      const link = await acornJson<{ owner: string; repo: string; repoId: number; defaultBranch: string }>(
        ...production,
        "resource",
        "link",
        "api",
        REPOSITORY
      );
      check(link.repoId === gh.repository.id, `linked repository id ${link.repoId}, GitHub ${gh.repository.id}`);
      evidence.push(
        `acorn resource link api ${REPOSITORY}: repoId ${link.repoId}, default branch ${link.defaultBranch}`
      );
      const first = await deployWait(["--project", "shop"], "api");
      state.apiId = (await statusOf(["--project", "shop"], "api")).resource.id;
      evidence.push(`acorn deploy api --wait: revision ${first.revision} ${first.status}`);

      const trigger = await acornJson<Trigger>(...production, "trigger", "add", "api", "--branch", "main");
      check(trigger.requireCiPass && trigger.enabled, "the trigger does not require the CI");
      check(trigger.environmentId === state.productionId, "the trigger does not deploy production");
      const listed = await acornJson<Trigger[]>(...production, "trigger", "list", "api");
      check(
        listed.some(item => item.id === trigger.id),
        "acorn trigger list does not show the trigger"
      );
      evidence.push(`acorn trigger add api --branch main: ${trigger.id}, production, requireCiPass true`);
    }
  );

  await report.criterion(
    3,
    "Push on main: nothing while the CI is pending; on success revision N+1, GitHub deployment in_progress then success",
    async evidence => {
      const scope = production;
      const pushed = await gh.push("main", { "CHANGELOG.md": "# Changes\n\n- M3 acceptance push\n" }, "Push on main");
      accepted(pushed, "push");
      state.pushDelivery = pushed.deliveryId;
      await gh.ci(pushed.sha, "pending");
      const before = await staysQuiet(scope, "api", "with the CI pending");
      check(gh.deployments("production").length === 0, "a GitHub deployment exists before the CI passed");
      evidence.push(
        `push ${pushed.sha.slice(0, 7)} delivered (202), CI pending: still ${before} revision(s) after ${QUIET_MS / 1000} s, no GitHub deployment`
      );

      await gh.ci(pushed.sha, "success");
      const deployed = await settledDeployment(
        scope,
        "api",
        item => item.sourceRef.commitSha === pushed.sha,
        "the revision of the push"
      );
      check(deployed.revision === before + 1, `revision ${deployed.revision}, expected ${before + 1}`);
      check(deployed.trigger === "git_push", `trigger ${deployed.trigger}`);
      evidence.push(
        `CI success: revision ${deployed.revision} active, trigger git_push, commit ${pushed.sha.slice(0, 7)}`
      );
      state.mainSha = pushed.sha;

      const host = platformHost("api", "production");
      const external = await eventually("the GitHub deployment to succeed", async () => {
        const found = gh.deployments("production").find(item => mirrors(item, deployed.id));
        return found && gh.statesOf(found).includes("success") ? found : undefined;
      });
      const states = gh.statesOf(external);
      check(
        states.indexOf("in_progress") >= 0 && states.indexOf("in_progress") < states.indexOf("success"),
        `GitHub deployment states: ${states.join(", ")}`
      );
      const success = external.statuses.find(item => item.state === "success");
      check(hostOf(success?.environmentUrl) === host, `environment_url ${success?.environmentUrl}`);
      evidence.push(
        `GitHub deployment ${external.id} (environment production): ${states.join(" -> ")}, environment_url ${success?.environmentUrl}`
      );
      const response = await httpsAnswers(host, 200);
      check(response.body.includes(deployed.id), "the primary domain does not serve the new revision");
      evidence.push(`https://${host} (curl --resolve, Caddy CA) serves deployment ${deployed.id}`);
    }
  );

  await report.criterion(4, "A tag v1.0.0 fires the trigger tag v*", async evidence => {
    const scope = production;
    const trigger = await acornJson<Trigger>(...scope, "trigger", "add", "api", "--tag", "v*");
    evidence.push(`acorn trigger add api --tag 'v*': ${trigger.id}, requireCiPass ${trigger.requireCiPass}`);
    check(state.mainSha, "criterion 3 did not deploy main");
    // The tagged commit is the head of main, whose CI already passed.
    accepted(await gh.pushTag("v1.0.0", state.mainSha), "tag push");
    const deployed = await settledDeployment(
      scope,
      "api",
      item => item.trigger === "git_tag",
      "the revision of the tag"
    );
    check(deployed.sourceRef.commitSha === state.mainSha, `the tag deployed ${deployed.sourceRef.commitSha}`);
    // NTA-92: the deployment names the tag, and the exact commit it decided on.
    check(deployed.sourceRef.ref === "refs/tags/v1.0.0", `the tag's deployment has ref ${deployed.sourceRef.ref}`);
    evidence.push(
      `push refs/tags/v1.0.0: revision ${deployed.revision} active, trigger git_tag, ref ${deployed.sourceRef.ref}`
    );
    const row = lines(await acorn(...scope, "status", "api")).find(line => line.startsWith(`${deployed.revision} `));
    const source = `v1.0.0@${state.mainSha.slice(0, 7)}`;
    check(row?.includes(source), `acorn status api shows ${row ?? "no row"} for revision ${deployed.revision}`);
    evidence.push(`acorn status api: revision ${deployed.revision} from ${source}`);
    const external = await eventually("the GitHub deployment of the tag", async () => {
      const found = gh.deployments("production").find(item => mirrors(item, deployed.id));
      return found && gh.statesOf(found).includes("success") ? found : undefined;
    });
    check(external.sha === state.mainSha, `the GitHub deployment is on ${external.sha}`);
    check(external.ref === state.mainSha, `GitHub was asked to deploy ${external.ref}, not the exact commit`);
    evidence.push(
      `GitHub deployment ${external.id} (production, on the tagged commit): ${gh.statesOf(external).join(" -> ")}`
    );
  });

  let preview: Preview | undefined;
  let previewApiId = "";
  await report.criterion(
    5,
    "A pull request gets pr-<n> behind basic auth with PREVIEW_URL; synchronize adds a revision in it",
    async evidence => {
      const scope = production;
      await acorn(
        ...scope,
        "preview",
        "policy",
        "--enable",
        "--basic-auth",
        `${previewUser}:${passwordFile}`,
        "--ttl",
        "7d"
      );
      await acorn(...scope, "var", "set", "GREETING=from-preview", "--profile", "preview");
      evidence.push(
        `acorn preview policy --enable --basic-auth ${previewUser}:<file> --ttl 7d; var GREETING in the preview profile`
      );

      const head = await gh.push("feature/hello", { "HELLO.md": "Hello from a pull request\n" }, "Hello");
      await gh.ci(head.sha, "success");
      accepted(
        await gh.pullRequest({ action: "opened", number: 1, headRef: "feature/hello", headSha: head.sha }),
        "pull_request opened"
      );
      const created = await eventually(
        "the environment pr-1",
        async () => (await environments()).find(item => item.slug === "pr-1"),
        120_000,
        2000
      );
      check(created.kind === "preview", `pr-1 is of kind ${created.kind}`);
      const first = await settledDeployment(
        inEnv("pr-1"),
        "api",
        item => item.sourceRef.commitSha === head.sha,
        "pr-1"
      );
      check(first.trigger === "pull_request", `trigger ${first.trigger}`);
      previewApiId = (await statusOf(inEnv("pr-1"), "api")).resource.id;
      // The preview URL is the primary host of its first exposed resource, known once it is deployed.
      preview = await eventually("the preview of PR 1 with its URL", async () =>
        (await previews()).find(item => item.pullRequest === 1 && item.state === "active" && item.url)
      );
      check(created.id === preview.environmentId, "acorn preview list does not point at pr-1");
      evidence.push(
        `PR 1 opened: environment pr-1 (kind preview), revision ${first.revision} trigger pull_request; acorn preview list: ${preview.state} ${preview.url}`
      );

      const host = platformHost("api", "pr-1");
      check(hostOf(preview.url) === host, `preview URL ${preview.url}, expected ${host}`);
      const denied = await httpsAnswers(host, 401);
      const allowed = await httpsAnswers(host, 200, `${previewUser}:${previewPassword}`);
      check(allowed.body.includes(first.id), "the preview URL does not serve the preview deployment");
      evidence.push(
        `https://${host}: ${denied.status} without credentials, 200 with basic auth, deployment ${first.id}`
      );

      const variables = await containerEnv(previewApiId);
      const previewUrl = variables.find(line => line.startsWith("PREVIEW_URL="))?.slice("PREVIEW_URL=".length);
      check(hostOf(previewUrl) === host, `PREVIEW_URL=${previewUrl ?? "(absent)"}`);
      check(variables.includes("GREETING=from-preview"), "the preview profile is not applied");
      const productionVariables = await containerEnv(state.apiId);
      check(!productionVariables.some(line => line.startsWith("GREETING=")), "the preview profile leaks to production");
      evidence.push(`docker inspect: PREVIEW_URL=${previewUrl}, GREETING=from-preview (absent from production)`);

      const external = await eventually("the GitHub deployment of preview/pr-1", async () => {
        const found = gh.deployments("preview/pr-1").find(item => mirrors(item, first.id));
        return found && gh.statesOf(found).includes("success") ? found : undefined;
      });
      const success = external.statuses.find(item => item.state === "success");
      check(external.transientEnvironment, "the preview deployment is not transient");
      check(hostOf(success?.environmentUrl) === host, `environment_url ${success?.environmentUrl}`);
      evidence.push(
        `GitHub deployment ${external.id} (preview/pr-1, transient): ${gh.statesOf(external).join(" -> ")}, environment_url ${success?.environmentUrl}`
      );

      const update = await gh.push("feature/hello", { "HELLO.md": "Hello again\n" }, "Hello again");
      await gh.ci(update.sha, "success");
      accepted(
        await gh.pullRequest({ action: "synchronize", number: 1, headRef: "feature/hello", headSha: update.sha }),
        "pull_request synchronize"
      );
      const second = await settledDeployment(
        inEnv("pr-1"),
        "api",
        item => item.sourceRef.commitSha === update.sha,
        "the synchronize revision"
      );
      const environmentsNow = (await environments()).filter(item => item.kind === "preview");
      check(
        environmentsNow.length === 1 && environmentsNow[0]?.id === created.id,
        `preview environments: ${environmentsNow.map(item => item.slug).join(", ")}`
      );
      check(second.revision === first.revision + 1, `synchronize gave revision ${second.revision}`);
      const served = await httpsAnswers(host, 200, `${previewUser}:${previewPassword}`);
      check(served.body.includes(second.id), "the preview URL does not serve the new revision");
      evidence.push(
        `synchronize ${update.sha.slice(0, 7)}: revision ${second.revision} in the same pr-1 (${created.id}), served on ${host}`
      );
    }
  );

  await report.criterion(
    6,
    "Closing the pull request removes pr-<n>, its containers, network and volumes; GitHub deployments inactive",
    async evidence => {
      check(preview?.environmentId && previewApiId, "criterion 5 created no preview");
      const environmentId = preview.environmentId;
      const owned = async () => ({
        containers: await withLabel("ps", `environment=${environmentId}`),
        networks: await withLabel("network", `environment=${environmentId}`),
        volumes: await withLabel("volume", `resource=${previewApiId}`),
      });
      const before = await owned();
      check(before.containers.length > 0 && before.volumes.length > 0, "pr-1 has no container or volume");
      evidence.push(
        `before: ${before.containers.length} container(s), ${before.networks.length} network(s), ${before.volumes.length} volume(s) (retain in the template)`
      );
      accepted(
        await gh.pullRequest({ action: "closed", number: 1, headRef: "feature/hello", headSha: preview.headSha }),
        "pull_request closed"
      );
      const after = await eventually(
        "pr-1 to be removed",
        async () => {
          const left = await owned();
          const listed = (await environments()).some(item => item.slug === "pr-1");
          const gone = !listed && left.containers.length + left.networks.length + left.volumes.length === 0;
          return gone ? left : undefined;
        },
        180_000,
        2000
      );
      check(
        (await previews()).every(item => item.pullRequest !== 1),
        "acorn preview list still shows PR 1"
      );
      evidence.push(
        `after closed: pr-1 gone from acorn env list and preview list; ${after.containers.length} container, network or volume left`
      );
      const deployments = gh.deployments("preview/pr-1");
      check(deployments.length >= 2, `${deployments.length} GitHub deployment(s) for preview/pr-1`);
      await eventually("the preview deployments to become inactive", async () =>
        gh.deployments("preview/pr-1").every(item => gh.statesOf(item).at(-1) === "inactive") ? true : undefined
      );
      evidence.push(
        `GitHub deployments of preview/pr-1: ${deployments.map(item => `${item.id} ${gh.statesOf(item).at(-1)}`).join(", ")}`
      );
    }
  );

  await report.criterion(
    7,
    "A fork's pull request waits for acorn preview approve; bad signatures get 401; a redelivery creates nothing",
    async evidence => {
      const scope = production;
      const sha = await gh.forkCommit(2, { "FORK.md": "From a fork\n" });
      await gh.ci(sha, "success");
      accepted(
        await gh.pullRequest({ action: "opened", number: 2, headRef: "patch-1", headSha: sha, fork: true }),
        "fork pull_request"
      );
      await sleep(QUIET_MS);
      const waiting = (await previews()).find(item => item.pullRequest === 2);
      check(waiting?.state === "awaiting_approval" && waiting.fork, `PR 2 is ${waiting?.state ?? "not listed"}`);
      check(!(await environments()).some(item => item.slug === "pr-2"), "pr-2 exists before the approval");
      check(gh.deployments("preview/pr-2").length === 0, "a GitHub deployment exists before the approval");
      evidence.push(
        `fork PR 2 (${sha.slice(0, 7)}): awaiting_approval after ${QUIET_MS / 1000} s, no pr-2, no deployment`
      );

      const approved = await acornJson<Preview>(...scope, "preview", "approve", "2", "--sha", sha);
      evidence.push(`acorn preview approve 2 --sha ${sha.slice(0, 7)}: ${approved.state}`);
      const active = await eventually(
        "the approved preview",
        async () => (await previews()).find(item => item.pullRequest === 2 && item.state === "active"),
        600_000,
        2000
      );
      await settledDeployment(inEnv("pr-2"), "api", item => item.sourceRef.commitSha === sha, "pr-2");
      evidence.push(`after the approval: pr-2 active on ${active.url}`);
      accepted(
        await gh.pullRequest({ action: "closed", number: 2, headRef: "patch-1", headSha: sha, fork: true }),
        "fork pull_request closed"
      );

      const forged = await gh.deliverForged(
        "push",
        gh.fake.payloads.push(REPOSITORY, { ref: "refs/heads/main", after: state.mainSha })
      );
      check(forged.status === 401, `a forged signature got ${forged.status}`);
      check(forged.body.includes("WEBHOOK_SIGNATURE_INVALID"), `a forged signature got ${forged.body.slice(0, 200)}`);
      evidence.push(`push with a forged X-Hub-Signature-256: HTTP 401 WEBHOOK_SIGNATURE_INVALID`);

      const deploymentsBefore = gh.deployments().length;
      const redelivered = await gh.redeliver(state.pushDelivery);
      check(redelivered.status < 300, `the redelivery got ${redelivered.status}`);
      const revisions = await staysQuiet(scope, "api", "after the redelivery");
      check(gh.deployments().length === deploymentsBefore, "the redelivery created a GitHub deployment");
      evidence.push(
        `redelivery of ${state.pushDelivery} (push of criterion 3): HTTP ${redelivered.status}, still ${revisions} revision(s), no GitHub deployment`
      );
    }
  );

  await report.criterion(
    8,
    "A failed CI drops the trigger; a preview idle past its TTL is removed by the sweeper",
    async evidence => {
      const scope = production;
      const pushed = await gh.push("main", { "CHANGELOG.md": "# Changes\n\n- a broken change\n" }, "Broken");
      accepted(pushed, "push");
      await gh.ci(pushed.sha, "pending");
      await gh.ci(pushed.sha, "failure");
      const revisions = await staysQuiet(scope, "api", "after the CI failure");
      const external = gh.deployments("production").filter(item => item.sha === pushed.sha);
      check(
        external.every(item => gh.statesOf(item).at(-1) === "failure"),
        `GitHub deployments of the failed commit: ${external.map(item => gh.statesOf(item).join(">")).join(", ")}`
      );
      // A dropped trigger stays dropped: the CI passing later on the same commit deploys nothing.
      await gh.ci(pushed.sha, "success");
      await staysQuiet(scope, "api", "after the CI of a dropped trigger passed");
      // NTA-94: the API logs the drop with its cause.
      const dropped = (await apiLogEvents("trigger.dropped")).find(line => line.commitSha === pushed.sha);
      check(dropped?.cause === "ci_failed", `trigger.dropped of ${pushed.sha.slice(0, 7)}: ${JSON.stringify(dropped)}`);
      evidence.push(
        `push ${pushed.sha.slice(0, 7)}, CI failure: still ${revisions} revision(s), ` +
          `${external.length === 0 ? "no GitHub deployment" : "GitHub deployment failure"}, ` +
          `a later CI success deploys nothing; API log: trigger.dropped ${String(dropped.ref)} cause ci_failed`
      );

      await acorn(...scope, "preview", "policy", "--ttl", SHORT_TTL);
      const head = await gh.push("feature/idle", { "IDLE.md": "Nobody touches this\n" }, "Idle");
      await gh.ci(head.sha, "success");
      accepted(
        await gh.pullRequest({ action: "opened", number: 3, headRef: "feature/idle", headSha: head.sha }),
        "pull_request opened"
      );
      const idle = await eventually(
        "the preview of PR 3",
        async () => (await previews()).find(item => item.pullRequest === 3 && item.state === "active"),
        600_000,
        2000
      );
      const activeAt = Date.now();
      evidence.push(`acorn preview policy --ttl ${SHORT_TTL}; PR 3 active, expires ${idle.expiresAt ?? "-"}`);
      await eventually(
        "the sweeper to remove pr-3",
        async () => {
          const listed = (await environments()).some(item => item.slug === "pr-3");
          const containers = idle.environmentId ? await withLabel("ps", `environment=${idle.environmentId}`) : [];
          return !listed && containers.length === 0 ? true : undefined;
        },
        300_000,
        2000
      );
      check(
        (await previews()).every(item => item.pullRequest !== 3),
        "acorn preview list still shows PR 3"
      );
      await eventually("the PR 3 deployments to become inactive", async () =>
        gh.deployments("preview/pr-3").every(item => gh.statesOf(item).at(-1) === "inactive") ? true : undefined
      );
      const destroyed = (await apiLogEvents("preview.destroyed")).find(line => line.pullRequest === 3);
      check(destroyed?.cause === "expired", `preview.destroyed of PR 3: ${JSON.stringify(destroyed)}`);
      evidence.push(
        `pr-3 removed by the sweeper ${Math.round((Date.now() - activeAt) / 1000)} s after it became active, GitHub deployments inactive, ` +
          "preview.destroyed cause expired in the API log"
      );
    }
  );
}

/** Criterion 1, over the whole run: no App secret, token or password in any answer or log. */
async function scanSecrets(): Promise<void> {
  const result = report.results.find(item => item.id === 1);
  if (!result || !github) return;
  try {
    const project = (await acornJson<{ id: string; slug: string }[]>("project", "list")).find(
      item => item.slug === "shop"
    );
    await apiGet("/git/github/app");
    await apiGet("/git/installations");
    if (project) {
      await apiGet(`/projects/${project.id}/preview-policy`);
      await apiGet(`/projects/${project.id}/previews`);
    }
    if (state.apiId) {
      await apiGet(`/resources/${state.apiId}/repository`);
      await apiGet(`/resources/${state.apiId}/triggers`);
    }
    const policy = await sql("select basic_auth from preview_policies");
    check(
      policy.every(value => value.startsWith("enc:v1:") && !value.includes(previewPassword)),
      "preview_policies.basic_auth is not an enc:v1 ciphertext"
    );
    const secrets = [...github.secrets(), previewPassword, adminToken, secretKey];
    const sources: [string, string][] = [
      ["API log", await readFile(apiLog, "utf8")],
      ["CLI and API answers", transcript.join("\n")],
    ];
    const leaks = sources.filter(([, text]) => secrets.some(secret => text.includes(secret))).map(([name]) => name);
    check(leaks.length === 0, `a secret appears in: ${leaks.join(", ")}`);
    result.evidence.push(
      `end of run: none of ${secrets.length} secrets (App key lines, webhook and client secrets, ${github.fake.tokens.length} installation tokens, ` +
        `basic auth password, admin token, instance key) in the API log nor in ${transcript.length} CLI and API answers`
    );
    result.evidence.push("preview_policies.basic_auth is an enc:v1 ciphertext");
  } catch (error) {
    result.verdict = "KO";
    result.evidence.push(`failure: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Criterion 9, once the M3 instance is gone: the M1 acceptance (bun run check and the integration
 * tests included) on its reserved ports through the M3 edge, then the M2 acceptance with its own
 * edge and node in Compose projects prefixed ntacorn-m3-m2. Its criterion 9 would replay M1 again.
 */
async function nonRegression(): Promise<void> {
  await report.criterion(
    9,
    "Non-regression: the M1 and M2 acceptances, bun run check and the integration tests",
    async evidence => {
      if (flags["skip-checks"]) {
        evidence.push("--skip-checks: CI runs bun run check, the integration tests, M1 and M2 in their own jobs");
        return "SKIPPED";
      }
      const m2Project = `${CONTROL_PLANE_PROJECT}-m2`;
      const runs: [string, string[], Record<string, string>][] = [
        [
          "M1",
          ["bun", "run", "test:acceptance"],
          {
            POC_POSTGRES_PORT: env.M3_M1_POSTGRES_PORT ?? "55541",
            POC_REDIS_PORT: env.M3_M1_REDIS_PORT ?? "56461",
            POC_API_PORT: env.M3_M1_API_PORT ?? "18614",
            POC_COMPOSE_PROJECT: `${CONTROL_PLANE_PROJECT}-poc`,
            POC_EDGE_COMPOSE_PROJECT: EDGE_PROJECT,
            ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
            ACORN_EDGE_HTTP_PORT: EDGE_HTTP_PORT,
            ACORN_EDGE_HTTPS_PORT: EDGE_HTTPS_PORT,
            ACORN_PLATFORM_NETWORK: PLATFORM_NETWORK,
            ACORN_CADDY_IMAGE: CADDY_IMAGE,
          },
        ],
        [
          "M2",
          ["bun", "run", "test:acceptance:m2", "--skip-checks"],
          {
            M2_POSTGRES_PORT: env.M3_M2_POSTGRES_PORT ?? "18620",
            M2_REDIS_PORT: env.M3_M2_REDIS_PORT ?? "18621",
            M2_API_PORT: env.M3_M2_API_PORT ?? "18622",
            M2_AGENT_PORT: env.M3_M2_AGENT_PORT ?? "18623",
            M2_NODE_HTTP_PORT: env.M3_M2_NODE_HTTP_PORT ?? "18624",
            M2_NODE_HTTPS_PORT: env.M3_M2_NODE_HTTPS_PORT ?? "18625",
            M2_EDGE_HTTP_PORT: env.M3_M2_EDGE_HTTP_PORT ?? "18626",
            M2_EDGE_HTTPS_PORT: env.M3_M2_EDGE_HTTPS_PORT ?? "18627",
            M2_EDGE_CONTAINER: env.M3_M2_EDGE_CONTAINER ?? "acorn-caddy-m3-m2",
            M2_PLATFORM_NETWORK: env.M3_M2_PLATFORM_NETWORK ?? "acorn-platform-m3-m2",
            M2_COMPOSE_PROJECT: m2Project,
            M2_NODE_COMPOSE_PROJECT: `${m2Project}-node2`,
            M2_NODE_CONTAINER: `${m2Project}-node2`,
          },
        ],
      ];
      for (const [name, command, runEnv] of runs) {
        const started = Date.now();
        // Sequential: both drive Docker and Turbo over the whole repository.
        // oxlint-disable-next-line no-await-in-loop
        const result = await exec(command, { env: runEnv });
        for (const row of lines(result.stdout).filter(line => /^\| \d /.test(line))) evidence.push(`${name} ${row}`);
        check(
          result.code === 0,
          `${command.slice(2).join(" ")} exited ${result.code}: ${lines(result.stdout).slice(-3).join(" | ")}`
        );
        evidence.push(`${command.slice(2).join(" ")}: exit 0 in ${Math.round((Date.now() - started) / 1000)} s`);
      }
    }
  );
}

// --- Main -----------------------------------------------------------------------------------------

const redact = (text: string) =>
  [adminToken, secretKey, previewPassword, ...(github?.secrets() ?? [])].reduce(
    (result, secret) => result.replaceAll(secret, "<secret>"),
    text
  );

try {
  await startPlatform();
  await criteria();
  await scanSecrets();
} catch (error) {
  console.error(`Acceptance setup failed: ${redact(error instanceof Error ? error.message : String(error))}`);
  if (await Bun.file(apiLog).exists())
    console.error(redact((await readFile(apiLog, "utf8")).split("\n").slice(-20).join("\n")));
} finally {
  await cleanupInstance();
}
if (report.results.length === 8) await nonRegression();
await cleanupEdge();
const exitCode = report.results.length === 9 && report.passed() ? 0 : 1;
console.info(`\nM3 acceptance\n\n${report.table()}`);
if (flags.report) await report.write(flags.report, "M3 acceptance");
process.exit(exitCode);
