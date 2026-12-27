import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LOCAL_SERVER_ID } from "@neotamia/ntacorn-contracts";
import { organizations, projects, variables } from "@neotamia/ntacorn-database";
import { eq } from "drizzle-orm";
import { createHarness, seed, slug, WHOAMI, type Harness } from "./harness";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

describe("projects and environments", () => {
  test("creating a project creates its production environment (I2)", async () => {
    const created = await h.api("POST", "/projects", { slug: slug("shop"), name: "Shop", description: "Store" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Shop", description: "Store", status: "active", defaults: {} });
    const environments = await h.api("GET", `/projects/${created.body.id}/environments`);
    expect(environments.body.items).toEqual([
      expect.objectContaining({ slug: "production", kind: "permanent", status: "active" }),
    ]);
    const listed = await h.api("GET", "/projects");
    expect(listed.body.items.map((project: { id: string }) => project.id)).toContain(created.body.id);
  });

  test("a slug is unique per parent (SLUG_TAKEN)", async () => {
    const name = slug("dup");
    expect((await h.api("POST", "/projects", { slug: name, name: "A" })).status).toBe(201);
    const again = await h.api("POST", "/projects", { slug: name, name: "B" });
    expect(again).toMatchObject({ status: 409, body: { code: "SLUG_TAKEN" } });

    const { project } = await seed(h);
    const staging = await h.api("POST", `/projects/${project.id}/environments`, { slug: "staging", name: "Staging" });
    expect(staging.status).toBe(201);
    const twice = await h.api("POST", `/projects/${project.id}/environments`, { slug: "staging", name: "Staging" });
    expect(twice).toMatchObject({ status: 409, body: { code: "SLUG_TAKEN" } });
  });

  test("environments are on the local server by default; an unknown serverId is not found", async () => {
    const { project } = await seed(h);
    const local = await h.api("POST", `/projects/${project.id}/environments`, {
      slug: "qa",
      name: "QA",
      serverId: LOCAL_SERVER_ID,
    });
    expect(local).toMatchObject({ status: 201, body: { serverId: LOCAL_SERVER_ID } });
    const remote = { serverId: Bun.randomUUIDv7() };
    const created = await h.api("POST", `/projects/${project.id}/environments`, {
      slug: "edge",
      name: "Edge",
      ...remote,
    });
    expect(created).toMatchObject({ status: 404, body: { code: "SERVER_NOT_FOUND" } });
    expect(await h.api("PATCH", `/environments/${local.body.id}`, remote)).toMatchObject({
      status: 404,
      body: { code: "SERVER_NOT_FOUND" },
    });
    const kept = await h.api("PATCH", `/environments/${local.body.id}`, { serverId: LOCAL_SERVER_ID });
    expect(kept).toMatchObject({ status: 200, body: { serverId: LOCAL_SERVER_ID } });
  });

  test("updates projects and environments, and answers 404 for unknown ids", async () => {
    const { project, environment } = await seed(h);
    const renamed = await h.api("PATCH", `/projects/${project.id}`, {
      name: "Shop 2",
      defaults: { strategy: "recreate" },
    });
    expect(renamed).toMatchObject({ status: 200, body: { name: "Shop 2", defaults: { strategy: "recreate" } } });
    const env = await h.api("PATCH", `/environments/${environment.id}`, { name: "Prod" });
    expect(env).toMatchObject({ status: 200, body: { name: "Prod", slug: "production" } });
    const missing = await h.api("GET", `/projects/${Bun.randomUUIDv7()}`);
    expect(missing).toMatchObject({ status: 404, body: { code: "PROJECT_NOT_FOUND", type: "project-not-found" } });
  });

  test("the production environment is only deleted with its project (I2)", async () => {
    const { environment } = await seed(h);
    const refused = await h.api("DELETE", `/environments/${environment.id}`);
    expect(refused).toMatchObject({ status: 403, body: { code: "FORBIDDEN" } });
  });

  test("instance settings are created once and editable", async () => {
    const settings = await h.api("GET", "/instance/settings");
    expect(settings.body).toMatchObject({ instanceId: h.instance.instanceId, baseDomain: "ntacorn.localhost" });
    const updated = await h.api("PATCH", "/instance/settings", { previewDomain: "preview.ntacorn.localhost" });
    expect(updated.body).toMatchObject({
      instanceId: h.instance.instanceId,
      previewDomain: "preview.ntacorn.localhost",
    });
    expect((await h.repositories.instance.ensure({ baseDomain: "other.localhost" })).instanceId).toBe(
      h.instance.instanceId
    );
  });
});

describe("resources", () => {
  test("an exposed resource gets its platform hostname (I10)", async () => {
    const { project, resource } = await seed(h);
    expect(resource).toMatchObject({
      slug: "web",
      type: "application",
      status: "idle",
      specVersion: 1,
      lastRevision: 0,
    });
    const domains = await h.api("GET", `/resources/${resource.id}/domains`);
    expect(domains.body.items).toEqual([
      expect.objectContaining({
        host: `web-production-${project.slug}.ntacorn.localhost`,
        origin: "platform",
        primary: false,
        certificate: { status: "pending" },
      }),
    ]);
  });

  test("PATCH needs the current specVersion (SPEC_VERSION_CONFLICT)", async () => {
    const { resource } = await seed(h);
    const updated = await h.api("PATCH", `/resources/${resource.id}`, { name: "Front" }, { "if-match": '"1"' });
    expect(updated).toMatchObject({ status: 200, body: { name: "Front", specVersion: 2 } });
    const stale = await h.api("PATCH", `/resources/${resource.id}`, { name: "Again" }, { "if-match": "1" });
    expect(stale).toMatchObject({ status: 412, body: { code: "SPEC_VERSION_CONFLICT" } });
    const missing = await h.api("PATCH", `/resources/${resource.id}`, { name: "Again" });
    expect(missing.status).toBe(422);
  });

  test("removing the exposure drops the platform domain, but never custom domains", async () => {
    const { resource } = await seed(h);
    const custom = await h.api("POST", `/resources/${resource.id}/domains`, { host: `${slug("shop")}.example.com` });
    expect(custom.status).toBe(201);
    const hidden = { type: "application", source: WHOAMI.source };
    const refused = await h.api("PATCH", `/resources/${resource.id}`, { spec: hidden }, { "if-match": "1" });
    expect(refused).toMatchObject({ status: 409, body: { code: "CONFIG_CONFLICT" } });
    expect((await h.api("DELETE", `/domains/${custom.body.id}`)).status).toBe(202);
    const unexposed = await h.api("PATCH", `/resources/${resource.id}`, { spec: hidden }, { "if-match": "1" });
    expect(unexposed.status).toBe(200);
    expect((await h.api("GET", `/resources/${resource.id}/domains`)).body.items).toEqual([]);
    // I10: no domain on an unexposed resource.
    const refusedDomain = await h.api("POST", `/resources/${resource.id}/domains`, {
      host: `${slug("x")}.example.com`,
    });
    expect(refusedDomain).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
  });

  test("an invalid spec is refused before it reaches the database", async () => {
    const { environment } = await seed(h);
    const invalid = await h.api("POST", `/environments/${environment.id}/resources`, {
      slug: "api",
      name: "API",
      spec: { ...WHOAMI, ports: [{ name: "http", containerPort: 8080, protocol: "http" }] },
    });
    expect(invalid).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
  });
});

describe("domains", () => {
  test("a host is attached to one resource of the instance (DOMAIN_TAKEN, I7)", async () => {
    const first = await seed(h);
    const second = await seed(h);
    const host = `${slug("shop")}.example.com`;
    expect((await h.api("POST", `/resources/${first.resource.id}/domains`, { host })).status).toBe(201);
    const taken = await h.api("POST", `/resources/${second.resource.id}/domains`, { host });
    expect(taken).toMatchObject({ status: 409, body: { code: "DOMAIN_TAKEN" } });
  });

  test("the hosts of the API and the web app cannot be attached (security review)", async () => {
    const { resource } = await seed(h);
    for (const host of ["acorn.example.test", "app.acorn.example.test"]) {
      const refused = await h.api("POST", `/resources/${resource.id}/domains`, { host });
      expect(refused).toMatchObject({ status: 409, body: { code: "DOMAIN_TAKEN" } });
    }
  });

  test("one primary domain per resource and redirects within the resource (I8, I9)", async () => {
    const { resource } = await seed(h);
    const a = `${slug("a")}.example.com`;
    const b = `${slug("b")}.example.com`;
    const primary = await h.api("POST", `/resources/${resource.id}/domains`, { host: a, primary: true, tls: "off" });
    expect(primary.body).toMatchObject({ host: a, primary: true, tls: "off", redirectPermanent: true });
    const second = await h.api("POST", `/resources/${resource.id}/domains`, { host: b, primary: true });
    expect(second).toMatchObject({ status: 409, body: { code: "PRIMARY_DOMAIN_CONFLICT" } });
    const outside = await h.api("POST", `/resources/${resource.id}/domains`, {
      host: b,
      redirectTo: "other.example.com",
    });
    expect(outside).toMatchObject({ status: 422, body: { code: "REDIRECT_INVALID" } });
    const redirect = await h.api("POST", `/resources/${resource.id}/domains`, { host: b, redirectTo: a });
    expect(redirect.body).toMatchObject({ host: b, redirectTo: a });
    // a cannot leave while b redirects to it, and cannot start a chain.
    expect((await h.api("DELETE", `/domains/${primary.body.id}`)).body.code).toBe("REDIRECT_INVALID");
    expect((await h.api("PATCH", `/domains/${primary.body.id}`, { redirectTo: b })).body.code).toBe("REDIRECT_INVALID");
    const cleared = await h.api("PATCH", `/domains/${redirect.body.id}`, { redirectTo: null, tls: null });
    expect(cleared.body.redirectTo).toBeUndefined();
    expect((await h.api("DELETE", `/domains/${primary.body.id}`)).status).toBe(202);
  });

  test("the platform domain follows the exposure and cannot be detached", async () => {
    const { resource } = await seed(h);
    const [platform] = (await h.api("GET", `/resources/${resource.id}/domains`)).body.items;
    const refused = await h.api("DELETE", `/domains/${platform.id}`);
    expect(refused).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
  });
});

describe("variables", () => {
  test("secret values are encrypted at rest, never returned, and kept when sent without a value", async () => {
    const { environment, resource } = await seed(h);
    const put = await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [
        { key: "LOG_LEVEL", value: "info" },
        { key: "API_TOKEN", value: "t0p-s3cret", isSecret: true },
      ],
    });
    expect(put.status).toBe(200);
    expect(put.body.items).toEqual([
      { key: "API_TOKEN", isSecret: true, profile: "default", updatedAt: expect.any(String) },
      { key: "LOG_LEVEL", value: "info", isSecret: false, profile: "default", updatedAt: expect.any(String) },
    ]);
    const [stored] = await h.database.db.select().from(variables).where(eq(variables.key, "API_TOKEN"));
    expect(stored?.value).toStartWith("enc:v1:");
    expect(stored?.value).not.toContain("t0p-s3cret");

    // The client resends the list it read: the secret comes back without its value.
    const kept = await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [
        { key: "LOG_LEVEL", value: "debug" },
        { key: "API_TOKEN", isSecret: true },
      ],
    });
    expect(kept.status).toBe(200);
    const resolved = await h.repositories.variables.resolve({ environmentId: environment.id, resourceId: resource.id });
    expect(resolved).toEqual([
      { key: "API_TOKEN", value: "t0p-s3cret", isSecret: true, level: "environment" },
      { key: "LOG_LEVEL", value: "debug", isSecret: false, level: "environment" },
    ]);

    const missing = await h.api("PUT", `/environments/${environment.id}/variables`, {
      variables: [{ key: "NEW_SECRET", isSecret: true }],
    });
    expect(missing).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
  });

  test("resource variables override nothing at their level and ACORN_ is reserved (I14)", async () => {
    const { resource } = await seed(h);
    const put = await h.api("PUT", `/resources/${resource.id}/variables`, {
      variables: [{ key: "PORT", value: "80" }],
    });
    expect(put.body.items).toEqual([expect.objectContaining({ key: "PORT", value: "80" })]);
    const reserved = await h.api("PUT", `/resources/${resource.id}/variables`, {
      variables: [{ key: "ACORN_DEPLOYMENT_ID", value: "x" }],
    });
    expect(reserved).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const twice = await h.api("PUT", `/resources/${resource.id}/variables`, {
      variables: [
        { key: "A", value: "1" },
        { key: "A", value: "2" },
      ],
    });
    expect(twice.status).toBe(422);
    expect((await h.api("GET", `/resources/${resource.id}/variables`)).body.items).toHaveLength(1);
  });
});

