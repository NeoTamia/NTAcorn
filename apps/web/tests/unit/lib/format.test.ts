import { describe, expect, test } from "vitest";
import {
  describeDeploymentSource,
  describeResourceSource,
  formatDuration,
  formatRelative,
  formatValue,
  readPointer,
  shortHash,
  sourceDescription,
} from "~/lib/format";
import { safeNextPath } from "~/lib/navigation";
import { isDeploymentLive, statusTone } from "~/lib/status";
import { resources } from "../../fixtures/api";

describe("formatting", () => {
  test("relative times read naturally", () => {
    const now = new Date("2026-12-25T12:00:00Z");
    expect(formatRelative(new Date("2026-12-25T11:59:55Z"), now)).toBe("just now");
    expect(formatRelative(new Date("2026-12-25T11:57:00Z"), now)).toBe("3 minutes ago");
    expect(formatRelative(new Date("2026-12-24T12:00:00Z"), now)).toBe("yesterday");
  });

  test("durations stay compact", () => {
    expect(formatDuration(4200)).toBe("4.2s");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(187_000)).toBe("3m 07s");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
  });

  test("sources and hashes fit on one line", () => {
    expect(describeResourceSource(resources[0]!.spec)).toBe("traefik/whoami:v1.10");
    expect(describeResourceSource(resources[1]!.spec)).toBe("https://github.com/neotamia/shop#main");
    expect(describeDeploymentSource({ kind: "git", url: "https://git.test/a", commitSha: "0123456789abcdef" })).toBe(
      "https://git.test/a@0123456"
    );
    expect(
      describeDeploymentSource({
        kind: "git",
        url: "https://git.test/a",
        ref: "refs/tags/v1.0.0",
        commitSha: "0123456789abcdef",
      })
    ).toBe("https://git.test/a@v1.0.0 (0123456)");
    expect(shortHash("sha256:abcdef0123456789abcdef")).toBe("abcdef012345");
  });

  test("JSON pointers resolve inside the effective configuration", () => {
    const config = { resource: { exposure: { http: { port: 80 } } }, "a/b": { "c~d": true } };
    expect(readPointer(config, "/resource/exposure/http/port")).toBe(80);
    expect(readPointer(config, "/a~1b/c~0d")).toBe(true);
    expect(readPointer(config, "/resource/missing/port")).toBeUndefined();
    expect(formatValue(undefined)).toBe("not set");
    expect(formatValue(["a", 1])).toBe('["a",1]');
  });

  test("provenance explains itself", () => {
    expect(sourceDescription({ kind: "file", path: "/services/web/port" })).toBe("paas.yaml, at /services/web/port");
    expect(sourceDescription({ kind: "inherited", level: "project" })).toBe("Inherited from the project");
  });
});

describe("statuses", () => {
  test("map to tones", () => {
    expect(statusTone("deployment", "building")).toBe("progress");
    expect(statusTone("deployment", "active")).toBe("success");
    expect(statusTone("certificate", "expired")).toBe("danger");
    expect(statusTone("resource", "unknown")).toBe("neutral");
  });

  test("queued and in-flight deployments are live", () => {
    expect(isDeploymentLive("queued")).toBe(true);
    expect(isDeploymentLive("verifying")).toBe(true);
    expect(isDeploymentLive("superseded")).toBe(false);
  });
});

describe("post-login destination", () => {
  test("stays inside the app", () => {
    expect(safeNextPath("/resources/abc?tab=domains")).toBe("/resources/abc?tab=domains");
    expect(safeNextPath("//evil.test")).toBe("/");
    expect(safeNextPath("/\\evil.test")).toBe("/");
    expect(safeNextPath("https://evil.test")).toBe("/");
    expect(safeNextPath("/login")).toBe("/");
    expect(safeNextPath(undefined)).toBe("/");
  });
});
