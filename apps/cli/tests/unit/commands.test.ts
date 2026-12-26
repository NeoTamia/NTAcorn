import { describe, expect, test } from "bun:test";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "@/cli";
import { describeSource } from "@/commands/deployments";
import { configPath, writeConfig } from "@/config";
import { TOKEN, createFakeApi, makeIo, withHome, type FakeApi } from "./support/fake-api";

const git = (ref?: string, commitSha?: string) => ({
  kind: "git" as const,
  url: "https://github.com/acme/app.git",
  ...(ref ? { ref } : {}),
  ...(commitSha ? { commitSha } : {}),
});

const URL = "http://acorn.test";

/** A logged-in CLI against a fresh fake API, in a temporary HOME. */
function session(
  body: (context: { api: FakeApi; home: string; acorn: (...argv: string[]) => Promise<Result> }) => Promise<void>
) {
  return withHome(async home => {
    const api = createFakeApi();
    await writeConfig(home, { url: URL, token: TOKEN });
    const acorn = async (...argv: string[]) => {
      const io = makeIo({ home, fetcher: api.fetcher });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    await body({ api, home, acorn });
  });
}
type Result = { code: number; out: string; err: string };

describe("acorn login", () => {
  test("checks the token, then saves it in ~/.acorn/config with mode 0600", () =>
    withHome(async home => {
      const api = createFakeApi();
      const tokenFile = join(home, "token");
      await writeFile(tokenFile, `${TOKEN}\n`);
      const io = makeIo({ home, fetcher: api.fetcher });
      expect(await run(["login", "--url", `${URL}/`, "--token-file", tokenFile], io)).toBe(0);
      expect(io.output()).toContain(`Logged in to ${URL}`);
      expect(io.output()).not.toContain(TOKEN);
      expect((await stat(configPath(home))).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(configPath(home), "utf8"))).toEqual({ url: URL, token: TOKEN });
      expect(api.requests[0]?.path).toBe("/api/v1/instance/settings");
    }));

  test("reads the token from standard input", () =>
    withHome(async home => {
      const io = makeIo({ home, fetcher: createFakeApi().fetcher, stdinIsTty: false, readStdin: async () => TOKEN });
      expect(await run(["login", "--url", URL], io)).toBe(0);
    }));

  test("writes nothing when the API refuses the token", () =>
    withHome(async home => {
      const io = makeIo({ home, fetcher: createFakeApi().fetcher, stdinIsTty: false, readStdin: async () => "wrong" });
      expect(await run(["login", "--url", URL], io)).toBe(1);
      expect(io.errors()).toContain("refused this token");
      await expect(stat(configPath(home))).rejects.toThrow();
    }));

  test("never takes the token from the command line", () =>
    withHome(async home => {
      const io = makeIo({ home, fetcher: createFakeApi().fetcher });
      expect(await run(["login", "--url", URL, "--token", TOKEN], io)).toBe(2);
      expect(await run(["login", "--url", URL, "--device", "--token-file", "token"], io)).toBe(2);
      expect(io.errors()).not.toContain(TOKEN);
    }));

  test("reports an unreachable API", () =>
    withHome(async home => {
      const fetcher = (async () => {
        throw new TypeError("Unable to connect");
      }) as unknown as typeof fetch;
      const io = makeIo({ home, fetcher, stdinIsTty: false, readStdin: async () => TOKEN });
      expect(await run(["login", "--url", URL], io)).toBe(1);
      expect(io.errors()).toContain("Cannot reach the NTAcorn API");
    }));
});

describe("authentication", () => {
  test("asks to log in without a config", () =>
    withHome(async home => {
      const io = makeIo({ home, fetcher: createFakeApi().fetcher });
      expect(await run(["project", "list"], io)).toBe(1);
      expect(io.errors()).toContain("Not logged in");
    }));

  test("uses ACORN_URL and ACORN_TOKEN, and explains a 401", () =>
    withHome(async home => {
      const api = createFakeApi();
      const io = makeIo({ home, fetcher: api.fetcher, env: { ACORN_URL: URL, ACORN_TOKEN: "bad" } });
      expect(await run(["project", "list"], io)).toBe(1);
      expect(io.errors()).toContain("Authentication required (UNAUTHENTICATED)");
      expect(io.errors()).toContain("acorn login");
    }));
});

