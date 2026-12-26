import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcornError, DEFAULT_ORGANIZATION_ID } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq } from "drizzle-orm";
import { createRepositories, createSecretCipher, type Repositories } from "@/repositories";
import { secretProviders } from "@/schema";
import { seedResource } from "./fixtures";

// Secret providers and their bindings (lot AA, spec M5 2): settings encrypted, never in the views,
// and the binding of an environment winning over its project's.

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;
const cipher = createSecretCipher(new Uint8Array(32).fill(7));
const VAULT_TOKEN = "hvs.test-token-value";

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db, { cipher });
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AcornError) return error.code;
    throw error;
  }
  throw new Error("Expected an AcornError");
}

const vault = (token = VAULT_TOKEN) => ({
  name: "vault",
  kind: "vault" as const,
  settings: { kind: "vault" as const, address: "http://127.0.0.1:18710", auth: { method: "token" as const, token } },
  endpoint: "http://127.0.0.1:18710",
});

describe("secret providers (lot AA)", () => {
  test("store the settings encrypted and return them only through settings()", async () => {
    const created = await repositories.secretProviders.create(DEFAULT_ORGANIZATION_ID, vault());
    expect(created).toMatchObject({
      orgId: DEFAULT_ORGANIZATION_ID,
      kind: "vault",
      name: "vault",
      endpoint: "http://127.0.0.1:18710",
    });
    expect(JSON.stringify(created)).not.toContain(VAULT_TOKEN);
    const [row] = await database.db.select().from(secretProviders).where(eq(secretProviders.id, created.id));
    expect(row?.settings.startsWith("enc:v1:")).toBe(true);
    expect(row?.settings).not.toContain(VAULT_TOKEN);
    expect(await repositories.secretProviders.settings(created.id)).toEqual(vault().settings);
    expect(await repositories.secretProviders.list(DEFAULT_ORGANIZATION_ID)).toEqual([created]);

    const renamed = await repositories.secretProviders.update(created.id, { name: "vault-prod" });
    expect(renamed.name).toBe("vault-prod");
    await repositories.secretProviders.update(created.id, { settings: vault("hvs.rotated").settings });
    expect(await repositories.secretProviders.settings(created.id)).toMatchObject({ auth: { token: "hvs.rotated" } });
    expect(
      await codeOf(repositories.secretProviders.create(DEFAULT_ORGANIZATION_ID, { ...vault(), name: "vault-prod" }))
    ).toBe("SLUG_TAKEN");
    await repositories.secretProviders.remove(created.id);
    expect(await repositories.secretProviders.findById(created.id)).toBeNull();
    expect(await repositories.secretProviders.settings(created.id)).toBeNull();
  });

  test("bind a project and an environment; the environment's binding wins", async () => {
    const { projectId, environmentId } = await seedResource(database.db);
    const provider = await repositories.secretProviders.create(DEFAULT_ORGANIZATION_ID, vault());
    const project = await repositories.secretProviders.bind(provider.id, {
      projectId,
      scope: { kind: "vault", path: "shop" },
    });
    expect((await repositories.secretProviders.bindingFor(provider.id, environmentId))?.id).toBe(project.id);
    const own = await repositories.secretProviders.bind(provider.id, {
      projectId,
      environmentId,
      scope: { kind: "vault", mount: "kv", path: "shop/production" },
    });
    expect((await repositories.secretProviders.bindingFor(provider.id, environmentId))?.scope).toEqual(own.scope);
    expect(await repositories.secretProviders.listBindings(provider.id)).toEqual([project, own]);
    expect(
      await codeOf(repositories.secretProviders.bind(provider.id, { projectId, scope: { kind: "vault", path: "x" } }))
    ).toBe("CONFIG_CONFLICT");

    await repositories.secretProviders.unbind(own.id);
    expect((await repositories.secretProviders.bindingFor(provider.id, environmentId))?.id).toBe(project.id);
    expect(await repositories.secretProviders.bindingFor(provider.id, Bun.randomUUIDv7())).toBeNull();
    // Removing the provider removes its bindings.
    await repositories.secretProviders.remove(provider.id);
    expect(await repositories.secretProviders.listBindings(provider.id)).toEqual([]);
  });

  test("refuse a binding of an unknown project and settings without an instance key", async () => {
    const provider = await repositories.secretProviders.create(DEFAULT_ORGANIZATION_ID, vault());
    expect(
      await codeOf(
        repositories.secretProviders.bind(provider.id, {
          projectId: Bun.randomUUIDv7(),
          scope: { kind: "vault", path: "x" },
        })
      )
    ).toBe("PROJECT_NOT_FOUND");
    const keyless = createRepositories(database.db, { cipher: undefined });
    expect(await codeOf(keyless.secretProviders.create(DEFAULT_ORGANIZATION_ID, { ...vault(), name: "other" }))).toBe(
      "UNSUPPORTED"
    );
  });
});
