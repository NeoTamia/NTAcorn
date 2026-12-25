import { describe, expect, test } from "bun:test";
import {
  AcornError,
  EffectiveConfigSchema,
  parseWith,
  type DeploymentContext,
  type DeploymentStrategy,
  type InheritanceLevel,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { WHOAMI } from "@neotamia/ntacorn-test-utils";
import { resolveInheritance } from "@/index";
import { GIT_APP, IDS, PAAS, context } from "./helpers";

type Levels = { resource?: boolean; environment?: boolean; project?: boolean; instance?: boolean };

/** A context where only the given levels set a value. */
function withLevels<T>(
  levels: Levels,
  values: { resource: T; environment: T; project: T; instance: T },
  set: (ctx: DeploymentContext, level: keyof Levels, value: T) => void
): DeploymentContext {
  const ctx = context(WHOAMI);
  for (const level of ["resource", "environment", "project", "instance"] as const)
    if (levels[level]) set(ctx, level, values[level]);
  return ctx;
}

function expectAcornError(run: () => unknown, code: string, path?: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(AcornError);
    expect(error).toMatchObject({ code, ...(path === undefined ? {} : { details: { path } }) });
    return;
  }
  throw new Error("expected an AcornError");
}

function setStrategy(ctx: DeploymentContext, level: keyof Levels, value: DeploymentStrategy): void {
  if (level === "resource") ctx.resource.spec = { ...WHOAMI, strategy: value } as ResourceSpec;
  else if (level === "instance") ctx.instance.defaults = { ...ctx.instance.defaults, strategy: value };
  else ctx[level].defaults = { ...ctx[level].defaults, strategy: value };
}

describe("resolveInheritance: strategy on 4 levels", () => {
  const values = {
    resource: "start-first",
    environment: "recreate",
    project: "start-first",
    instance: "recreate",
  } as const satisfies Record<string, DeploymentStrategy>;

  test.each([
    [{ resource: true, environment: true, project: true, instance: true }, "start-first", { kind: "ui" }],
    [{ environment: true, project: true, instance: true }, "recreate", { kind: "inherited", level: "environment" }],
    [{ project: true, instance: true }, "start-first", { kind: "inherited", level: "project" }],
    [{ instance: true }, "recreate", { kind: "inherited", level: "instance" }],
  ])("levels %o give %s", (levels, strategy, source) => {
    const ctx = withLevels(levels, values, setStrategy);
    if (!levels.instance) throw new Error("the instance always sets a strategy");
    const { config } = resolveInheritance(ctx);
    expect(config.strategy).toBe(strategy as DeploymentStrategy);
    expect(config.sources["/strategy"]).toEqual(source as never);
  });
});

describe("resolveInheritance: limits on 4 levels, field by field", () => {
  test("each field comes from the most specific level that sets it", () => {
    const ctx = context(WHOAMI);
    ctx.resource.spec = { ...WHOAMI, limits: { cpus: 2 } } as ResourceSpec;
    ctx.environment.defaults = { limits: { memoryMb: 256 } };
    ctx.project.defaults = { limits: { cpus: 1, memoryMb: 512 } };
    ctx.instance.defaults = { ...ctx.instance.defaults, limits: { cpus: 0.5, memoryMb: 128 } };
    const { config } = resolveInheritance(ctx);
    expect(config.limits).toEqual({ cpus: 2, memoryMb: 256 });
    expect(config.sources["/limits/cpus"]).toEqual({ kind: "ui" });
    expect(config.sources["/limits/memoryMb"]).toEqual({ kind: "inherited", level: "environment" });
  });

  test.each([
    ["environment", { environment: { limits: { cpus: 3 } } }],
    ["project", { project: { limits: { cpus: 3 } } }],
    ["instance", { instance: { limits: { cpus: 3 } } }],
  ] as const)("a limit set only at the %s level is inherited from it", (level, defaults) => {
    const ctx = context(WHOAMI);
    if ("environment" in defaults) ctx.environment.defaults = defaults.environment;
    if ("project" in defaults) ctx.project.defaults = defaults.project;
    if ("instance" in defaults) ctx.instance.defaults = { ...ctx.instance.defaults, ...defaults.instance };
    const { config } = resolveInheritance(ctx);
    expect(config.limits).toEqual({ cpus: 3 });
    expect(config.sources["/limits/cpus"]).toEqual({ kind: "inherited", level: level as InheritanceLevel });
    expect(config.sources["/limits/memoryMb"]).toBeUndefined();
  });

  test("no limit anywhere leaves limits out", () => {
    const { config } = resolveInheritance(context(WHOAMI));
    expect(config).not.toHaveProperty("limits");
  });
});

