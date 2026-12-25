import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { configPath } from "@/config";
import { TOKEN, createFakeApi, withHome } from "./support/fake-api";

const ENTRY = join(import.meta.dir, "../../src/index.ts");

/** Runs the real entry point with a temporary HOME, against the fake API served on a loopback port. */
async function acorn(home: string, argv: string[], stdin: string, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, ENTRY, ...argv], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

describe("acorn entry point", () => {
  test("logs in from standard input into $HOME/.acorn/config, then lists projects", () =>
    withHome(async home => {
      const api = createFakeApi();
      api.addProject("shop");
      using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => api.fetcher(request) });
      const url = server.url.origin;

      const login = await acorn(home, ["login", "--url", url], `${TOKEN}\n`);
      expect(login).toMatchObject({ code: 0, err: "" });
      expect((await stat(configPath(home))).mode & 0o777).toBe(0o600);

      const list = await acorn(home, ["project", "list", "--json"], "");
      expect(list.code).toBe(0);
      expect(JSON.parse(list.out)[0]).toMatchObject({ slug: "shop" });
    }));

  test("exits 2 on an unknown command", () =>
    withHome(async home => {
      const result = await acorn(home, ["frobnicate"], "");
      expect(result.code).toBe(2);
    }));
});
