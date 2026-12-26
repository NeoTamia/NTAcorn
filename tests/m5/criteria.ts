// The criteria of spec M5 3.5 (1 to 7), each a function of the world tests/m5/run.ts set up. They
// drive NTAcorn through its compiled CLI, read it back through its API (the owner's token) and its
// UI, and observe the outside: the services' records, curl through the edge, Docker in the host.
// Criterion 8 (non-regression) is tests/m5/non-regression.ts.
import { createHash, randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { check, eventually, exec, httpsVia, sleep, type EdgeEndpoint, type Run, type Verdict } from "../poc/harness";
import { APPRISE_KEY, BACKUP_BUCKET, INFISICAL_CLIENT_ID, PUSHOVER_USER, urlOf, type Services } from "./services";

export interface World {
  /** https://api.acorn.m5.localhost:<edge port>, through the instance's edge. */
  apiUrl: string;
  webUrl: string;
  /** Platform hostnames: `<resource>-<environment>-<project>.<baseDomain>`. */
  baseDomain: string;
  /** The edge's HTTPS port on the loopback and its internal CA. */
  edge: EdgeEndpoint;
  /** The image of tests/m5/app, loaded in the host. */
  appImage: string;
  scratch: string;
  artifacts: string;
  services: Services;
  /** The owner's signed-in browser page. */
  page: Page;
  /** Every CLI output and API answer of the run, scanned for secret values (criterion 1). */
  transcript: string[];
  acorn(...args: string[]): Promise<string>;
  acornJson<T>(...args: string[]): Promise<T>;
  attempt(...args: string[]): Promise<Run>;
  /** An API v1 call with the owner's token; throws unless 2xx. */
  api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  apiCall(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>
  ): Promise<{ status: number; body: unknown }>;
  inHost(command: string[]): Promise<Run>;
  mustInHost(command: string[]): Promise<string>;
  /** The id of the installed API's container, in the host. */
  apiContainer(): Promise<string>;
  /** Restarts the installed API (docker compose restart api) and waits for it. */
  restartApi(): Promise<void>;
  /** Copies the fake GitHub's repositories into the host. */
  syncGit(): Promise<void>;
  redact(text: string): string;
  /** Masks a value in everything the run writes. */
  secret(value: string): void;
}

export interface Criterion {
  id: number;
  title: string;
  run(world: World, evidence: string[]): Promise<Verdict | void>;
}

interface Deployment {
  id: string;
  revision: number;
  status: string;
  trigger: string;
  error?: { code: string; message: string };
}
interface ResourceStatus {
  resource: { id: string; slug: string; status: string };
  deployments: Deployment[];
}
interface DomainView {
  id: string;
  host: string;
  tls?: string;
  manualCertificateId?: string;
  certificate: { status: string; notAfter?: string };
}
interface SecretVersion {
  key: string;
  ref: { provider: string; key: string };
  version: string;
}

const PROJECT = "m5";
const scope = ["--project", PROJECT];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/** Long enough to be redacted (6 characters at least) and unique to the run. */
const secretValue = (label: string) => `${label}-${randomBytes(12).toString("hex")}`;

const hostOf = (world: World, resource: string) => `${resource}-production-${PROJECT}.${world.baseDomain}`;
const statusOf = (world: World, resource: string) => world.acornJson<ResourceStatus>(...scope, "status", resource);
const resourceId = async (world: World, resource: string) => (await statusOf(world, resource)).resource.id;

/** `acorn deploy --wait`: the deployment as the CLI prints it, whatever its outcome. */
async function deploy(world: World, resource: string, where: string[] = scope): Promise<Deployment> {
  const result = await world.attempt("--json", ...where, "deploy", resource, "--wait", "--timeout", "600");
  try {
    return JSON.parse(result.stdout) as Deployment;
  } catch {
    throw new Error(`acorn deploy ${resource}: ${world.redact(result.stderr.trim() || result.stdout.trim())}`);
  }
}

async function deployActive(world: World, resource: string, where: string[] = scope): Promise<Deployment> {
  const deployment = await deploy(world, resource, where);
  check(
    deployment.status === "active",
    `${resource} revision ${deployment.revision} is ${deployment.status}${deployment.error ? ` (${deployment.error.code})` : ""}`
  );
  return deployment;
}

/** GET on the app through the edge, checked against the edge's internal CA. */
async function appGet<T>(world: World, resource: string, path: string): Promise<T> {
  const answer = await eventually(
    `${path} of ${resource}`,
    async () => {
      const response = await httpsVia(world.edge, hostOf(world, resource), path);
      return response.status === 200 ? response : undefined;
    },
    90_000
  );
  return JSON.parse(answer.body) as T;
}

async function createApp(world: World, resource: string, variables: string[] = []): Promise<void> {
  await world.acorn(...scope, "resource", "create", resource, "--image", world.appImage, "--port", "3000");
  if (variables.length > 0) await world.acorn(...scope, "var", "set", ...variables, "--resource", resource);
}

/** Lines of a deployment's logs as the CLI prints them. */
async function logLines(world: World, ...args: string[]): Promise<string[]> {
  return (await world.acorn(...scope, "logs", ...args)).split("\n").filter(Boolean);
}

/** Notifications the fakes received whose title starts with `prefix`. */
function received(world: World, prefix: string): { apprise: string[]; pushover: string[] } {
  const { apprise, pushover } = world.services;
  return {
    apprise: apprise.notifications
      .filter(item => (item.title ?? "").startsWith(prefix))
      .map(item => `${item.title}: ${item.body}`),
    pushover: pushover.messages
      .filter(item => (item.title ?? "").startsWith(prefix))
      .map(item => `${item.title}: ${item.message}`),
  };
}

async function setUpProject(world: World): Promise<void> {
  const projects = await world.acornJson<{ slug: string }[]>("project", "list");
  if (!projects.some(project => project.slug === PROJECT)) await world.acorn("project", "create", PROJECT);
}

// --- 1. Secrets -----------------------------------------------------------------------------------

/** What the app reports of its secrets: SHA-256 only (tests/m5/app/server.ts). */
interface AppSecrets {
  deployment: string;
  startedAt: string;
  files: Record<string, { sha256: string; mode: string; uid: number } | null>;
  env: Record<string, string | null>;
}

const VAULT_FILE = "/run/secrets/vault-token";
const INFISICAL_FILE = "/run/secrets/db-password";
const INFISICAL_SCOPE = { workspaceId: "ws-m5", environment: "prod" };

function expectSecrets(answer: AppSecrets, vault: string, infisical: string, what: string): string {
  const files = { [VAULT_FILE]: vault, [INFISICAL_FILE]: infisical };
  for (const [path, value] of Object.entries(files)) {
    const file = answer.files[path];
    check(file, `${what}: ${path} is missing in the container`);
    check(file.sha256 === sha256(value), `${what}: ${path} does not hold the expected value`);
    check(file.mode === "400", `${what}: ${path} has mode ${file.mode}, not 400`);
  }
  check(answer.env.VAULT_ENV === sha256(vault), `${what}: VAULT_ENV does not hold the expected value`);
  check(answer.env.INFISICAL_ENV === sha256(infisical), `${what}: INFISICAL_ENV does not hold the expected value`);
  return `files ${VAULT_FILE} and ${INFISICAL_FILE} (mode 400) and variables VAULT_ENV, INFISICAL_ENV match by SHA-256`;
}

async function versionsOf(world: World, deploymentId: string): Promise<Record<string, string>> {
  const { items } = await world.api<{ items: SecretVersion[] }>("GET", `/deployments/${deploymentId}/secrets`);
  return Object.fromEntries(items.map(item => [item.key, item.version]));
}

const secretsCriterion: Criterion = {
  id: 1,
  title:
    "A Vault and an Infisical secret, as a file and a variable: rotation at the next deploy, not at restart nor rollback",
  async run(world, evidence) {
    const { vault, infisical } = world.services;
    const values = {
      vault1: secretValue("vault-one"),
      vault2: secretValue("vault-two"),
      infisical1: secretValue("infisical-one"),
      infisical2: secretValue("infisical-two"),
    };
    for (const value of Object.values(values)) world.secret(value);
    await setUpProject(world);

    // The providers: Vault with AppRole on its KV v2, Infisical with a machine identity.
    const version1 = await vault.write("m5/app", { token: values.vault1 });
    infisical.set(INFISICAL_SCOPE, "DB_PASSWORD", values.infisical1);
    const role = await vault.approle("ntacorn-m5", "m5/");
    const secretIdFile = join(world.scratch, "vault-secret-id");
    const infisicalSecretFile = join(world.scratch, "infisical-client-secret");
    await writeFile(secretIdFile, role.secretId, { mode: 0o600 });
    await writeFile(infisicalSecretFile, world.services.infisicalClientSecret, { mode: 0o600 });
    world.secret(role.secretId);
    await world.acorn(
      "secret-provider",
      "add",
      "vault",
      "--kind",
      "vault",
      "--address",
      urlOf("vault", world.services.ports),
      "--role-id",
      role.roleId,
      "--secret-id-file",
      secretIdFile
    );
    await world.acorn(
      "secret-provider",
      "add",
      "infisical",
      "--kind",
      "infisical",
      "--site-url",
      urlOf("infisical", world.services.ports),
      "--client-id",
      INFISICAL_CLIENT_ID,
      "--client-secret-file",
      infisicalSecretFile
    );
    for (const provider of ["vault", "infisical"]) {
      // oxlint-disable-next-line no-await-in-loop -- two providers, one after the other
      const tested = await world.acorn("secret-provider", "test", provider);
      evidence.push(`acorn secret-provider test ${provider}: ${tested.trim()}`);
    }
    await world.acorn(...scope, "secret-provider", "bind", "vault", "--all-environments", "--path", "m5/app");
    await world.acorn(
      ...scope,
      "secret-provider",
      "bind",
      "infisical",
      "--all-environments",
      "--workspace",
      INFISICAL_SCOPE.workspaceId,
      "--slug",
      INFISICAL_SCOPE.environment
    );
    evidence.push(
      `Vault (dev mode, ${vault.containerName}) secret/m5/app version ${version1} with AppRole, Infisical (fake) DB_PASSWORD version 1, both bound to project ${PROJECT}`
    );

    await createApp(world, "secrets", [
      `M5_SECRET_FILES=${VAULT_FILE},${INFISICAL_FILE}`,
      "M5_SECRET_ENV=VAULT_ENV,INFISICAL_ENV",
    ]);
    const bind = (variable: string, provider: string, mount?: string) =>
      world.acorn(
        ...scope,
        "var",
        "set",
        variable,
        "--provider",
        provider,
        ...(mount ? ["--mount", mount] : []),
        "--resource",
        "secrets"
      );
    await bind("VAULT_FILE=token", "vault", VAULT_FILE);
    await bind("VAULT_ENV=token", "vault");
    await bind("INFISICAL_FILE=DB_PASSWORD", "infisical", INFISICAL_FILE);
    await bind("INFISICAL_ENV=DB_PASSWORD", "infisical");
    evidence.push(
      "resource secrets: VAULT_FILE and INFISICAL_FILE mounted as files, VAULT_ENV and INFISICAL_ENV as variables"
    );

    const first = await deployActive(world, "secrets");
    const atFirst = await appGet<AppSecrets>(world, "secrets", "/secrets");
    evidence.push(
      `revision ${first.revision}: ${expectSecrets(atFirst, values.vault1, values.infisical1, "revision 1")}`
    );
    const firstVersions = await versionsOf(world, first.id);
    evidence.push(`GET /deployments/<rev ${first.revision}>/secrets: ${JSON.stringify(firstVersions)}`);
    check(
      firstVersions.VAULT_FILE === String(version1),
      `the Vault version of revision 1 is ${firstVersions.VAULT_FILE}`
    );
    check(
      firstVersions.INFISICAL_FILE === "1",
      `the Infisical version of revision 1 is ${firstVersions.INFISICAL_FILE}`
    );

    // Rotation in both providers.
    const version2 = await vault.write("m5/app", { token: values.vault2 });
    infisical.set(INFISICAL_SCOPE, "DB_PASSWORD", values.infisical2);
    evidence.push(`rotated: Vault secret/m5/app version ${version2}, Infisical DB_PASSWORD version 2`);

    await world.acorn(...scope, "resource", "restart", "secrets");
    const restarted = await eventually(
      "the restarted container",
      async () => {
        const answer = await appGet<AppSecrets>(world, "secrets", "/secrets");
        return answer.startedAt !== atFirst.startedAt ? answer : undefined;
      },
      120_000,
      2000
    );
    check(restarted.deployment === first.id, `the restart answered deployment ${restarted.deployment}`);
    evidence.push(
      `acorn resource restart (no new revision, started ${atFirst.startedAt} -> ${restarted.startedAt}): ${expectSecrets(restarted, values.vault1, values.infisical1, "after the restart")}, the old values`
    );

    const second = await deployActive(world, "secrets");
    const atSecond = await appGet<AppSecrets>(world, "secrets", "/secrets");
    check(atSecond.deployment === second.id, `the app still answers for ${atSecond.deployment}`);
    evidence.push(
      `revision ${second.revision} (acorn deploy): ${expectSecrets(atSecond, values.vault2, values.infisical2, "revision 2")}, the rotated values`
    );
    const secondVersions = await versionsOf(world, second.id);
    evidence.push(`GET /deployments/<rev ${second.revision}>/secrets: ${JSON.stringify(secondVersions)}`);
    check(
      secondVersions.VAULT_ENV === String(version2),
      `the Vault version of revision 2 is ${secondVersions.VAULT_ENV}`
    );
    check(
      secondVersions.INFISICAL_ENV === "2",
      `the Infisical version of revision 2 is ${secondVersions.INFISICAL_ENV}`
    );

    const rollback = await world.acornJson<Deployment>(...scope, "rollback", first.id, "--wait", "--timeout", "600");
    check(rollback.status === "active", `the rollback is ${rollback.status}`);
    const atRollback = await appGet<AppSecrets>(world, "secrets", "/secrets");
    check(atRollback.deployment === rollback.id, `the app answers for ${atRollback.deployment}`);
    evidence.push(
      `revision ${rollback.revision} (acorn rollback to revision ${first.revision}, trigger ${rollback.trigger}): ${expectSecrets(atRollback, values.vault1, values.infisical1, "the rollback")}, the frozen values`
    );
    const rollbackVersions = await versionsOf(world, rollback.id);
    evidence.push(`GET /deployments/<rev ${rollback.revision}>/secrets: ${JSON.stringify(rollbackVersions)}`);
    check(
      JSON.stringify(rollbackVersions) === JSON.stringify(firstVersions),
      "the rollback's versions differ from revision 1's"
    );

    // No value anywhere NTAcorn shows: logs, API, CLI. The app printed them all (its own stdout).
    const container = (
      await world.mustInHost(["docker", "ps", "-q", "--filter", `label=re.neotamia.acorn.deployment=${rollback.id}`])
    ).trim();
    const raw = container ? await world.inHost(["docker", "logs", container]) : undefined;
    const printed = `${raw?.stdout ?? ""}${raw?.stderr ?? ""}`;
    check(printed.includes(values.vault1), "the app's own output does not show the secret it printed");
    evidence.push(
      "the app printed its secrets in clear on its stdout (docker logs of its container), as written on purpose"
    );
    const runtime = await logLines(world, rollback.id, "--stream", "runtime", "--tail", "200");
    const masked = runtime.filter(line => line.includes("secret variable VAULT_ENV is [redacted]"));
    check(masked.length > 0, `acorn logs shows no masked secret line (${runtime.length} lines)`);
    evidence.push(`acorn logs <rev ${rollback.revision}> --stream runtime: "${masked[0]?.trim()}"`);
    const id = await resourceId(world, "secrets");
    for (const path of [
      `/resources/${id}`,
      `/resources/${id}/variables`,
      `/resources/${id}/deployments`,
      `/deployments/${rollback.id}`,
      `/deployments/${rollback.id}/events`,
      `/deployments/${second.id}/logs?stream=runtime&tail=500`,
      "/audit",
    ])
      // oxlint-disable-next-line no-await-in-loop -- reads recorded in the transcript, in order
      await world.apiCall("GET", path);
    await world.attempt(...scope, "config", "secrets");
    await world.attempt(...scope, "var", "list", "--resource", "secrets");
    const apiLogs = await world.inHost(["docker", "logs", await world.apiContainer()]);
    const files = await world.inHost([
      "docker",
      "exec",
      await world.apiContainer(),
      "sh",
      "-c",
      `cat /var/lib/acorn/logs/${id}/*/*.log`,
    ]);
    const haystacks: [string, string][] = [
      ["CLI outputs and API answers", world.transcript.join("\n")],
      ["the API's own log (docker logs)", `${apiLogs.stdout}${apiLogs.stderr}`],
      ["the node's file logs of the resource", files.stdout],
      ["the fake Loki", world.services.loki.lines().join("\n")],
      ["the fake OTLP collector", world.services.otlp.lines().join("\n")],
    ];
    for (const [where, text] of haystacks) {
      const found = Object.entries(values).filter(([, value]) => text.includes(value));
      check(found.length === 0, `${found.map(([name]) => name).join(", ")} found in ${where}`);
    }
    evidence.push(
      `no secret value in ${haystacks.map(([where, text]) => `${where} (${text.length} characters)`).join(", ")}`
    );
  },
};

// --- 2. File logs of past revisions ---------------------------------------------------------------

const logsCriterion: Criterion = {
  id: 2,
  title: "Logs of revision N-3 after 4 redeployments, the oldest purged after 11 revisions, secret lines masked",
  async run(world, evidence) {
    await setUpProject(world);
    const token = secretValue("journal");
    world.secret(token);
    await createApp(world, "journal", ["M5_SECRET_ENV=JOURNAL_TOKEN", "M5_TICK_MS=1000"]);
    await world.acorn(...scope, "var", "set", `JOURNAL_TOKEN=${token}`, "--secret", "--resource", "journal");
    const deployments: Deployment[] = [];
    const deployOnce = async () => {
      const deployment = await deployActive(world, "journal");
      deployments.push(deployment);
      // A few ticks of runtime output per revision.
      await sleep(3000);
      return deployment;
    };
    for (let index = 0; index < 5; index += 1) {
      // One revision after the other: each replaces the previous one.
      // oxlint-disable-next-line no-await-in-loop
      await deployOnce();
    }
    const latest = deployments.at(-1) as Deployment;
    const target = deployments.find(deployment => deployment.revision === latest.revision - 3) as Deployment;
    evidence.push(`revisions ${deployments.map(item => item.revision).join(", ")} of journal, all active in turn`);
    const past = await logLines(world, "journal", "--revision", "N-3", "--stream", "runtime");
    check(
      past.some(line => line.includes(`deployment ${target.id} listening`)),
      `acorn logs journal --revision N-3 does not show revision ${target.revision}'s start (${past.length} lines)`
    );
    check(
      past.every(line => !line.includes(`of deployment ${latest.id}`)),
      "acorn logs --revision N-3 shows lines of the latest revision"
    );
    const maskedLine = past.find(line => line.includes("secret variable JOURNAL_TOKEN is [redacted]"));
    check(maskedLine, "the secret line of revision N-3 is not masked");
    check(
      past.every(line => !line.includes(token)),
      "a line of revision N-3 holds the secret"
    );
    evidence.push(
      `acorn logs journal --revision N-3 (revision ${target.revision}, the app stopped since): ${past.length} lines, "${past.find(line => line.includes("listening"))?.trim()}", "${maskedLine.trim()}"`
    );

    while (deployments.length < 11) {
      // oxlint-disable-next-line no-await-in-loop
      await deployOnce();
    }
    const id = await resourceId(world, "journal");
    const kept = (
      await world.mustInHost(["docker", "exec", await world.apiContainer(), "ls", `/var/lib/acorn/logs/${id}`])
    )
      .split("\n")
      .filter(Boolean);
    const [oldest, second] = deployments;
    check(oldest && second, "fewer than two deployments");
    check(!kept.includes(oldest.id), `the logs of revision ${oldest.revision} are still on the node`);
    check(kept.length === 10, `${kept.length} revisions kept on the node, not 10`);
    evidence.push(
      `after revision ${deployments.at(-1)?.revision}: the node keeps ${kept.length} deployment directories under /var/lib/acorn/logs/<journal>, revision ${oldest.revision}'s is gone`
    );
    const purged = await world.attempt(
      ...scope,
      "logs",
      "journal",
      "--revision",
      String(oldest.revision),
      "--stream",
      "runtime"
    );
    check(purged.code !== 0, `acorn logs --revision ${oldest.revision} --stream runtime still answers`);
    const answer = await world.apiCall("GET", `/deployments/${oldest.id}/logs?stream=runtime`);
    check(answer.status === 404, `GET /deployments/<rev ${oldest.revision}>/logs answered ${answer.status}`);
    evidence.push(
      `acorn logs journal --revision ${oldest.revision} --stream runtime: exit ${purged.code} (${world.redact(purged.stderr.trim())}); the API answers ${answer.status} ${(answer.body as { code?: string }).code ?? ""}`
    );
    // NTA-103: the local server's build log is the control plane's deployments/<id>/build.log
    // (deviation 177), pruned to the same number of revisions as the node's file logs.
    const build = await world.apiCall("GET", `/deployments/${oldest.id}/logs?stream=build`);
    check(build.status === 404, `the build stream of revision ${oldest.revision} answered ${build.status}, not 404`);
    evidence.push(`the build stream of revision ${oldest.revision} answers ${build.status}`);
    const stillThere = await logLines(world, "journal", "--revision", String(second.revision), "--stream", "runtime");
    check(
      stillThere.some(line => line.includes(`deployment ${second.id} listening`)),
      `revision ${second.revision} is no longer readable`
    );
    evidence.push(`revision ${second.revision} still readable: ${stillThere.length} lines`);
  },
};

// --- 3. Forwarding and edge statistics ------------------------------------------------------------

const forwardingCriterion: Criterion = {
  id: 3,
  title: "The fake Loki receives the runtime logs in batches; the hourly statistics of a domain are shown",
  async run(world, evidence) {
    await setUpProject(world);
    const exists = await world.attempt("--json", ...scope, "status", "journal");
    if (exists.code !== 0) {
      await createApp(world, "journal", ["M5_TICK_MS=1000"]);
      await deployActive(world, "journal");
    }
    const status = await statusOf(world, "journal");
    const id = status.resource.id;
    const { loki, otlp } = world.services;
    const host = hostOf(world, "journal");
    const domains = await world.acornJson<DomainView[]>(...scope, "domain", "list", "journal");
    const domain = domains.find(item => item.host === host);
    check(domain, `journal has no domain ${host}`);

    // A burst of requests through the edge: the app writes one line per request, so the runtime
    // lines of one second leave in one batch (M5-F: 1 s or 500 lines).
    const pushesBefore = loki.pushes.length;
    const sent = 60;
    for (let wave = 0; wave < sent / 20; wave += 1) {
      // Three waves of 20 concurrent requests.
      // oxlint-disable-next-line no-await-in-loop
      const answers = await Promise.all(
        Array.from({ length: 20 }, (_, index) => httpsVia(world.edge, host, `/hello-${wave}-${index}`))
      );
      check(
        answers.every(answer => answer.status === 200),
        `a request of wave ${wave} answered ${answers.find(answer => answer.status !== 200)?.status}`
      );
    }
    evidence.push(`${sent} requests to https://${host}/ through the edge, in 3 waves of 20 concurrent requests`);
    const linesIn = (push: (typeof loki.pushes)[number]) =>
      push
        .filter(stream => stream.stream.resource_id === id)
        .reduce((total, stream) => total + stream.values.length, 0);
    const batched = await eventually(
      "a batch of the burst in the fake Loki",
      async () => {
        const recent = loki.pushes.slice(pushesBefore).filter(push => linesIn(push) >= 10);
        return recent.length > 0 ? recent : undefined;
      },
      60_000,
      1000
    );
    const pushes = loki.pushes.filter(push => linesIn(push) > 0);
    const streams = pushes.flat().filter(stream => stream.stream.resource_id === id);
    const labels = streams[0]?.stream ?? {};
    check(labels.project_id && labels.environment_id && labels.revision, `labels ${JSON.stringify(labels)}`);
    const lines = streams.flatMap(stream => stream.values.map(([, line]) => line));
    check(
      lines.some(line => line.includes("m5-app: tick")),
      "no tick line in the fake Loki"
    );
    check(
      lines.some(line => line.includes("m5-app: GET /hello-")),
      "no request line in the fake Loki"
    );
    evidence.push(
      `fake Loki: ${pushes.length} pushes for journal, the largest of the burst ${Math.max(...batched.map(linesIn))} lines; labels ${Object.keys(labels).toSorted().join(", ")}; e.g. "${lines.find(line => line.includes("GET /hello-"))?.trim()}"`
    );
    const masked = lines.find(line => line.includes("[redacted]"));
    if (masked) evidence.push(`a forwarded secret line is masked: "${masked.trim()}"`);
    const otlpLines = otlp.lines().filter(line => line.includes("m5-app"));
    evidence.push(`fake OTLP collector: ${otlp.exports.length} exports, ${otlpLines.length} lines of the app`);

    // Edge statistics: the API's hourly aggregates of the agent's minutes, polled every minute.
    interface Hour {
      host: string;
      hour: string;
      requests: number;
      status2xx?: number;
    }
    const hours = await eventually(
      "the hourly statistics of the domain",
      async () => {
        const { items } = await world.api<{ items: Hour[] }>("GET", `/domains/${domain.id}/stats`);
        const total = items.reduce((sum, item) => sum + item.requests, 0);
        return total >= sent ? items : undefined;
      },
      240_000,
      10_000
    );
    evidence.push(`GET /domains/<id>/stats: ${hours.map(hour => `${hour.hour}: ${JSON.stringify(hour)}`).join("; ")}`);
    const page = world.page;
    await page.goto(`/domains/${domain.id}?resource=${id}`);
    await page.getByLabel("Totals").waitFor();
    const totals = await page.getByLabel("Totals").innerText();
    check(/Requests/.test(totals), `the stats page shows no request total: ${totals}`);
    const screenshot = join(world.artifacts, "criterion-3-stats.png");
    await page.screenshot({ path: screenshot, fullPage: true });
    evidence.push(
      `the stats page /domains/<id>?resource=<journal> shows "${totals.replaceAll(/\s+/g, " ").trim()}" (criterion-3-stats.png)`
    );
  },
};

// --- 4. Notifications -----------------------------------------------------------------------------

/** The Apprise and Pushover channels of criteria 4 and 7, created once. */
async function ensureChannels(world: World): Promise<void> {
  const existing = await world.acornJson<{ name: string }[]>("notify", "channel", "list");
  if (existing.some(channel => channel.name === "apprise")) return;
  const { ports, pushoverToken } = world.services;
  const tokenFile = join(world.scratch, "pushover-token");
  const userFile = join(world.scratch, "pushover-user");
  await writeFile(tokenFile, pushoverToken, { mode: 0o600 });
  await writeFile(userFile, PUSHOVER_USER, { mode: 0o600 });
  await world.acorn(
    "notify",
    "channel",
    "add",
    "apprise",
    "--kind",
    "apprise",
    "--url",
    urlOf("apprise", ports),
    "--key",
    APPRISE_KEY
  );
  await world.acorn(
    "notify",
    "channel",
    "add",
    "pushover",
    "--kind",
    "pushover",
    "--token-file",
    tokenFile,
    "--user-file",
    userFile,
    "--api-url",
    urlOf("pushover", ports)
  );
}

const notificationsCriterion: Criterion = {
  id: 4,
  title:
    "A failed deployment notifies the fake Apprise and the fake Pushover; 5 identical failures give one per channel",
  async run(world, evidence) {
    await setUpProject(world);
    const { ports } = world.services;
    await ensureChannels(world);
    for (const channel of ["apprise", "pushover"])
      // oxlint-disable-next-line no-await-in-loop -- two rules
      await world.acorn(...scope, "notify", "rule", "add", "--channel", channel, "--event", "deployment.failed");
    evidence.push(
      `channels apprise (${urlOf("apprise", ports)}, key ${APPRISE_KEY}) and pushover (${urlOf("pushover", ports)}); project rules deployment.failed -> each`
    );

    await createApp(world, "broken", ["M5_CRASH=1"]);
    const prefix = `Deployment failed: ${PROJECT}`;
    const before = received(world, prefix);
    const failures: Deployment[] = [];
    const started = Date.now();
    for (let index = 0; index < 5; index += 1) {
      // A burst: one failed deployment after the other.
      // oxlint-disable-next-line no-await-in-loop
      const deployment = await deploy(world, "broken");
      check(deployment.status === "failed", `revision ${deployment.revision} of broken is ${deployment.status}`);
      failures.push(deployment);
    }
    const codes = [...new Set(failures.map(item => item.error?.code ?? "none"))];
    evidence.push(
      `5 deployments of broken (M5_CRASH=1) failed in ${Math.round((Date.now() - started) / 1000)} s, revisions ${failures.map(item => item.revision).join(", ")}, error ${codes.join(", ")}`
    );
    await eventually(
      "one notification per channel",
      async () => {
        const now = received(world, prefix);
        return now.apprise.length > before.apprise.length && now.pushover.length > before.pushover.length
          ? now
          : undefined;
      },
      120_000,
      1000
    );
    // Retries and queue: give a late duplicate the time to show up.
    await sleep(15_000);
    const final = received(world, prefix);
    const apprise = final.apprise.slice(before.apprise.length);
    const pushover = final.pushover.slice(before.pushover.length);
    check(apprise.length === 1, `the fake Apprise received ${apprise.length} failure notifications`);
    check(pushover.length === 1, `the fake Pushover received ${pushover.length} failure notifications`);
    evidence.push(`fake Apprise: exactly 1 message, "${apprise[0]}"`);
    evidence.push(`fake Pushover: exactly 1 message, "${pushover[0]}"`);
    const channels = await world.acornJson<{ name: string; lastSentAt?: string; lastError?: string }[]>(
      "notify",
      "channel",
      "list"
    );
    evidence.push(
      `acorn notify channel list: ${channels.map(item => `${item.name} last sent ${item.lastSentAt ?? "never"}${item.lastError ? `, error ${item.lastError}` : ""}`).join("; ")}`
    );
  },
};

// --- 5. Volume backup to S3 and restore -----------------------------------------------------------

/** The busybox of lot AD's volume source (BACKUP_SIDECAR_IMAGES), already in the host after a backup. */
export const BUSYBOX = "busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";

interface BackupRun {
  id: string;
  policyId: string;
  status: string;
  key?: string;
  sizeBytes?: number;
  encrypted: boolean;
  error?: { code: string; message: string };
}

/** SHA-256 of every file of a Docker volume of the host, by path, then of that list. */
async function volumeDigest(world: World, volume: string): Promise<{ digest: string; files: number }> {
  const listing = await world.mustInHost([
    "docker",
    "run",
    "--rm",
    "--network",
    "none",
    "--volume",
    `${volume}:/v:ro`,
    BUSYBOX,
    "sh",
    "-c",
    "cd /v && find . -type f | sort | xargs -r sha256sum",
  ]);
  return { digest: sha256(listing), files: listing.split("\n").filter(Boolean).length };
}

/** The Docker volumes of a resource in the host, by name. */
async function volumesOf(world: World, resourceIdValue: string): Promise<string[]> {
  return (
    await world.mustInHost([
      "docker",
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=re.neotamia.acorn.resource=${resourceIdValue}`,
    ])
  )
    .split("\n")
    .filter(Boolean);
}

async function runBackup(world: World, policyId: string): Promise<BackupRun> {
  const run = await world.acornJson<BackupRun>(...scope, "backup", "run", "files", "--policy", policyId, "--wait");
  check(run.status === "succeeded", `backup run ${run.id} is ${run.status}${run.error ? ` (${run.error.code})` : ""}`);
  return run;
}

const backupCriterion: Criterion = {
  id: 5,
  title: "A volume goes as a tar to the S3 server, its restore into a new volume is identical, retention applies",
  async run(world, evidence) {
    await setUpProject(world);
    const { s3 } = world.services;
    await world.acorn(
      ...scope,
      "resource",
      "create",
      "files",
      "--image",
      world.appImage,
      "--port",
      "3000",
      "--volume",
      "data:/data:retain"
    );
    await world.acorn(...scope, "var", "set", "M5_VOLUME=/data", "M5_VOLUME_SEED=1", "--resource", "files");
    await deployActive(world, "files");
    const seeded = await appGet<{ digest: string; files: Record<string, string> }>(world, "files", "/volume");
    check(Object.keys(seeded.files).length === 3, `the app seeded ${Object.keys(seeded.files).length} files`);
    const id = await resourceId(world, "files");
    const [volume] = await volumesOf(world, id);
    check(volume, "files has no volume in the host");
    const original = await volumeDigest(world, volume);
    evidence.push(
      `resource files: volume ${volume} with ${original.files} files (${Object.keys(seeded.files).join(", ")})`
    );

    const destination = await world.api<{ id: string }>("POST", "/backup-destinations", {
      name: "m5-s3",
      settings: {
        kind: "s3",
        endpoint: urlOf("s3", world.services.ports),
        region: s3.region,
        bucket: BACKUP_BUCKET,
        prefix: "m5",
        accessKeyId: s3.accessKeyId,
        secretAccessKey: s3.secretAccessKey,
      },
    });
    const policyOf = (encrypt: boolean, count: number) =>
      world.api<{ id: string }>("POST", `/resources/${id}/backup-policies`, {
        source: { kind: "volume", volume: "data" },
        destinationId: destination.id,
        schedule: "@daily",
        retention: { count },
        encrypt,
      });
    const plain = await policyOf(false, 2);
    const encrypted = await policyOf(true, 1);
    evidence.push(
      `destination m5-s3 (${urlOf("s3", world.services.ports)}, bucket ${BACKUP_BUCKET}); policies on volume data: plain with retention count 2, encrypted with count 1`
    );

    const client = new Bun.S3Client({
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: BACKUP_BUCKET,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
    });
    const objectsOf = async (policyId: string) =>
      ((await client.list({ prefix: `m5/${id}/${policyId}/` })).contents ?? []).map(item => item.key);

    const plainRuns: BackupRun[] = [];
    for (let index = 0; index < 3; index += 1) {
      // One run after the other: a policy has one run in flight.
      // oxlint-disable-next-line no-await-in-loop
      plainRuns.push(await runBackup(world, plain.id));
    }
    const latest = plainRuns.at(-1) as BackupRun;
    check(latest.key, "the run has no object key");
    const tarFile = join(world.scratch, "files-backup.tar");
    await Bun.write(tarFile, await client.file(latest.key).arrayBuffer());
    const listing = await exec(["tar", "-tvf", tarFile]);
    check(listing.code === 0, `the S3 object is not a tar: ${listing.stderr.trim()}`);
    const entries = listing.stdout.split("\n").filter(line => /a\.bin|b\.txt|c\.bin/.test(line));
    check(entries.length === 3, `the tar holds ${entries.length} of the 3 files`);
    evidence.push(
      `acorn backup run files --policy <plain> --wait, 3 times: ${plainRuns.map(run => `${run.status} ${run.sizeBytes ?? 0} B`).join(", ")}; s3://${BACKUP_BUCKET}/${latest.key} is a tar of ${entries.length} files (tar -tvf)`
    );
    const kept = await eventually(
      "the retention of the plain policy",
      async () => {
        const keys = await objectsOf(plain.id);
        return keys.length === 2 ? keys : undefined;
      },
      60_000,
      2000
    );
    check(!kept.some(key => key.includes(plainRuns[0]?.id ?? "?")), "the oldest backup is still in the bucket");
    check(
      plainRuns.slice(1).every(run => kept.some(key => key.includes(run.id))),
      "a recent backup is missing from the bucket"
    );
    const listed = await world.acorn(...scope, "backup", "list", "files", "--policy", plain.id);
    evidence.push(
      `retention count 2: the bucket keeps ${kept.length} objects of the plain policy, the first run's object is deleted; acorn backup list shows ${listed.split("\n").filter(line => line.includes("succeeded")).length} succeeded runs`
    );

    const secured = await runBackup(world, encrypted.id);
    const securedKey = secured.key ?? "";
    check(secured.encrypted && securedKey.endsWith(".enc"), `the encrypted run is ${JSON.stringify(secured)}`);
    const head = new Uint8Array(await client.file(securedKey).slice(0, 4).arrayBuffer());
    check(new TextDecoder().decode(head) === "ACBK", "the encrypted object has no ACBK header");
    evidence.push(
      `encrypted run: s3://${BACKUP_BUCKET}/${secured.key}, ${secured.sizeBytes ?? 0} B, header ACBK (AES-256-GCM)`
    );

    await world.acorn(...scope, "backup", "restore", secured.id, "--volume", "restored");
    const restored = await eventually(
      "the restored volume",
      async () => {
        const name = (await volumesOf(world, id)).find(item => item.endsWith("-restored"));
        if (!name) return undefined;
        const digest = await volumeDigest(world, name);
        return digest.files === original.files ? { name, ...digest } : undefined;
      },
      120_000,
      2000
    );
    check(restored.digest === original.digest, "the restored volume differs from the original");
    evidence.push(
      `acorn backup restore <encrypted run> --volume restored: new volume ${restored.name}, ${restored.files} files, sha256sum of every file identical to ${volume} (${original.digest.slice(0, 16)}...)`
    );
  },
};

// --- 6. Preview database seeded from production ---------------------------------------------------

/** The image of a postgres 18 database resource (POSTGRES_IMAGES of the contracts), pulled ahead. */
export const POSTGRES_18 = "postgres:18.7@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc";

const SEEDED = "seeded";
const seededScope = ["--project", SEEDED];
const previewScope = ["--project", SEEDED, "--env", "pr-1"];

interface Environment {
  id: string;
  slug: string;
  kind: string;
}

/** HTML entities of an attribute value. */
const decodeEntities = (text: string): string =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");

/**
 * What the browser does with the page `acorn git app setup` writes: posts the manifest to GitHub,
 * which creates the App and redirects to the API callback. The page names GitHub by the origin the
 * API is configured with (github.m5.test, resolved in the API container only): the run posts to the
 * same proxy on the loopback.
 */
async function submitManifest(world: World, page: string): Promise<number> {
  const html = await Bun.file(page).text();
  const action = /<form[^>]*\saction="([^"]+)"/.exec(html)?.[1];
  const manifest = /<input[^>]*\sname="manifest"[^>]*\svalue="([^"]*)"/.exec(html)?.[1];
  check(action && manifest, "the manifest page has no form with a manifest field");
  const target = new URL(decodeEntities(action));
  const publicOrigin = urlOf("github", world.services.ports);
  check(target.origin === publicOrigin, `the manifest page posts to ${target.origin}, not to ${publicOrigin}`);
  const created = await fetch(`http://127.0.0.1:${world.services.ports.github}${target.pathname}${target.search}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ manifest: decodeEntities(manifest) }),
    redirect: "manual",
  });
  const location = created.headers.get("location");
  check(created.status === 302 && location, `GitHub answered ${created.status} to the manifest`);
  const back = await fetch(location, { redirect: "manual" });
  await back.arrayBuffer();
  return back.status;
}

async function setUpGitHubApp(world: World): Promise<void> {
  const gh = world.services.github;
  if (gh.fake.app) return;
  const setup = await world.acornJson<{ page: string }>("git", "app", "setup", "--name", "NTAcorn M5 acceptance");
  const status = await submitManifest(world, setup.page);
  check(status < 400, `the API callback answered ${status}`);
  const installed = await gh.install();
  check(installed.status < 300, `installation delivery answered ${installed.status}`);
  await eventually("the installation to reach the API", async () => {
    const rows = await world.acornJson<{ fullName: string }[]>("git", "repos");
    return rows.some(row => row.fullName === gh.repository.fullName) ? rows : undefined;
  });
}

/** A commit GitHub announces, the host's copy of the repository updated before the webhook leaves. */
async function pushCommit(
  world: World,
  branch: string,
  files: Record<string, string>,
  message: string
): Promise<string> {
  const { fake, repository } = world.services.github;
  const before = await fake.resolve(repository.fullName, branch).catch(() => "0".repeat(40));
  const sha = await fake.commit(repository.fullName, { branch, files, message });
  await world.syncGit();
  const { response } = await fake.deliver(
    "push",
    fake.payloads.push(repository.fullName, { ref: `refs/heads/${branch}`, before, after: sha })
  );
  check(response.status < 300, `push delivery answered ${response.status}`);
  return sha;
}

async function pullRequest(
  world: World,
  input: { action: "opened" | "closed"; number: number; headRef: string; headSha: string }
): Promise<void> {
  const { fake, repository } = world.services.github;
  const git = await exec(["git", "-C", repository.dir, "update-ref", `refs/pull/${input.number}/head`, input.headSha], {
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  check(git.code === 0, `git update-ref: ${git.stderr.trim()}`);
  await world.syncGit();
  const { response } = await fake.deliver("pull_request", fake.payloads.pullRequest(repository.fullName, input));
  check(response.status < 300, `pull_request ${input.action} answered ${response.status}`);
}

async function containerOf(world: World, resourceIdValue: string): Promise<string> {
  return (
    await world.mustInHost(["docker", "ps", "-q", "--filter", `label=re.neotamia.acorn.resource=${resourceIdValue}`])
  ).trim();
}

const psql = (world: World, container: string, query: string) =>
  world.mustInHost([
    "docker",
    "exec",
    container,
    "psql",
    "-U",
    "postgres",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-Atc",
    query,
  ]);

const seedCriterion: Criterion = {
  id: 6,
  title:
    "A pull request's preview database is seeded from production (prod-snapshot) before the app starts; closing it removes the database",
  async run(world, evidence) {
    const gh = world.services.github;
    await setUpGitHubApp(world);
    evidence.push(`GitHub App created through the manifest flow and installed on ${gh.repository.fullName}`);
    const appDir = join(import.meta.dir, "app");
    const files = Object.fromEntries(
      await Promise.all(
        ["Dockerfile", "paas.yaml", "server.ts"].map(async name => [name, await Bun.file(join(appDir, name)).text()])
      )
    ) as Record<string, string>;
    const main = await pushCommit(world, "main", files, "The M5 acceptance app");

    await world.acorn("project", "create", SEEDED);
    const production = (await world.acornJson<Environment[]>(...seededScope, "env", "list")).find(
      item => item.slug === "production"
    );
    check(production, `${SEEDED} has no production environment`);
    const db = await world.api<{ id: string }>("POST", `/environments/${production.id}/resources`, {
      slug: "db",
      name: "DB",
      spec: { type: "database", engine: "postgres", version: "18" },
    });
    const dbDeployment = await deployActive(world, "db", seededScope);
    const dbContainer = await containerOf(world, db.id);
    const marker = `prod-${randomBytes(6).toString("hex")}`;
    await psql(
      world,
      dbContainer,
      `CREATE TABLE m5_seed (id int PRIMARY KEY, label text NOT NULL); INSERT INTO m5_seed VALUES (1, 'alpha'), (2, 'beta'), (3, '${marker}')`
    );
    evidence.push(
      `production database db (postgres 18, revision ${dbDeployment.revision}): table m5_seed with 3 rows written with psql, one of them ${marker}`
    );

    await world.acorn(...seededScope, "resource", "create", "web", "--git", gh.repository.cloneUrl, "--port", "3000");
    await world.acorn(...seededScope, "resource", "link", "web", gh.repository.fullName);
    const web = (await world.acornJson<ResourceStatus>(...seededScope, "status", "web")).resource;
    const current = await world.api<{ spec: Record<string, unknown>; specVersion: number }>(
      "GET",
      `/resources/${web.id}`
    );
    await world.api(
      "PATCH",
      `/resources/${web.id}`,
      { spec: { ...current.spec, bindings: [{ resourceId: db.id }] } },
      { "if-match": `"${current.specVersion}"` }
    );
    const bound = await world.api<{ spec: { bindings?: { resourceId: string }[] } }>("GET", `/resources/${web.id}`);
    check(
      bound.spec.bindings?.some(item => item.resourceId === db.id),
      "web is not bound to db"
    );
    await world.acorn(...seededScope, "var", "set", "M5_DATABASE_TABLE=m5_seed", "--resource", "web");
    const webDeployment = await deployActive(world, "web", seededScope);
    const productionView = await eventually("web in production", async () => {
      const response = await httpsVia(world.edge, `web-production-${SEEDED}.${world.baseDomain}`, "/database");
      return response.status === 200 ? (JSON.parse(response.body) as { rows?: number; host?: string }) : undefined;
    });
    check(productionView.rows === 3, `web in production counted ${JSON.stringify(productionView)}`);
    check(productionView.host === "db.production", `web in production uses ${productionView.host}`);
    evidence.push(
      `web (${gh.repository.fullName}@main ${main.slice(0, 7)}, revision ${webDeployment.revision}) bound to db: GET /database -> ${JSON.stringify(productionView)}`
    );

    await world.acorn(...seededScope, "preview", "policy", "--enable", "--ignore-ci");
    const seed = await world.api<{ resourceSlug: string; source: { kind: string } }>(
      "PUT",
      `/projects/${(await world.acornJson<{ id: string; slug: string }[]>("project", "list")).find(item => item.slug === SEEDED)?.id}/preview-policy/seed`,
      { resourceSlug: "db", source: { kind: "prod-snapshot" } }
    );
    evidence.push(`preview policy enabled; PUT /projects/<seeded>/preview-policy/seed: ${JSON.stringify(seed)}`);

    const head = await pushCommit(
      world,
      "feature/seed",
      { "SEED.md": "A pull request with a seeded database\n" },
      "Seed"
    );
    await pullRequest(world, { action: "opened", number: 1, headRef: "feature/seed", headSha: head });
    const preview = await eventually(
      "the environment pr-1",
      async () =>
        (await world.acornJson<Environment[]>(...seededScope, "env", "list")).find(item => item.slug === "pr-1"),
      120_000,
      2000
    );
    const previewWeb = await eventually(
      "web active in pr-1",
      async () => {
        const status = await world.acornJson<ResourceStatus>(...previewScope, "status", "web");
        const last = status.deployments[0];
        if (last?.status === "failed") throw new Error(`web in pr-1 failed: ${last.error?.code ?? "unknown"}`);
        return last?.status === "active" ? { status, deployment: last } : undefined;
      },
      600_000,
      5000
    );
    const atStart = await eventually("web in pr-1", async () => {
      const response = await httpsVia(world.edge, `web-pr-1-${SEEDED}.${world.baseDomain}`, "/database");
      return response.status === 200
        ? (JSON.parse(response.body) as { rows?: number; at?: string; host?: string })
        : undefined;
    });
    check(atStart.rows === 3, `web in pr-1 counted ${JSON.stringify(atStart)} when it started`);
    check(atStart.host === "db.pr-1", `web in pr-1 uses the database ${atStart.host}`);
    const previewDb = (await world.acornJson<ResourceStatus>(...previewScope, "status", "db")).resource;
    check(previewDb.id !== db.id, "pr-1 uses the production database");
    const previewDbContainer = await containerOf(world, previewDb.id);
    const labels = (await psql(world, previewDbContainer, "SELECT label FROM m5_seed ORDER BY id")).trim().split("\n");
    check(labels.includes(marker), `the preview database holds ${labels.join(", ")}`);
    evidence.push(
      `PR 1 opened: environment pr-1 (${preview.kind}) with its own db (${previewDb.id.slice(0, 8)}) and web revision ${previewWeb.deployment.revision}; web, given ${atStart.host}, counted ${atStart.rows} rows before listening (${atStart.at}); psql in the preview database: ${labels.join(", ")}`
    );
    const events = await world.api<{ items: { createdAt: string; type: string; data?: { step?: string } }[] }>(
      "GET",
      `/deployments/${previewWeb.deployment.id}/events`
    );
    const steps = events.items.filter(item => item.type === "step").map(item => item.data?.step);
    check(steps.indexOf("seed") >= 0 && steps.indexOf("seed") < steps.indexOf("apply"), `steps ${steps.join(", ")}`);
    evidence.push(`steps of web's pr-1 deployment: ${steps.join(" -> ")} (seed before apply)`);

    await pullRequest(world, { action: "closed", number: 1, headRef: "feature/seed", headSha: head });
    await eventually(
      "pr-1 to go",
      async () =>
        (await world.acornJson<Environment[]>(...seededScope, "env", "list")).some(item => item.slug === "pr-1")
          ? undefined
          : true,
      180_000,
      2000
    );
    const left = await eventually(
      "the preview database's container and volume to go",
      async () => {
        const containers = await world.mustInHost([
          "docker",
          "ps",
          "-aq",
          "--filter",
          `label=re.neotamia.acorn.resource=${previewDb.id}`,
        ]);
        const volumes = await volumesOf(world, previewDb.id);
        return containers.trim() === "" && volumes.length === 0 ? true : undefined;
      },
      180_000,
      2000
    );
    const stillThere = await psql(world, await containerOf(world, db.id), "SELECT count(*) FROM m5_seed");
    evidence.push(
      `PR 1 closed: pr-1 gone, no container nor volume left of its database (${String(left)}); the production database still holds ${stillThere.trim()} rows`
    );
  },
};

