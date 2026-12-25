import { describe, expect, test } from "bun:test";
import {
  AcornError,
  type ConfigFieldMeta,
  type FieldPrecedence,
  type PaasConfigV1,
  type ResourceSpec,
} from "@neotamia/ntacorn-contracts";
import { WHOAMI } from "@neotamia/ntacorn-test-utils";
import { configFieldMeta, mergeConfig, precedenceOf } from "@/index";
import { GIT_APP, PAAS } from "./helpers";

const FILE_HEALTH = PAAS.services?.web?.healthCheck;

describe("configFieldMeta (NTA-8)", () => {
  test("build and the services entry come from the file, everything else from the API", () => {
    expect(configFieldMeta).toEqual({
      "": "ui",
      "/resource/source/build": "file",
      "/resource/healthCheck": "file",
      "/resource/exposure/http/port": "file",
    });
    expect(Object.isFrozen(configFieldMeta)).toBe(true);
  });

  test.each([
    ["/resource/source/build", "file"],
    ["/resource/source/build/args/NODE_ENV", "file"],
    ["/resource/healthCheck/path", "file"],
    ["/resource/exposure/http/port", "file"],
    ["/resource/exposure/http/basicAuth/user", "ui"],
    ["/resource/healthCheckExtra", "ui"],
    ["/resource/source/repository/url", "ui"],
    ["/strategy", "ui"],
    ["", "ui"],
  ] as const)("precedence of %s is %s", (path, precedence) => {
    expect(precedenceOf(configFieldMeta, path)).toBe(precedence);
  });

  test("a table without a root entry falls back to ui", () => {
    expect(precedenceOf({ "/a": "file" }, "/b")).toBe("ui");
  });
});

describe("mergeConfig without paas.yaml", () => {
  test("keeps the API spec, every leaf sourced from the API, no conflict", () => {
    const result = mergeConfig({ ui: WHOAMI });
    expect(result.config).toEqual(WHOAMI);
    expect(result.conflicts).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.sources).toEqual({
      "/resource/exposure/http/port": { kind: "ui" },
      "/resource/ports/0/containerPort": { kind: "ui" },
      "/resource/ports/0/name": { kind: "ui" },
      "/resource/ports/0/protocol": { kind: "ui" },
      "/resource/source/image": { kind: "ui" },
      "/resource/source/kind": { kind: "ui" },
      "/resource/type": { kind: "ui" },
    });
  });

  test("leaves filled by schema defaults are sourced as defaults", () => {
    const spec = { ...WHOAMI, healthCheck: { type: "tcp", port: 80 } } as ResourceSpec;
    const result = mergeConfig({ ui: spec });
    expect(result.config).toMatchObject({ healthCheck: { type: "tcp", port: 80, interval: "10s", retries: 3 } });
    expect(result.sources["/resource/healthCheck/port"]).toEqual({ kind: "ui" });
    expect(result.sources["/resource/healthCheck/interval"]).toEqual({ kind: "default" });
    expect(result.sources["/resource/healthCheck/retries"]).toEqual({ kind: "default" });
  });

  test("does not mutate its input", () => {
    const spec = { ...WHOAMI, healthCheck: { type: "tcp", port: 80 } } as ResourceSpec;
    const copy = structuredClone(spec);
    mergeConfig({ ui: spec, file: PAAS, resourceSlug: "web" });
    expect(spec).toEqual(copy);
  });
});

