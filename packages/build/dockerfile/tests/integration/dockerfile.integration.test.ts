import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError, LABELS, builtImageTag, type BuildRequest, type FetchedSource } from "@neotamia/ntacorn-contracts";
import { createDockerfileBuilder } from "@/index";

const FIXTURE = join(import.meta.dir, "../../../../../tests/fixtures/sample-app");
const BASE = "oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d";
const dockerAvailable = Bun.spawnSync({ cmd: ["docker", "info"], stdout: "ignore", stderr: "ignore" }).exitCode === 0;
// Each run owns its instance id: cleanup removes only what carries it, so suites can share a daemon.
const instanceId = Bun.randomUUIDv7();
const instanceFilter = `label=${LABELS.instance}=${instanceId}`;

let root: string;

function docker(...args: string[]): { exitCode: number | null; stdout: string } {
  const result = Bun.spawnSync({ cmd: ["docker", ...args], stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString().trim() };
}

function request(build: Extract<BuildRequest["build"], { type: "dockerfile" }>, source: FetchedSource): BuildRequest {
  return {
    instanceId,
    projectId: Bun.randomUUIDv7(),
    environmentId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
    deploymentId: Bun.randomUUIDv7(),
    build,
    source,
  };
}

async function repository(name: string, dockerfile: string): Promise<FetchedSource> {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "Dockerfile"), dockerfile);
  return { path, commitSha: "0".repeat(40) };
}

describe.skipIf(!dockerAvailable)("createDockerfileBuilder against Docker", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "acorn-dockerfile-"));
  });

  afterAll(async () => {
    const containers = docker("ps", "-aq", "--filter", instanceFilter).stdout.split("\n").filter(Boolean);
    if (containers.length > 0) docker("rm", "-f", ...containers);
    const images = docker("image", "ls", "-q", "--filter", instanceFilter).stdout.split("\n").filter(Boolean);
    if (images.length > 0) docker("image", "rm", "-f", ...new Set(images));
    await rm(root, { recursive: true, force: true });
  });

  test("builds the sample-app fixture, labelled, and returns its digest", async () => {
    const builder = createDockerfileBuilder({ stateDir: join(root, "state") });
    const lines: string[] = [];
    const build = request({ type: "dockerfile" }, { path: FIXTURE, commitSha: "0".repeat(40) });
    const artifact = await builder.build(build, {
      signal: new AbortController().signal,
      log: { write: line => lines.push(line) },
    });
    const tag = builtImageTag(build.resourceId, build.deploymentId);
    expect(artifact.imageRef).toBe(tag);
    expect(artifact.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(artifact.builtAt ?? ""))).toBe(false);
    expect(lines[0]).toBe(`Building ${tag}`);

    const labels = JSON.parse(docker("image", "inspect", "--format", "{{json .Config.Labels}}", tag).stdout);
    expect(labels).toMatchObject({
      [LABELS.managed]: "true",
      [LABELS.instance]: instanceId,
      [LABELS.deployment]: build.deploymentId,
    });

    // The image serves /health.
    const run = docker("run", "-d", "--label", `${LABELS.instance}=${instanceId}`, "-p", "127.0.0.1::3000", tag);
    expect(run.exitCode).toBe(0);
    const port = docker("port", run.stdout, "3000/tcp").stdout.split("\n")[0]?.split(":").pop();
    let body = "";
    for (let attempt = 0; attempt < 50 && body === ""; attempt++) {
      // oxlint-disable-next-line no-await-in-loop -- polls until the server listens
      body = await fetch(`http://127.0.0.1:${port}/health`)
        .then(response => response.text())
        .catch(() => Bun.sleep(100).then(() => ""));
    }
    expect(body).toBe("ok\n");
  }, 180_000);

  test("fails with BUILD_FAILED and keeps docker's output in the log", async () => {
    const builder = createDockerfileBuilder({ stateDir: join(root, "state") });
    const source = await repository("failing", `FROM ${BASE}\nRUN echo acorn-build-output && exit 3\n`);
    const lines: string[] = [];
    const error = await builder
      .build(request({ type: "dockerfile" }, source), {
        signal: new AbortController().signal,
        log: { write: line => lines.push(line) },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("BUILD_FAILED");
    expect((error as AcornError).message).not.toContain("acorn-build-output");
    expect(lines.some(line => line.includes("acorn-build-output"))).toBe(true);
  }, 120_000);

  test("cancels a running build by killing docker", async () => {
    const builder = createDockerfileBuilder({ stateDir: join(root, "state") });
    const marker = `acorn-cancel-${Bun.randomUUIDv7()}`;
    const source = await repository("slow", `FROM ${BASE}\nRUN echo ${marker} && sleep 120\n`);
    const build = request({ type: "dockerfile" }, source);
    const controller = new AbortController();
    const started = Date.now();
    const error = await builder
      .build(build, {
        signal: controller.signal,
        log: {
          write: line => {
            // Abort once the slow step runs (BuildKit prints the RUN line, then its output).
            if (line.includes(marker) && !line.includes("RUN")) controller.abort();
          },
        },
      })
      .catch((caught: unknown) => caught);
    expect(controller.signal.aborted).toBe(true);
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("CANCELLED");
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(docker("image", "inspect", builtImageTag(build.resourceId, build.deploymentId)).exitCode).not.toBe(0);
  }, 120_000);
});
