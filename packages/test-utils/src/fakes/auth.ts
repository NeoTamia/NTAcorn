import {
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  type AuditEventInput,
  type AuditLog,
  type Authorizer,
  type AuthzTarget,
  type Capability,
  type OrganizationRole,
  type Principal,
  type PrincipalProjectRole,
  type ProjectRoleConditions,
  type ProjectRoleName,
} from "@neotamia/ntacorn-contracts";

// Fakes of the M4 authorization and audit ports, and principals for each role (spec M4 2). The
// fake authorizer does not implement the role rules (packages/permissions does): a test decides.

/** Project of the test principals that hold a project role. */
export const TEST_PROJECT_ID = "01a2b215-0000-7000-8000-00000000a001";

/** Fixed user ids of the test principals, by role. */
export const TEST_USER_IDS = {
  owner: "01a2b215-0000-7000-8000-00000000b001",
  admin: "01a2b215-0000-7000-8000-00000000b002",
  project_admin: "01a2b215-0000-7000-8000-00000000b003",
  deployer: "01a2b215-0000-7000-8000-00000000b004",
  viewer: "01a2b215-0000-7000-8000-00000000b005",
} as const;

export type TestPrincipalRole = keyof typeof TEST_USER_IDS | "service";

const user = (userId: string, roles: OrganizationRole[], projectRoles: PrincipalProjectRole[] = []): Principal => ({
  subject: userId,
  kind: "user",
  orgId: DEFAULT_ORGANIZATION_ID,
  scopes: ["*"],
  userId,
  roles,
  projectRoles,
});

/**
 * A member holding one role on TEST_PROJECT_ID (or `projectId`), with ABAC conditions: for a
 * deployer limited to previews, `projectMember("deployer", { conditions: { environmentKinds: ["preview"] } })`.
 */
export function projectMember(
  role: ProjectRoleName,
  options: { projectId?: string; conditions?: ProjectRoleConditions; userId?: string } = {}
): Principal {
  const projectRole: PrincipalProjectRole = {
    projectId: options.projectId ?? TEST_PROJECT_ID,
    role,
    ...(options.conditions ? { conditions: options.conditions } : {}),
  };
  return user(options.userId ?? TEST_USER_IDS[role], ["member"], [projectRole]);
}

/**
 * One principal per role: `owner` and `admin` are organization roles; `project_admin`, `deployer`
 * and `viewer` are members with that role on TEST_PROJECT_ID; `service` is an integration such as
 * NTSites (Q12) with explicit scopes.
 */
export const TEST_PRINCIPALS: Readonly<Record<TestPrincipalRole, Principal>> = {
  owner: user(TEST_USER_IDS.owner, ["owner"]),
  admin: user(TEST_USER_IDS.admin, ["admin"]),
  project_admin: projectMember("project_admin"),
  deployer: projectMember("deployer"),
  viewer: projectMember("viewer"),
  service: { subject: "ntsites", kind: "service", orgId: DEFAULT_ORGANIZATION_ID, scopes: ["read", "deploy"] },
};

/** The static administrator token of M1, as StaticTokenAuthenticator returns it. */
export const TEST_ADMIN_PRINCIPAL: Principal = { subject: "admin", kind: "admin", scopes: ["*"] };

export function testPrincipal(role: TestPrincipalRole): Principal {
  return structuredClone(TEST_PRINCIPALS[role]);
}

export interface AuthzCheck {
  principal: Principal;
  action: Capability;
  subject: AuthzTarget;
  allowed: boolean;
}

export type AuthzDecision = (principal: Principal, action: Capability, subject: AuthzTarget) => boolean;

export interface FakeAuthorizer extends Authorizer {
  /** Every decision taken, in order: a route test checks what was asked. */
  readonly checks: AuthzCheck[];
  /** Replaces the decision. */
  decide(decision: AuthzDecision): void;
  /** Denies every check from now on. */
  denyAll(): void;
  allowAll(): void;
}

/** Allows everything unless told otherwise; `assert` throws FORBIDDEN like the real one. */
export function createFakeAuthorizer(decision: AuthzDecision = () => true): FakeAuthorizer {
  let current = decision;
  const checks: AuthzCheck[] = [];
  const can: AuthzDecision = (principal, action, subject) => {
    const allowed = current(principal, action, subject);
    checks.push({ principal, action, subject, allowed });
    return allowed;
  };
  return {
    checks,
    can,
    assert(principal, action, subject) {
      if (!can(principal, action, subject)) {
        const type = typeof subject === "string" ? subject : subject.type;
        throw new AcornError("FORBIDDEN", `Not allowed to ${action} ${type}`);
      }
    },
    decide(next) {
      current = next;
    },
    denyAll() {
      current = () => false;
    },
    allowAll() {
      current = () => true;
    },
  };
}

export interface FakeAuditLog extends AuditLog {
  /** Recorded events, oldest first. */
  readonly events: AuditEventInput[];
  /** The recorded events of an action. */
  ofAction(action: string): AuditEventInput[];
  /** The next record rejects with this error (a store outage). */
  failNext(error?: Error): void;
  clear(): void;
}

export function createFakeAuditLog(): FakeAuditLog {
  const events: AuditEventInput[] = [];
  let failure: Error | undefined;
  return {
    events,
    async record(event) {
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
      events.push(structuredClone(event));
    },
    ofAction: action => events.filter(event => event.action === action),
    failNext(error = new AcornError("INTERNAL_ERROR", "Audit store unavailable")) {
      failure = error;
    },
    clear() {
      events.length = 0;
    },
  };
}
