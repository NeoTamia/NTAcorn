import { describe, expect, test } from "bun:test";
import { chmod, stat, writeFile } from "node:fs/promises";
import { configDir, configPath, normalizeUrl, readConfig, resolveConnection, writeConfig } from "@/config";
import { withHome } from "./support/fake-api";

describe("~/.acorn/config", () => {
  test("is written with mode 0600 in a 0700 directory and read back", () =>
    withHome(async home => {
      const path = await writeConfig(home, { url: "https://acorn.test", token: "secret" });
      expect(path).toBe(configPath(home));
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(configDir(home))).mode & 0o777).toBe(0o700);
      expect(await readConfig(home)).toEqual({ url: "https://acorn.test", token: "secret" });
    }));

  test("tightens the mode of an existing file on rewrite", () =>
    withHome(async home => {
      await writeConfig(home, { url: "https://acorn.test", token: "old" });
      await chmod(configPath(home), 0o644);
      await writeConfig(home, { url: "https://acorn.test", token: "new" });
      expect((await stat(configPath(home))).mode & 0o777).toBe(0o600);
    }));

  test("warns when other users can read it", () =>
    withHome(async home => {
      await writeConfig(home, { url: "https://acorn.test", token: "secret" });
      await chmod(configPath(home), 0o644);
      const warnings: string[] = [];
      await readConfig(home, text => warnings.push(text));
      expect(warnings.join("")).toContain("chmod 600");
    }));

  test("is optional, but must be JSON when present", () =>
    withHome(async home => {
      expect(await readConfig(home)).toEqual({});
      await writeConfig(home, {});
      await writeFile(configPath(home), "url = nope");
      await expect(readConfig(home)).rejects.toThrow("not valid JSON");
    }));
});

describe("resolveConnection", () => {
  test("lets ACORN_URL and ACORN_TOKEN override the file", () => {
    expect(
      resolveConnection(
        { ACORN_URL: "https://env.test/", ACORN_TOKEN: "env-token" },
        { url: "https://file.test", token: "file-token" }
      )
    ).toEqual({ url: "https://env.test", token: "env-token" });
    expect(resolveConnection({}, { url: "https://file.test", token: "file-token" })).toEqual({
      url: "https://file.test",
      token: "file-token",
    });
  });

  test("asks to log in without a URL or a token", () => {
    expect(() => resolveConnection({ ACORN_URL: "https://env.test" }, {})).toThrow("Not logged in");
  });

  test("refuses URLs with credentials or another scheme", () => {
    expect(() => normalizeUrl("https://user:pass@acorn.test")).toThrow("credentials");
    expect(() => normalizeUrl("ftp://acorn.test")).toThrow("http or https");
    expect(normalizeUrl("https://acorn.test/prefix/")).toBe("https://acorn.test/prefix");
  });
});
