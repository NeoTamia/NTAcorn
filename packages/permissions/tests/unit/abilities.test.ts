import { describe, expect, test } from "bun:test";
import { createMongoAbility } from "@casl/ability";
import {
  AcornError,
  CAPABILITIES,
  CAPABILITY_SUBJECTS,
  ERROR_DETAILS,
  SUBJECT_TYPES,
  type AuthzSubject,
  type Capability,
  type Principal,
  type SubjectType,
} from "@neotamia/ntacorn-contracts";
import {
  TEST_ADMIN_PRINCIPAL,
  TEST_PRINCIPALS,
  TEST_PROJECT_ID,
  projectMember,
  testPrincipal,
} from "@neotamia/ntacorn-test-utils";
import {
  PROJECT_SUBJECTS,
  abacConditions,
  createAuthorizer,
  decisionWithoutSubject,
  defineAbilityFor,
  toAbilitySubject,
  type AppAbility,
} from "@/index";

const OTHER_PROJECT_ID = "01a2b215-0000-7000-8000-00000000a002";
const SERVER_ID = "01a2b215-0000-7000-8000-00000000c001";
const OTHER_USER_ID = "01a2b215-0000-7000-8000-00000000b099";

/** Where a subject sits relative to the principal: its project or another, its own token or not. */
type Place = "own" | "other" | "global";

const isProjectSubject = (type: SubjectType) => (PROJECT_SUBJECTS as readonly SubjectType[]).includes(type);
const placesOf = (type: SubjectType): Place[] =>
  isProjectSubject(type) || type === "ApiToken" ? ["own", "other"] : ["global"];

function subjectAt(type: SubjectType, place: Place, principal: Principal): AuthzSubject {
  if (type === "ApiToken") return { type, id: "token", ownerId: place === "own" ? principal.userId : OTHER_USER_ID };
  if (!isProjectSubject(type)) return { type, id: "subject" };
  const project = { id: place === "own" ? TEST_PROJECT_ID : OTHER_PROJECT_ID };
  if (type === "Project") return { type, id: project.id, project };
  return { type, id: "subject", project, environment: { kind: "permanent", serverId: SERVER_ID } };
}

// The expected matrix, written out (spec M4 2): "capability Subject" pairs allowed on the
// principal's project (own), on another project (other) and outside any project (global). ApiToken
// is "own" for the principal's own token. Every pair not listed must be refused.

const VALID_PAIRS = CAPABILITIES.flatMap(action => CAPABILITY_SUBJECTS[action].map(type => `${action} ${type}`));
const READ_PROJECT = PROJECT_SUBJECTS.map(type => `read ${type}`);
const DEPLOY = ["deploy Resource", "deploy Environment"];
const PROJECT_ADMIN = [
  ...["Project", "Environment", "Resource", "Domain", "Variable", "Trigger"].map(type => `manage ${type}`),
  "manageGit RepositoryLink",
  "terminal Resource",
];
const OWN_TOKEN = ["read ApiToken", "manage ApiToken"];

const EXPECTED: Record<string, Record<Place, string[]>> = {
  owner: { own: VALID_PAIRS, other: VALID_PAIRS, global: VALID_PAIRS },
  admin: {
    own: VALID_PAIRS,
    other: VALID_PAIRS,
    global: VALID_PAIRS.filter(pair => pair !== "manageInstance InstanceSettings"),
  },
  project_admin: {
    own: [...READ_PROJECT, ...DEPLOY, ...PROJECT_ADMIN, ...OWN_TOKEN],
    other: [],
    global: ["read InstanceSettings", "read GitApp"],
  },
  deployer: { own: [...READ_PROJECT, ...DEPLOY, ...OWN_TOKEN], other: [], global: ["read InstanceSettings"] },
  viewer: { own: [...READ_PROJECT, ...OWN_TOKEN], other: [], global: ["read InstanceSettings"] },
  // NTSites with the scopes read and deploy: those capabilities on every subject, nothing else.
  service: {
    own: [...SUBJECT_TYPES.map(type => `read ${type}`), ...DEPLOY],
    other: [...SUBJECT_TYPES.map(type => `read ${type}`), ...DEPLOY],
    global: SUBJECT_TYPES.map(type => `read ${type}`),
  },
};

const PRINCIPALS: [string, Principal][] = [
  ...Object.entries(TEST_PRINCIPALS),
  // The administrator token of M1 keeps every right (M4-C).
  ["owner", TEST_ADMIN_PRINCIPAL],
];

