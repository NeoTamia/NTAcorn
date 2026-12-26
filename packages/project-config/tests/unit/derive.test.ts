import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  DeploymentSpecSchema,
  LABELS,
  parseWith,
  validateDeploymentSpec,
  type DeploymentSpec,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { WHOAMI } from "@neotamia/ntacorn-test-utils";
import { canonicalJson, deriveDeploymentSpec, resolveInheritance, specHash } from "@/index";
import { DEPLOYMENT_ID, GIT_SHA, IDS, context, deriveInput } from "./helpers";
import { deriveScenario, scenarios } from "./scenarios";

const FIXTURES = join(import.meta.dir, "../fixtures/specs");
/** Set UPDATE_GOLDEN=1 to rewrite the fixtures after an intended change, then review the diff. */
const UPDATE = process.env.UPDATE_GOLDEN === "1";

/**
 * Pinned hashes of the golden specs. A change here means every deployed resource would show
 * pending changes (NTA-44): it must be intended.
 */
const PINNED_HASHES: Record<string, string> = {
  whoami: "2083a53bd5e0b72ef2cb6d146ee193621b58fe0ffffef8d3a10cdfbcfd1e3ed6",
  "git-preview": "e4f7ce1498538698c6ba0bd7f653c3b0987d1c072dee08c6bcd69ced2c2863e8",
  worker: "364657851114ebcebc721cd58d9b7e2e06c6ae0818c3197427aed3c64fab72f8",
};

function derive(spec: ResourceSpec = WHOAMI, change?: (ctx: ReturnType<typeof context>) => void, extra = {}) {
  const ctx = context(spec);
  change?.(ctx);
  const { config } = resolveInheritance(ctx);
  return deriveDeploymentSpec(deriveInput(config, ctx, extra));
}
const service = (spec: DeploymentSpec) => spec.services[0] as DeploymentSpec["services"][number];
const envOf = (spec: DeploymentSpec) =>
  Object.fromEntries(service(spec).env.map(entry => [entry.name, "value" in entry ? entry.value : entry.secretRef]));

describe("deriveDeploymentSpec: golden specs", () => {
  for (const scenario of scenarios()) {
    test(`${scenario.name} matches its fixture and pinned hash`, async () => {
      const spec = deriveDeploymentSpec(deriveScenario(scenario));
      const file = Bun.file(join(FIXTURES, `${scenario.name}.json`));
      if (UPDATE) await Bun.write(file, `${JSON.stringify(spec, null, 2)}\n`);
      // Compared in canonical form: bun fmt may rewrap the fixture, the pinned hash guards the bytes.
      expect(canonicalJson(spec)).toBe(canonicalJson(await file.json()));
      expect(specHash(spec)).toBe(PINNED_HASHES[scenario.name] as string);
    });

    test(`${scenario.name} is a valid DeploymentSpec`, () => {
      const spec = deriveDeploymentSpec(deriveScenario(scenario));
      expect(parseWith(DeploymentSpecSchema, validateDeploymentSpec, spec)).toEqual({ ok: true, value: spec });
    });
  }
});

describe("deriveDeploymentSpec: platform variables (NTA-25)", () => {
  test("injects the deployment id, revision, environment and URL of the primary host", () => {
    const spec = derive(WHOAMI, undefined, { revision: 3 });
    expect(envOf(spec)).toEqual({
      ACORN_DEPLOYMENT_ID: DEPLOYMENT_ID,
      ACORN_ENVIRONMENT: "production",
      ACORN_REVISION: "3",
      ACORN_URL: "https://web-production-shop.ntacorn.localhost",
    });
  });

  test("ACORN_GIT_SHA only when the source is Git", () => {
    expect(envOf(derive(WHOAMI, undefined, { gitSha: GIT_SHA })).ACORN_GIT_SHA).toBe(GIT_SHA);
    expect(envOf(derive())).not.toHaveProperty("ACORN_GIT_SHA");
  });

  test("ACORN_URL uses the primary domain, over http when its TLS is off", () => {
    const spec = derive(WHOAMI, ctx => {
      ctx.domains = [
        { host: "web-production-shop.ntacorn.localhost", origin: "platform" },
        { host: "shop.example.com", origin: "custom", primary: true, tls: "off" },
      ];
    });
    expect(envOf(spec).ACORN_URL).toBe("http://shop.example.com");
  });

  test("PREVIEW_URL only in a preview environment, overriding a user value", () => {
    const preview = derive(WHOAMI, ctx => {
      ctx.environment.kind = "preview";
      ctx.variables = [{ key: "PREVIEW_URL", value: "user", isSecret: false, level: "resource" }];
    });
    expect(envOf(preview).PREVIEW_URL).toBe("https://web-production-shop.ntacorn.localhost");
    expect(envOf(derive())).not.toHaveProperty("PREVIEW_URL");
  });

  test("no URL for a resource without edge", () => {
    const env = envOf(derive({ type: "worker", source: { kind: "image", image: "busybox" } }));
    expect(env).not.toHaveProperty("ACORN_URL");
  });

  test("platform values win over any ACORN_ entry left in the configuration", () => {
    const ctx = context(WHOAMI);
    const { config } = resolveInheritance(ctx);
    config.variables = [
      { name: "ACORN_REVISION", value: "999" },
      { name: "ACORN_OTHER", value: "x" },
    ];
    const env = envOf(deriveDeploymentSpec(deriveInput(config, ctx)));
    expect(env.ACORN_REVISION).toBe("1");
    expect(env).not.toHaveProperty("ACORN_OTHER");
  });

  test("variables are sorted by code unit, not by locale", () => {
    const spec = derive(WHOAMI, ctx => {
      ctx.variables = ["b", "B", "_a", "a"].map(key => ({ key, value: key, isSecret: false, level: "resource" }));
    });
    expect(service(spec).env.map(entry => entry.name)).toEqual([
      "ACORN_DEPLOYMENT_ID",
      "ACORN_ENVIRONMENT",
      "ACORN_REVISION",
      "ACORN_URL",
      "B",
      "_a",
      "a",
      "b",
    ]);
  });
});

