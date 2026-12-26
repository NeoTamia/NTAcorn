import { subject as tagSubject, type ForcedSubject, type MongoAbility } from "@casl/ability";
import {
  AcornError,
  ALL_SUBJECTS,
  type Authorizer,
  type AuthzSubject,
  type AuthzTarget,
  type Capability,
  type Principal,
  type Role,
  type SubjectType,
} from "@neotamia/ntacorn-contracts";

// Authorization of NTAcorn (spec M4 2, NTA-6, NTA-31): CASL abilities built from a Principal's
// roles, their inheritance and ABAC conditions, narrowed by its scopes. Pure: no HTTP framework,
// no database, so the API guard and the web (`useCan`) share it. Lot V owns this package; the
// foundation S6 froze its public types and the role inheritance.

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

/**
 * What else an ability depends on. Thought for licences (NTA-6): a feature missing from
 * `features` will remove the capabilities it gates. Absent: every feature.
 */
export interface AbilityContext {
  features?: readonly string[] | undefined;
}

/**
 * The ability of a principal (spec M4 2):
 * - `admin` (the static token) and `owner` may do everything;
 * - organization roles apply to every project, project roles to their project, narrowed by their
 *   conditions (`environment.kind`, `environment.serverId`);
 * - scopes other than `*` keep only the listed capabilities;
 * - a `service` gets its scopes only.
 *
 * Stub of the foundation: lot V implements it.
 */
export function defineAbilityFor(_principal: Principal, _context: AbilityContext = {}): AppAbility {
  throw new AcornError("NOT_IMPLEMENTED", "defineAbilityFor is not implemented yet");
}

/** CASL's form of an authorization target: a type alone, or the subject tagged with its type. */
export function toAbilitySubject(target: AuthzTarget): AbilitySubject {
  return typeof target === "string" ? target : tagSubject(target.type, { ...target });
}

/** The Authorizer port on defineAbilityFor. */
export function createAuthorizer(context: AbilityContext = {}): Authorizer {
  const can = (principal: Principal, action: Capability, target: AuthzTarget) =>
    defineAbilityFor(principal, context).can(action, toAbilitySubject(target));
  return {
    can,
    assert(principal, action, target) {
      if (!can(principal, action, target)) {
        const type = typeof target === "string" ? target : target.type;
        throw new AcornError("FORBIDDEN", `Not allowed to ${action} ${type}`);
      }
    },
  };
}
