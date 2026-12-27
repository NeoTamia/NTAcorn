import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Principal } from "@neotamia/ntacorn-contracts";
import { auditEvents } from "@neotamia/ntacorn-database";
import { TEST_PRINCIPALS, projectMember } from "@neotamia/ntacorn-test-utils";
import { sql } from "drizzle-orm";
import { firstOf } from "@/auth/compose";
import { createStaticTokenAuthenticator } from "@/auth/static-token";
import { TOKEN, createHarness, seed, slug, until, type Harness } from "./harness";

// The guard and the audit log on PostgreSQL (spec M4 4.3, criteria 6 and 8): real repositories,
// subjects loaded from the database, events read back through GET /audit.

/** Principals by bearer token, filled once the project they hold a role on exists. */
const principals = new Map<string, Principal>();
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const SECRET_VALUE = "integration-secret-value-that-must-not-leak";

let h: Harness;
let seeded: Awaited<ReturnType<typeof seed>>;
let previewResource: { id: string };

beforeAll(async () => {
  h = await createHarness({
    authenticator: firstOf(
      {
        async authenticate(request) {
          const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
          return principals.get(token) ?? null;
        },
      },
      createStaticTokenAuthenticator(TOKEN)
    ),
  });
  await h.worker.start();
  seeded = await seed(h);
  const projectId = seeded.project.id;
  // A preview environment of the project, as the preview engine creates it (M3).
  const created = await h.api("POST", `/projects/${projectId}/environments`, { slug: "pr-7", name: "PR 7" });
  const web = await h.api("POST", `/environments/${created.body.id}/resources`, {
    slug: "web",
    name: "Web",
    spec: seeded.resource.spec,
  });
  if (web.status !== 201) throw new Error(`Seeding the preview failed: ${JSON.stringify(web.body)}`);
  previewResource = web.body;
  await h.database.db.execute(
    sql`update environments set kind = 'preview', preview = jsonb_build_object('pullRequest', 7, 'ref', 'feature', 'sha', 'abcdef1') where id = ${created.body.id}`
  );
  principals.set("viewer", projectMember("viewer", { projectId }));
  principals.set("deployer", projectMember("deployer", { projectId }));
  principals.set(
    "preview-deployer",
    projectMember("deployer", { projectId, conditions: { environmentKinds: ["preview"] } })
  );
  principals.set("admin-user", TEST_PRINCIPALS.admin);
  principals.set("owner-user", TEST_PRINCIPALS.owner);
});
afterAll(async () => {
  await h.close();
});

const audit = async (query: string) => {
  await h.controlPlane.audit.idle();
  return (await h.api("GET", `/audit?${query}`)).body;
};

