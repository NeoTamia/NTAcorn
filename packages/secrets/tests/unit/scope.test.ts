import { describe, expect, test } from "bun:test";
import { createInfisicalProvider } from "@/infisical";
import { createVaultProvider } from "@/vault";
import { rejection } from "./support";

// A ref key never leaves the path an owner bound to the project (security review): `..` segments
// would be resolved by the URL of the request (Vault) or by the provider (Infisical).

const ESCAPES = ["../project-b#DB_PASSWORD", "a/../../project-b#DB_PASSWORD", "./x#f", "x/..#f", "..\\b#f"];

/** A fetch that records each request and answers nothing useful. */
function recorder() {
  const urls: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    urls.push(new Request(input).url);
    return Response.json({ auth: { client_token: "t", lease_duration: 3600 }, accessToken: "t", expiresIn: 3600 });
  }) as typeof fetch;
  return { urls, fetcher };
}

describe("ref keys stay below the bound path", () => {
  test("Vault refuses dot segments without any request", async () => {
    const { urls, fetcher } = recorder();
    const vault = createVaultProvider({
      settings: { kind: "vault", address: "https://vault.test", auth: { method: "token", token: "t" } },
      scopeFor: async () => ({ kind: "vault", path: "project-a" }),
      fetch: fetcher,
    });
    const errors = await Promise.all(
      ESCAPES.map(key => rejection(vault.resolve([{ provider: "v", key }], { environmentId: "env-1" })))
    );
    expect(errors.map(error => error.code)).toEqual(ESCAPES.map(() => "SECRET_NOT_FOUND"));
    expect(urls.filter(url => url.includes("/data/"))).toEqual([]);
  });

  test("Infisical refuses dot segments without reading a secret", async () => {
    const { urls, fetcher } = recorder();
    const infisical = createInfisicalProvider({
      settings: { kind: "infisical", siteUrl: "https://infisical.test", clientId: "c", clientSecret: "s" },
      scopeFor: async () => ({ kind: "infisical", projectId: "ws-1", environment: "prod", path: "/project-a" }),
      fetch: fetcher,
    });
    const keys = [...ESCAPES.map(escape => escape.replace("#", "/")), "..", "a/.."];
    const errors = await Promise.all(
      keys.map(key => rejection(infisical.resolve([{ provider: "i", key }], { environmentId: "env-1" })))
    );
    expect(errors.map(error => error.code)).toEqual(keys.map(() => "SECRET_NOT_FOUND"));
    expect(urls.filter(url => url.includes("/secrets/raw/"))).toEqual([]);
  });
});
