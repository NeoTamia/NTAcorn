import {
  ORGANIZATION_ROLES,
  PROJECT_ROLES,
  type OrganizationRole,
  type ProjectRoleName,
} from "@neotamia/ntacorn-contracts";

export const USER_SECTIONS = [
  { to: "/users", label: "Members" },
  { to: "/users/invitations", label: "Invitations" },
  { to: "/users/tokens", label: "API tokens" },
];

const ORGANIZATION_ROLE_LABELS: Record<OrganizationRole, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};
const PROJECT_ROLE_LABELS: Record<ProjectRoleName, string> = {
  project_admin: "Project admin",
  deployer: "Deployer",
  viewer: "Viewer",
};

export const organizationRoleLabel = (role: OrganizationRole): string => ORGANIZATION_ROLE_LABELS[role];
export const projectRoleLabel = (role: ProjectRoleName): string => PROJECT_ROLE_LABELS[role];

export const ORGANIZATION_ROLE_OPTIONS = ORGANIZATION_ROLES.map(role => ({
  value: role,
  label: ORGANIZATION_ROLE_LABELS[role],
}));
export const PROJECT_ROLE_OPTIONS = PROJECT_ROLES.map(role => ({ value: role, label: PROJECT_ROLE_LABELS[role] }));

/** What an organization role grants, for the role pickers. */
export const ORGANIZATION_ROLE_HINTS: Record<OrganizationRole, string> = {
  owner: "Everything, including the instance settings and the other owners.",
  admin: "Every project, the servers, Git, users and terminals.",
  member: "Only the projects given below.",
};