describe("authorization on PostgreSQL", () => {
  test("a viewer's deployment is refused with 403 and audited as authz.denied", async () => {
    const refused = await h.api(
      "POST",
      `/resources/${seeded.resource.id}/deployments`,
      { trigger: "cli" },
      bearer("viewer")
    );
    expect(refused).toMatchObject({
      status: 403,
      body: { code: "FORBIDDEN", detail: "Not allowed to deploy Resource" },
    });
    const { items } = await audit(`action=authz.denied&targetId=${seeded.resource.id}`);
    expect(items).toEqual([
      expect.objectContaining({
        actor: expect.objectContaining({ subject: principals.get("viewer")?.subject, kind: "user" }),
        action: "authz.denied",
        outcome: "denied",
        target: { type: "Resource", id: seeded.resource.id },
        data: { route: "POST /api/v1/resources/:resourceId/deployments", capability: "deploy" },
      }),
    ]);
  });

  test("a viewer reads its project and nothing else", async () => {
    const other = await h.api("POST", "/projects", { slug: slug("other"), name: "Other" });
    const listed = await h.api("GET", "/projects", undefined, bearer("viewer"));
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((project: { id: string }) => project.id)).toEqual([seeded.project.id]);
    expect((await h.api("GET", `/projects/${other.body.id}`, undefined, bearer("viewer"))).status).toBe(403);
    expect((await h.api("GET", `/resources/${seeded.resource.id}`, undefined, bearer("viewer"))).status).toBe(200);
    // The administrator token still lists every project.
    expect((await h.api("GET", "/projects")).body.items.length).toBeGreaterThanOrEqual(2);
  });

  test("a deployer limited to previews cannot deploy production, and deploys its previews", async () => {
    const production = await h.api(
      "POST",
      `/resources/${seeded.resource.id}/deployments`,
      { trigger: "cli" },
      bearer("preview-deployer")
    );
    expect(production).toMatchObject({ status: 403, body: { code: "FORBIDDEN" } });

    const deployed = await h.api(
      "POST",
      `/resources/${previewResource.id}/deployments`,
      { trigger: "cli" },
      bearer("preview-deployer")
    );
    expect(deployed).toMatchObject({
      status: 202,
      body: { status: "queued", triggeredBy: principals.get("preview-deployer")?.subject },
    });
    // It still reads the production resource it may not deploy.
    expect((await h.api("GET", `/resources/${seeded.resource.id}`, undefined, bearer("preview-deployer"))).status).toBe(
      200
    );
    // A deployer without conditions deploys production.
    const allowed = await h.api(
      "POST",
      `/resources/${seeded.resource.id}/deployments`,
      { trigger: "cli" },
      bearer("deployer")
    );
    expect(allowed.status).toBe(202);
    await until(async () => (await h.api("GET", `/deployments/${allowed.body.id}`)).body.status === "active");
  });

  test("an organization admin passes, and gets the 404 of what does not exist", async () => {
    const missing = "01a2b215-0000-7000-8000-0000000fffff";
    expect(await h.api("GET", `/resources/${missing}`, undefined, bearer("admin-user"))).toMatchObject({
      status: 404,
      body: { code: "RESOURCE_NOT_FOUND" },
    });
    // A project member gets 403 instead: it learns nothing about other ids.
    expect((await h.api("GET", `/resources/${missing}`, undefined, bearer("viewer"))).status).toBe(403);
  });
});