/** TLS set differently at the environment, project and instance levels. */
function tlsContext(): DeploymentContext {
  const base = context(WHOAMI);
  base.environment.defaults = { tls: { strategy: "off" } };
  base.project.defaults = { tls: { strategy: "auto_dns01", dnsProvider: "cloudflare" } };
  base.instance.defaults = {
    ...base.instance.defaults,
    tls: { strategy: "wildcard_dns01", dnsProvider: "none", wildcardZone: "ntacorn.localhost" },
  };
  return base;
}

describe("resolveInheritance: TLS on 4 levels (domain, environment, project, instance)", () => {
  test("every TLS field resolves on its own, from the environment down", () => {
    const { config } = resolveInheritance(tlsContext());
    expect(config.tls).toEqual({ strategy: "off", dnsProvider: "cloudflare", wildcardZone: "ntacorn.localhost" });
    expect(config.sources["/tls/strategy"]).toEqual({ kind: "inherited", level: "environment" });
    expect(config.sources["/tls/dnsProvider"]).toEqual({ kind: "inherited", level: "project" });
    expect(config.sources["/tls/wildcardZone"]).toEqual({ kind: "inherited", level: "instance" });
  });

  test("a domain's own tls wins, the others get the resolved strategy", () => {
    const base = tlsContext();
    base.domains = [
      { host: "web-production-shop.ntacorn.localhost", origin: "platform" },
      { host: "shop.example.com", origin: "custom", tls: "auto_http01" },
    ];
    const { config } = resolveInheritance(base);
    expect(config.domains.map(domain => [domain.host, domain.tls])).toEqual([
      ["shop.example.com", "auto_http01"],
      ["web-production-shop.ntacorn.localhost", "off"],
    ]);
    expect(config.sources["/domains/0/tls"]).toEqual({ kind: "ui" });
    expect(config.sources["/domains/1/tls"]).toEqual({ kind: "inherited", level: "environment" });
  });

  test.each([
    ["project", { strategy: "off" as const }, undefined],
    ["instance", undefined, undefined],
  ])("without an environment value, the %s level applies", (level, project) => {
    const base = context(WHOAMI);
    if (project) base.project.defaults = { tls: project };
    const { config } = resolveInheritance(base);
    expect(config.sources["/tls/strategy"]).toEqual({ kind: "inherited", level: level as InheritanceLevel });
    expect(config.domains[0]?.tls).toBe(level === "project" ? "off" : "auto_http01");
  });

  test("auto_dns01 without a DNS provider is refused", () => {
    const base = context(WHOAMI);
    base.environment.defaults = { tls: { strategy: "auto_dns01" } };
    expectAcornError(() => resolveInheritance(base), "VALIDATION_ERROR", "/domains/0/tls");
  });
});

describe("resolveInheritance: network scope on 2 levels (project, instance)", () => {
  test("the project scope wins over the instance one", () => {
    const ctx = context(WHOAMI);
    ctx.project.defaults = { network: { scope: "project" } };
    const { config } = resolveInheritance(ctx);
    expect(config.networkScope).toBe("project");
    expect(config.sources["/networkScope"]).toEqual({ kind: "inherited", level: "project" });
  });

  test("the instance scope applies otherwise", () => {
    const ctx = context(WHOAMI);
    ctx.instance.defaults = { ...ctx.instance.defaults, network: { scope: "project" } };
    const { config } = resolveInheritance(ctx);
    expect(config.networkScope).toBe("project");
    expect(config.sources["/networkScope"]).toEqual({ kind: "inherited", level: "instance" });
  });

  test("an environment cannot choose its scope (NTA-80)", () => {
    const ctx = context(WHOAMI);
    // EnvironmentDefaults has no network field: a stray value read back from JSONB is ignored.
    (ctx.environment.defaults as Record<string, unknown>).network = { scope: "project" };
    expect(resolveInheritance(ctx).config.networkScope).toBe("environment");
  });
});

