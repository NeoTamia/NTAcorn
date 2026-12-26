import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { LABELS, LOCAL_SERVER_ID, type Artifact, type Builder } from "@neotamia/ntacorn-contracts";
import { createRegistry, projectConfigEngine } from "@neotamia/ntacorn-core";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { createRedactor } from "@neotamia/ntacorn-secrets/redact";
import { createSecretFileStore } from "@neotamia/ntacorn-secrets/tmpfs";
import { createFakeBuilder, createFakeEdge } from "@neotamia/ntacorn-test-utils";
import { dockerAvailable } from "@neotamia/ntacorn-test-utils/minio";
import {
  createFakeDoppler,
  createFakeInfisical,
  type FakeDoppler,
  type FakeInfisical,
} from "@neotamia/ntacorn-test-utils/services";
import { startVault, type VaultServer } from "@neotamia/ntacorn-test-utils/vault";
import { sql } from "drizzle-orm";
import { createLocalAgent } from "@/agent/local";
import { createSecretProviderRegistry } from "@/secrets/registry";
import { GIT_APP, TOKEN, createHarness, seed, until, type Harness } from "./harness";

// Lot AA end to end (spec M5 3.2, criteria 1 and 8 of 3.5): the API on PostgreSQL and Redis, the
// real pipeline with its `secrets` step, and the LocalAgent on the real Docker engine with the
// tmpfs of secret files. A builtin secret and three provider secrets (a real Vault in dev mode, the
// fakes of Infisical and Doppler) reach the container as env and files; a rotation reaches the next
// deployment only; restart and rollback keep the frozen values; no value is ever in the API, the
// stored spec, the events, the audit log or the logs. Ports of lot AA: Vault 18710, Infisical
// 18711, Doppler 18712 (TEST_*_PORT), Docker picks free ones otherwise.

const docker = await dockerAvailable();
const port = (name: string) => (process.env[name] ? Number(process.env[name]) : undefined);

/** Test values only, all long enough to be redacted. */
const V1 = {
  greeting: "builtin-greeting-v1",
  db: "vault-db-password-v1",
  doppler: "doppler-api-key-v1",
  infisical: "infisical-token-v1",
};
const V2 = {
  greeting: "builtin-greeting-v2",
  db: "vault-db-password-v2",
  doppler: "doppler-api-key-v2",
  infisical: "infisical-token-v2",
};
const ALL_VALUES = [...Object.values(V1), ...Object.values(V2)];

const COMMAND = [
  "sh",
  "-c",
  'echo "start greeting=$GREETING key=$API_KEY db=$(cat /run/secrets/db) token=$(cat /etc/infisical/token)"; exec sleep 3600',
];
const CONTAINER_SPEC = {
  type: "container",
  source: { kind: "image", image: "alpine:3.22" },
  command: COMMAND,
} as const;

