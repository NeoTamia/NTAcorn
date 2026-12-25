import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LABELS,
  LOCAL_SERVER_ID,
  acornLabels,
  runtimeProjectName,
  type AgentClient,
  type DeploymentSpec,
} from "@neotamia/ntacorn-contracts";
import { projectConfigEngine } from "@neotamia/ntacorn-core";
import { createComposeEmitter, createDockerRuntime } from "@neotamia/ntacorn-runtime-docker";
import { createFakeEdge } from "@neotamia/ntacorn-test-utils";
import { createLocalAgent } from "@/agent/local";
import { reconcileAtStart } from "@/agent/reconcile";
import { createHarness, seed, type Harness } from "./harness";

// Reconcile at start (NTA-82) on a real Docker daemon and PostgreSQL, on the model of the lot B
// tests: the desired state comes from the deployments stored by the API. The daemon is shared with
// other projects: the instance id is random, the edge is a private stand-in container, nothing is
// published, and only objects carrying this instance's label or a name made here are removed.

const docker = Bun.spawnSync(["docker", "info"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
const TIMEOUT = 180_000;
/** The busybox image of the runtime probes, pinned by digest (runtime-docker `PROBE_IMAGE`). */
const BUSYBOX = "busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028";
const SLEEPER = { type: "container", source: { kind: "image", image: BUSYBOX }, command: ["sleep", "3600"] };
const EXPOSED = {
  ...SLEEPER,
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
};

let h: Harness;
let agent: AgentClient;
let stateDir: string;
let edgeName: string;
let instanceId: string;
const foreign: { containers: string[]; networks: string[] } = { containers: [], networks: [] };
const silent = () => undefined;

function dockerCli(...args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
}
const exists = (kind: "container" | "network", name: string) => dockerCli(kind, "inspect", name).ok;
const edgeNetworks = () =>
  dockerCli("inspect", "-f", "{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}", edgeName)
    .out.split(" ")
    .filter(Boolean);
const projectContainers = (project: string) =>
  dockerCli("ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`).out.split("\n").filter(Boolean);

/** The spec the pipeline would snapshot for the resource now, with busybox as artifact. */
async function specOf(resourceId: string, deploymentId: string, revision: number): Promise<DeploymentSpec> {
  const ctx = await h.context.load(resourceId);
  const { config } = projectConfigEngine.resolve(ctx);
  return projectConfigEngine.derive({
    config,
    instanceId: ctx.instance.instanceId,
    deploymentId,
    revision,
    project: { id: ctx.project.id, slug: ctx.project.slug },
    environment: { id: ctx.environment.id, slug: ctx.environment.slug, kind: ctx.environment.kind },
    resource: { id: ctx.resource.id, slug: ctx.resource.slug },
    artifact: { imageRef: BUSYBOX },
  });
}

/**
 * A deployment stored and applied as the pipeline does, up to `verifying`. `activate` makes it the
 * active one; otherwise it fails, leaving its containers behind as an orphan project.
 */
async function deployed(resourceId: string, options: { activate: boolean; instance?: string }) {
  const record = await h.store.enqueue({
    resourceId,
    trigger: "cli",
    triggeredBy: "admin",
    sourceRef: { kind: "image", image: BUSYBOX },
  });
  await h.store.claim(record.id, "reconcile-test", 60_000);
  const spec = { ...(await specOf(resourceId, record.id, record.revision)) };
  if (options.instance) spec.instanceId = options.instance;
  await h.store.writeEffectiveConfig(record.id, projectConfigEngine.resolve(await h.context.load(resourceId)).config);
  await h.store.writeArtifact(record.id, { imageRef: BUSYBOX });
  await h.store.writeSnapshot(record.id, { spec, specHash: projectConfigEngine.hash(spec) });
  await h.store.transition(record.id, "preparing", "starting");
  await agent.deploy({ ...spec, instanceId }, { signal: AbortSignal.timeout(60_000), emit: silent });
  await h.store.transition(record.id, "starting", "verifying");
  if (options.activate) await h.store.activate(record.id);
  else
    await h.store.transition(record.id, "verifying", "failed", { error: { code: "HEALTHCHECK_FAILED", message: "x" } });
  return { deploymentId: record.id, spec };
}

async function resource(environmentId: string, slug: string, spec: object): Promise<string> {
  const created = await h.api("POST", `/environments/${environmentId}/resources`, { slug, name: slug, spec });
  if (created.status !== 201) throw new Error(`Resource creation failed: ${JSON.stringify(created.body)}`);
  return created.body.id;
}

/** The start-up reconcile with the local server alone, served by the Docker LocalAgent. */
const reconcile = async () =>
  (
    await reconcileAtStart({
      pipeline: h.pipeline,
      repositories: h.repositories,
      agents: { agentOf: server => (server.id === LOCAL_SERVER_ID ? agent : null) },
      instanceId,
      log: silent,
    })
  ).get(LOCAL_SERVER_ID) ?? null;

async function cleanup(): Promise<void> {
  const label = `label=${LABELS.instance}=${instanceId}`;
  const containers = dockerCli("ps", "-aq", "--filter", label).out.split("\n").filter(Boolean);
  for (const id of [...containers, ...foreign.containers, edgeName]) dockerCli("rm", "-f", id);
  const networks = dockerCli("network", "ls", "-q", "--filter", label).out.split("\n").filter(Boolean);
  for (const id of [...networks, ...foreign.networks]) dockerCli("network", "rm", id);
}

beforeAll(async () => {
  if (!docker) return;
  h = await createHarness({ config: projectConfigEngine });
  instanceId = h.instance.instanceId;
  edgeName = `acorn-caddy-it-${instanceId.replaceAll("-", "").slice(-12)}`;
  stateDir = await mkdtemp(join(tmpdir(), "acorn-reconcile-"));
  if (!dockerCli("image", "inspect", BUSYBOX).ok) dockerCli("pull", BUSYBOX);
  const labels = Object.entries(acornLabels({ instanceId, kind: "edge" })).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
  dockerCli("run", "-d", "--name", edgeName, ...labels, BUSYBOX, "sleep", "3600");
  const edge = createFakeEdge(edgeName);
  agent = createLocalAgent(
    createDockerRuntime({ instanceId, edge, emitter: createComposeEmitter(), stateDir, startupDelayMs: 500 })
  );
}, TIMEOUT);

afterAll(async () => {
  if (!docker) return;
  await cleanup();
  await rm(stateDir, { recursive: true, force: true });
  await h.close();
}, TIMEOUT);

describe.skipIf(!docker)("reconcile at start (NTA-82)", () => {
  test(
    "reattaches an edge detached by hand, removes orphans and leaves active projects alone",
    async () => {
      const { environment } = await seed(h, SLEEPER);
      const web = await resource(environment.id, "front", EXPOSED);
      const worker = await resource(environment.id, "jobs", SLEEPER);
      const old = await resource(environment.id, "old", SLEEPER);
      const active = await deployed(web, { activate: true });
      await deployed(worker, { activate: true });
      await deployed(old, { activate: false });
      const network = active.spec.networks[0]?.name ?? "";
      const running = projectContainers(runtimeProjectName(web));
      expect(running).toHaveLength(1);
      expect(edgeNetworks()).toContain(network);
      dockerCli("network", "disconnect", network, edgeName);
      expect(edgeNetworks()).not.toContain(network);

      const report = await reconcile();
      expect(report).toMatchObject({ edgeAttached: [network], errors: [] });
      expect(report?.orphanProjectsRemoved).toEqual([runtimeProjectName(old)]);
      expect(edgeNetworks()).toContain(network);
      expect(projectContainers(runtimeProjectName(old))).toEqual([]);
      expect(projectContainers(runtimeProjectName(web))).toEqual(running);
      expect(projectContainers(runtimeProjectName(worker))).toHaveLength(1);
      expect(exists("network", network)).toBe(true);
    },
    TIMEOUT
  );

  test(
    "never touches objects without the instance label or labelled for another instance (I13)",
    async () => {
      const other = Bun.randomUUIDv7();
      const suffix = crypto.randomUUID().replaceAll("-", "");
      const unlabelled = `acorn-e-${suffix}`;
      const elsewhere = `acorn-p-${suffix}`;
      const labels = (id: string, kind: "service" | "network") =>
        Object.entries(acornLabels({ instanceId: id, kind })).flatMap(([key, value]) => ["--label", `${key}=${value}`]);
      dockerCli("network", "create", unlabelled);
      dockerCli("network", "create", ...labels(other, "network"), elsewhere);
      foreign.networks.push(unlabelled, elsewhere);
      const project = `acorn-r-${suffix}`;
      const container = `acorn-it-foreign-${suffix.slice(0, 12)}`;
      dockerCli(
        "run",
        "-d",
        "--name",
        container,
        "--network",
        elsewhere,
        "--label",
        `com.docker.compose.project=${project}`,
        ...labels(other, "service"),
        BUSYBOX,
        "sleep",
        "3600"
      );
      foreign.containers.push(container);

      const report = await reconcile();
      expect(report?.errors).toEqual([]);
      expect(report?.orphanProjectsRemoved).not.toContain(project);
      expect(report?.networksRemoved).not.toContain(unlabelled);
      expect(exists("network", unlabelled)).toBe(true);
      expect(exists("network", elsewhere)).toBe(true);
      expect(exists("container", container)).toBe(true);
    },
    TIMEOUT
  );

  test(
    "a snapshot that cannot be used makes the state partial: no orphan is removed",
    async () => {
      const { environment } = await seed(h, SLEEPER);
      const stray = await resource(environment.id, "stray", SLEEPER);
      const odd = await resource(environment.id, "odd", SLEEPER);
      await deployed(stray, { activate: false });
      // Its snapshot names another instance: the control plane cannot vouch for what should run.
      const unusable = await deployed(odd, { activate: true, instance: Bun.randomUUIDv7() });

      const read = await h.repositories.deployments.desiredRuntimeState(instanceId);
      expect(read.skipped).toEqual([{ deploymentId: unusable.deploymentId, reason: "other_instance" }]);
      expect(read.state.partial).toBe(true);
      const report = await reconcile();
      expect(report).toMatchObject({ orphanProjectsRemoved: [], networksRemoved: [], edgeDetached: [] });
      expect(projectContainers(runtimeProjectName(stray))).toHaveLength(1);
      expect(projectContainers(runtimeProjectName(odd))).toHaveLength(1);
    },
    TIMEOUT
  );
});