describe("role x capability x subject matrix (TEST_PRINCIPALS)", () => {
  for (const [role, principal] of PRINCIPALS) {
    test(`${principal.kind === "admin" ? "administrator token" : role}`, () => {
      const ability = defineAbilityFor(principal);
      const mismatches: string[] = [];
      for (const action of CAPABILITIES)
        for (const type of SUBJECT_TYPES)
          for (const place of placesOf(type)) {
            const expected = EXPECTED[role]?.[place].includes(`${action} ${type}`) ?? false;
            const actual = ability.can(action, toAbilitySubject(subjectAt(type, place, principal)));
            if (actual !== expected) mismatches.push(`${action} ${type} (${place}): ${actual}`);
          }
      expect(mismatches).toEqual([]);
    });
  }

  test("a capability never applies outside its subjects, even for the owner", () => {
    const ability = defineAbilityFor(TEST_ADMIN_PRINCIPAL);
    expect(ability.can("deploy", toAbilitySubject("Server"))).toBe(false);
    expect(ability.can("terminal", toAbilitySubject("Environment"))).toBe(false);
  });

  test("a member without project roles reads the instance settings and manages its tokens only", () => {
    const member: Principal = { ...testPrincipal("viewer"), roles: ["member"], projectRoles: [] };
    const ability = defineAbilityFor(member);
    expect(ability.can("read", toAbilitySubject(subjectAt("Project", "own", member)))).toBe(false);
    expect(ability.can("read", toAbilitySubject("InstanceSettings"))).toBe(true);
    expect(ability.can("manage", toAbilitySubject(subjectAt("ApiToken", "own", member)))).toBe(true);
  });

  test("project roles add up across projects", () => {
    const principal: Principal = {
      ...testPrincipal("viewer"),
      projectRoles: [
        { projectId: TEST_PROJECT_ID, role: "viewer" },
        { projectId: OTHER_PROJECT_ID, role: "deployer" },
      ],
    };
    const ability = defineAbilityFor(principal);
    expect(ability.can("deploy", toAbilitySubject(subjectAt("Resource", "own", principal)))).toBe(false);
    expect(ability.can("deploy", toAbilitySubject(subjectAt("Resource", "other", principal)))).toBe(true);
  });
});

const resource = (kind: "permanent" | "preview", serverId = SERVER_ID) =>
  toAbilitySubject({ type: "Resource", id: "web", project: { id: TEST_PROJECT_ID }, environment: { kind, serverId } });
const tagged = (tags: string[]) =>
  toAbilitySubject({ type: "Resource", project: { id: TEST_PROJECT_ID, tags }, environment: { kind: "permanent" } });
const scoped = (scopes: string[]): Principal => ({ ...testPrincipal("project_admin"), scopes });
const target = (type: SubjectType) => toAbilitySubject(subjectAt(type, "own", TEST_PRINCIPALS.project_admin));

describe("ABAC conditions", () => {
  const previewDeployer = projectMember("deployer", { conditions: { environmentKinds: ["preview"] } });

  test("a deployer limited to previews cannot deploy production", () => {
    const ability = defineAbilityFor(previewDeployer);
    expect(ability.can("deploy", resource("preview"))).toBe(true);
    expect(ability.can("deploy", resource("permanent"))).toBe(false);
    expect(
      ability.can(
        "deploy",
        toAbilitySubject({ type: "Environment", project: { id: TEST_PROJECT_ID }, environment: { kind: "permanent" } })
      )
    ).toBe(false);
  });

  test("conditions narrow what a role changes, not what it reads", () => {
    const ability = defineAbilityFor(previewDeployer);
    expect(ability.can("read", resource("permanent"))).toBe(true);
    // A subject without its environment cannot satisfy an environment condition.
    expect(ability.can("deploy", toAbilitySubject({ type: "Resource", project: { id: TEST_PROJECT_ID } }))).toBe(false);
  });

  test("environment.serverId limits a role to some servers", () => {
    const ability = defineAbilityFor(projectMember("project_admin", { conditions: { serverIds: [SERVER_ID] } }));
    const elsewhere = "01a2b215-0000-7000-8000-00000000c002";
    expect(ability.can("manage", resource("permanent"))).toBe(true);
    expect(ability.can("manage", resource("permanent", elsewhere))).toBe(false);
    expect(ability.can("terminal", resource("preview", elsewhere))).toBe(false);
  });

  test("project.tags matches a project carrying one of the tags (unit only, deviation 104)", () => {
    const ability: AppAbility = createMongoAbility([
      {
        action: "deploy",
        subject: "Resource",
        conditions: abacConditions(TEST_PROJECT_ID, "deploy", { projectTags: ["prod"] }),
      },
    ]);
    expect(ability.can("deploy", tagged(["prod", "eu"]))).toBe(true);
    expect(ability.can("deploy", tagged(["staging"]))).toBe(false);
    expect(ability.can("deploy", toAbilitySubject({ type: "Resource", project: { id: TEST_PROJECT_ID } }))).toBe(false);
    expect(abacConditions(TEST_PROJECT_ID, "read", { projectTags: ["prod"] })).toEqual({
      "project.id": TEST_PROJECT_ID,
    });
  });
});

