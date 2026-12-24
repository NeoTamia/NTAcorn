import { describe, expect, test } from "bun:test";
import {
  LABELS,
  acornLabels,
  builtImageTag,
  environmentNetworkName,
  hex,
  isManagedBy,
  networkAliases,
  networkName,
  platformHostname,
  projectNetworkName,
  runtimeProjectName,
  shortHash,
  volumeName,
} from "@/naming";

const projectId = "0194f5a0-7c1e-7b3a-9f00-000000000001";
const environmentId = "0194f5a0-7c1e-7b3a-9f00-000000000002";
const resourceId = "0194F5A0-7C1E-7B3A-9F00-000000000003";

describe("Docker names (I12)", () => {
  test("derive from ids", () => {
    expect(hex(resourceId)).toBe("0194f5a07c1e7b3a9f00000000000003");
    expect(environmentNetworkName(environmentId)).toBe("acorn-e-0194f5a07c1e7b3a9f00000000000002");
    expect(projectNetworkName(projectId)).toBe("acorn-p-0194f5a07c1e7b3a9f00000000000001");
    expect(networkName("project", { projectId, environmentId })).toBe(projectNetworkName(projectId));
    expect(networkName("environment", { projectId, environmentId })).toBe(environmentNetworkName(environmentId));
    expect(runtimeProjectName(resourceId)).toBe("acorn-r-0194f5a07c1e7b3a9f00000000000003");
    expect(volumeName(resourceId, "data")).toBe("acorn-v-0194f5a07c1e7b3a9f00000000000003-data");
    expect(builtImageTag(resourceId, environmentId)).toBe(
      "acorn.local/0194f5a07c1e7b3a9f00000000000003:0194f5a07c1e7b3a9f00000000000002"
    );
  });

  test("aliases include the bare slug only in environment scope", () => {
    expect(networkAliases("api", "production", "environment")).toEqual(["api.production", "api"]);
    expect(networkAliases("api", "production", "project")).toEqual(["api.production"]);
  });
});

describe("platform hostname", () => {
  test("is a single label under the base domain", () => {
    expect(
      platformHostname({ resource: "web", environment: "production", project: "shop", baseDomain: "ntacorn.localhost" })
    ).toBe("web-production-shop.ntacorn.localhost");
  });

  test("truncates long labels to 63 characters with a stable hash", () => {
    const input = {
      resource: "a".repeat(32),
      environment: "b".repeat(32),
      project: "c".repeat(32),
      baseDomain: "base.re",
    };
    const host = platformHostname(input);
    const label = host.split(".")[0]!;
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label.endsWith(`-${shortHash(`${"a".repeat(32)}-${"b".repeat(32)}-${"c".repeat(32)}`)}`)).toBe(true);
    expect(platformHostname(input)).toBe(host);
    expect(platformHostname({ ...input, project: `${"c".repeat(31)}d` })).not.toBe(host);
  });

  test("never ends a label with a hyphen before the hash", () => {
    const host = platformHostname({
      resource: "a".repeat(30),
      environment: "b".repeat(24),
      project: "c".repeat(20),
      baseDomain: "x.re",
    });
    expect(host.split(".")[0]).not.toContain("--");
  });
});

describe("labels (I13)", () => {
  test("are complete and sorted", () => {
    const labels = acornLabels({ instanceId: "i", kind: "service", projectId, resourceId, revision: 2 });
    expect(Object.keys(labels)).toEqual(Object.keys(labels).sort());
    expect(labels).toEqual({
      [LABELS.instance]: "i",
      [LABELS.kind]: "service",
      [LABELS.managed]: "true",
      [LABELS.project]: projectId,
      [LABELS.resource]: resourceId,
      [LABELS.revision]: "2",
    });
  });

  test("identify the owning instance", () => {
    const labels = acornLabels({ instanceId: "i", kind: "network" });
    expect(isManagedBy(labels, "i")).toBe(true);
    expect(isManagedBy(labels, "other")).toBe(false);
    expect(isManagedBy({ [LABELS.instance]: "i" }, "i")).toBe(false);
    expect(isManagedBy(undefined, "i")).toBe(false);
  });
});
