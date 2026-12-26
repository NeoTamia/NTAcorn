import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  CreateSecretProvider,
  CreateSecretProviderBinding,
  SecretProviderBinding,
  SecretProviderConfig,
} from "@neotamia/ntacorn-contracts";
import { run } from "@/cli";
import { writeConfig } from "@/config";
import { makeIo, withHome } from "./support/fake-api";
import { TOKEN, createInMemoryApi, createState, type FakeState } from "./support/fake-control-plane";

// `acorn secret-provider` and `acorn var set --provider` (lot AA) against the API app in memory,
// with a recording secret service: credentials come from files or stdin, never from argv, and the
// CLI never prints them.

const quiet = [spyOn(console, "info"), spyOn(console, "error")];
beforeAll(() => quiet.forEach(spy => spy.mockImplementation(() => {})));
afterAll(() => quiet.forEach(spy => spy.mockRestore()));

const NOW = new Date("2026-12-26T10:00:00.000Z");
const VAULT_TOKEN = "hvs.cli-test-token";

function fakeSecrets() {
  const created: CreateSecretProvider[] = [];
  const bound: CreateSecretProviderBinding[] = [];
  const providers: SecretProviderConfig[] = [];
  const service = {
    list: async () => ({ items: providers }),
    async create(_principal: unknown, input: CreateSecretProvider) {
      created.push(input);
      const provider: SecretProviderConfig = {
        id: `0194f5a0-0000-7000-8000-00000000a${String(providers.length).padStart(3, "0")}`,
        orgId: "01a2b215-7ace-76d3-b636-8be52971e8f7",
        kind: input.kind,
        name: input.name,
        endpoint: "http://vault.test",
        createdAt: NOW,
        updatedAt: NOW,
      };
      providers.push(provider);
      return provider;
    },
    test: async () => ({ ok: false, issues: [{ path: "", code: "SECRET_PROVIDER_UNAVAILABLE", message: "down" }] }),
    async bind(_principal: unknown, providerId: string, input: CreateSecretProviderBinding) {
      bound.push(input);
      return {
        id: "0194f5a0-0000-7000-8000-00000000b001",
        providerId,
        ...input,
        createdAt: NOW,
        updatedAt: NOW,
      } as SecretProviderBinding;
    },
    deploymentSecrets: async () => ({
      items: [{ key: "DB_PASSWORD", ref: { provider: "vault-id", key: "DB_PASSWORD" }, version: "3", createdAt: NOW }],
    }),
  };
  return { service, created, bound };
}

function session(
  body: (context: {
    state: FakeState;
    secrets: ReturnType<typeof fakeSecrets>;
    home: string;
    acorn: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  }) => Promise<void>
) {
  return withHome(async home => {
    const state = createState();
    const secrets = fakeSecrets();
    const fetcher = createInMemoryApi(state, { secrets: secrets.service as never });
    await writeConfig(home, { url: "http://acorn.test", token: TOKEN });
    const acorn = async (...argv: string[]) => {
      const io = makeIo({ home, fetcher, readStdin: async () => `${VAULT_TOKEN}\n` });
      const code = await run(argv, io);
      return { code, out: io.output(), err: io.errors() };
    };
    await body({ state, secrets, home, acorn });
  });
}

describe("acorn secret-provider", () => {
  test("adds a provider with its credential from a file or stdin, and never prints it", () =>
    session(async ({ secrets, home, acorn }) => {
      const file = join(home, "vault-token");
      await writeFile(file, `${VAULT_TOKEN}\n`);
      const added = await acorn(
        "secret-provider",
        "add",
        "vault",
        "--kind",
        "vault",
        "--address",
        "http://vault.test",
        "--token-file",
        file
      );
      expect(added.code).toBe(0);
      expect(added.out).toContain("Added vault provider vault");
      expect(secrets.created[0]?.settings).toEqual({
        kind: "vault",
        address: "http://vault.test",
        auth: { method: "token", token: VAULT_TOKEN },
      });
      const stdin = await acorn("secret-provider", "add", "doppler", "--kind", "doppler", "--token-file", "-");
      expect(stdin.code).toBe(0);
      expect(secrets.created[1]?.settings).toEqual({ kind: "doppler", token: VAULT_TOKEN });
      const listed = await acorn("secret-provider", "list");
      expect(listed.out).toContain("http://vault.test");
      expect(listed.out + added.out + stdin.out).not.toContain(VAULT_TOKEN);
      expect((await acorn("secret-provider", "add", "x", "--kind", "vault", "--address", "http://v")).code).toBe(2);
    }));

  test("binds a provider to the project with the scope of its kind, and reports a failed test", () =>
    session(async ({ secrets, state, acorn }) => {
      await acorn(
        "secret-provider",
        "add",
        "vault",
        "--kind",
        "vault",
        "--address",
        "http://vault.test",
        "--token-file",
        "-"
      );
      const bind = await acorn(
        "secret-provider",
        "bind",
        "vault",
        "-e",
        "production",
        "--path",
        "shop/prod",
        "--mount",
        "kv"
      );
      expect(bind.code).toBe(0);
      expect(secrets.bound[0]).toEqual({
        projectId: state.projects[0]!.id,
        environmentId: state.environments[0]!.id,
        scope: { kind: "vault", path: "shop/prod", mount: "kv" },
      });
      const tested = await acorn("secret-provider", "test", "vault");
      expect(tested.code).toBe(1);
      expect(tested.out).toContain("SECRET_PROVIDER_UNAVAILABLE: down");
    }));

  test("var set --provider references a secret and --mount makes it a file; references are kept", () =>
    session(async ({ state, acorn }) => {
      await acorn(
        "secret-provider",
        "add",
        "vault",
        "--kind",
        "vault",
        "--address",
        "http://vault.test",
        "--token-file",
        "-"
      );
      const set = await acorn(
        "var",
        "set",
        "DB_PASSWORD=shop#password",
        "--provider",
        "vault",
        "--mount",
        "/run/secrets/db"
      );
      expect(set.code).toBe(0);
      await acorn("var", "set", "LOG_LEVEL=info");
      const stored = state.variables?.get(state.environments[0]!.id);
      expect(stored).toMatchObject([
        {
          key: "DB_PASSWORD",
          secretRef: { provider: "0194f5a0-0000-7000-8000-00000000a000", key: "shop#password" },
          mountPath: "/run/secrets/db",
        },
        { key: "LOG_LEVEL", value: "info", isSecret: false },
      ]);
      expect((await acorn("var", "list")).out).toContain(
        "(secret 0194f5a0-0000-7000-8000-00000000a000:shop#password) file /run/secrets/db"
      );
    }));

  test("secret versions shows versions, never values", () =>
    session(async ({ acorn }) => {
      const versions = await acorn("secret", "versions", "0194f5a0-0000-7000-8000-000000000999");
      expect(versions.code).toBe(0);
      expect(versions.out).toMatch(/DB_PASSWORD\s+vault-id\s+DB_PASSWORD\s+3/);
    }));
});
