import { describe, expect, test } from "bun:test";
import {
  AcornError,
  EffectiveConfigSchema,
  parseWith,
  type DeploymentContext,
  type LinkedResource,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { WHOAMI } from "@neotamia/ntacorn-test-utils";
import { databaseUrlSecretRef, deriveDeploymentSpec, resolveInheritance, specHash } from "@/index";
import { IDS, context, deriveInput } from "./helpers";

const DB_ID = "01940000-0000-7000-8000-0000000000d1";
const CACHE_ID = "01940000-0000-7000-8000-0000000000c1";
const OTHER_ENVIRONMENT = "01940000-0000-7000-8000-0000000000e2";

const database: LinkedResource = {
  id: DB_ID,
  slug: "main-db",
  environmentId: IDS.environmentId,
  spec: { type: "database", engine: "postgres", version: "18" },
};
const cache: LinkedResource = {
  id: CACHE_ID,
  slug: "cache",
  environmentId: IDS.environmentId,
  spec: { type: "cache", engine: "valkey", version: "8" },
};

function bound(bindings: { resourceId: string; alias?: string }[], overrides: Partial<DeploymentContext> = {}) {
  const spec = { ...WHOAMI, bindings } as ResourceSpec;
  return context(spec, { linkedResources: [database, cache], ...overrides });
}

function refusal(ctx: DeploymentContext): AcornError {
  try {
    resolveInheritance(ctx);
  } catch (error) {
    if (error instanceof AcornError) return error;
    throw error;
  }
  throw new Error("expected an AcornError");
}

const env = (ctx: DeploymentContext) => {
  const { config } = resolveInheritance(ctx);
  return deriveDeploymentSpec(deriveInput(config, ctx)).services[0]?.env ?? [];
};

describe("bindings (NTA-83)", () => {
  test("inject the internal alias and the port of each target, prefixed by its slug", () => {
    const ctx = bound([{ resourceId: DB_ID }, { resourceId: CACHE_ID, alias: "jobs-queue" }]);
    const { config } = resolveInheritance(ctx);
    expect(config.bindings).toEqual([
      { resourceId: CACHE_ID, prefix: "JOBS_QUEUE", host: "cache.production", port: 6379 },
      {
        resourceId: DB_ID,
        prefix: "MAIN_DB",
        host: "main-db.production",
        port: 5432,
        secrets: [
          { name: "MAIN_DB_URL", secretRef: databaseUrlSecretRef(DB_ID) },
          { name: "DATABASE_URL", secretRef: databaseUrlSecretRef(DB_ID) },
        ],
      },
    ]);
    expect(config.sources["/bindings/0/prefix"]).toEqual({ kind: "ui" });
    expect(parseWith(EffectiveConfigSchema, undefined, config).ok).toBe(true);
    expect(env(ctx)).toEqual(
      expect.arrayContaining([
        { name: "JOBS_QUEUE_HOST", value: "cache.production" },
        { name: "JOBS_QUEUE_PORT", value: "6379" },
        { name: "MAIN_DB_HOST", value: "main-db.production" },
        { name: "MAIN_DB_PORT", value: "5432" },
      ])
    );
  });

  test("give a postgres target's connection URL as secrets, never in the env (M5-J)", () => {
    const ctx = bound([{ resourceId: DB_ID }]);
    const { config } = resolveInheritance(ctx);
    const spec = deriveDeploymentSpec(deriveInput(config, ctx));
    const ref = { provider: "acorn", key: `resource/${DB_ID}/DATABASE_URL` };
    expect(spec.secrets).toEqual([
      { key: "DATABASE_URL", secretRef: ref, target: { kind: "env", name: "DATABASE_URL" } },
      { key: "MAIN_DB_URL", secretRef: ref, target: { kind: "env", name: "MAIN_DB_URL" } },
    ]);
    expect(spec.services[0]?.secrets).toEqual(["DATABASE_URL", "MAIN_DB_URL"]);
    expect(spec.services[0]?.env.map(entry => entry.name)).not.toContain("DATABASE_URL");
  });

  test("leave DATABASE_URL to the user, and to no database when several are bound", () => {
    const own = bound([{ resourceId: DB_ID }], {
      variables: [{ key: "DATABASE_URL", value: "postgres://elsewhere", isSecret: false, level: "resource" }],
    });
    const { config } = resolveInheritance(own);
    expect(config.bindings?.[0]?.secrets?.map(entry => entry.name)).toEqual(["MAIN_DB_URL"]);

    const replica: LinkedResource = { ...database, id: CACHE_ID, slug: "replica" };
    const two = bound([{ resourceId: DB_ID }, { resourceId: CACHE_ID }], { linkedResources: [database, replica] });
    const names = resolveInheritance(two)
      .config.bindings?.flatMap(binding => binding.secrets ?? [])
      .map(e => e.name);
    expect(names).toEqual(["MAIN_DB_URL", "REPLICA_URL"]);
  });

  test("take the exposed port, else the first declared one, and skip _PORT without any", () => {
    const api: LinkedResource = {
      id: DB_ID,
      slug: "api",
      environmentId: IDS.environmentId,
      spec: { ...WHOAMI, exposure: { http: { port: 8080 } }, ports: undefined } as ResourceSpec,
    };
    const worker: LinkedResource = {
      id: CACHE_ID,
      slug: "worker",
      environmentId: IDS.environmentId,
      spec: { type: "worker", source: { kind: "image", image: "busybox" } },
    };
    const names = env(bound([{ resourceId: DB_ID }, { resourceId: CACHE_ID }], { linkedResources: [api, worker] }));
    expect(names).toContainEqual({ name: "API_PORT", value: "8080" });
    expect(names).toContainEqual({ name: "WORKER_HOST", value: "worker.production" });
    expect(names.map(entry => entry.name)).not.toContain("WORKER_PORT");
  });

  test("keep the spec and its hash unchanged for a resource without bindings", () => {
    const plain = context(WHOAMI);
    const { config } = resolveInheritance({ ...plain, linkedResources: [database] });
    expect(config).not.toHaveProperty("bindings");
    const expected = resolveInheritance(plain).config;
    expect(specHash(deriveDeploymentSpec(deriveInput(config, plain)))).toBe(
      specHash(deriveDeploymentSpec(deriveInput(expected, plain)))
    );
  });

  test("refuse a missing target", () => {
    const error = refusal(bound([{ resourceId: DB_ID }], { linkedResources: [] }));
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", details: { path: "/resource/bindings/0/resourceId" } });
    expect(error.message).toContain("does not exist");
  });

  test("refuse a target outside the environment", () => {
    const elsewhere = { ...database, environmentId: OTHER_ENVIRONMENT };
    const error = refusal(bound([{ resourceId: DB_ID }], { linkedResources: [elsewhere] }));
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", details: { path: "/resource/bindings/0/resourceId" } });
    expect(error.message).toContain('not in the environment "production"');
  });

  test("refuse a binding to the resource itself", () => {
    const self: LinkedResource = { id: IDS.resourceId, slug: "web", environmentId: IDS.environmentId, spec: WHOAMI };
    const error = refusal(bound([{ resourceId: IDS.resourceId }], { linkedResources: [self] }));
    expect(error.message).toContain("itself");
  });

  test("refuse a name already defined as a user variable, at any level", () => {
    for (const level of ["environment", "resource"] as const) {
      const ctx = bound([{ resourceId: DB_ID }], {
        variables: [{ key: "MAIN_DB_PORT", value: "1", isSecret: false, level }],
      });
      const error = refusal(ctx);
      expect(error).toMatchObject({ code: "CONFIG_CONFLICT", details: { path: "/resource/bindings/0/resourceId" } });
      expect(error.message).toContain("MAIN_DB_PORT is already defined as a variable");
    }
  });

  test("refuse a reserved ACORN_ name and a name injected twice", () => {
    const reserved = refusal(bound([{ resourceId: DB_ID, alias: "acorn" }]));
    expect(reserved).toMatchObject({ code: "CONFIG_CONFLICT", details: { path: "/resource/bindings/0/alias" } });
    expect(reserved.message).toContain("ACORN_HOST uses the reserved ACORN_ prefix");

    const twice = refusal(
      bound([
        { resourceId: DB_ID, alias: "store" },
        { resourceId: CACHE_ID, alias: "store" },
      ])
    );
    expect(twice).toMatchObject({ code: "CONFIG_CONFLICT", details: { path: "/resource/bindings/1/alias" } });
  });

  test("refuse a prefix that is not a valid variable name", () => {
    const error = refusal(bound([{ resourceId: DB_ID, alias: "1db" }]));
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", details: { path: "/resource/bindings/0/alias" } });
  });
});
