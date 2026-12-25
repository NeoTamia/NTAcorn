import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  CreateServerResultSchema,
  CreateServerSchema,
  LOCAL_SERVER_ID,
  SERVER_STATUSES,
  ServerSchema,
  UpdateServerSchema,
  agentSubject,
  canTransitionServer,
  controlPlaneSubject,
  type ServerStatus,
} from "@/servers";
import { IdSchema } from "@/common";
import { ERROR_DETAILS } from "@/errors";

// Spec M2 2.2, pair by pair: a change to the table is a visible test change.
const ALLOWED: [ServerStatus, ServerStatus][] = [
  ["pending", "online"],
  ["pending", "removing"],
  ["online", "offline"],
  ["online", "removing"],
  ["offline", "online"],
  ["offline", "removing"],
];

describe("server state machine", () => {
  const allowed = new Set(ALLOWED.map(([from, to]) => `${from}>${to}`));
  const pairs = SERVER_STATUSES.flatMap(from => SERVER_STATUSES.map(to => [from, to] as const));

  test.each(pairs)("%s -> %s", (from, to) => {
    expect(canTransitionServer(from, to)).toBe(allowed.has(`${from}>${to}`));
  });

  test("removing is terminal: the row is deleted once no environment uses the server", () => {
    expect(SERVER_STATUSES.filter(to => canTransitionServer("removing", to))).toEqual([]);
  });
});

const NOW = new Date("2026-12-25T10:00:00Z");
const encode = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

describe("server schemas", () => {
  const remote = {
    id: Bun.randomUUIDv7(),
    slug: "node-2",
    name: "Node 2",
    kind: "remote",
    status: "online",
    endpoint: "https://node-2.example.com:7443",
    baseDomain: "node-2.example.com",
    certificateFingerprint: "ab".repeat(32),
    certificateExpiresAt: NOW.toISOString(),
    agentVersion: "0.1.0",
    dockerVersion: "28.0.1",
    lastSeenAt: NOW.toISOString(),
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };

  test("a remote server validates on the wire, the local one needs no endpoint", () => {
    expect(Value.Check(ServerSchema, remote)).toBe(true);
    const local = {
      id: LOCAL_SERVER_ID,
      slug: "local",
      name: "Local",
      kind: "local",
      status: "online",
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
    };
    expect(Value.Check(ServerSchema, local)).toBe(true);
  });

  test.each([
    ["an http endpoint", { endpoint: "http://node-2.example.com:7443" }],
    ["an endpoint with a path", { endpoint: "https://node-2.example.com/agent" }],
    ["an uppercase fingerprint", { certificateFingerprint: "AB".repeat(32) }],
    ["a short fingerprint", { certificateFingerprint: "ab".repeat(16) }],
    ["an unknown status", { status: "joining" }],
    ["an unknown kind", { kind: "ssh" }],
    ["an unknown field", { region: "eu" }],
  ])("refuses %s", (_, patch) => {
    expect(Value.Check(ServerSchema, { ...remote, ...patch })).toBe(false);
  });

  test("create and update bodies", () => {
    expect(Value.Check(CreateServerSchema, { slug: "node-2", name: "Node 2" })).toBe(true);
    expect(Value.Check(CreateServerSchema, { slug: "Node 2", name: "Node 2" })).toBe(false);
    expect(Value.Check(CreateServerSchema, { slug: "node-2", name: "Node 2", kind: "local" })).toBe(false);
    expect(Value.Check(UpdateServerSchema, { baseDomain: null })).toBe(true);
    expect(Value.Check(UpdateServerSchema, {})).toBe(false);
  });

  test("the join token comes back with the created server", () => {
    const result = {
      server: remote,
      joinToken: "t".repeat(43),
      joinCommand: "ACORN_JOIN_TOKEN=... docker compose up -d",
      expiresAt: NOW.toISOString(),
    };
    expect(Value.Check(CreateServerResultSchema, encode(result))).toBe(true);
    expect(Value.Check(CreateServerResultSchema, { ...result, joinToken: "short" })).toBe(false);
  });

  test("the local server id is a valid id and subjects are stable", () => {
    expect(Value.Check(IdSchema, LOCAL_SERVER_ID)).toBe(true);
    expect(controlPlaneSubject("0190")).toBe("control-plane:0190");
    expect(agentSubject("node-2")).toBe("agent:node-2");
  });
});

describe("M2 error codes", () => {
  test.each([
    ["AGENT_UNREACHABLE", 503],
    ["AGENT_REJECTED", 502],
    ["JOIN_TOKEN_INVALID", 401],
    ["SERVER_IN_USE", 409],
    ["SERVER_NOT_FOUND", 404],
    ["ENVIRONMENT_HAS_DEPLOYMENTS", 409],
    ["NETWORK_SCOPE_SPANS_SERVERS", 409],
    ["OPERATION_NOT_FOUND", 404],
  ] as const)("%s answers %d", (code, status) => {
    expect(ERROR_DETAILS[code].status).toBe(status);
  });
});