describe("resolveInheritance: domains", () => {
  test("domains are sorted by host whatever the order they come in", () => {
    const hosts = ["b.example.com", "a.example.com", "web-production-shop.ntacorn.localhost"];
    const one = context(WHOAMI, { domains: hosts.map(host => ({ host, origin: "custom" as const })) });
    const two = context(WHOAMI, { domains: hosts.toReversed().map(host => ({ host, origin: "custom" as const })) });
    expect(resolveInheritance(one).config).toEqual(resolveInheritance(two).config);
    expect(resolveInheritance(one).config.domains.map(domain => domain.host)).toEqual(hosts.toSorted());
  });

  test("a resource that is not exposed gets no domain (I10) and a warning", () => {
    const worker: ResourceSpec = { type: "worker", source: { kind: "image", image: "busybox" } };
    const ctx = context(worker, { domains: [{ host: "x.example.com", origin: "custom" }] });
    const { config, warnings } = resolveInheritance(ctx);
    expect(config.domains).toEqual([]);
    expect(warnings).toEqual([expect.objectContaining({ path: "/domains", severity: "warning" })]);
  });

  test.each([
    [
      "two primary domains",
      [
        { host: "a.example.com", origin: "custom", primary: true },
        { host: "b.example.com", origin: "custom", primary: true },
      ],
      "PRIMARY_DOMAIN_CONFLICT",
    ],
    [
      "a redirect outside the resource",
      [{ host: "a.example.com", origin: "custom", redirectTo: "elsewhere.example.com" }],
      "REDIRECT_INVALID",
    ],
    [
      "manual TLS without certificate",
      [{ host: "a.example.com", origin: "custom", tls: "manual" }],
      "VALIDATION_ERROR",
    ],
  ] as const)("refuses %s", (_, domains, code) => {
    expectAcornError(
      () => resolveInheritance(context(WHOAMI, { domains: domains as unknown as DeploymentContext["domains"] })),
      code
    );
  });
});

describe("resolveInheritance: variables", () => {
  const variables: DeploymentContext["variables"] = [
    { key: "LOG_LEVEL", value: "info", isSecret: false, level: "environment" },
    { key: "SHARED", value: "environment", isSecret: false, level: "environment" },
    { key: "SHARED", value: "resource", isSecret: false, level: "resource" },
    { key: "API_TOKEN", value: "s3cr3t-value", isSecret: true, level: "resource" },
    { key: "DB_PASSWORD", value: "pa55", isSecret: true, level: "environment" },
  ];

  test("resource variables override environment ones, sorted by name, secrets as references", () => {
    const { config } = resolveInheritance(context(WHOAMI, { variables }));
    expect(config.variables).toEqual([
      { name: "API_TOKEN", secretRef: { provider: "acorn", key: `resource/${IDS.resourceId}/API_TOKEN` } },
      { name: "DB_PASSWORD", secretRef: { provider: "acorn", key: `environment/${IDS.environmentId}/DB_PASSWORD` } },
      { name: "LOG_LEVEL", value: "info" },
      { name: "SHARED", value: "resource" },
    ]);
    expect(config.sources["/variables/2/value"]).toEqual({ kind: "inherited", level: "environment" });
    expect(config.sources["/variables/3/value"]).toEqual({ kind: "ui" });
    expect(config.sources["/variables/0/secretRef/key"]).toEqual({ kind: "ui" });
  });

  test("a secret value never reaches the effective configuration", () => {
    const text = JSON.stringify(resolveInheritance(context(WHOAMI, { variables })));
    expect(text).not.toContain("s3cr3t-value");
    expect(text).not.toContain("pa55");
  });

  test("the input order of variables does not matter", () => {
    const one = resolveInheritance(context(WHOAMI, { variables }));
    const two = resolveInheritance(context(WHOAMI, { variables: variables.toReversed() }));
    expect(one).toEqual(two);
  });

  test("ACORN_ variables are reserved: skipped with a warning", () => {
    const { config, warnings } = resolveInheritance(
      context(WHOAMI, { variables: [{ key: "ACORN_URL", value: "x", isSecret: false, level: "resource" }] })
    );
    expect(config.variables).toEqual([]);
    expect(warnings).toEqual([expect.objectContaining({ path: "/variables/ACORN_URL", severity: "warning" })]);
  });

  test("PREVIEW_URL set by a user in a preview environment is reported", () => {
    const ctx = context(WHOAMI, {
      variables: [{ key: "PREVIEW_URL", value: "x", isSecret: false, level: "environment" }],
    });
    ctx.environment.kind = "preview";
    expect(resolveInheritance(ctx).warnings).toEqual([
      expect.objectContaining({ path: "/variables/PREVIEW_URL", severity: "warning" }),
    ]);
  });

  test("a variable defined twice at one level is refused", () => {
    const twice = [
      { key: "A", value: "1", isSecret: false, level: "resource" },
      { key: "A", value: "2", isSecret: false, level: "resource" },
    ] as const;
    expectAcornError(() => resolveInheritance(context(WHOAMI, { variables: [...twice] })), "VALIDATION_ERROR");
  });
});

