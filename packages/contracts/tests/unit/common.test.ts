import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  DurationSchema,
  EnvKeySchema,
  HostnameSchema,
  IdSchema,
  SlugSchema,
  isReservedEnvKey,
  parseDuration,
  parseWith,
  pointer,
} from "@/common";
import { HealthCheckSpecSchema } from "@/deployment-spec";

describe("primitives", () => {
  test.each(["a", "web", "my-app-2", "a".repeat(32)])("accepts slug %p", slug => {
    expect(Value.Check(SlugSchema, slug)).toBe(true);
  });
  test.each(["", "-a", "a-", "A", "a_b", "a".repeat(33), "é"])("rejects slug %p", slug => {
    expect(Value.Check(SlugSchema, slug)).toBe(false);
  });

  test.each(["example.com", "web-production-shop.ntacorn.localhost", "a.b.c.d"])("accepts host %p", host => {
    expect(Value.Check(HostnameSchema, host)).toBe(true);
  });
  test.each(["localhost", "Example.com", "example.com.", "*.example.com", "-a.com", "a..com", `${"a".repeat(64)}.com`])(
    "rejects host %p",
    host => {
      expect(Value.Check(HostnameSchema, host)).toBe(false);
    }
  );

  test("validates ids, durations and env keys", () => {
    expect(Value.Check(IdSchema, "0194f5a0-7c1e-7b3a-9f00-123456789abc")).toBe(true);
    expect(Value.Check(IdSchema, "not-a-uuid")).toBe(false);
    expect(Value.Check(DurationSchema, "10s")).toBe(true);
    expect(Value.Check(DurationSchema, "10")).toBe(false);
    expect(Value.Check(EnvKeySchema, "_PORT_1")).toBe(true);
    expect(Value.Check(EnvKeySchema, "1PORT")).toBe(false);
    expect(isReservedEnvKey("ACORN_URL")).toBe(true);
    expect(isReservedEnvKey("APP_URL")).toBe(false);
  });

  test("parses durations to milliseconds", () => {
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("10s")).toBe(10_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(() => parseDuration("1d")).toThrow();
  });

  test("escapes JSON pointers", () => {
    expect(pointer("services", "a/b", 0, "~x")).toBe("/services/a~1b/0/~0x");
  });
});

describe("parseWith", () => {
  test("applies defaults without mutating the input", () => {
    const input = { type: "http", path: "/health" };
    const result = parseWith(HealthCheckSpecSchema, undefined, input);
    expect(result).toEqual({
      ok: true,
      value: { type: "http", path: "/health", interval: "10s", timeout: "5s", startPeriod: "10s", retries: 3 },
    });
    expect(input).toEqual({ type: "http", path: "/health" });
  });

  test("never converts types implicitly", () => {
    const result = parseWith(HealthCheckSpecSchema, undefined, { type: "tcp", port: "80" });
    expect(result.ok).toBe(false);
  });

  test("reports schema errors with their JSON pointer", () => {
    const result = parseWith(SlugSchema, undefined, "Nope");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error[0]).toMatchObject({ path: "", code: "VALIDATION_ERROR" });
  });

  test("runs cross-field rules and ignores warnings", () => {
    const warn = () => [{ path: "", code: "X", message: "careful", severity: "warning" as const }];
    const fail = () => [{ path: "/a", code: "X", message: "bad" }];
    expect(parseWith(SlugSchema, warn, "ok").ok).toBe(true);
    expect(parseWith(SlugSchema, fail, "ok")).toEqual({ ok: false, error: fail() });
  });
});
