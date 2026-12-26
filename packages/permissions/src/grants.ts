import type { Capability, OrganizationRole, ProjectRoleName, SubjectType } from "@neotamia/ntacorn-contracts";

// What each role grants on its own (spec M4 2). Inheritance (ROLE_PARENT) adds the grants of every
// role a role inherits, so `owner` holds everything below it. The tables are data: the matrix test,
// the API guard and the web read the same rules.

/** A capability on some subject types. */
export interface Grant {
  action: Capability;
  subjects: readonly SubjectType[];
}

/** Subjects that belong to a project: a project role grants rights on them only. */
export const PROJECT_SUBJECTS = [
  "Project",
  "Environment",
  "Resource",
  "Deployment",
  "Domain",
  "Variable",
  "Trigger",
  "RepositoryLink",
] as const satisfies readonly SubjectType[];

/**
 * Grants of the project roles, on their project (or on every project for an organization role that
 * inherits them). `terminal` is for project admins and above (M4-E).
 */
export const PROJECT_ROLE_GRANTS: Readonly<Record<ProjectRoleName, readonly Grant[]>> = {
  viewer: [{ action: "read", subjects: PROJECT_SUBJECTS }],
  deployer: [{ action: "deploy", subjects: ["Resource", "Environment"] }],
  project_admin: [
    { action: "manage", subjects: ["Project", "Environment", "Resource", "Domain", "Variable", "Trigger"] },
    { action: "manageGit", subjects: ["RepositoryLink"] },
    { action: "terminal", subjects: ["Resource"] },
  ],
};

/**
 * Grants of the organization roles on what is not a project's: servers, the GitHub App, users,
 * tokens, the audit log and the instance. Changing the instance settings is the owner's.
 */
export const ORGANIZATION_ROLE_GRANTS: Readonly<Record<OrganizationRole, readonly Grant[]>> = {
  member: [],
  admin: [
    { action: "read", subjects: ["Server", "GitApp", "Membership", "Invitation", "ApiToken", "AuditEvent"] },
    { action: "manageServers", subjects: ["Server"] },
    { action: "manageGit", subjects: ["GitApp"] },
    { action: "manageUsers", subjects: ["Membership", "Invitation"] },
    // Revoking someone else's token (a leaked one, a user who left).
    { action: "manage", subjects: ["ApiToken"] },
  ],
  owner: [{ action: "manageInstance", subjects: ["InstanceSettings"] }],
};

/** Every signed-in user reads the instance settings (base domain, sign-up rules) the UI shows. */
export const USER_GRANTS: readonly Grant[] = [{ action: "read", subjects: ["InstanceSettings"] }];

/** A user reads and manages its own personal API tokens (subject `ownerId`). */
export const OWN_TOKEN_GRANTS: readonly Grant[] = [
  { action: "read", subjects: ["ApiToken"] },
  { action: "manage", subjects: ["ApiToken"] },
];

/** A project admin of any project browses the GitHub App's installations to link a repository. */
export const PROJECT_ADMIN_EXTRA_GRANTS: readonly Grant[] = [{ action: "read", subjects: ["GitApp"] }];

/**
 * Feature each capability needs, for licences (NTA-6). Empty in M4: no capability is gated, and
 * `AbilityContext.features` changes nothing until an entry is added here.
 */
export const FEATURE_GATES: Readonly<Partial<Record<Capability, string>>> = {};
