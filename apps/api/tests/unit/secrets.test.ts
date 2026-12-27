import { describe, expect, test } from "bun:test";
import type { ConfigVariable } from "@neotamia/ntacorn-contracts";
import { createBuiltinProvider } from "@/secrets/builtin";
import { createSecretProviderRegistry, endpointOf } from "@/secrets/registry";

// The builtin provider and the registry of lot AA, on stub repositories.

const ENV = "0194d2f0-0000-7000-8000-0000000000e1";
const OTHER_ENV = "0194d2f0-0000-7000-8000-0000000000e2";
const RESOURCE = "0194d2f0-0000-7000-8000-0000000000a1";
const OTHER_RESOURCE = "0194d2f0-0000-7000-8000-0000000000a2";

const stored: ConfigVariable[] = [
  { key: "GREETING", value: "stored-greeting", isSecret: true, level: "environment" },
  { key: "TOKEN", value: "stored-token", isSecret: true, level: "resource" },
  { key: "PLAIN", value: "plain-value", isSecret: false, level: "environment" },
];

const repositories = {
  variables: { resolve: async () => stored },
  environments: { findById: async () => ({ kind: "permanent" }) },
  resources: {
    findById: async (id: string) => (id === RESOURCE ? { environmentId: ENV } : { environmentId: OTHER_ENV }),
  },
  secretProviders: { findById: async () => null },
} as never;

const ref = (key: string) => ({ provider: "acorn", key });

describe("builtin provider (M5-C)", () => {
  const builtin = createBuiltinProvider(repositories, true);

  test("resolves the deployment's own secret variables, from its context first (NTA-44)", async () => {
    const fromStore = await builtin.resolve([ref(`environment/${ENV}/GREETING`), ref(`resource/${RESOURCE}/TOKEN`)], {
      environmentId: ENV,
      resourceId: RESOURCE,
    });
    expect(fromStore.map(secret => secret.value)).toEqual(["stored-greeting", "stored-token"]);
    const fromContext = await builtin.resolve([ref(`environment/${ENV}/GREETING`)], {
      environmentId: ENV,
      resourceId: RESOURCE,
      variables: [{ key: "GREETING", value: "context-greeting", isSecret: true, level: "environment" }],
    });
    expect(fromContext[0]?.value).toBe("context-greeting");
  });

  test("refuses another environment's or resource's variable, a clear variable and a malformed key", async () => {
    const ctx = { environmentId: ENV, resourceId: RESOURCE };
    for (const key of [
      `environment/${OTHER_ENV}/GREETING`,
      `resource/${OTHER_RESOURCE}/TOKEN`,
      `environment/${ENV}/PLAIN`,
      "../GREETING",
    ])
      await expect(builtin.resolve([ref(key)], ctx)).rejects.toMatchObject({ code: "SECRET_NOT_FOUND" });
    // Without the resource in the context, the resource's environment decides.
    await expect(
      builtin.resolve([ref(`resource/${OTHER_RESOURCE}/TOKEN`)], { environmentId: ENV })
    ).rejects.toMatchObject({
      code: "SECRET_NOT_FOUND",
    });
  });

  test("resolves the DATABASE_URL of a postgres database the resource binds to, nothing else of it (M5-J)", async () => {
    const DB = "0194d2f0-0000-7000-8000-0000000000d1";
    const UNBOUND = "0194d2f0-0000-7000-8000-0000000000d2";
    const database = { type: "database", engine: "postgres", version: "18" };
    const resources = new Map<string, object>([
      [RESOURCE, { environmentId: ENV, spec: { type: "container", bindings: [{ resourceId: DB }] } }],
      [DB, { environmentId: ENV, spec: database }],
      [UNBOUND, { environmentId: ENV, spec: database }],
    ]);
    const bound = createBuiltinProvider(
      {
        variables: {
          resolve: async ({ resourceId }: { resourceId: string }) =>
            resourceId === DB
              ? [
                  {
                    key: "DATABASE_URL",
                    value: "postgres://postgres:pw@db.production:5432/postgres",
                    isSecret: true,
                    level: "resource",
                  },
                  { key: "POSTGRES_PASSWORD", value: "pw", isSecret: true, level: "resource" },
                ]
              : stored,
        },
        environments: { findById: async () => ({ kind: "permanent" }) },
        resources: { findById: async (id: string) => resources.get(id) ?? null },
      } as never,
      true
    );
    // The deployment's own variables are in its context; the database's come from the store.
    const ctx = { environmentId: ENV, resourceId: RESOURCE, variables: stored };
    const [url] = await bound.resolve([ref(`resource/${DB}/DATABASE_URL`)], ctx);
    expect(url?.value).toBe("postgres://postgres:pw@db.production:5432/postgres");
    for (const key of [`resource/${DB}/POSTGRES_PASSWORD`, `resource/${UNBOUND}/DATABASE_URL`])
      await expect(bound.resolve([ref(key)], ctx)).rejects.toMatchObject({ code: "SECRET_NOT_FOUND" });
  });

  test("test() needs the instance key", async () => {
    expect((await builtin.test()).ok).toBe(true);
    expect((await createBuiltinProvider(repositories, false).test()).ok).toBe(false);
  });
});

