import { describe, expect, test } from "bun:test";
import { AcornError, GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from "@neotamia/ntacorn-contracts";
import { buildAppManifest, convertManifestCode, manifestCreationUrl } from "@/index";

const fakeFetch = (handler: (url: string, init: RequestInit) => Response) =>
  (async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {})) as typeof fetch;

describe("buildAppManifest", () => {
  test("hangs the webhook and the callback below /api/v1", () => {
    expect(buildAppManifest({ name: "NTAcorn acme.dev", publicUrl: "https://acorn.acme.dev/" })).toEqual({
      name: "NTAcorn acme.dev",
      url: "https://acorn.acme.dev",
      hook_attributes: { url: "https://acorn.acme.dev/api/v1/webhooks/github", active: true },
      redirect_url: "https://acorn.acme.dev/api/v1/git/github/app/callback",
      description: "Deployments of the NTAcorn instance acorn.acme.dev",
      public: false,
      default_permissions: { ...GITHUB_APP_PERMISSIONS },
      default_events: [...GITHUB_APP_EVENTS],
    });
  });

  test("asks for spec M3 4's permissions and events", () => {
    const manifest = buildAppManifest({ name: "x", publicUrl: "http://127.0.0.1:3000" });
    expect(manifest.default_permissions).toEqual({
      contents: "read",
      metadata: "read",
      pull_requests: "read",
      checks: "read",
      statuses: "read",
      deployments: "write",
    });
    expect(manifest.default_events).toEqual(["push", "pull_request", "check_suite", "check_run", "status"]);
  });

  test.each([
    ["an empty name", "", "https://a.dev"],
    ["a name over 34 characters", "x".repeat(35), "https://a.dev"],
    ["a URL with credentials", "x", "https://user:pass@a.dev"],
    ["a URL with a query", "x", "https://a.dev/?a=1"],
    ["another scheme", "x", "ftp://a.dev"],
    ["not a URL", "x", "acorn"],
  ])("refuses %s", (_case, name, publicUrl) => {
    expect(() => buildAppManifest({ name, publicUrl })).toThrow(AcornError);
  });
});

describe("manifestCreationUrl", () => {
  test("for the administrator's account or an organization", () => {
    expect(manifestCreationUrl({ state: "s t" })).toBe("https://github.com/settings/apps/new?state=s+t");
    expect(manifestCreationUrl({ webUrl: "http://127.0.0.1:1/", organization: "acme-org", state: "abc" })).toBe(
      "http://127.0.0.1:1/organizations/acme-org/settings/apps/new?state=abc"
    );
  });

  test("refuses an organization that is not a login", () => {
    expect(() => manifestCreationUrl({ organization: "../x", state: "abc" })).toThrow(AcornError);
  });
});

describe("convertManifestCode", () => {
  const conversion = {
    id: 42,
    slug: "ntacorn-acme",
    html_url: "https://github.com/apps/ntacorn-acme",
    client_id: "Iv1.abc",
    owner: { login: "acme" },
    pem: "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n",
    webhook_secret: "whsec",
    client_secret: "clsec",
  };

  test("posts the code and returns the App with its secrets", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const result = await convertManifestCode({
      apiUrl: "http://api.test/",
      code: "abc123",
      fetch: fakeFetch((url, init) => {
        calls.push({ url, init });
        return Response.json(conversion, { status: 201 });
      }),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://api.test/app-manifests/abc123/conversions");
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBeNull();
    expect(result).toEqual({
      appId: 42,
      slug: "ntacorn-acme",
      htmlUrl: "https://github.com/apps/ntacorn-acme",
      clientId: "Iv1.abc",
      ownerLogin: "acme",
      privateKeyPem: conversion.pem,
      webhookSecret: "whsec",
      clientSecret: "clsec",
    });
  });

  test("an unknown or used code is a VALIDATION_ERROR without the code", async () => {
    const error = await convertManifestCode({
      code: "secret-code-1",
      fetch: fakeFetch(() => Response.json({ message: "Not Found" }, { status: 404 })),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "VALIDATION_ERROR" });
    expect((error as Error).message).not.toContain("secret-code-1");
  });

  test("refuses a malformed code before any request", async () => {
    let called = false;
    const error = await convertManifestCode({
      code: "../app",
      fetch: fakeFetch(() => {
        called = true;
        return new Response(null, { status: 500 });
      }),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(called).toBe(false);
  });

  test("a 5xx or an incomplete answer is an INTERNAL_ERROR without secrets", async () => {
    await expect(
      convertManifestCode({ code: "c", fetch: fakeFetch(() => new Response("oops", { status: 502 })) })
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    const error = await convertManifestCode({
      code: "c",
      fetch: fakeFetch(() => Response.json({ ...conversion, client_id: undefined }, { status: 201 })),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "INTERNAL_ERROR" });
    expect((error as Error).message).not.toContain("whsec");
  });
});
