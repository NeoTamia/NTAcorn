import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dockerAvailable } from "@neotamia/ntacorn-test-utils/minio";
import { startVault, type VaultServer } from "@neotamia/ntacorn-test-utils/vault";
import type { VaultSettings } from "@neotamia/ntacorn-contracts";
import { createVaultProvider, type VaultScope } from "@/vault";

// A real Vault in dev mode (spec M5 3.2): KV v2, a token and an AppRole. TEST_VAULT_PORT fixes the
// host port (lot AA: 18710); otherwise Docker picks a free one.

const docker = await dockerAvailable();
let vault: VaultServer;
const scope: VaultScope = { kind: "vault", path: "shop/production" };

beforeAll(async () => {
  if (!docker) return;
  vault = await startVault({ port: process.env.TEST_VAULT_PORT ? Number(process.env.TEST_VAULT_PORT) : undefined });
  await vault.write("shop/production", { DB_PASSWORD: "vault-pass-1", API_KEY: "vault-key-1" });
  await vault.write("shop/production/worker", { TOKEN: "vault-worker-1" });
}, 60_000);
afterAll(async () => {
  await vault?.stop();
});

const provider = (auth: VaultSettings["auth"]) =>
  createVaultProvider({
    settings: { kind: "vault", address: vault.address, auth },
    scopeFor: async () => scope,
  });

describe.skipIf(!docker)("createVaultProvider on a real Vault", () => {
  test("reads fields of the bound path and of a sub-path with the token, with their KV version", async () => {
    const resolved = await provider({ method: "token", token: vault.rootToken }).resolve(
      [
        { provider: "v", key: "DB_PASSWORD" },
        { provider: "v", key: "API_KEY" },
        { provider: "v", key: "worker#TOKEN" },
      ],
      { environmentId: "env-1" }
    );
    expect(resolved.map(secret => [secret.value, secret.version])).toEqual([
      ["vault-pass-1", "1"],
      ["vault-key-1", "1"],
      ["vault-worker-1", "1"],
    ]);
  });

  test("logs in with AppRole, sees a rotation as a new version and still reads a pinned one", async () => {
    const credentials = await vault.approle("acorn", "shop/");
    const approle = provider({ method: "approle", ...credentials });
    expect(await approle.test()).toEqual({ ok: true, value: undefined });
    await vault.write("shop/production", { DB_PASSWORD: "vault-pass-2", API_KEY: "vault-key-1" });
    const [current, pinned] = await approle.resolve(
      [
        { provider: "v", key: "DB_PASSWORD" },
        { provider: "v", key: "DB_PASSWORD", version: "1" },
      ],
      { environmentId: "env-1" }
    );
    expect(current).toMatchObject({ value: "vault-pass-2", version: "2" });
    expect(pinned).toMatchObject({ value: "vault-pass-1", version: "1" });
  });

  test("answers SECRET_NOT_FOUND for a missing field or path and refuses wrong credentials", async () => {
    const token = provider({ method: "token", token: vault.rootToken });
    await expect(token.resolve([{ provider: "v", key: "NOPE" }], { environmentId: "e" })).rejects.toMatchObject({
      code: "SECRET_NOT_FOUND",
    });
    await expect(
      token.resolve([{ provider: "v", key: "missing/path#X" }], { environmentId: "e" })
    ).rejects.toMatchObject({
      code: "SECRET_NOT_FOUND",
    });
    const wrong = provider({ method: "token", token: "not-a-token" });
    expect((await wrong.test()).ok).toBe(false);
    const refused = wrong.resolve([{ provider: "v", key: "DB_PASSWORD" }], { environmentId: "e" });
    await expect(refused).rejects.toMatchObject({ code: "SECRET_PROVIDER_UNAVAILABLE" });
    const approle = provider({ method: "approle", roleId: "nope", secretId: "nope" });
    expect((await approle.test()).ok).toBe(false);
  });
});
