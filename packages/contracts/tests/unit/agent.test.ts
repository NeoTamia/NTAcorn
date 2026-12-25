import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  AgentBuildRequestSchema,
  AgentLogsQuerySchema,
  CertificateProbeRequestSchema,
  CertificateProbeResultSchema,
  JoinRequestSchema,
  JoinResponseSchema,
  OperationEventSchema,
  RemoveResourceBodySchema,
  StartOperationBodySchema,
  certificateStatusOf,
  validateStartOperation,
  type CertificateProbeResult,
  type StartOperationBody,
} from "@/agent";
import { parseWith } from "@/common";
import { AgentHealthSchema, DesiredRuntimeStateSchema, RuntimeResourceRefSchema } from "@/ports";

const id = () => Bun.randomUUIDv7();
const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const ref = { instanceId: id(), projectId: id(), environmentId: id(), resourceId: id() };
const build = {
  instanceId: ref.instanceId,
  projectId: ref.projectId,
  environmentId: ref.environmentId,
  resourceId: ref.resourceId,
  deploymentId: id(),
  build: { type: "dockerfile" },
  source: {
    git: { url: "https://github.com/acme/api.git", ref: "main" },
    commitSha: "0123456789abcdef0123456789abcdef01234567",
  },
};

describe("join", () => {
  test("request and response", () => {
    const request = {
      token: "t".repeat(43),
      csrPem: PEM,
      endpoint: "https://10.0.0.2:7443",
      agentVersion: "0.1.0",
    };
    expect(Value.Check(JoinRequestSchema, request)).toBe(true);
    expect(Value.Check(JoinRequestSchema, { ...request, endpoint: "http://10.0.0.2:7443" })).toBe(false);
    expect(Value.Check(JoinRequestSchema, { ...request, token: "short" })).toBe(false);
    expect(
      Value.Check(JoinResponseSchema, {
        serverId: id(),
        instanceId: id(),
        certificatePem: PEM,
        caCertificatePem: PEM,
        controlPlaneSubject: "control-plane:x",
      })
    ).toBe(true);
  });
});

describe("operations", () => {
  const desired = { instanceId: ref.instanceId, deployments: [], networks: [], serverId: id() };
  const valid: StartOperationBody[] = [
    { kind: "build", idempotencyKey: `${build.deploymentId}:build`, build } as StartOperationBody,
    { kind: "reconcile", idempotencyKey: "reconcile-1", reconcile: { desired } },
  ];

  test.each(valid)("a $kind operation with its payload is valid", body => {
    expect(parseWith(StartOperationBodySchema, validateStartOperation, body).ok).toBe(true);
  });

  test("the payload must match the kind", () => {
    const missing = parseWith(StartOperationBodySchema, validateStartOperation, {
      kind: "deploy",
      idempotencyKey: "k",
    });
    expect(missing.ok ? [] : missing.error.map(entry => entry.path)).toEqual(["/deploy"]);
    const extra = parseWith(StartOperationBodySchema, validateStartOperation, {
      kind: "reconcile",
      idempotencyKey: "k",
      reconcile: { desired },
      build,
    });
    expect(extra.ok ? [] : extra.error.map(entry => entry.path)).toEqual(["/build"]);
  });

  test("a build request carries the git source and commit, never a local path", () => {
    expect(Value.Check(AgentBuildRequestSchema, build)).toBe(true);
    expect(Value.Check(AgentBuildRequestSchema, { ...build, source: { path: "/tmp/x", commitSha: "abc1234" } })).toBe(
      false
    );
    expect(Value.Check(AgentBuildRequestSchema, { ...build, source: { ...build.source, commitSha: "main" } })).toBe(
      false
    );
  });

  test.each([
    { seq: 1, type: "event", event: { type: "step", message: "Ensuring networks", data: { step: "networks" } } },
    { seq: 2, type: "result", result: { imageRef: "acorn.local/x:1" } },
    {
      seq: 3,
      type: "result",
      result: {
        networksCreated: [],
        edgeAttached: [],
        containers: [{ service: "web", containerId: "abc" }],
        healthy: true,
        services: [{ service: "web", healthy: true }],
      },
    },
    { seq: 4, type: "error", error: { code: "AGENT_REJECTED", message: "refused" } },
  ])("journal entry %#", entry => {
    expect(Value.Check(OperationEventSchema, entry)).toBe(true);
  });

  test("refuses journal entries without seq or with an unknown error code", () => {
    expect(Value.Check(OperationEventSchema, { type: "event", event: { type: "log", message: "x" } })).toBe(false);
    expect(Value.Check(OperationEventSchema, { seq: 0, type: "event", event: { type: "log", message: "x" } })).toBe(
      false
    );
    expect(Value.Check(OperationEventSchema, { seq: 1, type: "error", error: { code: "OOPS", message: "x" } })).toBe(
      false
    );
  });
});