describe("scopes", () => {
  test("an API token keeps only its listed capabilities", () => {
    const ability = defineAbilityFor(scoped(["read"]));
    expect(ability.can("read", target("Resource"))).toBe(true);
    expect(ability.can("deploy", target("Resource"))).toBe(false);
    // A read-only token cannot mint itself a broader one.
    expect(ability.can("manage", target("ApiToken"))).toBe(false);
  });

  test("manage is a capability, not CASL's wildcard", () => {
    const ability = defineAbilityFor(scoped(["manage"]));
    expect(ability.can("manage", target("Resource"))).toBe(true);
    for (const action of ["read", "deploy", "terminal", "manageGit"] satisfies Capability[])
      expect(ability.can(action, target("Resource"))).toBe(false);
  });

  test("a service without scopes may do nothing, and unknown scopes grant nothing", () => {
    const service: Principal = { subject: "ntsites", kind: "service", scopes: ["deploy:everything"] };
    expect(defineAbilityFor(service).rules).toEqual([]);
  });
});

describe("licences (NTA-6)", () => {
  const gates = { terminal: "terminal" } as const;
  const terminal = toAbilitySubject({ type: "Resource", project: { id: TEST_PROJECT_ID } });

  test("a capability gated by a missing feature is removed", () => {
    expect(defineAbilityFor(TEST_ADMIN_PRINCIPAL, { gates, features: [] }).can("terminal", terminal)).toBe(false);
    expect(defineAbilityFor(TEST_ADMIN_PRINCIPAL, { gates, features: ["terminal"] }).can("terminal", terminal)).toBe(
      true
    );
  });

  test("without features, or with no gate, nothing is removed", () => {
    expect(defineAbilityFor(TEST_ADMIN_PRINCIPAL, { gates }).can("terminal", terminal)).toBe(true);
    expect(defineAbilityFor(TEST_ADMIN_PRINCIPAL, { features: [] }).can("terminal", terminal)).toBe(true);
  });
});

describe("Authorizer", () => {
  test("assert throws FORBIDDEN (403) and can answers on subjects", () => {
    const authorizer = createAuthorizer();
    const production = {
      type: "Resource",
      project: { id: TEST_PROJECT_ID },
      environment: { kind: "permanent" },
    } as const;
    expect(authorizer.can(TEST_PRINCIPALS.deployer, "deploy", production)).toBe(true);
    expect(authorizer.can(TEST_PRINCIPALS.viewer, "deploy", production)).toBe(false);
    let error: unknown;
    try {
      authorizer.assert(TEST_PRINCIPALS.viewer, "deploy", production);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AcornError);
    expect((error as AcornError).code).toBe("FORBIDDEN");
    expect(ERROR_DETAILS.FORBIDDEN.status).toBe(403);
  });

  test("the ability is built once per principal object", () => {
    const authorizer = createAuthorizer();
    const principal = testPrincipal("viewer");
    expect(authorizer.abilityFor(principal)).toBe(authorizer.abilityFor(principal));
  });

  test("decisionWithoutSubject tells when the subject's attributes matter", () => {
    expect(decisionWithoutSubject(defineAbilityFor(TEST_ADMIN_PRINCIPAL), "deploy", "Resource")).toBe(true);
    expect(decisionWithoutSubject(defineAbilityFor(TEST_PRINCIPALS.viewer), "read", "Resource")).toBeNull();
    expect(decisionWithoutSubject(defineAbilityFor(TEST_PRINCIPALS.viewer), "manageServers", "Server")).toBe(false);
    expect(decisionWithoutSubject(defineAbilityFor(TEST_PRINCIPALS.viewer), "read", "InstanceSettings")).toBe(true);
  });
});
