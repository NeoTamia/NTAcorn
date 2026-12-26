import { describe, expect, test } from "bun:test";
import type { DeploymentContext, DeploymentSpec } from "@neotamia/ntacorn-contracts";
import { TEST_ARTIFACT, makeContext, makeDeploymentSpec, makeEffectiveConfig } from "@neotamia/ntacorn-test-utils";
import { materializeVariableSecrets } from "@/index";

function specWith(context: DeploymentContext, env: DeploymentSpec["services"][number]["env"]): DeploymentSpec {
  const spec = makeDeploymentSpec({
    config: makeEffectiveConfig(context),
    instanceId: context.instance.instanceId,
    deploymentId: "01a2b28e-94a1-754d-bc0e-e0d584c654c4",
    revision: 1,
    project: { id: context.project.id, slug: context.project.slug },
    environment: { id: context.environment.id, slug: context.environment.slug, kind: context.environment.kind },
    resource: { id: context.resource.id, slug: context.resource.slug },
    artifact: TEST_ARTIFACT,
  });
  return { ...spec, services: spec.services.map(service => ({ ...service, env })) };
}

describe("materializeVariableSecrets", () => {
  const base = makeContext();
  const context: DeploymentContext = {
    ...base,
    variables: [
      { key: "GREETING", value: "hello", isSecret: true, level: "environment" },
      { key: "TOKEN", value: "resource-token", isSecret: true, level: "resource" },
      { key: "COLOR", value: "blue", isSecret: false, level: "environment" },
    ],
  };

  test("gives each secret variable reference the value loaded with the context", () => {
    const spec = specWith(context, [
      { name: "COLOR", value: "blue" },
      { name: "GREETING", secretRef: { provider: "acorn", key: `environment/${base.environment.id}/GREETING` } },
      { name: "TOKEN", secretRef: { provider: "acorn", key: `resource/${base.resource.id}/TOKEN` } },
    ]);
    const applied = materializeVariableSecrets(spec, context);
    expect(applied.services[0]?.env).toEqual([
      { name: "COLOR", value: "blue" },
      { name: "GREETING", value: "hello" },
      { name: "TOKEN", value: "resource-token" },
    ]);
    // The stored snapshot keeps its references.
    expect(JSON.stringify(spec)).not.toContain("hello");
  });

  test("returns the spec itself without secret references, and leaves other providers to the runtime", () => {
    const plain = specWith(context, [{ name: "COLOR", value: "blue" }]);
    expect(materializeVariableSecrets(plain, context)).toBe(plain);
    const vault = specWith(context, [{ name: "DB", secretRef: { provider: "vault", key: "db/password" } }]);
    expect(materializeVariableSecrets(vault, context)).toBe(vault);
  });

  test("refuses a reference whose variable is gone", () => {
    const spec = specWith(context, [
      { name: "OLD", secretRef: { provider: "acorn", key: `environment/${base.environment.id}/OLD` } },
    ]);
    expect(() => materializeVariableSecrets(spec, context)).toThrow("The secret variable OLD is no longer defined");
  });

  test("injects the env secrets of the acorn provider (M5 spec shape) and keeps file mounts", () => {
    const plain = specWith(context, [{ name: "COLOR", value: "blue" }]);
    const spec: DeploymentSpec = {
      ...plain,
      secrets: [
        {
          key: "GREETING",
          secretRef: { provider: "acorn", key: `environment/${base.environment.id}/GREETING` },
          target: { kind: "env", name: "GREETING" },
        },
        {
          key: "TOKEN",
          secretRef: { provider: "acorn", key: `resource/${base.resource.id}/TOKEN` },
          target: { kind: "file", path: "/run/secrets/token" },
        },
      ],
      services: plain.services.map(service => ({ ...service, secrets: ["GREETING", "TOKEN"] })),
    };
    const applied = materializeVariableSecrets(spec, context);
    expect(applied.services[0]?.env).toEqual([
      { name: "COLOR", value: "blue" },
      { name: "GREETING", value: "hello" },
    ]);
    expect(applied.services[0]?.secrets).toEqual(["TOKEN"]);
    expect(applied.secrets.map(secret => secret.key)).toEqual(["TOKEN"]);
    expect(JSON.stringify(spec)).not.toContain("hello");
  });
});
