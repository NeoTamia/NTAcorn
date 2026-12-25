import { describe, expect, test } from "bun:test";
import { AcornError, ERROR_DETAILS } from "@neotamia/ntacorn-contracts";
import { createFakeAgentRegistry, createFakeCertificateAuthority } from "@neotamia/ntacorn-test-utils";
import { createApp } from "@/app";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import type { ControlPlane } from "@/control-plane";
import { createServerService } from "@/control-plane/servers";
import { ERROR_STATUSES } from "@/problem";

const TOKEN = "t".repeat(40);
const PROJECT = {
  id: "0194d2f0-0000-7000-8000-000000000001",
  slug: "shop",
  name: "Shop",
  status: "active",
  defaults: {},
  createdAt: new Date("2026-12-25T10:00:00.000Z"),
  updatedAt: new Date("2026-12-25T10:00:00.000Z"),
} as const;

/** Only what these tests reach; anything else fails loudly. */
const controlPlane = {
  catalog: {
    async createProject(input: { slug: string }) {
      if (input.slug === "taken") throw new AcornError("SLUG_TAKEN", 'The project slug "taken" is already used');
      return PROJECT;
    },
  },
  // The server service on repositories that know no server and no token.
  servers: createServerService({
    repositories: {
      servers: { list: async () => [], get: async () => null },
      joinTokens: { find: async () => null, consume: async () => null },
    },
    agents: createFakeAgentRegistry(),
    certificateAuthority: createFakeCertificateAuthority(),
    log: () => undefined,
  } as never),
} as unknown as ControlPlane;

const app = (ready = true) =>
  createApp({
    corsOrigins: [],
    isDatabaseReady: async () => ready,
    authenticator: createStaticTokenAuthenticator(TOKEN),
    controlPlane,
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

describe("API v1", () => {
  test("refuses requests without the administrator token", async () => {
    const attempts: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }, { authorization: TOKEN }];
    for (const headers of attempts)
      expect(await problemFor(new Request("http://localhost/api/v1/projects", { headers }))).toMatchObject({
        status: 401,
        body: { code: "UNAUTHORIZED" },
      });
  });

  test("validates requests, then answers with the service result or its problem", async () => {
    const post = (body: unknown) =>
      new Request("http://localhost/api/v1/projects", {
        method: "POST",
        headers: { ...authorized, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await problemFor(post({ slug: "Not A Slug", name: "Shop" }))).toMatchObject({
      status: 422,
      body: { code: "VALIDATION_ERROR", on: "body" },
    });

    const created = await app().handle(post({ slug: "shop", name: "Shop" }));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      ...PROJECT,
      createdAt: PROJECT.createdAt.toISOString(),
      updatedAt: PROJECT.updatedAt.toISOString(),
    });

    expect(await problemFor(post({ slug: "taken", name: "Shop" }))).toMatchObject({
      status: 409,
      body: {
        code: "SLUG_TAKEN",
        type: "slug-taken",
        title: "Slug already used",
        detail: 'The project slug "taken" is already used',
      },
    });
  });

  test("declares every v1 route in the OpenAPI document", async () => {
    const response = await app().handle(new Request("http://localhost/openapi/json"));
    const document = (await response.json()) as { paths: Record<string, unknown> };
    const paths = Object.keys(document.paths).filter(path => path.startsWith("/api/v1"));
    expect(paths).toContain("/api/v1/resources/{resourceId}/deployments");
    expect(paths).toContain("/api/v1/config/validate");
    expect(paths).toContain("/api/v1/servers/{serverId}/join-token");
    expect(paths).toContain("/api/v1/agents/join");
    expect(paths).toContain("/api/v1/servers/{serverId}/environments");
    expect(paths).toHaveLength(26);
  });

  test("server routes are guarded", async () => {
    expect(await problemFor(new Request("http://localhost/api/v1/servers"))).toMatchObject({ status: 401 });
    const listed = await app().handle(new Request("http://localhost/api/v1/servers", { headers: authorized }));
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ items: [] });
    const unknown = `http://localhost/api/v1/servers/${Bun.randomUUIDv7()}/environments`;
    expect(await problemFor(new Request(unknown, { headers: authorized }))).toMatchObject({
      status: 404,
      body: { code: "SERVER_NOT_FOUND" },
    });
  });

  test("the agent join needs no administrator token, only a valid body", async () => {
    const join = (body: unknown) =>
      new Request("http://localhost/api/v1/agents/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await problemFor(join({ token: "short" }))).toMatchObject({
      status: 422,
      body: { code: "VALIDATION_ERROR" },
    });
    const valid = {
      token: "t".repeat(43),
      csrPem: "-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----\n",
      endpoint: "https://10.0.0.2:7443",
      agentVersion: "0.1.0",
    };
    expect(await problemFor(join(valid))).toMatchObject({ status: 401, body: { code: "JOIN_TOKEN_INVALID" } });
  });

  test("an authenticator without a configured token refuses everything", async () => {
    const authenticator = createStaticTokenAuthenticator(undefined);
    expect(
      await authenticator.authenticate(new Request("http://x", { headers: { authorization: "Bearer " } }))
    ).toBeNull();
  });
});

describe("problem statuses", () => {
  test("ERROR_STATUSES lists every status of the contract error codes", () => {
    const statuses = new Set(Object.values(ERROR_DETAILS).map(detail => detail.status));
    expect([...statuses].toSorted()).toEqual([...ERROR_STATUSES].toSorted());
  });
});