describe("mergeConfig with paas.yaml (v1 table)", () => {
  test("the file provides build, health check and port; the API the rest", () => {
    const result = mergeConfig({ ui: GIT_APP, file: PAAS, resourceSlug: "web" });
    expect(result.config).toEqual({
      type: "application",
      source: {
        kind: "git",
        repository: { url: "https://example.com/shop/api.git", ref: "main" },
        build: { type: "dockerfile", dockerfile: "Dockerfile", context: "." },
      },
      exposure: { http: { port: 3000 } },
      healthCheck: FILE_HEALTH,
    } as ResourceSpec);
    expect(result.conflicts).toEqual([]);
    expect(result.sources).toEqual({
      "/resource/exposure/http/port": { kind: "file", path: "/services/web/port" },
      "/resource/healthCheck/interval": { kind: "file", path: "/services/web/healthCheck/interval" },
      "/resource/healthCheck/path": { kind: "file", path: "/services/web/healthCheck/path" },
      "/resource/healthCheck/retries": { kind: "file", path: "/services/web/healthCheck/retries" },
      "/resource/healthCheck/startPeriod": { kind: "file", path: "/services/web/healthCheck/startPeriod" },
      "/resource/healthCheck/timeout": { kind: "file", path: "/services/web/healthCheck/timeout" },
      "/resource/healthCheck/type": { kind: "file", path: "/services/web/healthCheck/type" },
      "/resource/source/build/context": { kind: "file", path: "/build/context" },
      "/resource/source/build/dockerfile": { kind: "file", path: "/build/dockerfile" },
      "/resource/source/build/type": { kind: "file", path: "/build/type" },
      "/resource/source/kind": { kind: "ui" },
      "/resource/source/repository/ref": { kind: "ui" },
      "/resource/source/repository/url": { kind: "ui" },
      "/resource/type": { kind: "ui" },
    });
  });

  test("a build set on both sides keeps the file one and reports the conflict", () => {
    const ui: ResourceSpec = {
      ...GIT_APP,
      source: {
        ...(GIT_APP as { source: object }).source,
        build: { type: "dockerfile", dockerfile: "api.Dockerfile" },
      },
    } as ResourceSpec;
    const result = mergeConfig({ ui, file: PAAS, resourceSlug: "web" });
    expect(result.config).toMatchObject({ source: { build: PAAS.build } });
    expect(result.conflicts).toEqual([
      {
        path: "/resource/source/build",
        precedence: "file",
        chosen: { kind: "file", path: "/build" },
        discarded: [{ kind: "ui" }],
        message: "paas.yaml and the API both set this field: the paas.yaml value is used (precedence file)",
      },
    ]);
  });

  test("identical values on both sides are not a conflict", () => {
    const ui = { ...GIT_APP, healthCheck: FILE_HEALTH } as ResourceSpec;
    const result = mergeConfig({ ui, file: PAAS, resourceSlug: "web" });
    expect(result.conflicts).toEqual([]);
    expect(result.sources["/resource/healthCheck/path"]).toEqual({
      kind: "file",
      path: "/services/web/healthCheck/path",
    });
  });

  test("a health check set on both sides is taken whole from the file", () => {
    const ui = { ...GIT_APP, healthCheck: { type: "tcp", port: 3000 } } as ResourceSpec;
    const result = mergeConfig({ ui, file: PAAS, resourceSlug: "web" });
    expect(result.config).toMatchObject({ healthCheck: FILE_HEALTH });
    expect(result.sources["/resource/healthCheck/port"]).toBeUndefined();
    expect(result.conflicts.map(conflict => conflict.path)).toEqual(["/resource/healthCheck"]);
  });

  test("the file port replaces the exposed port and the http port it named", () => {
    const ui: ResourceSpec = {
      ...GIT_APP,
      ports: [
        { name: "http", containerPort: 8080, protocol: "http" },
        { name: "metrics", containerPort: 9090, protocol: "http" },
      ],
      exposure: { http: { port: 8080 } },
    } as ResourceSpec;
    const result = mergeConfig({ ui, file: PAAS, resourceSlug: "web" });
    expect(result.config).toMatchObject({
      ports: [
        { name: "http", containerPort: 3000, protocol: "http" },
        { name: "metrics", containerPort: 9090, protocol: "http" },
      ],
      exposure: { http: { port: 3000 } },
    });
    expect(result.conflicts.map(({ path, chosen }) => ({ path, chosen }))).toEqual([
      { path: "/resource/exposure/http/port", chosen: { kind: "file", path: "/services/web/port" } },
      { path: "/resource/ports/0/containerPort", chosen: { kind: "file", path: "/services/web/port" } },
    ]);
    expect(result.sources["/resource/ports/0/containerPort"]).toEqual({ kind: "file", path: "/services/web/port" });
    expect(result.sources["/resource/ports/1/containerPort"]).toEqual({ kind: "ui" });
  });

  test("the only services entry applies whatever its name", () => {
    const file: PaasConfigV1 = { ...PAAS, services: { app: { port: 3000 } } };
    const result = mergeConfig({ ui: GIT_APP, file, resourceSlug: "web" });
    expect(result.sources["/resource/exposure/http/port"]).toEqual({ kind: "file", path: "/services/app/port" });
  });

  test("with several entries, the one named after the resource applies", () => {
    const file: PaasConfigV1 = { ...PAAS, services: { api: { port: 4000 }, web: { port: 3000 } } };
    expect(mergeConfig({ ui: GIT_APP, file, resourceSlug: "web" }).config).toMatchObject({
      exposure: { http: { port: 3000 } },
    });
  });

  test("with several entries and none named after the resource, none applies and a warning says so", () => {
    const file: PaasConfigV1 = { ...PAAS, services: { api: { port: 4000 }, worker: {} } };
    const result = mergeConfig({ ui: GIT_APP, file, resourceSlug: "web" });
    expect(result.config).toMatchObject({ exposure: { http: { port: 3000 } } });
    expect(result.sources["/resource/exposure/http/port"]).toEqual({ kind: "ui" });
    expect(result.warnings).toEqual([expect.objectContaining({ path: "/services", severity: "warning" })]);
  });

  test("a port for a resource that is not exposed is ignored with a warning, never exposing it", () => {
    const ui = { type: "worker", source: GIT_APP.type === "application" ? GIT_APP.source : undefined } as ResourceSpec;
    const result = mergeConfig({ ui, file: PAAS, resourceSlug: "web" });
    expect(result.config).not.toHaveProperty("exposure");
    expect(result.warnings).toEqual([
      expect.objectContaining({ path: "/services/web/port", severity: "warning", code: "INVALID_PAAS_CONFIG" }),
    ]);
  });

  test("a build for an image resource is ignored with a warning", () => {
    const result = mergeConfig({ ui: WHOAMI, file: { version: 1, build: { type: "dockerfile" } } });
    expect(result.config).toEqual(WHOAMI);
    expect(result.warnings.map(entry => entry.path)).toEqual(["/build"]);
  });

  test("a health check for a resource type without one is ignored with a warning", () => {
    const ui: ResourceSpec = { type: "cache", engine: "redis", version: "7" };
    const file: PaasConfigV1 = {
      version: 1,
      build: { type: "dockerfile" },
      services: { web: { healthCheck: { type: "tcp", port: 6379 } } },
    };
    const result = mergeConfig({ ui, file, resourceSlug: "web" });
    expect(result.config).toEqual(ui);
    expect(result.warnings.map(entry => entry.path)).toEqual(["/build", "/services/web/healthCheck"]);
  });

  test("an invalid merged spec throws an AcornError naming the path", () => {
    const ui = { ...GIT_APP, ports: [{ name: "http", containerPort: 9000, protocol: "http" }] } as ResourceSpec;
    // The API declares 9000 but exposes 3000 (no matching http port): the API spec itself is invalid.
    expect(() => mergeConfig({ ui })).toThrow(AcornError);
    try {
      mergeConfig({ ui });
    } catch (error) {
      expect(error).toMatchObject({ code: "VALIDATION_ERROR", details: { path: "/resource/exposure/http/port" } });
    }
  });
});