describe("orchestrated deletion (spec 2.5)", () => {
  test("a resource is marked deleting, removed from the runtime, then from the database", async () => {
    const { resource } = await seed(h);
    const accepted = await h.api("DELETE", `/resources/${resource.id}`);
    expect(accepted).toMatchObject({ status: 202, body: { status: "accepted" } });
    await h.controlPlane.idle();
    expect(h.removed.map(entry => entry.ref.resourceId)).toContain(resource.id);
    expect(h.removed.find(entry => entry.ref.resourceId === resource.id)?.volumes).toBe("per-retention");
    expect((await h.api("GET", `/resources/${resource.id}`)).status).toBe(404);
  });

  test("a project goes with its environments and resources", async () => {
    const { project, environment, resource } = await seed(h);
    await h.api("POST", `/projects/${project.id}/environments`, { slug: "staging", name: "Staging" });
    expect((await h.api("DELETE", `/projects/${project.id}`)).status).toBe(202);
    // Nothing new is created below a project being deleted.
    const late = await h.api("POST", `/projects/${project.id}/environments`, { slug: "late", name: "Late" });
    expect([404, 409]).toContain(late.status);
    await h.controlPlane.idle();
    expect((await h.api("GET", `/projects/${project.id}`)).status).toBe(404);
    expect((await h.api("GET", `/environments/${environment.id}`)).status).toBe(404);
    expect(h.removed.map(entry => entry.ref.resourceId)).toContain(resource.id);
  });
});

