import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { projectConfigEngine } from "@neotamia/ntacorn-core";
import { WHOAMI, createHarness, seed, slug, until, type Harness } from "./harness";

// Linked resources (NTA-83) through the real configuration engine: the API loads the targets of
// the bindings, the engine resolves them into the effective configuration and the deployed spec.

let h: Harness;
beforeAll(async () => {
  h = await createHarness({ config: projectConfigEngine });
  await h.worker.start();
});
afterAll(async () => {
  await h.close();
});

const DATABASE = {
  type: "container",
  source: { kind: "image", image: "postgres:18" },
  ports: [{ name: "pg", containerPort: 5432, protocol: "tcp" }],
} as const;

async function resource(environmentId: string, slugValue: string, spec: object) {
  const created = await h.api("POST", `/environments/${environmentId}/resources`, {
    slug: slugValue,
    name: slugValue,
    spec,
  });
  expect(created.status).toBe(201);
  return created.body;
}

describe("linked resources (NTA-83)", () => {
  test("a binding injects the host and port of its target into the deployment", async () => {
    const { environment } = await seed(h);
    const db = await resource(environment.id, "main-db", DATABASE);
    const api = await resource(environment.id, "api", { ...WHOAMI, bindings: [{ resourceId: db.id }] });

    const view = await h.api("GET", `/resources/${api.id}/effective-config`);
    expect(view.status).toBe(200);
    expect(view.body.config.bindings).toEqual([
      { resourceId: db.id, prefix: "MAIN_DB", host: "main-db.production", port: 5432 },
    ]);

    const queued = await h.api("POST", `/resources/${api.id}/deployments`, { trigger: "cli" });
    await until(async () => (await h.api("GET", `/deployments/${queued.body.id}`)).body.status === "active");
    const detail = (await h.api("GET", `/deployments/${queued.body.id}`)).body;
    expect(detail.spec.services[0].env).toEqual(
      expect.arrayContaining([
        { name: "MAIN_DB_HOST", value: "main-db.production" },
        { name: "MAIN_DB_PORT", value: "5432" },
      ])
    );
    const after = (await h.api("GET", `/resources/${api.id}/effective-config`)).body;
    expect(after.pendingChanges).toBe(false);
  });

  test("a target outside the environment or a conflicting variable is refused with its path", async () => {
    const { project, environment } = await seed(h);
    const staging = await h.api("POST", `/projects/${project.id}/environments`, { slug: slug("staging"), name: "S" });
    const elsewhere = await resource(staging.body.id, "db", DATABASE);
    const outside = await resource(environment.id, "api", { ...WHOAMI, bindings: [{ resourceId: elsewhere.id }] });
    const refused = await h.api("GET", `/resources/${outside.id}/effective-config`);
    expect(refused).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    expect(refused.body.detail).toContain("is not in the environment");

    const db = await resource(environment.id, "db", DATABASE);
    const clash = await resource(environment.id, "jobs", { ...WHOAMI, bindings: [{ resourceId: db.id }] });
    await h.api("PUT", `/resources/${clash.id}/variables`, { variables: [{ key: "DB_HOST", value: "manual" }] });
    const conflict = await h.api("GET", `/resources/${clash.id}/effective-config`);
    expect(conflict).toMatchObject({ status: 409, body: { code: "CONFIG_CONFLICT" } });
    expect(conflict.body.detail).toContain("DB_HOST is already defined as a variable");
  });
});
