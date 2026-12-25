import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcornError, LABELS, type BuildRequest } from "@neotamia/ntacorn-contracts";
import { buildArgs, classifyBuildFailure, createDockerfileBuilder, imageLabels, resolveInside } from "@/index";

let root: string;
let repo: string;

const request = (build: BuildRequest["build"], source?: BuildRequest["source"]): BuildRequest => ({
  instanceId: "0194f7a0-0000-7000-8000-000000000001",
  projectId: "0194f7a0-0000-7000-8000-000000000002",
  environmentId: "0194f7a0-0000-7000-8000-000000000003",
  resourceId: "0194f7a0-0000-7000-8000-000000000004",
  deploymentId: "0194f7a0-0000-7000-8000-000000000005",
  build,
  source,
});
const ctx = { signal: new AbortController().signal, log: { write: () => undefined } };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "acorn-dockerfile-unit-"));
  repo = join(root, "repo");
  await mkdir(join(repo, "docker"), { recursive: true });
  await writeFile(join(repo, "Dockerfile"), "FROM scratch\n");
  await writeFile(join(repo, "docker/app.Dockerfile"), "FROM scratch\n");
  await writeFile(join(root, "outside.Dockerfile"), "FROM scratch\n");
  await symlink(join(root, "outside.Dockerfile"), join(repo, "linked.Dockerfile"));
  await symlink(root, join(repo, "up"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("resolveInside", () => {
  test("resolves files and directories inside the repository", async () => {
    expect(await resolveInside(repo, "Dockerfile", "file", "Dockerfile")).toEndWith("/repo/Dockerfile");
    expect(await resolveInside(repo, "./docker/../docker/app.Dockerfile", "file", "Dockerfile")).toEndWith(
      "/repo/docker/app.Dockerfile"
    );
    expect(await resolveInside(repo, ".", "directory", "build context")).toEndWith("/repo");
  });

  test.each([
    ["../outside.Dockerfile", "file", /stay inside/],
    ["/etc/passwd", "file", /stay inside/],
    ["linked.Dockerfile", "file", /stay inside/],
    ["up", "directory", /stay inside/],
    ["up/outside.Dockerfile", "file", /stay inside/],
    ["missing", "file", /does not exist/],
    ["docker", "file", /is not a file/],
    ["Dockerfile", "directory", /is not a directory/],
  ] as const)("refuses %s as a %s", async (path, kind, message) => {
    const error = await resolveInside(repo, path, kind, "Dockerfile").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("BUILD_FAILED");
    expect((error as AcornError).message).toMatch(message);
    expect((error as AcornError).message).not.toContain(root);
  });
});

describe("buildArgs", () => {
  test("builds with BuildKit, sorted labels and args, the context after --", () => {
    expect(
      buildArgs({
        docker: "docker",
        dockerfile: "/w/Dockerfile",
        context: "/w",
        tag: "acorn.local/r:d",
        iidFile: "/state/tmp/build-d.iid",
        labels: { b: "2", a: "1" },
        target: "runtime",
        args: { Z_ARG: "z", A_ARG: "a b" },
      })
    ).toEqual([
      "docker",
      "buildx",
      "build",
      "--load",
      "--progress",
      "plain",
      "--file",
      "/w/Dockerfile",
      "--tag",
      "acorn.local/r:d",
      "--iidfile",
      "/state/tmp/build-d.iid",
      "--label",
      "a=1",
      "--label",
      "b=2",
      "--target",
      "runtime",
      "--build-arg",
      "A_ARG=a b",
      "--build-arg",
      "Z_ARG=z",
      "--",
      "/w",
    ]);
  });

  test("labels the image with its instance and owners", () => {
    expect(imageLabels(request({ type: "dockerfile" }))).toEqual({
      [LABELS.managed]: "true",
      [LABELS.instance]: "0194f7a0-0000-7000-8000-000000000001",
      [LABELS.project]: "0194f7a0-0000-7000-8000-000000000002",
      [LABELS.environment]: "0194f7a0-0000-7000-8000-000000000003",
      [LABELS.resource]: "0194f7a0-0000-7000-8000-000000000004",
      [LABELS.deployment]: "0194f7a0-0000-7000-8000-000000000005",
    });
  });
});

describe("failures", () => {
  test.each([
    ["ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock", "RUNTIME_UNAVAILABLE"],
    ["docker: 'buildx' is not a docker command.", "RUNTIME_UNAVAILABLE"],
    ['ERROR: failed to solve: process "/bin/sh -c exit 3" did not complete successfully: exit code: 3', "BUILD_FAILED"],
  ])("classifies %s", (stderr, code) => {
    const error = classifyBuildFailure([stderr], 1);
    expect(error.code).toBe(code as AcornError["code"]);
    expect(error.message).not.toContain("/bin/sh");
  });

  const builder = createDockerfileBuilder({ stateDir: "/nonexistent/state", dockerBinary: "/nonexistent/docker" });

  test("refuses before calling docker", async () => {
    expect(builder.kind).toBe("dockerfile");
    await expect(builder.build(request({ type: "image", image: "nginx" }), ctx)).rejects.toMatchObject({
      code: "UNSUPPORTED_BUILD_TYPE",
    });
    await expect(builder.build(request({ type: "dockerfile" }), ctx)).rejects.toMatchObject({
      code: "BUILD_FAILED",
      message: "A dockerfile build needs a fetched source",
    });
    const source = { path: repo, commitSha: "a".repeat(40) };
    await expect(builder.build(request({ type: "dockerfile", target: "--push" }, source), ctx)).rejects.toMatchObject({
      code: "BUILD_FAILED",
      message: "The build target is not valid",
    });
    await expect(
      builder.build(request({ type: "dockerfile", dockerfile: "../outside.Dockerfile" }, source), ctx)
    ).rejects.toMatchObject({ code: "BUILD_FAILED" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      builder.build(request({ type: "dockerfile" }, source), { ...ctx, signal: aborted.signal })
    ).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  test("reports a missing docker binary", async () => {
    const stateDir = join(root, "state");
    const missing = createDockerfileBuilder({ stateDir, dockerBinary: "/nonexistent/docker" });
    await expect(
      missing.build(request({ type: "dockerfile" }, { path: repo, commitSha: "a".repeat(40) }), ctx)
    ).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });
});
