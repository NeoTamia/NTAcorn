import { describe, expect, test } from "bun:test";
import { createComposeEmitter, serializeCompose } from "@/index";
import { CASES } from "./cases";
import { FIXTURES, createFakeEdge } from "./support";

// `docker compose config` validates a file against the Compose Specification on the client side: it
// creates nothing on the daemon, so it runs with the unit tests and skips when the CLI is absent.

const hasCompose = Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).success;

async function composeConfig(yaml: string): Promise<{ exitCode: number; stderr: string }> {
  const process = Bun.spawn(["docker", "compose", "-f", "-", "config", "--quiet"], {
    // The fixtures directory has no .env or compose.yaml that Compose could pick up.
    cwd: FIXTURES.pathname,
    stdin: new Blob([yaml]),
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  return { exitCode, stderr };
}

describe.skipIf(!hasCompose)("docker compose config", () => {
  const emitter = createComposeEmitter();

  for (const [name, spec] of Object.entries(CASES)) {
    test(`accepts ${name}`, async () => {
      const result = await composeConfig(serializeCompose(emitter.emit(spec(), { edge: createFakeEdge() })));
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    });
  }
});
