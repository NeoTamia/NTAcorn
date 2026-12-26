import { describe, expect, test } from "bun:test";
import { AcornError, DEFAULT_ORGANIZATION_ID, ERROR_DETAILS } from "@neotamia/ntacorn-contracts";
import { createFakeAgentRegistry, createFakeCertificateAuthority } from "@neotamia/ntacorn-test-utils";
import { createApp } from "@/app";
import { createAuditService } from "@/audit/service";
import { createAuthService } from "@/auth/service";
import { createAuthzService } from "@/authz/service";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import type { ControlPlane } from "@/control-plane";
import { createServerService } from "@/control-plane/servers";
import { createBackupService } from "@/backups/service";
import { createCertificateService } from "@/certificates/service";
import { createNotificationService } from "@/notifications/service";
import { createObservabilityService } from "@/observability/service";
import { createSecretService } from "@/secrets/service";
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

/** Webhook requests the Git service received, raw. */
const webhooks: { event: string | null; body: string }[] = [];
/** Variable scopes the catalog was asked for. */
const variableScopes: unknown[] = [];

const ORGANIZATION = {
  id: DEFAULT_ORGANIZATION_ID,
  slug: "default",
  name: "Default",
  createdAt: new Date("2026-12-26T10:00:00.000Z"),
  updatedAt: new Date("2026-12-26T10:00:00.000Z"),
};
// The M4 skeleton services on repositories that know the default organization only.
const authService = createAuthService({
  repositories: {
    organizations: { getDefault: async () => ORGANIZATION, get: async () => ORGANIZATION },
    instance: { get: async () => null },
    users: { hasOwner: async () => false },
  },
} as never);

