import { describe, expect, test } from "bun:test";
import { createApp } from "@/app";
import { createStaticTokenAuthenticator } from "@/auth/static-token";

const TOKEN = "t".repeat(40);
const app = (ready = true) =>
  createApp({
    corsOrigins: [],
    isDatabaseReady: async () => ready,
    authenticator: createStaticTokenAuthenticator(TOKEN),
  });
const authorized = { authorization: `Bearer ${TOKEN}` };

async function problemFor(request: Request, ready = true) {
  const response = await app(ready).handle(request);
  expect(response.headers.get("content-type")).toStartWith("application/problem+json");
  const body = (await response.json()) as Record<string, unknown>;
  expect(body.requestId).toBe(response.headers.get("x-request-id") ?? "missing");
  return { status: response.status, body };
}

describe("API", () => {
  test("reports liveness", async () => {
    const response = await app().handle(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  test("answers unknown routes and an unavailable database with problems", async () => {
    expect(await problemFor(new Request("http://localhost/nope"))).toMatchObject({
      status: 404,
      body: { code: "NOT_FOUND", type: "not-found" },
    });
    expect(await problemFor(new Request("http://localhost/ready"), false)).toMatchObject({
      status: 503,
      body: { code: "NOT_READY" },
    });
  });
});

describe("API v1 skeleton", () => {
  test("refuses requests without the administrator token", async () => {
    const attempts: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }];
    for (const headers of attempts)
      expect(await problemFor(new Request("http://localhost/api/v1/projects", { headers }))).toMatchObject({
        status: 401,
        body: { code: "UNAUTHORIZED" },
      });
  });

  test("validates requests before answering 501", async () => {
    const invalid = await problemFor(
      new Request("http://localhost/api/v1/projects", {
        method: "POST",
        headers: { ...authorized, "content-type": "application/json" },
        body: JSON.stringify({ slug: "Not A Slug", name: "Shop" }),
      })
    );
    expect(invalid).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR", on: "body" } });

    const valid = await problemFor(
      new Request("http://localhost/api/v1/projects", {
        method: "POST",
        headers: { ...authorized, "content-type": "application/json" },
        body: JSON.stringify({ slug: "shop", name: "Shop" }),
      })
    );
    expect(valid).toMatchObject({ status: 501, body: { code: "NOT_IMPLEMENTED", type: "not-implemented" } });
  });

  test("declares every v1 route in the OpenAPI document", async () => {
    const response = await app().handle(new Request("http://localhost/openapi/json"));
    const document = (await response.json()) as { paths: Record<string, unknown> };
    const paths = Object.keys(document.paths).filter(path => path.startsWith("/api/v1"));
    expect(paths).toContain("/api/v1/resources/{resourceId}/deployments");
    expect(paths).toContain("/api/v1/config/validate");
    expect(paths).toHaveLength(21);
  });

  test("an authenticator without a configured token refuses everything", async () => {
    const authenticator = createStaticTokenAuthenticator(undefined);
    expect(
      await authenticator.authenticate(new Request("http://x", { headers: { authorization: "Bearer " } }))
    ).toBeNull();
  });
});
