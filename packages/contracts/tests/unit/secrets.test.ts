import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { PutVariablesSchema, VariableSchema, validateVariableInputs } from "@/api";
import { parseWith } from "@/common";
import { EffectiveConfigSchema } from "@/config";
import { DeploymentSpecSchema, SecretMountPathSchema } from "@/deployment-spec";
import { StartOperationBodySchema, validateStartOperation } from "@/agent";
import {
  BUILTIN_SECRET_PROVIDER,
  CreateSecretProviderBindingSchema,
  CreateSecretProviderSchema,
  DeploymentSecretVersionSchema,
  SecretProviderConfigSchema,
  secretRefsOf,
  secretsDirectory,
  validateSecretProviderSettings,
} from "@/secrets";

const ID = "01a2b215-0000-7000-8000-000000000001";

describe("secret providers", () => {
  test("each kind takes its own settings, and the kind of the settings must match", () => {
    const vault = {
      name: "vault",
      kind: "vault",
      settings: { kind: "vault", address: "http://127.0.0.1:18710", auth: { method: "token", token: "root" } },
    };
    expect(Value.Check(CreateSecretProviderSchema, vault)).toBe(true);
    const approle = {
      kind: "vault",
      address: "https://vault",
      auth: { method: "approle", roleId: "r", secretId: "s" },
    };
    expect(Value.Check(CreateSecretProviderSchema, { ...vault, settings: approle })).toBe(true);
    const infisical = { kind: "infisical", clientId: "id", clientSecret: "secret" };
    expect(Value.Check(CreateSecretProviderSchema, { name: "inf", kind: "infisical", settings: infisical })).toBe(true);
    expect(Value.Check(CreateSecretProviderSchema, { ...vault, settings: { kind: "vault", address: "x" } })).toBe(
      false
    );
    expect(validateSecretProviderSettings("doppler", approle as never)).toHaveLength(1);
    expect(validateSecretProviderSettings("doppler", { kind: "doppler", token: "dp.st.x" })).toEqual([]);
  });

  test("the API view of a provider never has a place for its settings", () => {
    const view = { id: ID, orgId: ID, kind: "doppler", name: "doppler", createdAt: "x", updatedAt: "y" };
    expect(Value.Check(SecretProviderConfigSchema, { ...view, settings: { token: "t" } })).toBe(false);
    expect(Object.keys(SecretProviderConfigSchema.properties)).not.toContain("settings");
  });

  test("a binding scopes a provider to a project or one of its environments", () => {
    const binding = { projectId: ID, scope: { kind: "infisical", projectId: "ws", environment: "prod", path: "/api" } };
    expect(Value.Check(CreateSecretProviderBindingSchema, binding)).toBe(true);
    expect(Value.Check(CreateSecretProviderBindingSchema, { ...binding, environmentId: ID })).toBe(true);
    expect(
      Value.Check(CreateSecretProviderBindingSchema, { projectId: ID, scope: { kind: "vault", path: "app/db" } })
    ).toBe(true);
    expect(Value.Check(CreateSecretProviderBindingSchema, { projectId: ID, scope: { kind: "doppler" } })).toBe(false);
  });

  test("a frozen secret shows its version, never its value", () => {
    expect(Object.keys(DeploymentSecretVersionSchema.properties).toSorted()).toEqual([
      "createdAt",
      "key",
      "ref",
      "version",
    ]);
  });
});

describe("secret variables (M5)", () => {
  test("a variable may reference a provider instead of holding a value", () => {
    const body = {
      variables: [
        { key: "DB_PASSWORD", secretRef: { provider: ID, key: "DB_PASSWORD" }, mountPath: "/run/secrets/db" },
        { key: "TOKEN", value: "x", isSecret: true },
      ],
    };
    const parsed = parseWith(PutVariablesSchema, value => validateVariableInputs(value.variables), body);
    expect(parsed.ok).toBe(true);
    expect(
      Value.Check(VariableSchema, {
        key: "DB_PASSWORD",
        isSecret: true,
        secretRef: { provider: ID, key: "DB_PASSWORD" },
        mountPath: "/run/secrets/db",
        updatedAt: "2026-12-26T00:00:00Z",
      })
    ).toBe(true);
  });

  test("a secretRef excludes a value and makes a secret, and only secrets are mounted as files", () => {
    const ref = { provider: BUILTIN_SECRET_PROVIDER, key: "k" };
    expect(validateVariableInputs([{ key: "A", value: "x", secretRef: ref }])[0]?.path).toBe("/variables/0/value");
    expect(validateVariableInputs([{ key: "A", secretRef: ref, isSecret: false, mountPath: "/run/a" }])).toEqual([]);
    expect(validateVariableInputs([{ key: "A", value: "x", mountPath: "/run/a" }])[0]?.path).toBe(
      "/variables/0/mountPath"
    );
    const twice = validateVariableInputs([
      { key: "A", secretRef: ref, mountPath: "/run/a" },
      { key: "B", value: "x", isSecret: true, mountPath: "/run/a" },
    ]);
    expect(twice.map(entry => entry.path)).toEqual(["/variables/1/mountPath"]);
  });

  test("mount paths are absolute and never climb", () => {
    for (const path of ["/run/secrets/db", "/etc/app/..hidden"])
      expect(Value.Check(SecretMountPathSchema, path)).toBe(true);
    for (const path of ["relative", "/run/../etc/shadow", "/..", "/a/.."])
      expect(Value.Check(SecretMountPathSchema, path)).toBe(false);
  });

  test("the effective configuration carries the file mounts of secret variables", () => {
    const mounts = [{ name: "DB_PASSWORD", path: "/run/secrets/db" }];
    expect(Value.Check(EffectiveConfigSchema.properties.secretMounts, mounts)).toBe(true);
  });
});

describe("secrets of a deployment", () => {
  const spec = {
    secrets: [
      {
        key: "DB_PASSWORD",
        secretRef: { provider: ID, key: "db" },
        target: { kind: "file" as const, path: "/run/secrets/db" },
      },
    ],
    services: [
      {
        env: [
          { name: "PLAIN", value: "x" },
          { name: "TOKEN", secretRef: { provider: BUILTIN_SECRET_PROVIDER, key: "resource/r/TOKEN" } },
        ],
      },
    ],
  };

  test("secretRefsOf lists the mounts, then the env secrets of M1 specs, once per key", () => {
    expect(secretRefsOf(spec)).toEqual([
      { key: "DB_PASSWORD", ref: { provider: ID, key: "db" } },
      { key: "TOKEN", ref: { provider: BUILTIN_SECRET_PROVIDER, key: "resource/r/TOKEN" } },
    ]);
  });

  test("the deploy operation carries the resolved values beside the spec", () => {
    const body = {
      kind: "deploy",
      idempotencyKey: `${ID}:deploy`,
      deploy: { spec: {}, secrets: [{ key: "DB_PASSWORD", value: "s3cr3t" }] },
    };
    // The spec itself is checked by DeploymentSpecSchema; only the secrets matter here.
    expect(Value.Check(StartOperationBodySchema.properties.deploy, body.deploy)).toBe(false);
    const secrets = StartOperationBodySchema.properties.deploy.properties.secrets;
    expect(Value.Check(secrets, body.deploy.secrets)).toBe(true);
    expect(validateStartOperation({ kind: "deploy", idempotencyKey: "k" } as never)).toHaveLength(1);
    expect(Object.keys(DeploymentSpecSchema.properties)).toContain("secrets");
  });

  test("secret files of a deployment live in its own tmpfs directory", () => {
    expect(secretsDirectory(ID)).toBe(`/run/acorn/secrets/${ID}`);
  });
});