async function sh(args: string[]): Promise<string> {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed`);
  return stdout.trim();
}

/** A dockerfile builder held until the test releases it. */
const waiting: (() => void)[] = [];
const held: Builder = {
  kind: "dockerfile",
  async build() {
    await new Promise<void>(resolve => waiting.push(resolve));
    return { imageRef: "registry.invalid/shop:built", imageDigest: `sha256:${"a".repeat(64)}` };
  },
};

const logLines: string[] = [];
let h: Harness;
let vault: VaultServer;
let doppler: FakeDoppler;
let infisical: FakeInfisical;
let secretsDir: string;
let runtimeState: string;
/** Every API answer, to check that none carries a value. */
const answers: string[] = [];

async function api(method: string, path: string, body?: unknown) {
  const answer = await h.api(method, path, body);
  answers.push(JSON.stringify(answer.body ?? null));
  return answer;
}

const statusOf = async (id: string) => (await api("GET", `/deployments/${id}`)).body.status as string;
const settled = (id: string, status = "active") =>
  until(async () => {
    const current = await statusOf(id);
    if (current === "failed")
      throw new Error(`Deployment failed: ${JSON.stringify((await h.api("GET", `/deployments/${id}`)).body.error)}`);
    return current === status;
  }, 120_000);

/** The env and files the running container of the resource sees. */
async function seen(resourceId: string) {
  const id = await sh(["docker", "ps", "-q", "--filter", `label=${LABELS.resource}=${resourceId}`]);
  const read = (script: string) => sh(["docker", "exec", id, "sh", "-c", script]);
  return {
    greeting: await read('printf %s "$GREETING"'),
    doppler: await read('printf %s "$API_KEY"'),
    db: await read("cat /run/secrets/db"),
    infisical: await read("cat /etc/infisical/token"),
  };
}

beforeAll(async () => {
  if (!docker) return;
  // The tmpfs of the test: /dev/shm is one, and the local Docker daemon sees the same paths.
  runtimeState = mkdtempSync(join("/tmp", "acorn-lotaa-state-"));
  secretsDir = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : "/tmp", "acorn-lotaa-secrets-"));
  vault = await startVault({ port: port("TEST_VAULT_PORT") });
  await vault.write("shop/production", { DB_PASSWORD: V1.db });
  doppler = createFakeDoppler({ port: port("TEST_DOPPLER_PORT") ?? 0 });
  doppler.set("API_KEY", V1.doppler);
  infisical = createFakeInfisical({ port: port("TEST_INFISICAL_PORT") ?? 0 });
  infisical.set({ workspaceId: "ws-shop", environment: "prod" }, "TOKEN", V1.infisical);

  const builders = createRegistry<Builder>("builders");
  builders.register("image", createFakeBuilder("image", { imageRef: "alpine:3.22" } satisfies Artifact));
  h = await createHarness({
    config: projectConfigEngine,
    log: (_level, event, fields) => logLines.push(JSON.stringify({ event, ...fields })),
    secrets: repositories => ({
      providers: createSecretProviderRegistry({ repositories }),
      snapshots: repositories.deploymentSecrets,
    }),
    localAgent: instanceId =>
      createLocalAgent(
        createDockerRuntime({
          instanceId,
          edge: createFakeEdge("acorn-caddy-lotaa-it"),
          emitter: createComposeEmitter(),
          stateDir: runtimeState,
          serverId: LOCAL_SERVER_ID,
          startupDelayMs: 1500,
          secretFiles: createSecretFileStore({ root: secretsDir }),
          redactor: createRedactor,
        }),
        { builders }
      ),
  });
  await h.worker.start();
}, 120_000);

afterAll(async () => {
  if (!docker) return;
  await h?.close();
  const label = `label=${LABELS.instance}=${h?.instance.instanceId}`;
  const containers = await sh(["docker", "ps", "-aq", "--filter", label]).catch(() => "");
  if (containers) await sh(["docker", "rm", "-f", ...containers.split("\n")]).catch(() => "");
  const networks = await sh(["docker", "network", "ls", "-q", "--filter", label]).catch(() => "");
  if (networks) await sh(["docker", "network", "rm", ...networks.split("\n")]).catch(() => "");
  await vault?.stop();
  await doppler?.stop();
  await infisical?.stop();
  rmSync(secretsDir, { recursive: true, force: true });
  rmSync(runtimeState, { recursive: true, force: true });
});

describe.skipIf(!docker)("secrets end to end on Docker (M5-A, M5-B, M5-D)", () => {
  let resourceId: string;
  let environmentId: string;
  const deployments: string[] = [];

  test("providers are configured, bound and tested; their settings never come back", async () => {
    const seeded = await seed(h, CONTAINER_SPEC);
    resourceId = seeded.resource.id;
    environmentId = seeded.environment.id;
    const providers = {
      vault: await api("POST", "/secret-providers", {
        name: "vault",
        kind: "vault",
        settings: { kind: "vault", address: vault.address, auth: { method: "token", token: vault.rootToken } },
      }),
      doppler: await api("POST", "/secret-providers", {
        name: "doppler",
        kind: "doppler",
        settings: { kind: "doppler", apiUrl: doppler.url, token: "dp.st.fake" },
      }),
      infisical: await api("POST", "/secret-providers", {
        name: "infisical",
        kind: "infisical",
        settings: {
          kind: "infisical",
          siteUrl: infisical.url,
          clientId: "fake-client-id",
          clientSecret: "fake-client-secret",
        },
      }),
    };
    for (const created of Object.values(providers)) expect(created.status).toBe(201);
    expect(providers.vault.body).toMatchObject({ kind: "vault", endpoint: vault.address });
    expect(JSON.stringify(Object.values(providers).map(created => created.body))).not.toMatch(
      /root-|dp\.st\.fake|fake-client-secret/
    );
    const scopes = {
      vault: { kind: "vault", path: "shop/production" },
      doppler: { kind: "doppler", project: "acorn", config: "prd" },
      infisical: { kind: "infisical", projectId: "ws-shop", environment: "prod" },
    };
    for (const [name, created] of Object.entries(providers)) {
      const bound = await api("POST", `/secret-providers/${created.body.id}/bindings`, {
        projectId: seeded.project.id,
        scope: scopes[name as keyof typeof scopes],
      });
      expect(bound.status).toBe(201);
      expect((await api("POST", `/secret-providers/${created.body.id}/test`)).body).toEqual({ ok: true, issues: [] });
    }
    const listed = await api("GET", "/secret-providers");
    expect(listed.body.items.map((provider: { name: string }) => provider.name)).toEqual([
      "doppler",
      "infisical",
      "vault",
    ]);

    await api("PUT", `/environments/${environmentId}/variables`, {
      variables: [{ key: "GREETING", value: V1.greeting, isSecret: true }],
    });
    const variables = await api("PUT", `/resources/${resourceId}/variables`, {
      variables: [
        {
          key: "DB_PASSWORD",
          secretRef: { provider: providers.vault.body.id, key: "DB_PASSWORD" },
          mountPath: "/run/secrets/db",
        },
        { key: "API_KEY", secretRef: { provider: providers.doppler.body.id, key: "API_KEY" } },
        {
          key: "TOKEN",
          secretRef: { provider: providers.infisical.body.id, key: "TOKEN" },
          mountPath: "/etc/infisical/token",
        },
      ],
    });
    expect(variables.status).toBe(200);
  }, 60_000);

  test("a deployment gets env secrets and files on its tmpfs, frozen with their versions", async () => {
    const first = await api("POST", `/resources/${resourceId}/deployments`, { trigger: "cli" });
    deployments.push(first.body.id);
    await settled(first.body.id);
    expect(await seen(resourceId)).toEqual(V1);

    const file = join(secretsDir, first.body.id, "DB_PASSWORD");
    expect(statSync(file).mode & 0o777).toBe(0o400);
    const versions = (await api("GET", `/deployments/${first.body.id}/secrets`)).body.items;
    expect(
      versions.map((entry: { key: string; version: string }) => [entry.key, entry.version.replace(/^hmac:.*/, "hmac")])
    ).toEqual([
      ["API_KEY", "hmac"],
      ["DB_PASSWORD", "1"],
      ["GREETING", "hmac"],
      ["TOKEN", "1"],
    ]);
  }, 150_000);

  test("after a rotation in every provider, a restart keeps the frozen values", async () => {
    await vault.write("shop/production", { DB_PASSWORD: V2.db });
    doppler.set("API_KEY", V2.doppler);
    infisical.set({ workspaceId: "ws-shop", environment: "prod" }, "TOKEN", V2.infisical);
    await api("PUT", `/environments/${environmentId}/variables`, {
      variables: [{ key: "GREETING", value: V2.greeting, isSecret: true }],
    });
    expect((await api("POST", `/resources/${resourceId}/restart`)).status).toBe(202);
    await Bun.sleep(1000);
    expect(await seen(resourceId)).toEqual(V1);
  }, 60_000);

  test("the next deployment takes the new values and removes the replaced tmpfs", async () => {
    const second = await api("POST", `/resources/${resourceId}/deployments`, { trigger: "cli" });
    deployments.push(second.body.id);
    await settled(second.body.id);
    expect(await seen(resourceId)).toEqual(V2);
    expect(existsSync(join(secretsDir, deployments[0] as string))).toBe(false);
    expect(existsSync(join(secretsDir, second.body.id, "TOKEN"))).toBe(true);
    const versions = (await api("GET", `/deployments/${second.body.id}/secrets`)).body.items;
    expect(versions.find((entry: { key: string }) => entry.key === "DB_PASSWORD").version).toBe("2");
  }, 150_000);

  test("a rollback to the first revision runs its frozen values, not the providers' current ones", async () => {
    const rollback = await api("POST", `/deployments/${deployments[0]}/rollback`);
    expect(rollback.status).toBe(202);
    deployments.push(rollback.body.id);
    await settled(rollback.body.id);
    expect(await seen(resourceId)).toEqual(V1);
    expect(existsSync(join(secretsDir, deployments[1] as string))).toBe(false);
  }, 150_000);

  test("the runtime logs are redacted", async () => {
    const response = await h.app.handle(
      new Request(`http://localhost/api/v1/deployments/${deployments.at(-1)}/logs?stream=runtime`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    );
    const text = await response.text();
    expect(text).toContain("start greeting=[redacted] key=[redacted] db=[redacted] token=[redacted]");
    for (const value of ALL_VALUES) expect(text).not.toContain(value);
  }, 60_000);

  test("no value is in the API answers, the stored specs, the events, the audit log or the logs", async () => {
    await h.controlPlane.audit.idle();
    for (const value of ALL_VALUES) for (const answer of answers) expect(answer).not.toContain(value);
    const tables = await h.database.db.execute(sql`
      select coalesce((select json_agg(d.*)::text from deployments d), '') as deployments,
             coalesce((select json_agg(e.*)::text from deployment_events e), '') as events,
             coalesce((select json_agg(a.*)::text from audit_events a), '') as audit,
             coalesce((select json_agg(s.*)::text from deployment_secret_snapshots s), '') as snapshots,
             coalesce((select json_agg(p.*)::text from secret_providers p), '') as providers,
             coalesce((select json_agg(v.*)::text from variables v), '') as variables`);
    const dump = JSON.stringify(tables);
    expect(dump).toContain("secret_provider.created");
    for (const value of [...ALL_VALUES, vault.rootToken, "dp.st.fake", "fake-client-secret"])
      expect(dump).not.toContain(value);
    for (const value of ALL_VALUES) for (const line of logLines) expect(line).not.toContain(value);
  });
});