describe("projects and environments", () => {
  test("project create, then project list in text and JSON", () =>
    session(async ({ api, acorn }) => {
      const created = await acorn("project", "create", "shop", "--name", "Shop");
      expect(created).toMatchObject({ code: 0 });
      expect(created.out).toContain("Created project shop");
      expect(api.requests.at(-1)).toMatchObject({
        method: "POST",
        path: "/api/v1/projects",
        body: { slug: "shop", name: "Shop" },
      });

      const list = await acorn("project", "list");
      expect(list.out).toMatch(/^SLUG\s+NAME\s+STATUS\s+CREATED\s+ID\nshop\s+Shop\s+active\s+2026-12-25T10:00:00Z/);

      const json = await acorn("--json", "project", "list");
      const parsed = JSON.parse(json.out);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ slug: "shop", createdAt: "2026-12-25T10:00:00.000Z" });
    }));

  test("shows API problems with their code", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      const result = await acorn("project", "create", "shop");
      expect(result.code).toBe(1);
      expect(result.err).toBe("acorn: Slug taken (SLUG_TAKEN)\n");
    }));

  test("env create and env list use the only project by default", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      expect((await acorn("env", "create", "staging")).code).toBe(0);
      const list = await acorn("env", "list", "--json");
      expect(JSON.parse(list.out).map((item: { slug: string }) => item.slug)).toEqual(["production", "staging"]);
    }));

  test("asks for --project when there are several", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      api.addProject("blog");
      const result = await acorn("env", "list");
      expect(result.code).toBe(1);
      expect(result.err).toContain("--project");
      expect((await acorn("env", "list", "-p", "blog")).code).toBe(0);
    }));
});

describe("resources, domains and variables", () => {
  test("resource create sends an image application exposed on its port", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      const result = await acorn("resource", "create", "web", "--image", "traefik/whoami", "--port", "80");
      expect(result.code).toBe(0);
      expect(api.requests.at(-1)?.body).toEqual({
        slug: "web",
        name: "web",
        spec: {
          type: "application",
          source: { kind: "image", image: "traefik/whoami" },
          exposure: { http: { port: 80 } },
        },
      });
    }));

  test("resource create from Git with a ref", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      await acorn("resource", "create", "api", "--git", "https://git.test/app.git", "--ref", "main");
      expect(api.requests.at(-1)?.body).toMatchObject({
        spec: {
          type: "application",
          source: { kind: "git", repository: { url: "https://git.test/app.git", ref: "main" } },
        },
      });
    }));

  test("resource create needs exactly one source", () =>
    session(async ({ acorn }) => {
      const result = await acorn("resource", "create", "web");
      expect(result.code).toBe(2);
      expect(result.err).toContain("exactly one of --image and --git");
      expect((await acorn("resource", "create", "web", "--image", "x", "--ref", "main")).code).toBe(2);
    }));

  test("domain add then domain list", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      await acorn("resource", "create", "web", "--image", "traefik/whoami", "--port", "80");
      const added = await acorn("domain", "add", "web", "Shop.Localhost", "--tls", "auto_http01", "--primary");
      expect(added.code).toBe(0);
      expect(api.requests.at(-1)?.body).toEqual({ host: "shop.localhost", tls: "auto_http01", primary: true });
      expect((await acorn("domain", "add", "web", "shop.localhost", "--tls", "magic")).code).toBe(2);
      expect((await acorn("domain", "list", "web")).out).toMatch(
        /shop\.localhost\s+custom\s+yes\s+auto_http01\s+pending/
      );
    }));

  test("var set merges with the existing variables and var list hides secrets", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      expect((await acorn("var", "set", "LOG_LEVEL=info", "RELEASE=2026-01-01")).code).toBe(0);
      expect((await acorn("var", "set", "LOG_LEVEL=debug")).code).toBe(0);
      expect(api.requests.at(-1)?.body).toEqual({
        variables: [
          { key: "LOG_LEVEL", value: "debug", isSecret: false },
          { key: "RELEASE", value: "2026-01-01", isSecret: false },
        ],
      });
      await acorn("var", "set", "--secret", "API_KEY=s3cr3t");
      // Keeping the secret means setting it again; it stays secret without --secret.
      await acorn("var", "set", "API_KEY=s3cr3t", "LOG_LEVEL=info");
      const list = await acorn("var", "list");
      expect(list.out).toMatch(/LOG_LEVEL\s+info/);
      expect(list.out).toMatch(/API_KEY\s+\(secret\)/);
      expect(list.out).toMatch(/RELEASE\s+2026-01-01/);
      expect(list.out).not.toContain("s3cr3t");
    }));

  test("var set refuses to drop a secret it cannot read back", () =>
    session(async ({ api, acorn }) => {
      api.addProject("shop");
      await acorn("var", "set", "--secret", "API_KEY=s3cr3t");
      const result = await acorn("var", "set", "LOG_LEVEL=info");
      expect(result.code).toBe(1);
      expect(result.err).toContain("API_KEY");
      expect(api.requests.at(-1)?.method).toBe("GET");
    }));

  test("var set rejects malformed and reserved keys", () =>
    session(async ({ acorn }) => {
      expect((await acorn("var", "set", "NOPE")).err).toContain("KEY=VALUE");
      expect((await acorn("var", "set", "ACORN_URL=x")).err).toContain("reserved");
      expect((await acorn("var", "set", "1BAD=x")).code).toBe(2);
    }));
});

