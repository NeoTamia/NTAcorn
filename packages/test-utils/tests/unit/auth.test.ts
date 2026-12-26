import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { AcornError, PrincipalSchema } from "@neotamia/ntacorn-contracts";
import {
  TEST_PRINCIPALS,
  TEST_PROJECT_ID,
  createFakeAuditLog,
  createFakeAuthorizer,
  projectMember,
  testPrincipal,
} from "@/index";

describe("test principals", () => {
  test("every principal is valid and holds its role", () => {
    for (const principal of Object.values(TEST_PRINCIPALS)) expect(Value.Check(PrincipalSchema, principal)).toBe(true);
    expect(TEST_PRINCIPALS.owner.roles).toEqual(["owner"]);
    expect(TEST_PRINCIPALS.deployer.projectRoles).toEqual([{ projectId: TEST_PROJECT_ID, role: "deployer" }]);
    expect(TEST_PRINCIPALS.service).toMatchObject({ kind: "service", scopes: ["read", "deploy"] });
  });

  test("a project member can carry ABAC conditions", () => {
    const deployer = projectMember("deployer", { conditions: { environmentKinds: ["preview"] } });
    expect(deployer.projectRoles?.[0]?.conditions).toEqual({ environmentKinds: ["preview"] });
    expect(Value.Check(PrincipalSchema, deployer)).toBe(true);
  });

  test("testPrincipal returns a copy", () => {
    const viewer = testPrincipal("viewer");
    viewer.scopes.push("deploy");
    expect(TEST_PRINCIPALS.viewer.scopes).toEqual(["*"]);
  });
});

describe("createFakeAuthorizer", () => {
  test("records each check and follows the decision", () => {
    const authorizer = createFakeAuthorizer(
      (principal, action) => principal.roles?.includes("owner") === true || action === "read"
    );
    expect(authorizer.can(TEST_PRINCIPALS.viewer, "read", "Project")).toBe(true);
    expect(authorizer.can(TEST_PRINCIPALS.viewer, "deploy", "Resource")).toBe(false);
    expect(authorizer.checks.map(check => [check.action, check.allowed])).toEqual([
      ["read", true],
      ["deploy", false],
    ]);
  });

  test("assert throws FORBIDDEN once denied", () => {
    const authorizer = createFakeAuthorizer();
    authorizer.assert(TEST_PRINCIPALS.viewer, "terminal", { type: "Resource", id: "web" });
    authorizer.denyAll();
    expect(() => authorizer.assert(TEST_PRINCIPALS.viewer, "terminal", "Resource")).toThrow(AcornError);
    try {
      authorizer.assert(TEST_PRINCIPALS.viewer, "terminal", "Resource");
    } catch (error) {
      expect((error as AcornError).code).toBe("FORBIDDEN");
    }
  });
});

describe("createFakeAuditLog", () => {
  const event = {
    actor: { subject: "admin", kind: "admin" as const },
    action: "deployment.created",
    outcome: "success" as const,
  };

  test("keeps the recorded events by action", async () => {
    const audit = createFakeAuditLog();
    await audit.record(event);
    await audit.record({ ...event, action: "authz.denied", outcome: "denied" });
    expect(audit.ofAction("authz.denied")).toHaveLength(1);
    audit.clear();
    expect(audit.events).toEqual([]);
  });

  test("failNext makes one record fail", async () => {
    const audit = createFakeAuditLog();
    audit.failNext();
    await expect(audit.record(event)).rejects.toThrow("Audit store unavailable");
    await audit.record(event);
    expect(audit.events).toHaveLength(1);
  });
});