describe("mergeConfig: table of every precedence mode", () => {
  // The same competing values under each mode, on fields paas.yaml can provide.
  const ui = {
    ...GIT_APP,
    source: {
      kind: "git",
      repository: { url: "https://example.com/shop/api.git" },
      build: { type: "dockerfile", target: "prod", args: { A: "ui", B: "ui" } },
    },
    healthCheck: { type: "command", command: ["ui-check", "--fast"] },
  } as ResourceSpec;
  const file: PaasConfigV1 = {
    version: 1,
    build: { type: "dockerfile", dockerfile: "Dockerfile.file", args: { B: "file", C: "file" } },
    services: { web: { healthCheck: { type: "command", command: ["file-check", "--fast"] } } },
  };
  const merge = (precedence: FieldPrecedence) =>
    mergeConfig({
      ui,
      file,
      resourceSlug: "web",
      meta: { "": "ui", "/resource/source/build": precedence, "/resource/healthCheck": precedence },
    });
  const build = (result: ReturnType<typeof merge>) => (result.config as { source: { build: unknown } }).source.build;
  const health = (result: ReturnType<typeof merge>) =>
    (result.config as { healthCheck: { command: string[] } }).healthCheck;

  test("file: the paas.yaml value whole, one conflict per field", () => {
    const result = merge("file");
    expect(build(result)).toEqual(file.build);
    expect(health(result).command).toEqual(["file-check", "--fast"]);
    expect(result.conflicts.map(({ path, chosen }) => [path, chosen.kind])).toEqual([
      ["/resource/source/build", "file"],
      ["/resource/healthCheck", "file"],
    ]);
    expect(result.sources["/resource/source/build/target"]).toBeUndefined();
    expect(result.sources["/resource/source/build/args/C"]).toEqual({ kind: "file", path: "/build/args/C" });
  });

  test("ui: the API value whole, one conflict per field", () => {
    const result = merge("ui");
    expect(build(result)).toEqual({ type: "dockerfile", target: "prod", args: { A: "ui", B: "ui" } });
    expect(health(result).command).toEqual(["ui-check", "--fast"]);
    expect(result.conflicts.map(({ path, chosen, discarded }) => [path, chosen.kind, discarded[0]?.kind])).toEqual([
      ["/resource/source/build", "ui", "file"],
      ["/resource/healthCheck", "ui", "file"],
    ]);
  });

  test("ui-with-file-defaults: key by key, the API wins each leaf, arrays whole", () => {
    const result = merge("ui-with-file-defaults");
    expect(build(result)).toEqual({
      type: "dockerfile",
      target: "prod",
      dockerfile: "Dockerfile.file",
      args: { A: "ui", B: "ui", C: "file" },
    });
    expect(health(result).command).toEqual(["ui-check", "--fast"]);
    expect(result.conflicts.map(conflict => conflict.path)).toEqual([
      "/resource/source/build/args/B",
      "/resource/healthCheck/command",
    ]);
    expect(result.sources["/resource/source/build/dockerfile"]).toEqual({ kind: "file", path: "/build/dockerfile" });
    expect(result.sources["/resource/source/build/args/B"]).toEqual({ kind: "ui" });
    expect(result.sources["/resource/source/build/args/C"]).toEqual({ kind: "file", path: "/build/args/C" });
  });

  test("merge: key by key, arrays keep the API items then the new paas.yaml items", () => {
    const result = merge("merge");
    expect(build(result)).toEqual({
      type: "dockerfile",
      target: "prod",
      dockerfile: "Dockerfile.file",
      args: { A: "ui", B: "ui", C: "file" },
    });
    expect(health(result).command).toEqual(["ui-check", "--fast", "file-check"]);
    expect(result.conflicts.map(conflict => conflict.path)).toEqual(["/resource/source/build/args/B"]);
    expect(result.sources["/resource/healthCheck/command/1"]).toEqual({ kind: "ui" });
    expect(result.sources["/resource/healthCheck/command/2"]).toEqual({
      kind: "file",
      path: "/services/web/healthCheck/command/0",
    });
  });

  test.each(["ui-with-file-defaults", "merge"] as const)(
    "%s never mixes two variants of a union: the API variant wins whole",
    precedence => {
      const tcp = { ...ui, healthCheck: { type: "tcp", port: 3000 } } as ResourceSpec;
      const result = mergeConfig({
        ui: tcp,
        file,
        resourceSlug: "web",
        meta: { "": "ui", "/resource/healthCheck": precedence },
      });
      expect((result.config as { healthCheck: unknown }).healthCheck).toMatchObject({ type: "tcp", port: 3000 });
      expect(result.config).not.toHaveProperty("healthCheck.command");
      expect(result.conflicts.map(conflict => conflict.path)).toContain("/resource/healthCheck");
    }
  );

  test("a conflict is never silent: every discarded value is listed", () => {
    for (const precedence of ["file", "ui", "ui-with-file-defaults", "merge"] as const) {
      const result = merge(precedence);
      expect(result.conflicts.length).toBeGreaterThan(0);
      for (const conflict of result.conflicts) {
        expect(conflict.discarded.length).toBeGreaterThan(0);
        expect(conflict.chosen).not.toEqual(conflict.discarded[0]);
        expect(conflict.precedence).toBe(precedence);
      }
    }
  });

  test("every leaf of the merged spec has a source, and no source points outside it", () => {
    const meta: ConfigFieldMeta = { "": "ui", "/resource/source/build": "merge", "/resource/healthCheck": "merge" };
    const result = mergeConfig({ ui, file, resourceSlug: "web", meta });
    const leaves: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (Array.isArray(value) && value.length > 0) value.forEach((item, index) => walk(item, `${path}/${index}`));
      else if (value && typeof value === "object" && Object.keys(value).length > 0)
        for (const [key, item] of Object.entries(value)) walk(item, `${path}/${key}`);
      else leaves.push(path);
    };
    walk(result.config, "/resource");
    expect(Object.keys(result.sources).toSorted()).toEqual(leaves.toSorted());
  });
});