describe("deriveDeploymentSpec: services, networks and volumes", () => {
  test("the image ref is never combined with the digest (a local image id for local builds)", () => {
    const spec = derive(WHOAMI, undefined, {
      artifact: { imageRef: "acorn.local/x:y", imageDigest: `sha256:${"cd".repeat(32)}` },
    });
    expect(service(spec).image).toEqual({ ref: "acorn.local/x:y", digest: `sha256:${"cd".repeat(32)}` });
  });

  test("an exposed port without declared ports becomes an http port", () => {
    const spec = derive({
      type: "application",
      source: { kind: "image", image: "nginx" },
      exposure: { http: { port: 8080 } },
    });
    expect(service(spec).ports).toEqual([{ name: "http", containerPort: 8080, protocol: "http" }]);
    expect(service(spec).edge?.servicePort).toBe(8080);
  });

  test("an http health check without a port gets the exposed port, with timing defaults", () => {
    const spec = derive({ ...WHOAMI, healthCheck: { type: "http", path: "/health" } } as ResourceSpec);
    expect(service(spec).healthCheck).toEqual({
      type: "http",
      path: "/health",
      port: 80,
      interval: "10s",
      timeout: "5s",
      startPeriod: "10s",
      retries: 3,
    });
  });

  test("environment scope: environment network, both aliases, environment label", () => {
    const spec = derive();
    expect(spec.networks).toEqual([
      expect.objectContaining({
        key: "app",
        name: `acorn-e-${IDS.environmentId.replaceAll("-", "")}`,
        scope: "environment",
      }),
    ]);
    expect(spec.networks[0]?.labels[LABELS.environment]).toBe(IDS.environmentId);
    expect(service(spec).networks).toEqual([{ key: "app", aliases: ["web.production", "web"] }]);
  });

  test("project scope: project network without environment label, qualified alias only", () => {
    const spec = derive(WHOAMI, ctx => (ctx.project.defaults = { network: { scope: "project" } }));
    expect(spec.networks[0]?.name).toBe(`acorn-p-${IDS.projectId.replaceAll("-", "")}`);
    expect(spec.networks[0]?.labels).not.toHaveProperty(LABELS.environment);
    expect(service(spec).networks).toEqual([{ key: "app", aliases: ["web.production"] }]);
  });

  test.each([
    ["permanent", "application", undefined, "retain"],
    ["preview", "application", undefined, "delete"],
    ["preview", "application", "retain", "retain"],
    ["permanent", "application", "delete", "delete"],
  ] as const)("a volume in a %s environment of an %s (retention %s) is %s", (kind, type, retention, expected) => {
    const spec = derive(
      {
        type,
        source: { kind: "image", image: "x" },
        volumes: [{ name: "data", mountPath: "/data", ...(retention ? { retention } : {}) }],
      },
      ctx => (ctx.environment.kind = kind)
    );
    expect(spec.volumes).toEqual([
      expect.objectContaining({
        key: "data",
        name: `acorn-v-${IDS.resourceId.replaceAll("-", "")}-data`,
        retention: expected,
      }),
    ]);
    expect(spec.volumes[0]?.labels[LABELS.volumeRetention]).toBe(expected);
    expect(spec.volumes[0]?.labels).not.toHaveProperty(LABELS.deployment);
    expect(service(spec).volumes).toEqual([{ key: "data", mountPath: "/data" }]);
  });

  test("user labels are kept, edge and reserved labels dropped, acorn labels always present", () => {
    const spec = derive({
      ...WHOAMI,
      labels: { team: "a", caddy: "x", "caddy_1.reverse_proxy": "y", "caddy.tls": "z", [LABELS.instance]: "other" },
    } as ResourceSpec);
    const labels = service(spec).labels;
    expect(labels.team).toBe("a");
    expect(Object.keys(labels).filter(key => key.startsWith("caddy"))).toEqual([]);
    expect(labels[LABELS.instance]).toBe(IDS.instanceId);
    expect(labels[LABELS.managed]).toBe("true");
    expect(labels[LABELS.revision]).toBe("1");
  });

  test("a resource that is not exposed gets no edge (I10)", () => {
    const spec = derive({ ...WHOAMI, exposure: undefined } as ResourceSpec, ctx => (ctx.domains = []));
    expect(service(spec)).not.toHaveProperty("edge");
  });

  test("an exposed resource without any domain gets no edge", () => {
    const spec = derive(WHOAMI, ctx => (ctx.domains = []));
    expect(service(spec)).not.toHaveProperty("edge");
    expect(envOf(spec)).not.toHaveProperty("ACORN_URL");
  });

  test("defaults: restart unless-stopped, no limits, no secrets", () => {
    const spec = derive();
    expect(service(spec).restart).toBe("unless-stopped");
    expect(service(spec)).not.toHaveProperty("limits");
    expect(spec.secrets).toEqual([]);
    expect(service(spec).secrets).toEqual([]);
  });

  test("a secret variable is a secret of the spec, a reference, never its value (M5-A)", () => {
    const spec = derive(WHOAMI, ctx => {
      ctx.variables = [{ key: "TOKEN", value: "do-not-leak", isSecret: true, level: "resource" }];
    });
    expect(spec.secrets).toEqual([
      {
        key: "TOKEN",
        secretRef: { provider: "acorn", key: `resource/${IDS.resourceId}/TOKEN` },
        target: { kind: "env", name: "TOKEN" },
      },
    ]);
    expect(service(spec).secrets).toEqual(["TOKEN"]);
    expect(envOf(spec)).not.toHaveProperty("TOKEN");
    expect(JSON.stringify(spec)).not.toContain("do-not-leak");
    expect(parseWith(DeploymentSpecSchema, validateDeploymentSpec, spec).ok).toBe(true);
  });

  test("a provider secret keeps its reference and a mount path makes it a file (M5)", () => {
    const vault = { provider: "01940000-0000-7000-8000-00000000000a", key: "shop/db", version: "3" };
    const spec = derive(WHOAMI, ctx => {
      ctx.variables = [
        { key: "DB_PASSWORD", value: "", isSecret: true, level: "environment", secretRef: vault },
        { key: "TLS_KEY", value: "x", isSecret: true, level: "resource", mountPath: "/run/secrets/tls.key" },
      ];
    });
    expect(spec.secrets).toEqual([
      { key: "DB_PASSWORD", secretRef: vault, target: { kind: "env", name: "DB_PASSWORD" } },
      {
        key: "TLS_KEY",
        secretRef: { provider: "acorn", key: `resource/${IDS.resourceId}/TLS_KEY` },
        target: { kind: "file", path: "/run/secrets/tls.key" },
      },
    ]);
    expect(service(spec).secrets).toEqual(["DB_PASSWORD", "TLS_KEY"]);
  });

  test("a postgres database gets its port, a retained data volume, PGDATA and pg_isready (M5-J)", () => {
    const database: ResourceSpec = { type: "database", engine: "postgres", version: "17" };
    const spec = derive(database, undefined, { artifact: { imageRef: "postgres:17" } });
    expect(service(spec).image.ref).toBe("postgres:17");
    expect(service(spec).ports).toEqual([{ name: "postgres", containerPort: 5432, protocol: "tcp" }]);
    expect(service(spec).volumes).toEqual([{ key: "data", mountPath: "/var/lib/postgresql/data" }]);
    expect(spec.volumes[0]?.retention).toBe("retain");
    expect(envOf(spec).PGDATA).toBe("/var/lib/postgresql/data/pgdata");
    expect(service(spec).healthCheck).toMatchObject({
      type: "command",
      command: ["pg_isready", "--username=postgres", "--quiet"],
    });
    expect(service(spec)).not.toHaveProperty("edge");
    expect(parseWith(DeploymentSpecSchema, validateDeploymentSpec, spec).ok).toBe(true);
  });
});

describe("deriveDeploymentSpec: determinism (I17)", () => {
  test("keys are sorted at every level", () => {
    const spec = deriveDeploymentSpec(deriveScenario(scenarios()[1] as ReturnType<typeof scenarios>[number]));
    expect(JSON.stringify(spec)).toBe(canonicalJson(spec));
  });

  test("the same inputs give the same bytes", () => {
    for (const scenario of scenarios()) {
      const one = JSON.stringify(deriveDeploymentSpec(deriveScenario(scenario)));
      const two = JSON.stringify(deriveDeploymentSpec(deriveScenario(scenario)));
      expect(one).toBe(two);
    }
  });

  test("deriving does not mutate its input", () => {
    const input = deriveScenario(scenarios()[1] as ReturnType<typeof scenarios>[number]);
    const copy = structuredClone(input);
    deriveDeploymentSpec(input);
    expect(input).toEqual(copy);
  });
});
