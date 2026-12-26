import { describe, expect, test } from "bun:test";
import { createComposeEmitter, serializeCompose } from "@/index";
import { BCRYPT_HASH, CASE_SECRETS, CASES } from "./cases";
import { FIXTURES, fixtureEdge } from "./support";

// `docker compose config` validates a file against the Compose Specification on the client side: it
// creates nothing on the daemon, so it runs with the unit tests and skips when the CLI is absent.

const hasCompose = Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).success;

async function composeConfig(
  yaml: string,
  args: string[] = ["--quiet"]
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = Bun.spawn(["docker", "compose", "-f", "-", "config", ...args], {
    // The fixtures directory has no .env or compose.yaml that Compose could pick up.
    cwd: FIXTURES.pathname,
    stdin: new Blob([yaml]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    process.exited,
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * `config` prints the interpolated file in canonical form, escaping each remaining `$` again: an
 * unescaped hash would come back cut at its first `$<letter>`.
 */
const unescape = (value: string): string => value.replaceAll("$$", "$");

describe.skipIf(!hasCompose)("docker compose config", () => {
  const emitter = createComposeEmitter();

  for (const [name, spec] of Object.entries(CASES)) {
    test(`accepts ${name}`, async () => {
      const result = await composeConfig(
        serializeCompose(emitter.emit(spec(), { edge: fixtureEdge(), secrets: CASE_SECRETS[name] }))
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
    });
  }

  test("keeps every $ of the spec through interpolation", async () => {
    const yaml = serializeCompose(emitter.emit(CASES["basic-auth"]!(), { edge: fixtureEdge() }));
    const result = await composeConfig(yaml, ["--format", "json"]);
    expect(result.stderr).toBe("");
    const web = JSON.parse(result.stdout).services.web;
    expect(unescape(web.labels["caddy.basic_auth.admin"])).toBe(BCRYPT_HASH);
    expect(unescape(web.environment.PRICE)).toBe("$5 or ${CURRENCY}");
    expect(web.command.map(unescape)).toEqual(["--name", "$HOSTNAME"]);
  });
});
