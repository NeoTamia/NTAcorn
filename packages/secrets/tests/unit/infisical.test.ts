import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFakeInfisical, type FakeInfisical } from "@neotamia/ntacorn-test-utils/services";
import { createInfisicalProvider, type InfisicalScope } from "@/infisical";
import { rejection } from "./support";

const scope: InfisicalScope = { kind: "infisical", projectId: "ws-1", environment: "prod", path: "/app" };
let fake: FakeInfisical;
beforeAll(() => {
  fake = createFakeInfisical();
  fake.set({ workspaceId: "ws-1", environment: "prod", path: "/app" }, "DB_PASSWORD", "infisical-pass-1");
  fake.set({ workspaceId: "ws-1", environment: "prod", path: "/app/api" }, "TOKEN", "infisical-token-1");
});
afterAll(() => fake.stop());

const provider = (clientSecret = "fake-client-secret", bound = true) =>
  createInfisicalProvider({
    settings: { kind: "infisical", siteUrl: fake.url, clientId: "fake-client-id", clientSecret },
    scopeFor: async () => (bound ? scope : null),
  });

describe("createInfisicalProvider (NTA-33)", () => {
  test("logs in once with Universal Auth and reads each secret below the bound path, with its version", async () => {
    const infisical = provider();
    const before = fake.requests.length;
    const resolved = await infisical.resolve(
      [
        { provider: "p", key: "DB_PASSWORD" },
        { provider: "p", key: "api/TOKEN" },
      ],
      { environmentId: "env-1" }
    );
    expect(resolved).toEqual([
      { ref: { provider: "p", key: "DB_PASSWORD" }, value: "infisical-pass-1", version: "1" },
      { ref: { provider: "p", key: "api/TOKEN" }, value: "infisical-token-1", version: "1" },
    ]);
    const calls = fake.requests.slice(before);
    expect(calls.filter(call => call.path.endsWith("/login"))).toHaveLength(1);
    expect(calls.at(-1)?.query).toMatchObject({ workspaceId: "ws-1", environment: "prod", secretPath: "/app/api" });
  });

  test("gives the rotated value with the next version", async () => {
    fake.set({ workspaceId: "ws-1", environment: "prod", path: "/app" }, "DB_PASSWORD", "infisical-pass-2");
    const [secret] = await provider().resolve([{ provider: "p", key: "DB_PASSWORD" }], { environmentId: "env-1" });
    expect(secret).toMatchObject({ value: "infisical-pass-2", version: "2" });
  });

  test("answers SECRET_NOT_FOUND and SECRET_PROVIDER_UNAVAILABLE without leaking anything", async () => {
    const missing = await rejection(provider().resolve([{ provider: "p", key: "NOPE" }], { environmentId: "e" }));
    expect(missing.code).toBe("SECRET_NOT_FOUND");
    const refused = await rejection(
      provider("wrong-secret").resolve([{ provider: "p", key: "DB_PASSWORD" }], { environmentId: "e" })
    );
    expect(refused.code).toBe("SECRET_PROVIDER_UNAVAILABLE");
    expect(refused.message).not.toContain("wrong-secret");
    const unbound = await rejection(
      provider(undefined, false).resolve([{ provider: "p", key: "X" }], { environmentId: "e" })
    );
    expect(unbound.message).toContain("not bound");
    fake.failNext(1, 503);
    const down = await rejection(provider().resolve([{ provider: "p", key: "DB_PASSWORD" }], { environmentId: "e" }));
    expect(down.code).toBe("SECRET_PROVIDER_UNAVAILABLE");
  });

  test("test() checks the credentials only", async () => {
    expect(await provider().test()).toEqual({ ok: true, value: undefined });
    const failed = await provider("wrong-secret").test();
    expect(failed.ok).toBe(false);
  });
});