describe("NTA-44 for secret variables (M4 criterion 7)", () => {
  let fake: Harness;
  beforeAll(async () => {
    fake = await createHarness({
      config: projectConfigEngine,
      builder: held,
      secrets: repositories => ({
        providers: createSecretProviderRegistry({ repositories }),
        snapshots: repositories.deploymentSecrets,
      }),
    });
    await fake.worker.start();
  });
  afterAll(async () => {
    await fake?.close();
  });

  test("a secret variable changed during a deployment waits for the next one; the agent gets it in memory", async () => {
    const { environment, resource } = await seed(fake, GIT_APP);
    await fake.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [{ key: "GREETING", value: "pending-greeting-v1", isSecret: true }],
    });
    const first = await fake.api("POST", `/resources/${resource.id}/deployments`, { trigger: "cli" });
    await until(() => waiting.length === 1);
    await fake.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [{ key: "GREETING", value: "pending-greeting-v2", isSecret: true }],
    });
    waiting.shift()?.();
    await until(async () => (await fake.api("GET", `/deployments/${first.body.id}`)).body.status === "active");
    expect(fake.agent.secrets.get(first.body.id)).toEqual({ GREETING: "pending-greeting-v1" });
    const stored = (await fake.api("GET", `/deployments/${first.body.id}`)).body;
    expect(JSON.stringify(stored)).not.toContain("pending-greeting");

    const second = await fake.api("POST", `/resources/${resource.id}/deployments`, { trigger: "cli" });
    await until(() => waiting.length === 1);
    waiting.shift()?.();
    await until(async () => (await fake.api("GET", `/deployments/${second.body.id}`)).body.status === "active");
    expect(fake.agent.secrets.get(second.body.id)).toEqual({ GREETING: "pending-greeting-v2" });
  });
});
