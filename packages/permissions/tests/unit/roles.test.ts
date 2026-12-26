import { describe, expect, test } from "bun:test";
import { createMongoAbility } from "@casl/ability";
import { ROLES } from "@neotamia/ntacorn-contracts";
import { ROLE_PARENT, inheritedRoles, roleIncludes, toAbilitySubject, type AppAbility } from "@/index";

describe("role inheritance (spec M4 2)", () => {
  test("owner > admin > project_admin > deployer > viewer", () => {
    expect(inheritedRoles("owner")).toEqual(["owner", "admin", "project_admin", "deployer", "viewer"]);
    expect(inheritedRoles("deployer")).toEqual(["deployer", "viewer"]);
    expect(inheritedRoles("viewer")).toEqual(["viewer"]);
  });

  test("member inherits nothing", () => {
    expect(inheritedRoles("member")).toEqual(["member"]);
    expect(roleIncludes("member", "viewer")).toBe(false);
  });

  test("every role has a parent entry and no cycle", () => {
    expect(Object.keys(ROLE_PARENT).toSorted()).toEqual([...ROLES].toSorted());
    for (const role of ROLES) expect(inheritedRoles(role).length).toBeLessThanOrEqual(ROLES.length);
  });

  test("roleIncludes follows the chain one way only", () => {
    expect(roleIncludes("admin", "deployer")).toBe(true);
    expect(roleIncludes("deployer", "admin")).toBe(false);
  });
});

describe("ability subjects", () => {
  // A hand-written ability: what defineAbilityFor will build from a deployer limited to previews.
  const ability: AppAbility = createMongoAbility([
    { action: "deploy", subject: "Environment", conditions: { "environment.kind": "preview" } },
  ]);

  test("a tagged subject exposes the ABAC attributes to the conditions", () => {
    const preview = toAbilitySubject({ type: "Environment", environment: { kind: "preview" } });
    const production = toAbilitySubject({ type: "Environment", environment: { kind: "permanent" } });
    expect(ability.can("deploy", preview)).toBe(true);
    expect(ability.can("deploy", production)).toBe(false);
  });

  test("a type alone asks whether any rule could apply", () => {
    expect(ability.can("deploy", toAbilitySubject("Environment"))).toBe(true);
    expect(ability.can("deploy", toAbilitySubject("Resource"))).toBe(false);
  });
});