describe("audit log on PostgreSQL", () => {
  test("sensitive actions are audited, without any secret", async () => {
    const { resource, environment } = await seed(h);
    const variables = await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [
        { key: "DATABASE_PASSWORD", value: SECRET_VALUE, isSecret: true },
        { key: "PLAIN", value: "visible" },
      ],
    });
    expect(variables.status).toBe(200);
    const server = await h.api("POST", "/servers", { slug: slug("node"), name: "Node" });
    expect(server.status).toBe(201);
    const deployment = await h.api("POST", `/resources/${resource.id}/deployments`, { trigger: "cli" });
    await until(async () => (await h.api("GET", `/deployments/${deployment.body.id}`)).body.status === "active");
    expect((await h.api("PATCH", "/instance/settings", { auth: { registrationEnabled: false } })).status).toBe(200);
    expect((await h.api("DELETE", `/servers/${server.body.server.id}`)).status).toBe(202);

    await h.controlPlane.idle();
    const { items } = await audit("actor=admin&limit=500");
    const actions = items.map((event: { action: string }) => event.action);
    for (const action of [
      "variables.updated",
      "server.created",
      "deployment.created",
      "instance.updated",
      "server.removed",
    ])
      expect(actions).toContain(action);
    expect(items.find((event: { action: string }) => event.action === "deployment.created")).toMatchObject({
      actor: { subject: "admin", kind: "admin" },
      outcome: "success",
      target: { type: "Resource", id: resource.id },
      data: { status: 202, resultId: deployment.body.id },
    });

    // Nothing secret anywhere in the table: no variable value, join token or bearer token.
    const rows = JSON.stringify(await h.database.db.select().from(auditEvents));
    for (const secret of [SECRET_VALUE, "visible", server.body.joinToken, TOKEN]) expect(rows).not.toContain(secret);
  });

  test("GET /audit pages with nextCursor and filters by actor, action, target and date", async () => {
    const before = new Date().toISOString();
    for (let index = 0; index < 3; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- in order, so that the page order is known
      await h.api("POST", "/projects", { slug: slug(`paged-${index}`), name: `Paged ${index}` });
    await h.controlPlane.audit.idle();

    const first = await audit(`action=project.created&from=${before}&limit=2`);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe(first.items[1].id);
    const second = await audit(`action=project.created&from=${before}&limit=2&before=${first.nextCursor}`);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    const ids = [...first.items, ...second.items].map((event: { data: { resultId: string } }) => event.data.resultId);
    expect(new Set(ids).size).toBe(3);

    // A creation targets what it created.
    const [newest] = first.items;
    expect(newest.target).toEqual({ type: "Project", id: newest.data.resultId });
    expect((await audit(`targetType=Project&targetId=${newest.target.id}`)).items).toEqual([newest]);
    expect((await audit(`targetType=Server&targetId=${newest.target.id}`)).items).toEqual([]);
    expect((await audit(`actor=${principals.get("viewer")?.subject}&action=project.created`)).items).toEqual([]);
    expect((await audit(`action=project.created&to=${before}&from=${before}`)).items).toEqual([]);
    expect((await h.api("GET", "/audit?from=yesterday")).status).toBe(422);
  });

  test("only who may read the audit log reads it", async () => {
    expect((await h.api("GET", "/audit", undefined, bearer("viewer"))).status).toBe(403);
    expect((await h.api("GET", "/audit", undefined, bearer("admin-user"))).status).toBe(200);
  });
});

describe("secret providers below manageInstance (L9)", () => {
  test("only owners read a provider's endpoint and its bindings; URLs carry no credentials", async () => {
    const withUserinfo = await h.api("POST", "/secret-providers", {
      name: slug("vault-userinfo"),
      kind: "vault",
      settings: { kind: "vault", address: "https://user:pass@vault.test", auth: { method: "token", token: "t" } },
    });
    expect(withUserinfo).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const created = await h.api("POST", "/secret-providers", {
      name: slug("vault"),
      kind: "vault",
      settings: { kind: "vault", address: "https://vault.test:8200", auth: { method: "token", token: "t" } },
    });
    expect(created).toMatchObject({ status: 201, body: { endpoint: "https://vault.test:8200" } });
    const id = created.body.id as string;
    const bound = await h.api("POST", `/secret-providers/${id}/bindings`, {
      projectId: seeded.project.id,
      scope: { kind: "vault", path: "shop/production" },
    });
    expect(bound.status).toBe(201);

    for (const who of ["viewer", "admin-user"]) {
      const listed = await h.api("GET", "/secret-providers", undefined, bearer(who));
      const mine = listed.body.items.find((provider: { id: string }) => provider.id === id);
      expect([who, mine?.name]).toEqual([who, created.body.name]);
      expect([who, mine?.endpoint]).toEqual([who, undefined]);
      const read = await h.api("GET", `/secret-providers/${id}`, undefined, bearer(who));
      expect([who, read.status, read.body.endpoint]).toEqual([who, 200, undefined]);
      const bindings = await h.api("GET", `/secret-providers/${id}/bindings`, undefined, bearer(who));
      expect([who, bindings.status]).toEqual([who, 403]);
    }
    const owner = await h.api("GET", `/secret-providers/${id}`, undefined, bearer("owner-user"));
    expect(owner.body.endpoint).toBe("https://vault.test:8200");
    const ownerBindings = await h.api("GET", `/secret-providers/${id}/bindings`, undefined, bearer("owner-user"));
    expect(ownerBindings.body.items).toHaveLength(1);
  });
});