describe("secret provider registry", () => {
  const registry = createSecretProviderRegistry({ repositories });

  test("gives the builtin provider for `acorn` and refuses an unknown provider", async () => {
    expect((await registry.forRef(ref("x"), { environmentId: ENV })).kind).toBe("builtin");
    await expect(registry.forRef({ provider: "not-an-id", key: "x" }, { environmentId: ENV })).rejects.toMatchObject({
      code: "SECRET_PROVIDER_UNAVAILABLE",
    });
    await expect(registry.forRef({ provider: RESOURCE, key: "x" }, { environmentId: ENV })).rejects.toMatchObject({
      code: "SECRET_PROVIDER_UNAVAILABLE",
    });
  });

  test("a provider of another organization than the environment's is unknown to it (L8)", async () => {
    const PROVIDER = "0194d2f0-0000-7000-8000-0000000000b1";
    const PROJECT = "0194d2f0-0000-7000-8000-0000000000c1";
    const OURS = "0194d2f0-0000-7000-8000-0000000000f1";
    const THEIRS = "0194d2f0-0000-7000-8000-0000000000f2";
    const read: string[] = [];
    const across = (providerOrg: string) =>
      createSecretProviderRegistry({
        repositories: {
          ...(repositories as object),
          environments: { findById: async () => ({ id: ENV, projectId: PROJECT, kind: "permanent" }) },
          projects: { findById: async () => ({ id: PROJECT, orgId: OURS }) },
          secretProviders: {
            findById: async () => ({ id: PROVIDER, orgId: providerOrg, kind: "doppler", name: "doppler" }),
            settings: async (id: string) => {
              read.push(id);
              return { kind: "doppler", token: "dp.st.x" };
            },
          },
        } as never,
      });
    const reference = { provider: PROVIDER, key: "API_KEY" };
    await expect(across(THEIRS).forRef(reference, { environmentId: ENV })).rejects.toMatchObject({
      code: "SECRET_PROVIDER_UNAVAILABLE",
    });
    // Its settings were never decrypted for the other organization.
    expect(read).toEqual([]);
    expect((await across(OURS).forRef(reference, { environmentId: ENV })).kind).toBe("doppler");
    expect(read).toEqual([PROVIDER]);
  });

  test("shows the endpoint of the settings, never a credential", () => {
    expect(endpointOf({ kind: "doppler", token: "dp.st.x" })).toBe("https://api.doppler.com");
    expect(endpointOf({ kind: "vault", address: "https://vault.test", auth: { method: "token", token: "t" } })).toBe(
      "https://vault.test"
    );
    expect(endpointOf({ kind: "builtin" })).toBeUndefined();
  });
});
