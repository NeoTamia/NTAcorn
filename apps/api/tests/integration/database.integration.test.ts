import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackupTransferRunner } from "@neotamia/ntacorn-backup/transfer";
import { createImageBuilder } from "@neotamia/ntacorn-build-image";
import { LABELS, POSTGRES_IMAGES, acornLabels, type Builder } from "@neotamia/ntacorn-contracts";
import { createRegistry, projectConfigEngine } from "@neotamia/ntacorn-core";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { createFakeEdge } from "@neotamia/ntacorn-test-utils";
import { createLocalAgent } from "@/agent/local";
import { createHarness, seed, until, type Harness } from "./harness";

// Lot AD on the real Docker engine, through the real pipeline and LocalAgent (M5-J): a postgres
// resource starts from its pinned image with its generated password and passes `pg_isready`, on a
// retained volume, never published; a bound application reaches it with the DATABASE_URL the
// binding injects; its pg_dump goes to a folder and restores. Everything carries this run's
// instance label and is removed by it.

setDefaultTimeout(240_000);
const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const POSTGRES = POSTGRES_IMAGES["18"] as string;

let h: Harness;
let stateDir: string;
let folder: string;
let edgeName: string;

function dockerCli(...args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
}

beforeAll(async () => {
  if (!docker) return;
  stateDir = await mkdtemp(join(tmpdir(), "acorn-database-"));
  folder = await mkdtemp(join(tmpdir(), "acorn-database-backups-"));
  // The instance id is only known once the harness exists: the agent is built lazily.
  let agent: ReturnType<typeof createLocalAgent> | undefined;
  const lazy = new Proxy({} as ReturnType<typeof createLocalAgent>, {
    get: (_target, property) => Reflect.get(agent as object, property),
  });
  h = await createHarness({ config: projectConfigEngine, backups: {}, localAgent: lazy });
  const instanceId = h.instance.instanceId;
  edgeName = `acorn-caddy-db-${instanceId.replaceAll("-", "").slice(-12)}`;
  const labels = Object.entries(acornLabels({ instanceId, kind: "edge" })).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
  dockerCli("run", "-d", "--name", edgeName, ...labels, POSTGRES, "sleep", "3600");
  const builders = createRegistry<Builder>("builders");
  builders.register("image", createImageBuilder());
  agent = createLocalAgent(
    createDockerRuntime({ instanceId, edge: createFakeEdge(edgeName), emitter: createComposeEmitter(), stateDir }),
    { builders, transferBackup: createBackupTransferRunner() }
  );
  h.worker.start();
});

afterAll(async () => {
  if (!docker) return;
  const label = `label=${LABELS.instance}=${h.instance.instanceId}`;
  const containers = dockerCli("ps", "-aq", "--filter", label).out.split("\n").filter(Boolean);
  for (const id of [...containers, edgeName]) dockerCli("rm", "-f", "-v", id);
  for (const id of dockerCli("network", "ls", "-q", "--filter", label).out.split("\n").filter(Boolean))
    dockerCli("network", "rm", id);
  for (const id of dockerCli("volume", "ls", "-q", "--filter", label).out.split("\n").filter(Boolean))
    dockerCli("volume", "rm", "-f", id);
  await h.close();
  await rm(stateDir, { recursive: true, force: true });
  await rm(folder, { recursive: true, force: true });
});

async function deployed(resourceId: string) {
  const queued = await h.api("POST", `/resources/${resourceId}/deployments`, {});
  expect(queued.status).toBe(202);
  let status = "";
  await until(async () => {
    status = (await h.api("GET", `/deployments/${queued.body.id}`)).body.status;
    return status === "active" || status === "failed";
  }, 180_000);
  const detail = (await h.api("GET", `/deployments/${queued.body.id}`)).body;
  expect({ status, error: detail.error }).toEqual({ status: "active", error: undefined });
  return detail;
}

const psqlIn = (container: string, sql: string) =>
  dockerCli("exec", container, "psql", "--username=postgres", "--tuples-only", "--no-align", "--command", sql);

describe.skipIf(!docker)("postgres database resources (M5-J)", () => {
  test("start with their password, pass pg_isready, serve a bound app, and back up and restore", async () => {
    const { environment } = await seed(h, {
      type: "container",
      source: { kind: "image", image: POSTGRES },
      command: ["sleep", "3600"],
    });
    const db = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "maindb",
      name: "Main DB",
      spec: { type: "database", engine: "postgres", version: "18" },
    });
    expect(db.status).toBe(201);
    const detail = await deployed(db.body.id);
    expect(detail.spec.services[0].image.ref).toBe(POSTGRES);
    expect(detail.spec.services[0].healthCheck).toMatchObject({
      type: "command",
      command: ["pg_isready", "--username=postgres", "--quiet"],
    });
    // The password is a secret of the deployment, never a value of its stored spec.
    expect(JSON.stringify(detail.spec)).not.toContain("POSTGRES_PASSWORD=");
    expect(detail.spec.secrets.map((secret: { key: string }) => secret.key)).toContain("POSTGRES_PASSWORD");

    const container = dockerCli(
      "ps",
      "-q",
      "--filter",
      `label=${LABELS.resource}=${db.body.id}`,
      "--filter",
      `label=${LABELS.instance}=${h.instance.instanceId}`
    ).out;
    expect(container).not.toBe("");
    expect(dockerCli("inspect", "--format", "{{.State.Health.Status}}", container).out).toBe("healthy");
    expect(dockerCli("port", container).out).toBe("");
    const volume = detail.spec.volumes[0].name;
    expect(
      dockerCli("volume", "inspect", "--format", `{{index .Labels "${LABELS.volumeRetention}"}}`, volume).out
    ).toBe("retain");
    expect(psqlIn(container, "create table notes (body text); insert into notes values ('kept');").ok).toBe(true);

    // An application bound to the database connects with the DATABASE_URL of the binding.
    const app = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "reader",
      name: "Reader",
      spec: {
        type: "container",
        source: { kind: "image", image: POSTGRES },
        command: [
          "sh",
          "-c",
          'psql "$DATABASE_URL" --tuples-only --command "select body from notes" > /tmp/out && sleep 3600',
        ],
        healthCheck: { type: "command", command: ["sh", "-c", "grep -q kept /tmp/out"], interval: "1s", retries: 30 },
        bindings: [{ resourceId: db.body.id }],
      },
    });
    expect(app.status).toBe(201);
    await deployed(app.body.id);

    // pg_dump of the running database to a folder of the node, then a restore over a dropped table.
    const destination = await h.api("POST", "/backup-destinations", {
      name: "node-folder",
      settings: { kind: "local", path: folder },
    });
    const policy = await h.api("POST", `/resources/${db.body.id}/backup-policies`, {
      source: { kind: "postgres" },
      destinationId: destination.body.id,
      schedule: "@daily",
      retention: { count: 3 },
    });
    expect(policy.status).toBe(201);
    const started = await h.api("POST", `/backup-policies/${policy.body.id}/run`);
    await h.backups?.idle();
    const run = (await h.api("GET", `/backup-runs/${started.body.id}`)).body;
    expect(run).toMatchObject({ status: "succeeded", trigger: "manual" });
    expect(await readdir(join(folder, db.body.id, policy.body.id))).toEqual([`${run.id}.dump`]);

    expect(psqlIn(container, "drop table notes;").ok).toBe(true);
    expect((await h.api("POST", `/backup-runs/${run.id}/restore`, {})).status).toBe(202);
    await h.backups?.idle();
    expect(psqlIn(container, "select body from notes;").out).toBe("kept");
  });
});