describe("resolveInheritance: paas.yaml and provenance", () => {
  test("merges paas.yaml and reports its conflicts", () => {
    const spec = { ...GIT_APP, healthCheck: { type: "tcp", port: 3000 } } as ResourceSpec;
    const { config, warnings } = resolveInheritance({ ...context(spec), paas: PAAS });
    expect(config.resource).toMatchObject({ healthCheck: { type: "http", path: "/health" } });
    expect(config.conflicts.map(conflict => conflict.path)).toEqual(["/resource/healthCheck"]);
    expect(config.sources["/resource/source/build/type"]).toEqual({ kind: "file", path: "/build/type" });
    expect(warnings).toEqual([]);
  });

  test("services entries named after no resource of the repository are warnings (Q7)", () => {
    const paas = { ...PAAS, services: { web: { port: 3000 }, admin: { port: 4000 } } };
    const { warnings } = resolveInheritance({ ...context(GIT_APP), paas });
    expect(warnings).toEqual([expect.objectContaining({ path: "/services/admin", severity: "warning" })]);
  });

  test("edge and reserved labels are reported, since the derivation drops them", () => {
    const spec = {
      ...WHOAMI,
      labels: { team: "a", caddy: "x", "caddy_0.tls": "y", "re.neotamia.acorn.managed": "no" },
    };
    const { warnings } = resolveInheritance(context(spec as ResourceSpec));
    expect(warnings.map(entry => [entry.path, entry.code])).toEqual([
      ["/resource/labels/caddy", "EDGE_LABEL_CONFLICT"],
      ["/resource/labels/caddy_0.tls", "EDGE_LABEL_CONFLICT"],
      ["/resource/labels/re.neotamia.acorn.managed", "VALIDATION_ERROR"],
    ]);
  });

  test("the effective configuration is valid and every source key is a pointer into it", () => {
    const ctx = context(GIT_APP, {
      variables: [{ key: "A", value: "1", isSecret: false, level: "environment" }],
    });
    ctx.project.defaults = { limits: { cpus: 1 } };
    const { config } = resolveInheritance({ ...ctx, paas: PAAS });
    expect(parseWith(EffectiveConfigSchema, undefined, config).ok).toBe(true);
    const json = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
    for (const path of Object.keys(config.sources)) {
      const value = path
        .slice(1)
        .split("/")
        .reduce<unknown>((node, segment) => (node as Record<string, unknown> | undefined)?.[segment], json);
      expect(value, path).toBeDefined();
    }
  });

  test("resolving is pure: the context is left untouched", () => {
    const ctx = { ...context(GIT_APP), paas: PAAS };
    const copy = structuredClone(ctx);
    resolveInheritance(ctx);
    expect(ctx).toEqual(copy);
  });
});
