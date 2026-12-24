import { describe, expect, test } from "bun:test";
import {
  PaasConfigV1Schema,
  normalizeRepoPath,
  selectPaasService,
  validatePaasConfig,
  type PaasConfigV1,
} from "@/paas";
import { parseWith } from "@/common";

const parse = (input: unknown) => parseWith(PaasConfigV1Schema, validatePaasConfig, input);

describe("paas.yaml v1", () => {
  test("accepts the spec example and fills health check timing", () => {
    const result = parse(
      Bun.YAML.parse(`version: 1
build:
  type: dockerfile
  dockerfile: Dockerfile
  context: .
services:
  api:
    port: 3000
    healthCheck:
      type: http
      path: /health
      interval: 10s
`)
    );
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.value.services?.api?.healthCheck).toEqual({
        type: "http",
        path: "/health",
        interval: "10s",
        timeout: "5s",
        startPeriod: "10s",
        retries: 3,
      });
  });

  test.each([
    ["image build", { version: 1, build: { type: "image", image: "traefik/whoami" } }],
    [
      "compose build (refused later by the pipeline)",
      { version: 1, build: { type: "compose", composeFile: "compose.yaml" } },
    ],
    ["build args", { version: 1, build: { type: "dockerfile", args: { NODE_ENV: "production" } } }],
  ])("accepts %s", (_, input) => {
    expect(parse(input).ok).toBe(true);
  });

  test.each([
    ["an unknown top-level key", { version: 1, build: { type: "image", image: "x" }, domains: [] }, ""],
    ["an unknown build key", { version: 1, build: { type: "dockerfile", file: "Dockerfile" } }, "/build"],
    ["another version", { version: 2, build: { type: "image", image: "x" } }, "/version"],
    ["a missing build", { version: 1 }, ""],
    [
      "an invalid service key",
      { version: 1, build: { type: "image", image: "x" }, services: { API: {} } },
      "/services",
    ],
    ["an invalid arg name", { version: 1, build: { type: "dockerfile", args: { "1A": "x" } } }, "/build"],
  ])("rejects %s", (_, input, path) => {
    const result = parse(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.map(entry => entry.path)).toContain(path);
  });

  test.each(["../Dockerfile", "/etc/passwd", "a/../../b", "C:/x", "a\\b"])(
    "rejects the path %p leaving the repository",
    path => {
      const result = parse({ version: 1, build: { type: "dockerfile", dockerfile: path } });
      expect(result).toEqual({
        ok: false,
        error: [
          { path: "/build/dockerfile", code: "INVALID_PAAS_CONFIG", message: "Path must stay inside the repository" },
        ],
      });
    }
  );

  test("normalizes paths that stay inside", () => {
    expect(normalizeRepoPath(".")).toBe(".");
    expect(normalizeRepoPath("./docker//Dockerfile")).toBe("docker/Dockerfile");
    expect(normalizeRepoPath("a/../b")).toBe("b");
  });
});

describe("selectPaasService", () => {
  const config: PaasConfigV1 = {
    version: 1,
    build: { type: "image", image: "x" },
    services: { api: { port: 3000 }, worker: {} },
  };

  test("picks the entry named after the resource and warns about unmatched keys", () => {
    const { service, warnings } = selectPaasService(config, "api", ["api"]);
    expect(service).toEqual({ port: 3000 });
    expect(warnings).toEqual([expect.objectContaining({ path: "/services/worker", severity: "warning" })]);
  });

  test("falls back to the only entry", () => {
    expect(selectPaasService({ ...config, services: { web: { port: 80 } } }, "api")).toEqual({
      service: { port: 80 },
      warnings: [],
    });
  });
});
