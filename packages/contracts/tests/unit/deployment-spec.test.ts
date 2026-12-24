import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { DeploymentSpecSchema, validateDeploymentSpec, type DeploymentSpec } from "@/deployment-spec";
import { acornLabels, environmentNetworkName, networkAliases, runtimeProjectName, volumeName } from "@/naming";

const ids = {
  instanceId: "0194f5a0-0000-7000-8000-000000000000",
  projectId: "0194f5a0-0000-7000-8000-000000000001",
  environmentId: "0194f5a0-0000-7000-8000-000000000002",
  resourceId: "0194f5a0-0000-7000-8000-000000000003",
  deploymentId: "0194f5a0-0000-7000-8000-000000000004",
};

function spec(): DeploymentSpec {
  return {
    schemaVersion: 1,
    instanceId: ids.instanceId,
    deploymentId: ids.deploymentId,
    revision: 1,
    project: { id: ids.projectId, slug: "shop" },
    environment: { id: ids.environmentId, slug: "production", kind: "permanent" },
    resource: { id: ids.resourceId, slug: "web", type: "application" },
    strategy: "recreate",
    runtimeProject: runtimeProjectName(ids.resourceId),
    services: [
      {
        key: "web",
        image: { ref: "traefik/whoami", digest: "sha256:" + "a".repeat(64) },
        env: [{ name: "ACORN_REVISION", value: "1" }],
        ports: [{ name: "http", containerPort: 80, protocol: "http" }],
        networks: [{ key: "app", aliases: networkAliases("web", "production", "environment") }],
        volumes: [{ key: "data", mountPath: "/data" }],
        secrets: [],
        restart: "unless-stopped",
        edge: { servicePort: 80, domains: [{ host: "web-production-shop.ntacorn.localhost", origin: "platform" }] },
        labels: acornLabels({ instanceId: ids.instanceId, kind: "service", resourceId: ids.resourceId }),
      },
    ],
    networks: [
      {
        key: "app",
        name: environmentNetworkName(ids.environmentId),
        scope: "environment",
        labels: acornLabels({ instanceId: ids.instanceId, kind: "network" }),
      },
    ],
    volumes: [{ key: "data", name: volumeName(ids.resourceId, "data"), retention: "retain", labels: {} }],
    secrets: [],
  };
}

describe("DeploymentSpec", () => {
  test("accepts a complete spec", () => {
    expect(Value.Check(DeploymentSpecSchema, spec())).toBe(true);
    expect(validateDeploymentSpec(spec())).toEqual([]);
  });

  test("rejects another schema version, no services and unknown fields", () => {
    expect(Value.Check(DeploymentSpecSchema, { ...spec(), schemaVersion: 2 })).toBe(false);
    expect(Value.Check(DeploymentSpecSchema, { ...spec(), services: [] })).toBe(false);
    expect(Value.Check(DeploymentSpecSchema, { ...spec(), publish: true })).toBe(false);
  });

  test("checks internal references and key uniqueness", () => {
    const broken = spec();
    broken.services[0]!.networks[0]!.key = "missing";
    broken.services[0]!.volumes[0]!.key = "missing";
    broken.services[0]!.secrets = ["missing"];
    broken.networks.push({ ...broken.networks[0]!, name: "other" });
    expect(validateDeploymentSpec(broken).map(entry => entry.path)).toEqual([
      "/networks/1/key",
      "/services/0/networks/0/key",
      "/services/0/volumes/0/key",
      "/services/0/secrets/0",
    ]);
  });

  test("puts the edge only on an http port of the service", () => {
    const broken = spec();
    broken.services[0]!.edge!.servicePort = 8080;
    expect(validateDeploymentSpec(broken)).toEqual([expect.objectContaining({ path: "/services/0/edge/servicePort" })]);
  });

  test("derives the runtime project from the resource id", () => {
    expect(validateDeploymentSpec({ ...spec(), runtimeProject: "acorn-r-web" })).toEqual([
      expect.objectContaining({ path: "/runtimeProject" }),
    ]);
  });

  test("never carries secret values in clear (EnvEntry is value xor secretRef)", () => {
    const withBoth = spec();
    withBoth.services[0]!.env = [{ name: "TOKEN", value: "x", secretRef: { provider: "p", key: "k" } } as never];
    expect(Value.Check(DeploymentSpecSchema, withBoth)).toBe(false);
  });
});