async function withResource(api: FakeApi, acorn: (...argv: string[]) => Promise<Result>) {
  api.addProject("shop");
  await acorn("resource", "create", "web", "--image", "traefik/whoami", "--port", "80");
}

describe("deployments", () => {
  test("deploy queues a cli deployment", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      const result = await acorn("deploy", "web");
      expect(result.code).toBe(0);
      expect(result.out).toContain("Queued revision 1");
      expect(api.requests.at(-1)).toMatchObject({ method: "POST", body: { trigger: "cli" } });
    }));

  test("deploy --wait follows the statuses until active", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      const result = await acorn("deploy", "web", "--wait");
      expect(result.code).toBe(0);
      expect(result.out).toContain("  preparing\n  starting\n  verifying\n  active\nDeployed revision 1.");
    }));

  test("deploy --wait exits 1 with the deployment error", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      api.progression = ["preparing", "failed"];
      const result = await acorn("deploy", "web", "--wait");
      expect(result.code).toBe(1);
      expect(result.err).toContain("revision 1 failed: Health check failed (HEALTHCHECK_FAILED)");
    }));

  test("deploy --wait --json prints only the final deployment", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      const result = await acorn("deploy", "web", "--wait", "--json");
      expect(JSON.parse(result.out)).toMatchObject({ revision: 1, status: "active" });
    }));

  test("deploy --wait gives up after --timeout", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      api.progression = ["building"];
      const result = await acorn("deploy", "web", "--wait", "--timeout", "3");
      expect(result.code).toBe(1);
      expect(result.err).toContain("Timed out after 3s");
    }));

  test("status lists the resources, or the deployments of one", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      await acorn("deploy", "web");
      expect((await acorn("status")).out).toMatch(/web\s+application\s+idle\s+0/);
      const deployments = await acorn("status", "web");
      expect(deployments.out).toMatch(/1\s+queued\s+cli/);
      expect(JSON.parse((await acorn("status", "web", "--json")).out).deployments).toHaveLength(1);
    }));

  test("status names the branch or tag of a Git deployment, then its commit (NTA-92)", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(describeSource(git("refs/tags/v1.0.0", sha))).toBe("v1.0.0@0123456");
    expect(describeSource(git("refs/heads/feature/a", sha))).toBe("feature/a@0123456");
    expect(describeSource(git("refs/pull/3/head", sha))).toBe("pr-3@0123456");
    expect(describeSource(git("main"))).toBe("main");
    expect(describeSource(git())).toBe("-");
    expect(describeSource({ kind: "image", image: "traefik/whoami" })).toBe("traefik/whoami");
  });

  test("resource restart and resource stop call the resource's runtime", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      const resourceId = String(api.resources[0]?.id);
      const restart = await acorn("resource", "restart", "web");
      expect(restart).toMatchObject({ code: 0 });
      expect(restart.out).toContain("Restarting resource web");
      expect(api.requests.at(-1)).toMatchObject({ method: "POST", path: `/api/v1/resources/${resourceId}/restart` });
      const stop = await acorn("resource", "stop", "web", "--json");
      expect(JSON.parse(stop.out)).toMatchObject({ resource: { slug: "web" }, accepted: { status: "accepted" } });
      expect(api.requests.at(-1)).toMatchObject({ method: "POST", path: `/api/v1/resources/${resourceId}/stop` });
      expect((await acorn("resource", "stop")).code).toBe(2);
    }));

  test("rollback queues a new revision of the same resource", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      await acorn("deploy", "web", "--wait");
      const first = String(api.deployments[0]?.id);
      const result = await acorn("rollback", first, "--json");
      expect(JSON.parse(result.out)).toMatchObject({ revision: 2, trigger: "rollback", rollbackOf: first });
      expect((await acorn("rollback", "web")).code).toBe(2);
    }));

  test("logs prints the lines of the event stream", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      await acorn("deploy", "web");
      api.logStream =
        'data: {"at":"2026-12-25T10:00:00.000Z","stream":"build","line":"Step 1/2"}\n\n' +
        'data: {"at":"2026-12-25T10:00:01.000Z","stream":"build","line":"Step 2/2"}\n\n';
      const id = String(api.deployments[0]?.id);
      const result = await acorn("logs", id, "--follow", "--stream", "build");
      expect(result.out).toBe("Step 1/2\nStep 2/2\n");
      expect(api.requests.at(-1)?.path).toBe(`/api/v1/deployments/${id}/logs?stream=build&follow=true`);
      const json = await acorn("logs", id, "--json");
      expect(
        json.out
          .trim()
          .split("\n")
          .map(line => JSON.parse(line).line)
      ).toEqual(["Step 1/2", "Step 2/2"]);
    }));

  test("logs --revision reads a past revision of the resource (M5-E)", () =>
    session(async ({ api, acorn }) => {
      await withResource(api, acorn);
      for (let index = 0; index < 5; index += 1)
        // oxlint-disable-next-line no-await-in-loop -- revisions in order
        await acorn("deploy", "web");
      api.logStream = 'data: {"at":"2026-12-25T10:00:00.000Z","stream":"stdout","line":"revision 2"}\n\n';
      const second = api.deployments.find(deployment => deployment.revision === 2);
      const result = await acorn("logs", "web", "--revision", "N-3", "--stream", "runtime", "--tail", "50");
      expect(result).toMatchObject({ code: 0, out: "revision 2\n" });
      expect(api.requests.at(-1)?.path).toBe(`/api/v1/deployments/${second?.id}/logs?stream=runtime&tail=50`);
      expect((await acorn("logs", "web", "--revision", "2")).code).toBe(0);
      expect(api.requests.at(-1)?.path).toBe(`/api/v1/deployments/${second?.id}/logs`);
      expect((await acorn("logs", "web", "--revision", "N-9")).code).not.toBe(0);
      expect((await acorn("logs", "web", "--revision", "last")).code).toBe(2);
      expect((await acorn("logs", "--deployment", String(second?.id))).code).toBe(0);
    }));
});

