import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { ResourceSpecSchema, isExposed, validateResourceSpec, type ResourceSpec } from "@/resources";

const whoami: ResourceSpec = {
  type: "application",
  source: { kind: "image", image: "traefik/whoami" },
  ports: [{ name: "http", containerPort: 80, protocol: "http" }],
  exposure: { http: { port: 80 } },
};

describe("ResourceSpec", () => {
  test.each<[string, unknown]>([
    ["an exposed application", whoami],
    ["a container", { type: "container", source: { kind: "image", image: "nginx" } }],
    [
      "a git application",
      {
        type: "application",
        source: { kind: "git", repository: { url: "https://github.com/acme/app.git", ref: "main" } },
      },
    ],
    ["a worker", { type: "worker", source: { kind: "image", image: "acme/worker" }, command: ["run"] }],
    ["a cron", { type: "cron", source: { kind: "image", image: "acme/job" }, schedule: "*/5 * * * *" }],
    [
      "a database",
      {
        type: "database",
        engine: "postgres",
        version: "18",
        volumes: [{ name: "data", mountPath: "/var/lib/postgresql" }],
      },
    ],
    ["a cache", { type: "cache", engine: "valkey", version: "8" }],
  ])("accepts %s", (_, spec) => {
    expect(Value.Check(ResourceSpecSchema, spec)).toBe(true);
  });

  test.each<[string, unknown]>([
    ["an exposed worker", { type: "worker", source: { kind: "image", image: "x" }, exposure: { http: { port: 80 } } }],
    [
      "a published port (I11)",
      { ...whoami, ports: [{ name: "http", containerPort: 80, protocol: "http", publish: 8080 }] },
    ],
    ["an unknown type", { type: "lambda", source: { kind: "image", image: "x" } }],
    ["an ssh git url", { type: "application", source: { kind: "git", repository: { url: "git@github.com:a/b.git" } } }],
    ["a relative volume path", { ...whoami, volumes: [{ name: "data", mountPath: "data" }] }],
    [
      "a database with a source",
      { type: "database", engine: "postgres", version: "18", source: { kind: "image", image: "x" } },
    ],
  ])("rejects %s", (_, spec) => {
    expect(Value.Check(ResourceSpecSchema, spec)).toBe(false);
  });

  test("checks names and the exposed port", () => {
    expect(validateResourceSpec(whoami)).toEqual([]);
    expect(
      validateResourceSpec({
        ...whoami,
        ports: [
          { name: "http", containerPort: 8080, protocol: "http" },
          { name: "http", containerPort: 9000, protocol: "tcp" },
        ],
        volumes: [
          { name: "a", mountPath: "/data" },
          { name: "b", mountPath: "/data" },
        ],
      }).map(entry => entry.path)
    ).toEqual(["/ports/1/name", "/volumes/1/mountPath", "/exposure/http/port"]);
  });

  test("only exposable types with exposure.http are exposed (I10)", () => {
    expect(isExposed(whoami)).toBe(true);
    expect(isExposed({ ...whoami, exposure: undefined })).toBe(false);
    expect(isExposed({ type: "cache", engine: "redis", version: "8" })).toBe(false);
  });
});