describe("resources and logs", () => {
  test("refs accept an optional server id", () => {
    expect(Value.Check(RuntimeResourceRefSchema, ref)).toBe(true);
    expect(Value.Check(RuntimeResourceRefSchema, { ...ref, serverId: id() })).toBe(true);
    expect(Value.Check(RuntimeResourceRefSchema, { ...ref, serverId: "local" })).toBe(false);
  });

  test("remove needs its volume policy, logs take the log options", () => {
    expect(Value.Check(RemoveResourceBodySchema, { ...ref, volumes: "per-retention" })).toBe(true);
    expect(Value.Check(RemoveResourceBodySchema, ref)).toBe(false);
    expect(Value.Check(AgentLogsQuerySchema, { ...ref, follow: true, tail: 100, service: "web" })).toBe(true);
    expect(Value.Check(AgentLogsQuerySchema, { ...ref, lines: 100 })).toBe(false);
  });

  test("desired state and health take the M2 fields as optional", () => {
    expect(Value.Check(DesiredRuntimeStateSchema, { instanceId: ref.instanceId, deployments: [], networks: [] })).toBe(
      true
    );
    expect(Value.Check(AgentHealthSchema, { ok: true, runtime: "docker" })).toBe(true);
    expect(
      Value.Check(AgentHealthSchema, {
        ok: true,
        runtime: "docker",
        serverId: id(),
        agentVersion: "0.1.0",
        dockerVersion: "28.0.1",
        certificateExpiresAt: "2027-03-25T00:00:00.000Z",
      })
    ).toBe(true);
  });
});

const probe = (patch: Partial<CertificateProbeResult>): CertificateProbeResult => ({
  host: "web-production-shop.ntacorn.localhost",
  state: "active",
  issuer: "Caddy Local Authority - ECC Intermediate",
  notAfter: "2027-01-01T00:00:00.000Z",
  checkedAt: "2026-12-25T00:00:00.000Z",
  ...patch,
});

describe("certificates", () => {
  test("probe request and result", () => {
    expect(Value.Check(CertificateProbeRequestSchema, { hosts: ["a.example.com"] })).toBe(true);
    expect(Value.Check(CertificateProbeRequestSchema, { hosts: [] })).toBe(false);
    expect(Value.Check(CertificateProbeRequestSchema, { hosts: ["*.example.com"] })).toBe(false);
    expect(Value.Check(CertificateProbeResultSchema, probe({}))).toBe(true);
    expect(Value.Check(CertificateProbeResultSchema, probe({ state: "valid" as never }))).toBe(false);
  });

  test.each<[Partial<CertificateProbeResult>, string]>([
    [{}, "valid"],
    [{ notAfter: "2026-12-01T00:00:00.000Z" }, "expired"],
    [{ state: "pending", issuer: undefined, notAfter: undefined }, "pending"],
    [{ state: "failed", message: "handshake failed" }, "error"],
  ])("stored status of %o is %s", (patch, status) => {
    expect(certificateStatusOf(probe(patch), new Date("2026-12-25T00:00:00Z"))).toBe(status as never);
  });
});
