import { describe, expect, test } from "bun:test";
import { AcornError, type BuildRequest } from "@neotamia/ntacorn-contracts";
import {
  classifyPullFailure,
  createImageBuilder,
  familiarName,
  inspectArgs,
  parseImageReference,
  pullArgs,
  selectDigest,
} from "@/index";

const DIGEST = `sha256:${"a".repeat(64)}`;

const request = (build: BuildRequest["build"]): BuildRequest => ({
  instanceId: Bun.randomUUIDv7(),
  projectId: Bun.randomUUIDv7(),
  environmentId: Bun.randomUUIDv7(),
  resourceId: Bun.randomUUIDv7(),
  deploymentId: Bun.randomUUIDv7(),
  build,
});

describe("parseImageReference", () => {
  test.each([
    ["nginx", { path: "nginx" }],
    ["nginx:1.27-alpine", { path: "nginx", tag: "1.27-alpine" }],
    ["traefik/whoami", { path: "traefik/whoami" }],
    ["ghcr.io/neotamia/acorn-caddy:2.10", { domain: "ghcr.io", path: "neotamia/acorn-caddy", tag: "2.10" }],
    ["localhost:5000/app", { domain: "localhost:5000", path: "app" }],
    ["localhost/app:1", { domain: "localhost", path: "app", tag: "1" }],
    [`oven/bun:1.5.0-slim@${DIGEST}`, { path: "oven/bun", tag: "1.5.0-slim", digest: DIGEST }],
    [`acorn.local/abc@${DIGEST}`, { domain: "acorn.local", path: "abc", digest: DIGEST }],
  ])("parses %s", (ref, expected) => {
    expect(parseImageReference(ref)).toEqual({ domain: undefined, tag: undefined, digest: undefined, ...expected });
  });

  test.each([
    "",
    "-q",
    "--help",
    "Nginx",
    "nginx:",
    "nginx:-latest",
    "nginx@sha256:short",
    "nginx latest",
    "nginx;rm",
    "a//b",
    "registry.example.com:x/app",
    `${"a".repeat(256)}`,
  ])("refuses %p", ref => {
    expect(parseImageReference(ref)).toBeNull();
  });
});

describe("digests", () => {
  test("familiar names drop docker.io and library/", () => {
    expect(familiarName({ domain: "docker.io", path: "library/nginx" })).toBe("nginx");
    expect(familiarName({ path: "traefik/whoami" })).toBe("traefik/whoami");
    expect(familiarName({ domain: "ghcr.io", path: "acme/api" })).toBe("ghcr.io/acme/api");
  });

  test("a pinned reference keeps its own digest", () => {
    const reference = parseImageReference(`nginx@${DIGEST}`);
    expect(reference && selectDigest(reference, [])).toBe(DIGEST);
  });

  test("picks the RepoDigests entry of the same repository", () => {
    const other = `sha256:${"b".repeat(64)}`;
    const reference = parseImageReference("docker.io/library/nginx:1.27");
    expect(reference && selectDigest(reference, [`ghcr.io/mirror/nginx@${other}`, `nginx@${DIGEST}`])).toBe(DIGEST);
    expect(reference && selectDigest(reference, [`ghcr.io/mirror/nginx@${other}`])).toBeUndefined();
  });
});

describe("arguments and failures", () => {
  test("puts the reference after --", () => {
    expect(pullArgs("docker", "nginx")).toEqual(["docker", "pull", "--", "nginx"]);
    expect(inspectArgs("docker", "nginx")).toEqual([
      "docker",
      "image",
      "inspect",
      "--format",
      "{{json .RepoDigests}}",
      "--",
      "nginx",
    ]);
  });

  test.each([
    ["Cannot connect to the Docker daemon at unix:///var/run/docker.sock.", "RUNTIME_UNAVAILABLE", /not reachable/],
    [
      'Error response from daemon: failed to resolve reference "127.0.0.1:1/x:latest": dial tcp 127.0.0.1:1: connect: connection refused',
      "IMAGE_PULL_FAILED",
      /could not be reached/,
    ],
    ["Error response from daemon: docker.io/acme/x:1: not found", "IMAGE_PULL_FAILED", /not found/],
    ["Error response from daemon: pull access denied for acme/private", "IMAGE_PULL_FAILED", /access was denied/],
    ["something odd", "IMAGE_PULL_FAILED", /could not be pulled/],
  ])("classifies %s", (stderr, code, message) => {
    const error = classifyPullFailure("acme/x:1", [stderr]);
    expect(error.code).toBe(code as AcornError["code"]);
    expect(error.message).toMatch(message);
    expect(error.message).not.toContain("daemon");
  });

  const ctx = { signal: new AbortController().signal, log: { write: () => undefined } };

  test("refuses other build types and invalid references before calling docker", async () => {
    const builder = createImageBuilder({ dockerBinary: "/nonexistent/docker" });
    expect(builder.kind).toBe("image");
    await expect(builder.build(request({ type: "dockerfile" }), ctx)).rejects.toMatchObject({
      code: "UNSUPPORTED_BUILD_TYPE",
    });
    await expect(builder.build(request({ type: "image", image: "--privileged" }), ctx)).rejects.toMatchObject({
      code: "IMAGE_PULL_FAILED",
      message: "The image reference is not valid",
    });
  });

  test("reports a missing docker binary and a cancellation", async () => {
    const builder = createImageBuilder({ dockerBinary: "/nonexistent/docker" });
    await expect(builder.build(request({ type: "image", image: "nginx" }), ctx)).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
    });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      builder.build(request({ type: "image", image: "nginx" }), { ...ctx, signal: aborted.signal })
    ).rejects.toBeInstanceOf(AcornError);
  });
});
