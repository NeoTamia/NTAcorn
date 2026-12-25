#!/usr/bin/env bun
// M1 acceptance (lot I, spec 1.2): replays the nine M1 criteria end to end on the local Docker host,
// driving NTAcorn only through the compiled `acorn` CLI. Docker, curl and git are used to observe the
// result, never to act on NTAcorn's behalf. Local only (owner decision Q5): `*.localhost` hosts and
// Caddy's internal CA. See docs/poc.md.
//
//   bun run test:acceptance [--keep] [--skip-checks] [--report <file.md>]
//
// Everything the run creates carries the label of a fresh NTAcorn instance or belongs to the
// Compose project `ntacorn-poc` (POC_COMPOSE_PROJECT), and is removed at the end unless --keep is
// given. acorn-caddy is removed only when this run started it.
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dir, "../..");
const POC_COMPOSE = join(ROOT, "tests/poc/compose.yaml");
const EDGE_COMPOSE = join(ROOT, "deploy/edge/compose.yaml");
const FIXTURE = join(ROOT, "tests/fixtures/sample-app");

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    keep: { type: "boolean", default: false },
    "skip-checks": { type: "boolean", default: false },
    report: { type: "string" },
  },
});

const env = process.env;
const POSTGRES_PORT = env.POC_POSTGRES_PORT ?? "55470";
const REDIS_PORT = env.POC_REDIS_PORT ?? "56390";
const API_PORT = env.POC_API_PORT ?? "18495";
const EDGE_CONTAINER = env.ACORN_EDGE_CONTAINER ?? "acorn-caddy";
const EDGE_HTTPS_PORT = env.ACORN_EDGE_HTTPS_PORT ?? "18444";
// Compose projects of the run: overridable so that parallel runs on one daemon never share one.
const POC_PROJECT = env.POC_COMPOSE_PROJECT ?? "ntacorn-poc";
const EDGE_PROJECT = env.POC_EDGE_COMPOSE_PROJECT ?? "ntacorn-edge";
const BASE_DOMAIN = "ntacorn.localhost";
const WHOAMI = "traefik/whoami:v1.11";
const LABEL = "re.neotamia.acorn";

// --- Processes ------------------------------------------------------------------------------------

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

