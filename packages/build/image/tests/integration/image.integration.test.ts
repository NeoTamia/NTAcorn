import { describe, expect, test } from "bun:test";
import { AcornError, type BuildRequest } from "@neotamia/ntacorn-contracts";
import { createImageBuilder } from "@/index";

// Same digest-pinned base image as tests/fixtures/sample-app. Pulled images are shared with the
// other suites and never removed: this suite builds nothing.
const PINNED = "oven/bun:1.5.0-slim@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d";
const dockerAvailable = Bun.spawnSync({ cmd: ["docker", "info"], stdout: "ignore", stderr: "ignore" }).exitCode === 0;

function request(image: string): BuildRequest {
  return {
    instanceId: Bun.randomUUIDv7(),
    projectId: Bun.randomUUIDv7(),
    environmentId: Bun.randomUUIDv7(),
    resourceId: Bun.randomUUIDv7(),
    deploymentId: Bun.randomUUIDv7(),
    build: { type: "image", image },
  };
}

describe.skipIf(!dockerAvailable)("createImageBuilder against Docker", () => {
  const builder = createImageBuilder();

  test("pulls a pinned image and returns its digest", async () => {
    const lines: string[] = [];
    const artifact = await builder.build(request(PINNED), {
      signal: new AbortController().signal,
      log: { write: line => lines.push(line) },
    });
    expect(artifact).toEqual({ imageRef: PINNED, imageDigest: PINNED.slice(PINNED.indexOf("@") + 1) });
    expect(lines[0]).toBe(`Pulling ${PINNED}`);
  }, 120_000);

  test.each(["127.0.0.1:1/acorn/missing:latest", "oven/bun:acorn-tag-that-does-not-exist"])(
    "fails with IMAGE_PULL_FAILED on %s",
    async image => {
      const lines: string[] = [];
      const error = await builder
        .build(request(image), { signal: new AbortController().signal, log: { write: line => lines.push(line) } })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AcornError);
      expect((error as AcornError).code).toBe("IMAGE_PULL_FAILED");
      // docker's own words stay in the build log.
      expect((error as AcornError).message).not.toContain("Error response");
      expect(lines.some(line => line.includes("Error response"))).toBe(true);
    },
    60_000
  );
});