/** Only what these tests reach; anything else fails loudly. */
const controlPlane = {
  auth: {
    ...authService,
    inspectInvitation: async () => {
      throw new AcornError("INVITATION_INVALID", "The invitation is unknown, expired or already used");
    },
  },
  audit: createAuditService({
    repositories: {
      auditEvents: {
        list: async () => {
          throw new AcornError("NOT_IMPLEMENTED", "auditEvents.list is not implemented yet");
        },
        record: async () => undefined,
      },
    },
    log: () => undefined,
  } as never),
  // The administrator token is decided without loading any subject: no repository is reached.
  authz: createAuthzService({ repositories: {}, store: {} } as never),
  catalog: {
    async createProject(input: { slug: string }) {
      if (input.slug === "taken") throw new AcornError("SLUG_TAKEN", 'The project slug "taken" is already used');
      return PROJECT;
    },
    async listVariables(scope: unknown) {
      variableScopes.push(scope);
      return { items: [] };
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
  // The Git service as far as the routes reach it; the webhook records what it receives.
  git: {
    previews: async () => ({ items: [] }),
    createTrigger: async () => {
      throw new AcornError("RESOURCE_NOT_FOUND", "Resource not found");
    },
    completeAppManifest: async () => {
      throw new AcornError("UNAUTHORIZED", "The manifest state is unknown, expired or already used");
    },
    async receiveWebhook(request: { headers: Headers; body: Uint8Array }) {
      webhooks.push({ event: request.headers.get("x-github-event"), body: new TextDecoder().decode(request.body) });
      return { status: "accepted" as const };
    },
  },
  // M5 (spec M5 3.1): the skeleton services of lots AA to AE.
  secrets: createSecretService({} as never),
  observability: createObservabilityService({} as never),
  notifications: createNotificationService({} as never),
  backups: createBackupService({} as never),
  certificates: createCertificateService({} as never),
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
        body: { code: "UNAUTHENTICATED" },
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
    // M3 (spec M3 4).
    for (const path of [
      "/api/v1/webhooks/github",
      "/api/v1/git/github/app/manifest",
      "/api/v1/git/github/app/callback",
      "/api/v1/git/github/app",
      "/api/v1/git/installations",
      "/api/v1/git/installations/{installationId}/repositories",
      "/api/v1/resources/{resourceId}/repository",
      "/api/v1/resources/{resourceId}/triggers",
      "/api/v1/triggers/{triggerId}",
      "/api/v1/projects/{projectId}/preview-policy",
      "/api/v1/projects/{projectId}/previews",
      "/api/v1/projects/{projectId}/previews/{pr}/approve",
      "/api/v1/projects/{projectId}/previews/{pr}",
    ])
      expect(paths).toContain(path);
    // M4 (spec M4 4.2).
    for (const path of [
      "/api/v1/auth/*",
      "/api/v1/auth-config",
      "/api/v1/bootstrap",
      "/api/v1/users/me",
      "/api/v1/users",
      "/api/v1/users/{userId}",
      "/api/v1/users/{userId}/project-roles",
      "/api/v1/invitations",
      "/api/v1/invitations/inspect",
      "/api/v1/invitations/accept",
      "/api/v1/invitations/{invitationId}",
      "/api/v1/tokens",
      "/api/v1/tokens/{tokenId}",
      "/api/v1/tokens/device",
      "/api/v1/tokens/device/token",
      "/api/v1/tokens/device/approve",
      "/api/v1/audit",
      // M4-E: the terminal session and its WebSocket (lot X).
      "/api/v1/resources/{resourceId}/terminal",
      "/api/v1/terminal",
    ])
      expect(paths).toContain(path);
    // M5 (spec M5 3.1): the 501 routes of lots AA to AE.
    for (const path of [
      "/api/v1/secret-providers",
      "/api/v1/secret-providers/{providerId}",
      "/api/v1/secret-providers/{providerId}/test",
      "/api/v1/secret-providers/{providerId}/bindings",
      "/api/v1/secret-providers/{providerId}/bindings/{bindingId}",
      "/api/v1/deployments/{deploymentId}/secrets",
      "/api/v1/edge/stats",
      "/api/v1/domains/{domainId}/stats",
      "/api/v1/notification-channels",
      "/api/v1/notification-channels/{channelId}",
      "/api/v1/notification-channels/{channelId}/test",
      "/api/v1/notification-rules",
      "/api/v1/notification-rules/{ruleId}",
      "/api/v1/projects/{projectId}/notification-rules",
      "/api/v1/backup-destinations",
      "/api/v1/backup-destinations/{destinationId}",
      "/api/v1/resources/{resourceId}/backup-policies",
      "/api/v1/backup-policies/{policyId}",
      "/api/v1/backup-policies/{policyId}/run",
      "/api/v1/backup-policies/{policyId}/runs",
      "/api/v1/backup-runs/{runId}",
      "/api/v1/backup-runs/{runId}/restore",
      "/api/v1/projects/{projectId}/preview-policy/seed",
      "/api/v1/domains/{domainId}/certificate",
    ])
      expect(paths).toContain(path);
    expect(paths).toHaveLength(82);
  });

  test("the M4 public routes need no token; without BETTER_AUTH_SECRET sign-in is UNSUPPORTED", async () => {
    const post = (path: string, body: unknown) =>
      new Request(`http://localhost/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const request of [
      new Request("http://localhost/api/v1/auth/get-session"),
      post("/auth/sign-in/email", { email: "ada@example.com", password: "x" }),
    ])
      expect(await problemFor(request)).toMatchObject({ status: 422, body: { code: "UNSUPPORTED" } });
    const config = await app().handle(new Request("http://localhost/api/v1/auth-config"));
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({
      emailPassword: false,
      passkeys: false,
      bootstrapRequired: true,
      providers: [],
    });
    expect(await problemFor(post("/bootstrap", { token: "short" }))).toMatchObject({ status: 422 });
    // A route-level 410: the invitation link is dead, whatever the reason.
    expect(await problemFor(post("/invitations/inspect", { token: "i".repeat(43) }))).toMatchObject({
      status: 410,
      body: { code: "INVITATION_INVALID", type: "invitation-invalid", title: "Invalid invitation" },
    });
  });

  test("the M4 users, tokens and audit routes are guarded", async () => {
    for (const path of ["/users", "/users/me", "/invitations", "/tokens", "/audit"])
      expect(await problemFor(new Request(`http://localhost/api/v1${path}`))).toMatchObject({
        status: 401,
        body: { code: "UNAUTHENTICATED" },
      });
    // The administrator token has no user, hence no personal API token.
    expect(await problemFor(new Request("http://localhost/api/v1/tokens", { headers: authorized }))).toMatchObject({
      status: 403,
      body: { code: "FORBIDDEN" },
    });
    expect(
      await problemFor(new Request("http://localhost/api/v1/audit?limit=10", { headers: authorized }))
    ).toMatchObject({ status: 501, body: { code: "NOT_IMPLEMENTED" } });
    expect(
      await problemFor(new Request("http://localhost/api/v1/audit?limit=1000", { headers: authorized }))
    ).toMatchObject({ status: 422 });
  });

  test("the M5 routes answer 501 until their lot implements them", async () => {
    const id = "0194d2f0-0000-7000-8000-0000000000aa";
    const requests = [
      new Request("http://localhost/api/v1/secret-providers", { headers: authorized }),
      new Request(`http://localhost/api/v1/deployments/${id}/secrets`, { headers: authorized }),
      new Request("http://localhost/api/v1/edge/stats", { headers: authorized }),
      new Request("http://localhost/api/v1/notification-channels", { headers: authorized }),
      new Request(`http://localhost/api/v1/resources/${id}/backup-policies`, { headers: authorized }),
      new Request(`http://localhost/api/v1/backup-runs/${id}/restore`, {
        method: "POST",
        headers: { ...authorized, "content-type": "application/json" },
        body: "{}",
      }),
      new Request(`http://localhost/api/v1/domains/${id}/certificate`, { headers: authorized }),
    ];
    for (const request of requests)
      // oxlint-disable-next-line no-await-in-loop -- one route after the other keeps failures readable
      expect(await problemFor(request)).toMatchObject({ status: 501, body: { code: "NOT_IMPLEMENTED" } });
    // Bodies are still validated before the lot's service is reached.
    const invalid = new Request("http://localhost/api/v1/backup-destinations", {
      method: "POST",
      headers: { ...authorized, "content-type": "application/json" },
      body: JSON.stringify({ name: "minio", settings: { kind: "ftp" } }),
    });
    expect(await problemFor(invalid)).toMatchObject({ status: 422 });
  });

  test("an authenticator that throws answers with its problem (an expired API token)", async () => {
    const expiring = createApp({
      corsOrigins: [],
      isDatabaseReady: async () => true,
      authenticator: {
        async authenticate() {
          throw new AcornError("TOKEN_EXPIRED", "The API token expired");
        },
      },
      controlPlane,
    });
    const response = await expiring.handle(new Request("http://localhost/api/v1/projects", { headers: authorized }));
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: "TOKEN_EXPIRED", type: "token-expired" });
  });

  test("/users/me describes the administrator token in the default organization", async () => {
    const response = await app().handle(new Request("http://localhost/api/v1/users/me", { headers: authorized }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      principal: { subject: "admin", kind: "admin", scopes: ["*"] },
      organization: {
        ...ORGANIZATION,
        createdAt: ORGANIZATION.createdAt.toISOString(),
        updatedAt: ORGANIZATION.updatedAt.toISOString(),
      },
    });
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

  test("the GitHub webhook needs no administrator token and receives the raw body", async () => {
    const body = '{"zen":"Keep it logically awesome.",  "hook_id": 1}';
    const response = await app().handle(
      new Request("http://localhost/api/v1/webhooks/github", {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": "sha256=00" },
        body,
      })
    );
    expect(response.status).toBe(202);
    // The exact bytes reach the service: the HMAC covers them, whitespace included.
    expect(webhooks.at(-1)).toEqual({ event: "ping", body });
  });

  test("the M3 routes are guarded and validated; the callback and the profile reach the services", async () => {
    const project = "0194d2f0-0000-7000-8000-000000000001";
    expect(await problemFor(new Request(`http://localhost/api/v1/projects/${project}/previews`))).toMatchObject({
      status: 401,
    });
    const previews = await app().handle(
      new Request(`http://localhost/api/v1/projects/${project}/previews`, { headers: authorized })
    );
    expect(await previews.json()).toEqual({ items: [] });
    const trigger = (body: unknown) =>
      new Request(`http://localhost/api/v1/resources/${project}/triggers`, {
        method: "POST",
        headers: { ...authorized, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(await problemFor(trigger({ kind: "commit", pattern: "main" }))).toMatchObject({ status: 422 });
    expect(await problemFor(trigger({ kind: "branch", pattern: "main" }))).toMatchObject({
      status: 404,
      body: { code: "RESOURCE_NOT_FOUND" },
    });
    // The manifest callback is reached by a browser, without the admin token: the state decides.
    expect(
      await problemFor(new Request("http://localhost/api/v1/git/github/app/callback?code=c&state=s"))
    ).toMatchObject({ status: 401, body: { code: "UNAUTHORIZED" } });
    const variables = `http://localhost/api/v1/environments/${project}/variables?profile=preview`;
    expect((await app().handle(new Request(variables, { headers: authorized }))).status).toBe(200);
    expect(variableScopes.at(-1)).toEqual({ environmentId: project, profile: "preview" });
    expect(
      (await problemFor(new Request(`${variables.replace("preview", "staging")}`, { headers: authorized }))).status
    ).toBe(422);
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