// --- 7. Manual certificate ------------------------------------------------------------------------

async function openssl(...args: string[]): Promise<void> {
  const result = await exec(["openssl", ...args]);
  check(result.code === 0, `openssl ${args[0]}: ${result.stderr.trim()}`);
}

/** A test CA and a leaf for `host`, valid `days` days, made with openssl. */
async function makeCertificate(dir: string, host: string, days: number): Promise<Record<string, string>> {
  const files = {
    caKey: join(dir, "m5-ca.key"),
    ca: join(dir, "m5-ca.crt"),
    key: join(dir, "m5-leaf.key"),
    csr: join(dir, "m5-leaf.csr"),
    leaf: join(dir, "m5-leaf.crt"),
    ext: join(dir, "m5-leaf.ext"),
  };

  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  await openssl(
    "req",
    "-x509",
    ...ec,
    "-keyout",
    files.caKey,
    "-out",
    files.ca,
    "-days",
    "365",
    "-subj",
    "/CN=NTAcorn M5 test CA"
  );
  await openssl("req", ...ec, "-keyout", files.key, "-out", files.csr, "-subj", `/CN=${host}`);
  await writeFile(files.ext, `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await openssl(
    "x509",
    "-req",
    "-in",
    files.csr,
    "-CA",
    files.ca,
    "-CAkey",
    files.caKey,
    "-CAcreateserial",
    "-out",
    files.leaf,
    "-days",
    String(days),
    "-extfile",
    files.ext
  );
  return files;
}

/** SHA-256 fingerprint (lowercase hex) of the certificate the edge serves for `host`. */
async function servedFingerprint(world: World, host: string): Promise<string> {
  const result = await exec([
    "sh",
    "-c",
    `openssl s_client -connect 127.0.0.1:${world.edge.port} -servername ${host} </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256`,
  ]);
  return (/=([0-9A-F:]+)/i.exec(result.stdout)?.[1] ?? "").replaceAll(":", "").toLowerCase();
}

const certificateCriterion: Criterion = {
  id: 7,
  title:
    "A manual certificate (test CA) is served by the edge; the J-30 alert is sent for a certificate expiring in 20 days",
  async run(world, evidence) {
    await setUpProject(world);
    const host = "secure.m5.test";
    const files = await makeCertificate(world.scratch, host, 20);
    await createApp(world, "secure");
    await world.acorn(...scope, "domain", "add", "secure", host, "--tls", "manual");
    await world.acorn(
      ...scope,
      "domain",
      "certificate",
      "secure",
      host,
      "--cert",
      files.leaf as string,
      "--key",
      files.key as string,
      "--chain",
      files.ca as string
    );
    const domain = (await world.acornJson<DomainView[]>(...scope, "domain", "list", "secure")).find(
      item => item.host === host
    );
    check(domain?.manualCertificateId, `${host} has no manual certificate`);
    const stored = await world.api<{ fingerprint: string; notAfter: string; issuer: string }>(
      "GET",
      `/domains/${domain.id}/certificate`
    );
    evidence.push(`uploaded with acorn domain certificate: issuer "${stored.issuer}", not after ${stored.notAfter}`);
    const deployment = await deployActive(world, "secure");
    evidence.push(`revision ${deployment.revision} of secure deployed with the domain's tls labels`);
    const testCa: EdgeEndpoint = { port: world.edge.port, caFile: files.ca as string };
    const response = await eventually(
      `https://${host} with the test CA`,
      async () => {
        const answer = await httpsVia(testCa, host, "/").catch(() => undefined);
        return answer?.status === 200 ? answer : undefined;
      },
      120_000,
      2000
    );
    const fingerprint = await servedFingerprint(world, host);
    check(fingerprint === stored.fingerprint, `the edge serves ${fingerprint}, not ${stored.fingerprint}`);
    evidence.push(
      `curl --cacert <test CA> https://${host}:${world.edge.port}/ -> ${response.status} ${response.body.trim()}; served certificate SHA-256 ${fingerprint.slice(0, 16)}... = the uploaded one`
    );

    // The edge's probe (NTA-84) runs after the activation, then every 5 minutes.
    const probed = await eventually(
      `the certificate status of ${host}`,
      async () => {
        const listed = (await world.acornJson<DomainView[]>(...scope, "domain", "list", "secure")).find(
          item => item.host === host
        );
        return listed?.certificate.status === "valid" ? listed : undefined;
      },
      180_000,
      5000
    );
    evidence.push(
      `acorn domain list: ${host} tls ${probed.tls ?? "inherited"}, certificate ${probed.certificate.status}, expires ${probed.certificate.notAfter ?? "?"}`
    );
    const page = world.page;
    await page.goto(`/resources/${await resourceId(world, "secure")}`);
    await page.getByRole("tab", { name: "Domains" }).click();
    const screenshot = join(world.artifacts, "criterion-7-domain.png");
    try {
      await page.getByRole("link", { name: host }).first().waitFor({ timeout: 60_000 });
    } catch (error) {
      await page.screenshot({ path: screenshot, fullPage: true });
      const text = (await page.locator("main").innerText()).replaceAll(/\s+/g, " ").slice(0, 300);
      throw new Error(`the Domains tab does not list ${host}: ${text}`, { cause: error });
    }
    const panel = (await page.locator("main").innerText()).replaceAll(/\s+/g, " ");
    await page.screenshot({ path: screenshot, fullPage: true });
    evidence.push(
      `the resource's Domains tab lists ${host} (criterion-7-domain.png): "${panel.slice(panel.indexOf(host), panel.indexOf(host) + 120).trim()}"`
    );

    await ensureChannels(world);
    for (const channel of ["apprise", "pushover"])
      // oxlint-disable-next-line no-await-in-loop -- two rules
      await world.acorn(...scope, "notify", "rule", "add", "--channel", channel, "--event", "certificate.expiring");
    const prefix = `Certificate expiring: ${host}`;
    const before = received(world, prefix);
    check(before.apprise.length === 0, "an expiry alert was already sent");
    // The daily job runs when the API starts, then every day: the run restarts the API instead of
    // waiting for the next day.
    await world.restartApi();
    evidence.push("API restarted (docker compose restart api): the daily expiry job runs at start");
    const alerts = await eventually(
      "the expiry alert on both channels",
      async () => {
        const now = received(world, prefix);
        return now.apprise.length > 0 && now.pushover.length > 0 ? now : undefined;
      },
      120_000,
      2000
    );
    for (const text of [...alerts.apprise, ...alerts.pushover])
      check(/in (19|20) days/.test(text), `the alert does not say 20 days: ${text}`);
    evidence.push(`fake Apprise: "${alerts.apprise[0]?.replaceAll("\n", " ")}"`);
    evidence.push(`fake Pushover: "${alerts.pushover[0]?.replaceAll("\n", " ")}"`);
  },
};

export const CRITERIA: readonly Criterion[] = [
  secretsCriterion,
  logsCriterion,
  forwardingCriterion,
  notificationsCriterion,
  backupCriterion,
  seedCriterion,
  certificateCriterion,
];