async function exec(cmd: string[], options: { env?: Record<string, string | undefined>; cwd?: string } = {}) {
  const child = Bun.spawn(cmd, {
    cwd: options.cwd ?? ROOT,
    env: { ...env, ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr } satisfies Run;
}

async function must(cmd: string[], options?: Parameters<typeof exec>[1]): Promise<string> {
  const result = await exec(cmd, options);
  if (result.code !== 0)
    throw new Error(`${cmd.slice(0, 3).join(" ")} exited with ${result.code}: ${result.stderr.trim().slice(-400)}`);
  return result.stdout;
}

const docker = (...args: string[]) => must(["docker", ...args]);
const dockerJson = async <T>(...args: string[]): Promise<T> => JSON.parse(await docker(...args)) as T;
const lines = (text: string) => text.split("\n").filter(Boolean);
const sleep = (ms: number) => Bun.sleep(ms);

async function eventually<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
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
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

// --- Report ---------------------------------------------------------------------------------------

type Verdict = "OK" | "KO" | "PARTIAL" | "SKIPPED";
interface Criterion {
  id: number;
  title: string;
  verdict: Verdict;
  evidence: string[];
}
const results: Criterion[] = [];

async function criterion(id: number, title: string, body: (evidence: string[]) => Promise<Verdict | void>) {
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
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// --- Platform -------------------------------------------------------------------------------------

const scratch = await mkdtemp(join(tmpdir(), "ntacorn-poc-"));
const home = join(scratch, "home");
const stateDir = join(scratch, "state");
const tokenFile = join(scratch, "admin-token");
const repo = join(scratch, "sample-app");
const caFile = join(scratch, "caddy-root.crt");
const cli = join(scratch, "acorn");
const apiUrl = `http://127.0.0.1:${API_PORT}`;
let api: Bun.Subprocess | undefined;
let instanceId: string | undefined;
let startedEdge = false;

interface Deployment {
  id: string;
  revision: number;
  status: string;
  rollbackOf?: string;
  artifact?: { imageRef: string; imageDigest?: string };
}
interface ResourceStatus {
  resource: { id: string; slug: string; status: string };
  deployments: Deployment[];
}

/** Runs the compiled CLI with its own HOME: the developer's ~/.acorn is never read or written. */
async function acorn(...args: string[]): Promise<string> {
  const result = await exec([cli, ...args], {
    env: { HOME: home, ACORN_URL: undefined, ACORN_TOKEN: undefined, ACORN_PROJECT: undefined, ACORN_ENV: undefined },
  });
  if (result.code !== 0) throw new Error(`acorn ${args.join(" ")}: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout;
}
const acornJson = async <T>(...args: string[]): Promise<T> => JSON.parse(await acorn("--json", ...args)) as T;

async function deployWait(scope: string[], resource: string): Promise<Deployment> {
  const deployment = await acornJson<Deployment>(...scope, "deploy", resource, "--wait", "--timeout", "600");
  check(deployment.status === "active", `${resource} revision ${deployment.revision} is ${deployment.status}`);
  return deployment;
}

async function deploymentsOf(scope: string[], resource: string): Promise<ResourceStatus> {
  return acornJson<ResourceStatus>(...scope, "status", resource);
}

/** Containers of a resource, through the labels the runtime sets (I13). */
async function containersOf(resourceId: string): Promise<string[]> {
  return lines(await docker("ps", "-q", "--filter", `label=${LABEL}.resource=${resourceId}`));
}

async function edgeNetworks(): Promise<string[]> {
  return Object.keys(
    await dockerJson<Record<string, unknown>>(
      "inspect",
      EDGE_CONTAINER,
      "--format",
      "{{json .NetworkSettings.Networks}}"
    )
  );
}

async function edgeState(): Promise<{ startedAt: string; restarts: number }> {
  const [startedAt, restarts] = (
    await docker("inspect", EDGE_CONTAINER, "--format", "{{.State.StartedAt}} {{.RestartCount}}")
  )
    .trim()
    .split(" ");
  return { startedAt: startedAt ?? "", restarts: Number(restarts) };
}

/** HTTPS through acorn-caddy, checked against its internal CA (no --insecure). */
async function https(host: string, path = "/"): Promise<{ status: number; body: string }> {
  const result = await exec([
    "curl",
    "--silent",
    "--show-error",
    "--max-time",
    "10",
    "--cacert",
    caFile,
    "--resolve",
    `${host}:${EDGE_HTTPS_PORT}:127.0.0.1`,
    "--write-out",
    "\n%{http_code}",
    `https://${host}:${EDGE_HTTPS_PORT}${path}`,
  ]);
  if (result.code !== 0) throw new Error(`curl https://${host}: ${result.stderr.trim()}`);
  const index = result.stdout.lastIndexOf("\n");
  return { status: Number(result.stdout.slice(index + 1)), body: result.stdout.slice(0, index) };
}

const httpsOk = (host: string, path?: string) =>
  eventually(`HTTPS on ${host}`, async () => {
    const response = await https(host, path);
    return response.status === 200 ? response : undefined;
  });

/** Runs `fetch` inside a container of the sample app (oven/bun: no curl or wget there). */
async function fetchFrom(container: string, url: string): Promise<string> {
  const script = `try { const r = await fetch(${JSON.stringify(url)}, { signal: AbortSignal.timeout(4000) }); console.log("HTTP " + r.status) } catch (e) { console.log("unreachable: " + (typeof e.code === "string" ? e.code : e.name)) }`;
  return (await docker("exec", container, "bun", "-e", script)).trim();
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

  await mkdir(home, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });

  console.info("Compiling the acorn CLI");
  await must(["bun", "build", "apps/cli/src/index.ts", "--compile", "--outfile", cli]);

  console.info(`Starting PostgreSQL and Redis (Compose project ${POC_PROJECT})`);
  await must(["docker", "compose", "-p", POC_PROJECT, "-f", POC_COMPOSE, "up", "-d", "--wait"]);

  const existing = await exec(["docker", "inspect", EDGE_CONTAINER, "--format", "{{.State.Running}}"]);
  if (existing.code === 0 && existing.stdout.trim() === "true") {
    console.info(`Reusing the running ${EDGE_CONTAINER}`);
  } else {
    console.info(`Starting ${EDGE_CONTAINER} (deploy/edge/compose.yaml, Compose project ${EDGE_PROJECT})`);
    startedEdge = true;
    await must(["docker", "compose", "-p", EDGE_PROJECT, "-f", EDGE_COMPOSE, "up", "-d", "--build", "--wait"]);
  }

  console.info(`Starting the API on ${apiUrl}`);
  const log = Bun.file(join(scratch, "api.log"));
  api = Bun.spawn(["bun", "apps/api/src/index.ts"], {
    cwd: ROOT,
    env: {
      ...env,
      NOOK_URL: undefined,
      NODE_ENV: "production",
      API_HOST: "127.0.0.1",
      API_PORT,
      CORS_ORIGINS: "http://localhost:3000",
      DATABASE_URL: `postgres://app:app@localhost:${POSTGRES_PORT}/app`,
      REDIS_URL: `redis://localhost:${REDIS_PORT}`,
      ACORN_ADMIN_TOKEN: undefined,
      ACORN_ADMIN_TOKEN_FILE: tokenFile,
      ACORN_SECRET_KEY: randomBytes(32).toString("hex"),
      ACORN_BASE_DOMAIN: BASE_DOMAIN,
      ACORN_STATE_DIR: stateDir,
      ACORN_EDGE_CONTAINER: EDGE_CONTAINER,
      // The sample app is served from a local repository (file://), test only.
      ACORN_GIT_ALLOW_FILE_URLS: "true",
    },
    stdout: log,
    stderr: log,
  });
  instanceId = await eventually("the API", async () => {
    const ready = await fetch(`${apiUrl}/ready`).catch(() => undefined);
    if (ready?.status !== 200) return undefined;
    const started = (await readFile(join(scratch, "api.log"), "utf8"))
      .split("\n")
      .map(line => (line.startsWith("{") ? (JSON.parse(line) as { event?: string; instanceId?: string }) : {}))
      .find(entry => entry.event === "server.started");
    return started?.instanceId;
  });

  // The sample app as a Git repository, as lot D's fixture README describes.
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
      {
        cwd: repo,
      }
    );
  await git("init", "--quiet", "--initial-branch=main");
  await git("add", "--all");
  await git("commit", "--quiet", "--message", "sample app");
}

