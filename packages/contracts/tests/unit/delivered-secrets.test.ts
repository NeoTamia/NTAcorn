import { describe, expect, test } from "bun:test";
import { deliveredSecretResolver, deliveredSecrets } from "@/secrets";

const spec = {
  secrets: [
    { key: "API_KEY", secretRef: { provider: "vault-1", key: "api#key" } },
    { key: "DB_PASSWORD", secretRef: { provider: "acorn", key: "environment/env-1/DB_PASSWORD" } },
  ],
  services: [{ env: [{ name: "PLAIN", value: "x" }] }],
};

describe("delivered secrets (M5-A)", () => {
  test("gives every secret of the spec by key, and the agent resolves them back by reference", async () => {
    const values: Record<string, string> = { "api#key": "k-123456", "environment/env-1/DB_PASSWORD": "p-654321" };
    const delivered = await deliveredSecrets(spec, { resolve: async ref => values[ref.key] ?? "" });
    expect(delivered).toEqual([
      { key: "API_KEY", value: "k-123456" },
      { key: "DB_PASSWORD", value: "p-654321" },
    ]);
    const resolver = deliveredSecretResolver(spec, delivered);
    expect(await resolver.resolve({ provider: "vault-1", key: "api#key" })).toBe("k-123456");
    await expect(resolver.resolve({ provider: "vault-1", key: "other" })).rejects.toThrow("not delivered");
  });

  test("needs a resolver only when the spec has secrets", async () => {
    expect(await deliveredSecrets({ secrets: [], services: [] }, undefined)).toEqual([]);
    await expect(deliveredSecrets(spec, undefined)).rejects.toMatchObject({ code: "SECRET_NOT_FOUND" });
  });
});
