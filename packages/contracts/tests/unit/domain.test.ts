import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import {
  DEFAULT_INSTANCE_DEFAULTS,
  DEPLOYMENT_STATUSES,
  EnvironmentDefaultsSchema,
  InstanceDefaultsSchema,
  ProjectDefaultsSchema,
  ProjectSpecSchema,
  RESOURCE_STATUSES,
  canTransition,
  canTransitionResource,
  isInFlight,
  isTerminal,
  type DeploymentStatus,
  type ResourceStatus,
} from "@/domain";

// Spec 2.2, written out pair by pair so that a change to the table is a visible test change.
const ALLOWED_DEPLOYMENT: [DeploymentStatus, DeploymentStatus][] = [
  ["queued", "preparing"],
  ["queued", "cancelled"],
  ["preparing", "building"],
  ["preparing", "starting"],
  ["preparing", "cancelled"],
  ["preparing", "failed"],
  ["building", "starting"],
  ["building", "cancelled"],
  ["building", "failed"],
  ["starting", "verifying"],
  ["starting", "failed"],
  ["verifying", "active"],
  ["verifying", "failed"],
  ["active", "superseded"],
  ["active", "stopped"],
];

const ALLOWED_RESOURCE: [ResourceStatus, ResourceStatus][] = [
  ["idle", "deploying"],
  ["deploying", "running"],
  ["deploying", "failed"],
  ["running", "deploying"],
  ["running", "stopped"],
  ["failed", "deploying"],
  ["stopped", "deploying"],
  ...RESOURCE_STATUSES.filter(status => status !== "deleting").map(
    status => [status, "deleting"] as [ResourceStatus, ResourceStatus]
  ),
];

describe("deployment state machine", () => {
  const allowed = new Set(ALLOWED_DEPLOYMENT.map(([from, to]) => `${from}>${to}`));
  const pairs = DEPLOYMENT_STATUSES.flatMap(from => DEPLOYMENT_STATUSES.map(to => [from, to] as const));

  test.each(pairs)("%s -> %s", (from, to) => {
    expect(canTransition(from, to)).toBe(allowed.has(`${from}>${to}`));
  });

  test("terminal statuses have no successor and in-flight ones are exactly preparing to verifying", () => {
    for (const status of DEPLOYMENT_STATUSES) {
      const successors = DEPLOYMENT_STATUSES.filter(to => canTransition(status, to));
      expect(isTerminal(status)).toBe(successors.length === 0);
    }
    expect(DEPLOYMENT_STATUSES.filter(isInFlight)).toEqual(["preparing", "building", "starting", "verifying"]);
  });
});

describe("resource status", () => {
  const allowed = new Set(ALLOWED_RESOURCE.map(([from, to]) => `${from}>${to}`));
  const pairs = RESOURCE_STATUSES.flatMap(from => RESOURCE_STATUSES.map(to => [from, to] as const));
  test.each(pairs)("%s -> %s", (from, to) => {
    expect(canTransitionResource(from, to)).toBe(allowed.has(`${from}>${to}`));
  });
});

describe("defaults", () => {
  test("instance defaults are complete, project and environment defaults are partial", () => {
    expect(Value.Check(InstanceDefaultsSchema, DEFAULT_INSTANCE_DEFAULTS)).toBe(true);
    expect(Value.Check(InstanceDefaultsSchema, { network: { scope: "project" } })).toBe(false);
    expect(Value.Check(ProjectDefaultsSchema, {})).toBe(true);
    expect(Value.Check(ProjectDefaultsSchema, { network: { scope: "project" } })).toBe(true);
    expect(Value.Check(EnvironmentDefaultsSchema, { strategy: "start-first" })).toBe(true);
  });

  test("an environment cannot choose its network scope (NTA-80)", () => {
    expect(Value.Check(EnvironmentDefaultsSchema, { network: { scope: "project" } })).toBe(false);
  });

  test("rejects unknown fields", () => {
    expect(Value.Check(ProjectDefaultsSchema, { stratgy: "recreate" })).toBe(false);
    expect(Value.Check(ProjectSpecSchema, { slug: "shop", name: "Shop" })).toBe(true);
    expect(Value.Check(ProjectSpecSchema, { slug: "shop", name: "Shop", owner: "me" })).toBe(false);
  });
});
