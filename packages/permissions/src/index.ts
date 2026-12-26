import {
  createMongoAbility,
  subject as tagSubject,
  type ForcedSubject,
  type MongoAbility,
  type MongoQuery,
  type RawRuleOf,
} from "@casl/ability";
import {
  AcornError,
  ALL_SUBJECTS,
  CAPABILITIES,
  CAPABILITY_SUBJECTS,
  type Authorizer,
  type AuthzSubject,
  type AuthzTarget,
  type Capability,
  type Principal,
  type ProjectRoleConditions,
  type Role,
  type SubjectType,
} from "@neotamia/ntacorn-contracts";
import {
  FEATURE_GATES,
  ORGANIZATION_ROLE_GRANTS,
  OWN_TOKEN_GRANTS,
  PROJECT_ADMIN_EXTRA_GRANTS,
  PROJECT_ROLE_GRANTS,
  USER_GRANTS,
  type Grant,
} from "./grants";

// Authorization of NTAcorn (spec M4 2, NTA-6, NTA-31): CASL abilities built from a Principal's
// roles, their inheritance and ABAC conditions, narrowed by its scopes. Pure: no HTTP framework,
// no database, so the API guard and the web (`useCan`) share it.

export * from "./grants";

/**
 * Role inheritance (spec M4 2): each role grants what the next one grants. `member` inherits
 * nothing: a member's rights come from its project roles.
 */
export const ROLE_PARENT: Readonly<Record<Role, Role | null>> = {
  owner: "admin",
  admin: "project_admin",
  project_admin: "deployer",
  deployer: "viewer",
  viewer: null,
  member: null,
};

/** The role and every role it inherits, strongest first: `deployer` gives `[deployer, viewer]`. */
export function inheritedRoles(role: Role): Role[] {
  const roles: Role[] = [];
  for (let current: Role | null = role; current; current = ROLE_PARENT[current]) roles.push(current);
  return roles;
}

/** True when `role` grants at least what `other` grants. */
export function roleIncludes(role: Role, other: Role): boolean {
  return inheritedRoles(role).includes(other);
}

/** A subject as CASL sees it: tagged with its type, its attributes readable by the conditions. */
export type TaggedSubject = AuthzSubject & ForcedSubject<SubjectType>;
export type AbilitySubject = SubjectType | typeof ALL_SUBJECTS | TaggedSubject;
export type AppAbility = MongoAbility<[Capability, AbilitySubject]>;
type AppRule = RawRuleOf<AppAbility>;

/**
 * CASL treats the action `manage` as "any action" by default, which would make our `manage`
 * capability imply `deploy`, `terminal` and the rest. The wildcard gets a name no capability uses.
 */
const ANY_ACTION = "__any_action__";

/**
 * What else an ability depends on. Thought for licences (NTA-6): with `features`, a capability
 * whose feature (`gates`, FEATURE_GATES by default) is missing is removed. Absent: every feature.
 */
export interface AbilityContext {
  features?: readonly string[] | undefined;
  gates?: Readonly<Partial<Record<Capability, string>>> | undefined;
}

/**
 * ABAC conditions a role can carry: the project role conditions of the contracts, and the project
 * tags, which no stored role carries yet (no `projects.tags` column, deviation 104).
 */
export type AbacConditions = ProjectRoleConditions & { projectTags?: readonly string[] | undefined };

/**
 * The CASL conditions of a project role on `projectId` for `action`. Reading follows the project
 * role alone; the ABAC conditions narrow what the role changes (deploy, manage, terminal...): a
 * deployer limited to previews sees the whole project and deploys its previews only.
 */
export function abacConditions(projectId: string, action: Capability, conditions: AbacConditions = {}): MongoQuery {
  const query: Record<string, unknown> = { "project.id": projectId };
  if (action === "read") return query;
  if (conditions.environmentKinds) query["environment.kind"] = { $in: [...conditions.environmentKinds] };
  if (conditions.serverIds) query["environment.serverId"] = { $in: [...conditions.serverIds] };
  if (conditions.projectTags) query["project.tags"] = { $in: [...conditions.projectTags] };
  return query;
}

const rulesOf = (grants: readonly Grant[], conditions?: (action: Capability) => MongoQuery): AppRule[] =>
  grants.map(grant => ({
    action: grant.action,
    subject: [...grant.subjects],
    ...(conditions ? { conditions: conditions(grant.action) } : {}),
  }));

/** Grants of a role and of every role it inherits. */
function inheritedGrants(role: Role): { project: Grant[]; organization: Grant[] } {
  const project: Grant[] = [];
  const organization: Grant[] = [];
  for (const inherited of inheritedRoles(role)) {
    if (inherited in PROJECT_ROLE_GRANTS)
      project.push(...PROJECT_ROLE_GRANTS[inherited as keyof typeof PROJECT_ROLE_GRANTS]);
    else organization.push(...ORGANIZATION_ROLE_GRANTS[inherited as keyof typeof ORGANIZATION_ROLE_GRANTS]);
  }
  return { project, organization };
}