describe("acorn validate", () => {
  test("prints the issues with their line and exits 1", () =>
    withHome(async home => {
      const file = join(home, "paas.yaml");
      await writeFile(file, "version: 2\n");
      const io = makeIo({
        home,
        parsePaasYaml: () => ({
          ok: false,
          error: [{ path: "/version", code: "VALIDATION_ERROR", message: "Expected 1", line: 1 }],
        }),
      });
      expect(await run(["validate", file], io)).toBe(1);
      expect(io.output()).toBe(`${file}:1: error: /version Expected 1 (VALIDATION_ERROR)\n${file} is invalid.\n`);
    }));

  test("accepts a valid file and works offline", () =>
    withHome(async home => {
      const file = join(home, "paas.yaml");
      await writeFile(file, "version: 1\n");
      const io = makeIo({ home, parsePaasYaml: () => ({ ok: true, value: { version: 1 } as never }) });
      expect(await run(["validate", file, "--json"], io)).toBe(0);
      expect(JSON.parse(io.output())).toEqual({ valid: true, config: { version: 1 }, issues: [] });
    }));

  test("says so when the parser is not available yet", () =>
    withHome(async home => {
      const file = join(home, "paas.yaml");
      await writeFile(file, "version: 1\n");
      const io = makeIo({ home });
      expect(await run(["validate", file], io)).toBe(1);
      expect(io.errors()).toContain("parser is not available");
    }));
});

describe("help and usage", () => {
  test("prints the commands", () =>
    withHome(async home => {
      const io = makeIo({ home });
      expect(await run([], io)).toBe(0);
      expect(io.output()).toContain("deploy");
      expect(await run(["deploy", "--help"], io)).toBe(0);
      expect(io.output()).toContain("Usage: acorn deploy <resource>");
    }));

  test("rejects unknown commands with exit code 2", () =>
    withHome(async home => {
      const io = makeIo({ home });
      expect(await run(["project", "explode"], io)).toBe(2);
      expect(io.errors()).toContain('unknown command "project explode"');
    }));
});