/** Best effort: cleanup goes on when one removal fails. */
const quiet = (cmd: string[]): Promise<string> => exec(cmd).then(result => result.stdout);

async function cleanup(): Promise<void> {
  if (api) {
    api.kill("SIGTERM");
    await Promise.race([api.exited, sleep(30_000)]);
  }
  if (flags.keep) {
    console.info(`\n--keep: leaving the containers of instance ${instanceId ?? "?"}, ${POC_PROJECT} and ${scratch}`);
    return;
  }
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
  await quiet(["docker", "compose", "-p", POC_PROJECT, "-f", POC_COMPOSE, "down", "--volumes", "--remove-orphans"]);
  if (startedEdge) await quiet(["docker", "compose", "-p", EDGE_PROJECT, "-f", EDGE_COMPOSE, "down", "--volumes"]);
  await rm(scratch, { recursive: true, force: true });
}

// --- Criteria (spec 1.2) --------------------------------------------------------------------------

const production: string[] = ["--project", "shop"];
const staging: string[] = ["--project", "shop", "--env", "staging"];
const platformHost = (resource: string, environment: string, project: string) =>
  `${resource}-${environment}-${project}.${BASE_DOMAIN}`;

async function criteria(): Promise<void> {
  let edgeAtStart = { startedAt: "", restarts: 0 };

  await criterion(1, "acorn-caddy runs on the host, the API runs next to it with the Docker socket", async evidence => {
    const [state, health, image] = (
      await docker(
        "inspect",
        EDGE_CONTAINER,
        "--format",
        "{{.State.Status}} {{.State.Health.Status}} {{.Config.Image}}"
      )
    )
      .trim()
      .split(" ");
    check(state === "running" && health === "healthy", `${EDGE_CONTAINER} is ${state}/${health}`);
    edgeAtStart = await edgeState();
    evidence.push(`${EDGE_CONTAINER}: ${state}, ${health}, image ${image}, started ${edgeAtStart.startedAt}`);
    check((await edgeNetworks()).includes("acorn-platform"), `${EDGE_CONTAINER} is not on acorn-platform`);
    evidence.push(`API ready on ${apiUrl}, instance ${instanceId}, Docker socket /var/run/docker.sock`);
    await acorn("login", "--url", apiUrl, "--token-file", tokenFile);
    evidence.push("acorn login accepted the administrator token");
  });

  let web: Deployment | undefined;
  await criterion(
    2,
    "CLI: project shop, resource web from traefik/whoami on port 80, deploy --wait",
    async evidence => {
      await acorn("project", "create", "shop");
      const environments = await acornJson<{ slug: string }[]>(...production, "env", "list");
      check(
        environments.some(environment => environment.slug === "production"),
        "no production environment"
      );
      evidence.push(`project shop created with environments: ${environments.map(item => item.slug).join(", ")}`);
      await acorn(...production, "resource", "create", "web", "--image", WHOAMI, "--port", "80");
      web = await deployWait(production, "web");
      evidence.push(`acorn deploy web --wait: revision ${web.revision} ${web.status}, image ${web.artifact?.imageRef}`);
    }
  );

  await criterion(
    3,
    "Platform hostname and a custom domain answer over HTTPS without restarting Caddy",
    async evidence => {
      await docker("cp", `${EDGE_CONTAINER}:/data/caddy/pki/authorities/local/root.crt`, caFile);
      const platform = platformHost("web", "production", "shop");
      const first = await httpsOk(platform);
      check(first.body.includes("Hostname:"), "the platform hostname does not reach whoami");
      evidence.push(`https://${platform} -> HTTP ${first.status} (verified against Caddy's internal CA)`);
      await acorn(...production, "domain", "add", "web", "www.shop.localhost");
      const second = await deployWait(production, "web");
      const custom = await httpsOk("www.shop.localhost");
      check(custom.body.includes("Hostname:"), "the custom domain does not reach whoami");
      evidence.push(`domain www.shop.localhost attached, revision ${second.revision}: HTTP ${custom.status}`);
      const after = await edgeState();
      check(
        after.startedAt === edgeAtStart.startedAt && after.restarts === edgeAtStart.restarts,
        `${EDGE_CONTAINER} restarted (${edgeAtStart.startedAt} -> ${after.startedAt})`
      );
      evidence.push(`${EDGE_CONTAINER} not restarted: started ${after.startedAt}, ${after.restarts} restarts`);
    }
  );

  let apiRevisions: Deployment[] = [];
  await criterion(
    4,
    "Resource api built from a Git repository with a Dockerfile passes its HTTP health check",
    async evidence => {
      await acorn(...production, "resource", "create", "api", "--git", `file://${repo}`, "--port", "3000");
      const deployment = await deployWait(production, "api");
      apiRevisions.push(deployment);
      evidence.push(`revision ${deployment.revision} ${deployment.status}, built ${deployment.artifact?.imageRef}`);
      const config = await acornJson<{ config: { resource: { healthCheck?: { type: string; path?: string } } } }>(
        ...production,
        "config",
        "api"
      );
      const health = config.config.resource.healthCheck;
      check(health?.type === "http" && health.path === "/health", "paas.yaml health check not applied");
      evidence.push(`health check from paas.yaml: ${health.type} ${health.path}, passed before activation`);
      const response = await httpsOk(platformHost("api", "production", "shop"));
      check(response.body.includes(deployment.id), "the app does not report its deployment id");
      evidence.push(`https://${platformHost("api", "production", "shop")} -> ${response.body.trim()}`);
    }
  );

  await criterion(
    6,
    "Redeploy gives revision 2 and supersedes 1; rollback gives 3 on the artifact of 1",
    async evidence => {
      const [first] = apiRevisions;
      check(first, "criterion 4 did not deploy api");
      const second = await deployWait(production, "api");
      const afterRedeploy = await deploymentsOf(production, "api");
      const firstNow = afterRedeploy.deployments.find(item => item.id === first.id);
      check(second.revision === 2, `redeploy gave revision ${second.revision}`);
      check(firstNow?.status === "superseded", `revision 1 is ${firstNow?.status}`);
      check(second.artifact?.imageRef !== first.artifact?.imageRef, "revision 2 did not build a new image");
      evidence.push(`revision 2 active (${second.artifact?.imageRef}), revision 1 superseded`);
      const third = await acornJson<Deployment>(...production, "rollback", first.id, "--wait", "--timeout", "600");
      check(
        third.status === "active" && third.revision === 3,
        `rollback gave revision ${third.revision} ${third.status}`
      );
      check(third.rollbackOf === first.id, "revision 3 does not point at revision 1");
      check(
        third.artifact?.imageRef === first.artifact?.imageRef &&
          third.artifact?.imageDigest === first.artifact?.imageDigest,
        "revision 3 does not reuse the artifact of revision 1"
      );
      const [container] = await containersOf(afterRedeploy.resource.id);
      check(container, "api has no running container");
      const image = (await docker("inspect", container, "--format", "{{.Config.Image}}")).trim();
      check(image === first.artifact?.imageRef, `api runs ${image}`);
      evidence.push(`rollback: revision 3 active, rollbackOf revision 1, runs ${image} (artifact of revision 1)`);
      apiRevisions = [first, second, third];
    }
  );

  await criterion(
    7,
    "Changing a variable during a deployment leaves it unchanged; the API flags pending changes",
    async evidence => {
      await acorn(...production, "var", "set", "GREETING=before", "--resource", "web");
      const baseline = await deployWait(production, "web");
      const queued = await acornJson<Deployment>(...production, "deploy", "web");
      // whoami has no health check: verifying lasts the runtime's startup delay (10 s), long after
      // the configuration was frozen at the resolve step.
      const during = await eventually(
        "the deployment to start",
        async () => {
          const status = (await deploymentsOf(production, "web")).deployments.find(
            item => item.id === queued.id
          )?.status;
          return status === "starting" || status === "verifying" ? status : undefined;
        },
        120_000
      );
      await acorn(...production, "var", "set", "GREETING=after", "--resource", "web");
      evidence.push(
        `GREETING=before deployed in revision ${baseline.revision}; set to "after" while revision ${queued.revision} was ${during}`
      );
      const done = await eventually("the deployment to end", async () => {
        const item = (await deploymentsOf(production, "web")).deployments.find(entry => entry.id === queued.id);
        return item && ["active", "failed", "cancelled"].includes(item.status) ? item : undefined;
      });
      check(done.status === "active", `revision ${done.revision} is ${done.status}`);
      const resourceId = (await deploymentsOf(production, "web")).resource.id;
      const [container] = await containersOf(resourceId);
      check(container, "web has no running container");
      const containerEnv = lines(
        await docker("inspect", container, "--format", "{{range .Config.Env}}{{println .}}{{end}}")
      );
      check(containerEnv.includes("GREETING=before"), "the running deployment took the new value");
      check(containerEnv.includes(`ACORN_REVISION=${queued.revision}`), "not the expected revision");
      evidence.push(`revision ${queued.revision} runs with GREETING=before`);
      const view = await acornJson<{ pendingChanges: boolean }>(...production, "config", "web");
      check(view.pendingChanges, "the API does not report the pending change");
      evidence.push("acorn config web: pendingChanges = true");
      const next = await deployWait(production, "web");
      const nextContainer = (await containersOf(resourceId))[0] ?? "";
      const nextEnv = lines(
        await docker("inspect", nextContainer, "--format", "{{range .Config.Env}}{{println .}}{{end}}")
      );
      const settled = await acornJson<{ pendingChanges: boolean }>(...production, "config", "web");
      check(
        nextEnv.includes("GREETING=after") && !settled.pendingChanges,
        "the next deployment did not pick the change"
      );
      evidence.push(`revision ${next.revision} picks GREETING=after, pendingChanges = false`);
    }
  );

  await criterion(
    5,
    "Environments are isolated in scope environment and join after moving to scope project",
    async evidence => {
      await acorn(...production, "env", "create", "staging");
      await acorn(...staging, "resource", "create", "api", "--git", `file://${repo}`, "--port", "3000");
      await deployWait(staging, "api");
      const stagingApi = (await deploymentsOf(staging, "api")).resource.id;
      const productionWeb = (await deploymentsOf(production, "web")).resource.id;
      const [probe] = await containersOf(stagingApi);
      const [target] = await containersOf(productionWeb);
      check(probe && target, "missing containers");
      const targetIps = (
        await docker("inspect", target, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}")
      )
        .trim()
        .split(" ");
      const byName = await fetchFrom(probe, "http://web.production");
      const byIp = await Promise.all(targetIps.map(ip => fetchFrom(probe, `http://${ip}`)));
      check(
        byName.startsWith("unreachable") && byIp.every(entry => entry.startsWith("unreachable")),
        "staging reaches production"
      );
      evidence.push(
        `scope environment: staging/api -> web.production ${byName}; -> ${targetIps.join(", ")} ${byIp.join(", ")}`
      );

      await acorn(...production, "project", "update", "--network-scope", "project");
      const pending = await acornJson<{ pendingChanges: boolean }>(...production, "config", "web");
      check(pending.pendingChanges, "the scope change is not reported as pending");
      for (const [scope, resource] of [
        [production, "web"],
        [production, "api"],
        [staging, "api"],
      ] as const)
        // Each redeploy migrates one Compose project; sequential keeps the migration readable.
        // oxlint-disable-next-line no-await-in-loop
        await deployWait([...scope], resource);
      const [probeAfter] = await containersOf(stagingApi);
      check(probeAfter, "staging/api has no container after migration");
      const joined = await fetchFrom(probeAfter, "http://web.production");
      check(joined === "HTTP 200", `staging/api -> web.production: ${joined}`);
      const managed = lines(
        await docker("network", "ls", "--filter", `label=${LABEL}.instance=${instanceId}`, "--format", "{{.Name}}")
      );
      check(managed.length === 1 && managed[0]?.startsWith("acorn-p-"), `managed networks: ${managed.join(", ")}`);
      check((await edgeNetworks()).includes(managed[0] ?? ""), `${EDGE_CONTAINER} is not on ${managed[0]}`);
      evidence.push(`scope project after redeploying the 3 resources: staging/api -> web.production ${joined}`);
      evidence.push(`managed networks: ${managed.join(", ")} (environment networks removed), edge attached`);
    }
  );

  await criterion(
    8,
    "Deleting a resource detaches Caddy, removes the empty network, keeps retain volumes",
    async evidence => {
      const files = ["--project", "files"];
      await acorn("project", "create", "files");
      await acorn(
        ...files,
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
      await deployWait(files, "box");
      const boxId = (await deploymentsOf(files, "box")).resource.id;
      const [container] = await containersOf(boxId);
      check(container, "box has no container");
      const network = Object.keys(
        await dockerJson<Record<string, unknown>>(
          "inspect",
          container,
          "--format",
          "{{json .NetworkSettings.Networks}}"
        )
      )[0];
      check(network !== undefined && network.startsWith("acorn-e-"), `box network ${network ?? "none"}`);
      check((await edgeNetworks()).includes(network), `${EDGE_CONTAINER} is not on ${network}`);
      const volumesOf = async () =>
        lines(await docker("volume", "ls", "--filter", `label=${LABEL}.resource=${boxId}`, "--format", "{{.Name}}"));
      evidence.push(`box deployed on ${network} (edge attached), volumes ${(await volumesOf()).join(", ")}`);

      await acorn(...files, "resource", "delete", "box");
      await eventually("the resource to be deleted", async () => {
        const { resources } = await acornJson<{ resources: unknown[] }>(...files, "status");
        const gone = (await exec(["docker", "network", "inspect", network])).code !== 0;
        return resources.length === 0 && gone ? true : undefined;
      });
      check(!(await edgeNetworks()).includes(network), `${EDGE_CONTAINER} is still on ${network}`);
      check((await containersOf(boxId)).length === 0, "box still has containers");
      const left = await volumesOf();
      check(left.length === 1 && left[0]?.endsWith("-keep"), `volumes left: ${left.join(", ")}`);
      evidence.push(`after acorn resource delete: ${network} removed, edge detached, volumes left: ${left.join(", ")}`);
    }
  );

  await criterion(9, "bun run check and the integration tests pass", async evidence => {
    if (flags["skip-checks"]) {
      evidence.push("--skip-checks");
      return "SKIPPED";
    }
    const testEnv = {
      TEST_DATABASE_URL: `postgres://app:app@localhost:${POSTGRES_PORT}/app_test`,
      TEST_REDIS_URL: `redis://localhost:${REDIS_PORT}/15`,
    };
    for (const script of ["check", "test:integration"]) {
      const started = Date.now();
      // Sequential: both drive Turbo over the whole repository.
      // oxlint-disable-next-line no-await-in-loop
      const result = await exec(["bun", "run", script], { env: testEnv });
      const tail = `${result.stdout}\n${result.stderr}`.trim().split("\n").slice(-3).join(" | ");
      check(result.code === 0, `bun run ${script} failed: ${tail}`);
      evidence.push(`bun run ${script}: exit 0 in ${Math.round((Date.now() - started) / 1000)} s`);
    }
    // CI runs the same scripts (.github/workflows/ci.yaml); this run proves them locally.
    return "OK";
  });
}

// --- Main -----------------------------------------------------------------------------------------

let exitCode = 1;
try {
  await startPlatform();
  await criteria();
  exitCode = results.every(result => result.verdict === "OK" || result.verdict === "SKIPPED") ? 0 : 1;
} catch (error) {
  console.error(`Acceptance setup failed: ${error instanceof Error ? error.message : String(error)}`);
  const logPath = join(scratch, "api.log");
  if (await Bun.file(logPath).exists())
    console.error((await readFile(logPath, "utf8")).split("\n").slice(-20).join("\n"));
} finally {
  const table = [
    "| # | Criterion | Verdict |",
    "| - | --------- | ------- |",
    ...results.toSorted((a, b) => a.id - b.id).map(result => `| ${result.id} | ${result.title} | ${result.verdict} |`),
  ].join("\n");
  console.info(`\nM1 acceptance\n\n${table}`);
  if (flags.report) {
    const details = results
      .toSorted((a, b) => a.id - b.id)
      .map(
        result =>
          `### ${result.id}. ${result.title}: ${result.verdict}\n\n${result.evidence.map(line => `- ${line}`).join("\n")}`
      )
      .join("\n\n");
    await writeFile(flags.report, `# M1 acceptance, ${new Date().toISOString()}\n\n${table}\n\n${details}\n`);
    await chmod(flags.report, 0o644);
  }
  await cleanup();
}
process.exit(exitCode);