describe("secret providers across organizations (L8)", () => {
  test("a provider is bound to the projects of its own organization only", async () => {
    const created = await h.api("POST", "/secret-providers", {
      name: slug("doppler"),
      kind: "doppler",
      settings: { kind: "doppler", apiUrl: "https://doppler.test", token: "dp.st.l8" },
    });
    expect(created.status).toBe(201);
    // M4 has one organization through the API: a second one, and its project, are written directly.
    const other = Bun.randomUUIDv7();
    await h.database.db.insert(organizations).values({ id: other, slug: slug("other-org"), name: "Other" });
    const { project } = await seed(h);
    await h.database.db.update(projects).set({ orgId: other }).where(eq(projects.id, project.id));
    const scope = { kind: "doppler", project: "acorn", config: "prd" };
    const refused = await h.api("POST", `/secret-providers/${created.body.id}/bindings`, {
      projectId: project.id,
      scope,
    });
    expect(refused).toMatchObject({ status: 404, body: { code: "PROJECT_NOT_FOUND" } });
    expect((await h.api("GET", `/secret-providers/${created.body.id}/bindings`)).body.items).toEqual([]);

    const own = await seed(h);
    const bound = await h.api("POST", `/secret-providers/${created.body.id}/bindings`, {
      projectId: own.project.id,
      scope,
    });
    expect(bound.status).toBe(201);
  });
});
