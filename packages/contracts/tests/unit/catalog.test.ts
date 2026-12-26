import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { API_TIMESTAMP_KEYS, DeploymentSchema, ProjectSchema, VariableSchema } from "@/api";
import { EffectiveConfigSchema, FieldSourceSchema } from "@/config";
import { ERROR_CODES, ERROR_DETAILS } from "@/errors";
import { EVENT_NAMES, EventPayloadSchemas } from "@/events";

describe("errors", () => {
  test("every code has a title and an HTTP status", () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_DETAILS[code].title.length).toBeGreaterThan(0);
      expect(ERROR_DETAILS[code].status).toBeGreaterThanOrEqual(400);
    }
    expect(ERROR_CODES.every(code => /^[A-Z][A-Z0-9_]*$/.test(code))).toBe(true);
  });
});

describe("events", () => {
  test("declares the stable event names of spec 3.8, spec M3 3 and spec M5 2", () => {
    expect(EVENT_NAMES).toEqual([
      "project.created",
      "project.deleted",
      "environment.created",
      "environment.deleted",
      "resource.created",
      "resource.updated",
      "resource.deleted",
      "deployment.queued",
      "deployment.status_changed",
      "deployment.succeeded",
      "deployment.failed",
      "domain.attached",
      "domain.detached",
      "certificate.status_changed",
      "network.created",
      "network.removed",
      "edge.attached",
      "edge.detached",
      "git.event.received",
      "trigger.pending",
      "trigger.fired",
      "trigger.dropped",
      "preview.created",
      "preview.destroyed",
      "preview.ready",
      "server.status_changed",
      "backup.succeeded",
      "backup.failed",
      "restore.succeeded",
      "restore.failed",
      "certificate.expiring",
    ]);
  });

  test("payloads hold ids and scalars only", () => {
    const scalar = new Set(["string", "integer", "number", "boolean"]);
    for (const schema of Object.values(EventPayloadSchemas)) {
      for (const property of Object.values(schema.properties) as { type?: string; enum?: unknown[] }[])
        expect(scalar.has(property.type ?? "") || Array.isArray(property.enum)).toBe(true);
    }
  });
});

describe("configuration provenance", () => {
  test("accepts every field source", () => {
    for (const source of [
      { kind: "file", path: "/build" },
      { kind: "ui" },
      { kind: "inherited", level: "project" },
      { kind: "default" },
    ])
      expect(Value.Check(FieldSourceSchema, source)).toBe(true);
    expect(Value.Check(FieldSourceSchema, { kind: "inherited", level: "resource" })).toBe(false);
  });

  test("an effective config is plain JSON without dates", () => {
    const config = {
      schemaVersion: 1,
      resource: { type: "container", source: { kind: "image", image: "nginx" } },
      networkScope: "environment",
      strategy: "recreate",
      tls: { strategy: "auto_http01" },
      domains: [],
      variables: [{ name: "LOG_LEVEL", value: "info" }],
      sources: { "/strategy": { kind: "default" }, "/variables/LOG_LEVEL": { kind: "ui" } },
      conflicts: [],
    };
    expect(Value.Check(EffectiveConfigSchema, config)).toBe(true);
    expect(JSON.parse(JSON.stringify(config))).toEqual(config);
  });
});

describe("API bodies", () => {
  test("timestamps decode to Date and the client knows every timestamp key", () => {
    const project = Value.Decode(ProjectSchema, {
      id: "0194f5a0-0000-7000-8000-000000000001",
      slug: "shop",
      name: "Shop",
      status: "active",
      defaults: {},
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });
    expect(project.createdAt).toBeInstanceOf(Date);
    const timestampKeys = (schema: { properties: Record<string, { format?: string }> }) =>
      Object.entries(schema.properties)
        .filter(([, value]) => value.format === "date-time")
        .map(([key]) => key);
    for (const schema of [ProjectSchema, DeploymentSchema, VariableSchema])
      for (const key of timestampKeys(schema as never)) expect(API_TIMESTAMP_KEYS).toContain(key as never);
  });

  test("secret variables come back without a value", () => {
    expect(Value.Check(VariableSchema, { key: "TOKEN", isSecret: true, updatedAt: "2026-12-25T10:00:00.000Z" })).toBe(
      true
    );
  });
});