/** Every capability on every subject it applies to. */
const everything = (): Grant[] => CAPABILITIES.map(action => ({ action, subjects: CAPABILITY_SUBJECTS[action] }));

function userRules(principal: Principal): AppRule[] {
  const rules: AppRule[] = rulesOf(USER_GRANTS);
  if (principal.userId) {
    const userId = principal.userId;
    rules.push(...rulesOf(OWN_TOKEN_GRANTS, () => ({ ownerId: userId })));
  }
  // Organization roles apply to every project of the organization, without conditions (deviation 105).
  for (const role of principal.roles ?? []) {
    const grants = inheritedGrants(role);
    rules.push(...rulesOf(grants.project), ...rulesOf(grants.organization));
  }
  let projectAdmin = false;
  for (const projectRole of principal.projectRoles ?? []) {
    const { project } = inheritedGrants(projectRole.role);
    const conditions: AbacConditions | undefined = projectRole.conditions;
    rules.push(...rulesOf(project, action => abacConditions(projectRole.projectId, action, conditions)));
    projectAdmin ||= projectRole.role === "project_admin";
  }
  if (projectAdmin) rules.push(...rulesOf(PROJECT_ADMIN_EXTRA_GRANTS));
  return rules;
}

/** Scopes other than `*` keep only the listed capabilities; unknown scopes grant nothing. */
function scopedCapabilities(scopes: readonly string[]): ReadonlySet<Capability> {
  if (scopes.includes("*")) return new Set(CAPABILITIES);
  return new Set(CAPABILITIES.filter(capability => scopes.includes(capability)));
}

/** The rules of a principal, before the scopes and the licence narrow them. */
function principalRules(principal: Principal): AppRule[] {
  switch (principal.kind) {
    // The static administrator token (M1, bootstrap): an owner of everything (M4-C).
    case "admin":
      return rulesOf(everything());
    // An integration (NTSites, Q12): its scopes are its only rights, on every subject they cover.
    case "service":
      return rulesOf(everything());
    case "user":
      return userRules(principal);
  }
}

/**
 * The ability of a principal (spec M4 2):
 * - `admin` (the static token) may do everything, like an owner;
 * - a `user` gets the grants of its organization roles on every project, and those of its project
 *   roles on their project, narrowed by their ABAC conditions (`environment.kind`,
 *   `environment.serverId`, `project.tags`); it also reads the instance settings and manages its
 *   own API tokens;
 * - a `service` gets the capabilities of its scopes, on every subject they apply to;
 * - scopes other than `*` keep only the listed capabilities, for users too (API tokens);
 * - with `context.features`, capabilities whose licence feature is missing are removed.
 */
export function defineAbilityFor(principal: Principal, context: AbilityContext = {}): AppAbility {
  const allowed = scopedCapabilities(principal.kind === "admin" ? ["*"] : principal.scopes);
  const gates = context.gates ?? FEATURE_GATES;
  const licensed = (action: Capability) => {
    const feature = gates[action];
    return !context.features || !feature || context.features.includes(feature);
  };
  const rules = principalRules(principal).filter(rule => {
    const action = rule.action as Capability;
    return allowed.has(action) && licensed(action);
  });
  return createMongoAbility<AppAbility>(rules, { anyAction: ANY_ACTION });
}

/** CASL's form of an authorization target: a type alone, or the subject tagged with its type. */
export function toAbilitySubject(target: AuthzTarget): AbilitySubject {
  return typeof target === "string" ? target : tagSubject(target.type, { ...target });
}

/**
 * Whether the decision on `action` over subjects of `type` holds whatever the subject: true or
 * false when no rule that applies has conditions, null when the subject's attributes decide. The
 * API guard loads a subject only for null.
 */
export function decisionWithoutSubject(ability: AppAbility, action: Capability, type: SubjectType): boolean | null {
  const rules = ability.rulesFor(action, type);
  if (rules.length === 0) return false;
  return rules.some(rule => rule.conditions !== undefined || rule.inverted) ? null : ability.can(action, type);
}

/**
 * The Authorizer port on defineAbilityFor. A type alone (`"Server"`) asks whether the principal
 * may act on some subject of that type; a subject is decided on its attributes. Abilities are kept
 * per principal object, so a request that checks twice builds one.
 */
export function createAuthorizer(context: AbilityContext = {}): Authorizer & {
  abilityFor(principal: Principal): AppAbility;
} {
  const abilities = new WeakMap<Principal, AppAbility>();
  const abilityFor = (principal: Principal) => {
    let ability = abilities.get(principal);
    if (!ability) {
      ability = defineAbilityFor(principal, context);
      abilities.set(principal, ability);
    }
    return ability;
  };
  const can = (principal: Principal, action: Capability, target: AuthzTarget) =>
    abilityFor(principal).can(action, toAbilitySubject(target));
  return {
    abilityFor,
    can,
    assert(principal, action, target) {
      if (!can(principal, action, target)) {
        const type = typeof target === "string" ? target : target.type;
        throw new AcornError("FORBIDDEN", `Not allowed to ${action} ${type}`);
      }
    },
  };
}
