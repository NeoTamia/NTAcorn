import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, IdSchema, SlugSchema, TimestampStringSchema } from "./common";
import { EnvironmentKindSchema } from "./domain";
import type { Principal } from "./ports";

// Users, organizations, roles, invitations, API tokens and the audit log of M4 (spec M4 2, 3).
// Users and their sessions live in the Better Auth tables (`auth_` prefix); the rest is NTAcorn's.
// Every project belongs to an organization; M4 ships one, `default`, created by the migration
// (M4-A). Tokens (invitations, API tokens) are stored as their SHA-256 only and returned once.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

/**
 * Fixed id of the `default` organization, inserted by the migration that adds organizations. Every
 * project created before M4 belongs to it, and it is the default of `projects.org_id`.
 */
export const DEFAULT_ORGANIZATION_ID = "01a2b215-7ace-76d3-b636-8be52971e8f7";
export const DEFAULT_ORGANIZATION_SLUG = "default";

// Roles (spec M4 2). Organization roles come from a Membership, project roles from a ProjectRole.
// Inheritance: owner > admin > project_admin > deployer > viewer (packages/permissions). `member`
// grants nothing by itself: a member's rights come from its project roles.

export const ORGANIZATION_ROLES = ["owner", "admin", "member"] as const;
export const OrganizationRoleSchema = Type.Enum(ORGANIZATION_ROLES);
export type OrganizationRole = Static<typeof OrganizationRoleSchema>;

export const PROJECT_ROLES = ["project_admin", "deployer", "viewer"] as const;
export const ProjectRoleNameSchema = Type.Enum(PROJECT_ROLES);
export type ProjectRoleName = Static<typeof ProjectRoleNameSchema>;

/** Every role name, organization and project roles together. */
export const ROLES = [...ORGANIZATION_ROLES, ...PROJECT_ROLES] as const;
export const RoleSchema = Type.Enum(ROLES);
export type Role = Static<typeof RoleSchema>;

// CASL capabilities and subjects (spec M4 2). `read` applies to every subject (`all`).

export const CAPABILITIES = [
  "read",
  "deploy",
  "manage",
  "manageServers",
  "manageGit",
  "terminal",
  "manageUsers",
  "manageInstance",
] as const;
export const CapabilitySchema = Type.Enum(CAPABILITIES);
export type Capability = Static<typeof CapabilitySchema>;

export const SUBJECT_TYPES = [
  "Project",
  "Environment",
  "Resource",
  "Deployment",
  "Domain",
  "Variable",
  "Trigger",
  "Server",
  "GitApp",
  "RepositoryLink",
  "Membership",
  "Invitation",
  "ApiToken",
  "AuditEvent",
  "InstanceSettings",
] as const;
export const SubjectTypeSchema = Type.Enum(SUBJECT_TYPES);
export type SubjectType = Static<typeof SubjectTypeSchema>;
/** CASL's wildcard subject, for rules on every subject type. */
export const ALL_SUBJECTS = "all";

/**
 * The subjects each capability applies to (spec M4 2). `read` applies to all of them. `manage`
 * also covers `ApiToken`: creating and revoking a personal token is a right a scoped token may lack.
 */
export const CAPABILITY_SUBJECTS: Readonly<Record<Capability, readonly SubjectType[]>> = {
  read: SUBJECT_TYPES,
  deploy: ["Resource", "Environment"],
  manage: ["Project", "Environment", "Resource", "Domain", "Variable", "Trigger", "ApiToken"],
  manageServers: ["Server"],
  manageGit: ["GitApp", "RepositoryLink"],
  terminal: ["Resource"],
  manageUsers: ["Membership", "Invitation"],
  manageInstance: ["InstanceSettings"],
};

/**
 * ABAC conditions narrowing a project role (spec M4 2): `environmentKinds: ["preview"]` makes a
 * deployer that deploys previews only. Absent conditions put no limit.
 */
export const ProjectRoleConditionsSchema = Type.Object(
  {
    environmentKinds: Type.Optional(Type.Array(EnvironmentKindSchema, { minItems: 1, uniqueItems: true })),
    serverIds: Type.Optional(Type.Array(IdSchema, { minItems: 1, uniqueItems: true })),
  },
  strict
);
export type ProjectRoleConditions = Static<typeof ProjectRoleConditionsSchema>;

/** A project role as a Principal carries it. */
export const PrincipalProjectRoleSchema = Type.Object(
  {
    projectId: IdSchema,
    role: ProjectRoleNameSchema,
    conditions: Type.Optional(ProjectRoleConditionsSchema),
  },
  strict
);
export type PrincipalProjectRole = Static<typeof PrincipalProjectRoleSchema>;

/**
 * What an Authorizer decides on: a subject type alone (`"Server"`), or a subject with the attributes
 * the ABAC conditions read. `environment.kind`, `environment.serverId` and `project.tags` are the
 * conditions of spec M4 2; `ownerId` is the user an object belongs to (an API token).
 */
export const AuthzSubjectSchema = Type.Object(
  {
    type: SubjectTypeSchema,
    id: Type.Optional(Type.String({ minLength: 1 })),
    project: Type.Optional(
      Type.Object({ id: IdSchema, tags: Type.Optional(Type.Array(Type.String({ maxLength: 64 }))) }, strict)
    ),
    environment: Type.Optional(
      Type.Object(
        { id: Type.Optional(IdSchema), kind: EnvironmentKindSchema, serverId: Type.Optional(IdSchema) },
        strict
      )
    ),
    ownerId: Type.Optional(IdSchema),
  },
  strict
);
export type AuthzSubject = Static<typeof AuthzSubjectSchema>;
export type AuthzTarget = SubjectType | AuthzSubject;

// Organizations and memberships (M4-A).

export const OrganizationSchema = Type.Object(
  { id: IdSchema, slug: SlugSchema, name: Name, createdAt: DateTimeSchema, updatedAt: DateTimeSchema },
  strict
);
export type Organization = StaticDecode<typeof OrganizationSchema>;

export const MembershipSchema = Type.Object(
  {
    userId: IdSchema,
    orgId: IdSchema,
    role: OrganizationRoleSchema,
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type Membership = StaticDecode<typeof MembershipSchema>;

export const ProjectRoleSchema = Type.Object(
  {
    userId: IdSchema,
    projectId: IdSchema,
    role: ProjectRoleNameSchema,
    conditions: Type.Optional(ProjectRoleConditionsSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type ProjectRole = StaticDecode<typeof ProjectRoleSchema>;

/**
 * A user as the API returns it: the Better Auth user and its membership of the organization. The
 * password and the second factor secrets never leave the auth tables.
 */
export const UserSchema = Type.Object(
  {
    id: IdSchema,
    email: Type.String({ format: "email", maxLength: 254 }),
    name: Type.String({ maxLength: 200 }),
    emailVerified: Type.Boolean(),
    image: Type.Optional(Type.String({ maxLength: 2048 })),
    twoFactorEnabled: Type.Boolean(),
    role: OrganizationRoleSchema,
    projectRoles: Type.Array(PrincipalProjectRoleSchema),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type User = StaticDecode<typeof UserSchema>;

// Instance authentication settings (M4-B, spec M4 1).

export const InstanceAuthSettingsSchema = Type.Object(
  {
    /** Public sign-up. Off by default: users join through an invitation (spec M4 4.6, criterion 1). */
    registrationEnabled: Type.Boolean(),
    /** Owners and admins must enable a second factor before they act (M4-B). */
    requireTwoFactorForAdmins: Type.Boolean(),
  },
  strict
);
export type InstanceAuthSettings = Static<typeof InstanceAuthSettingsSchema>;
export const DEFAULT_INSTANCE_AUTH_SETTINGS: InstanceAuthSettings = {
  registrationEnabled: false,
  requireTwoFactorForAdmins: false,
};
/** PATCH /instance/settings `auth`: only the fields given change. */
export const UpdateInstanceAuthSettingsSchema = Type.Object(
  {
    registrationEnabled: Type.Optional(Type.Boolean()),
    requireTwoFactorForAdmins: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateInstanceAuthSettings = Static<typeof UpdateInstanceAuthSettingsSchema>;

export const AuthProviderKindSchema = Type.Enum(["github", "google", "microsoft", "oidc"]);
export type AuthProviderKind = Static<typeof AuthProviderKindSchema>;

/**
 * GET /auth-config, public: what the login page offers. `bootstrapRequired` is true until the owner
 * exists; the UI then sends the visitor to the bootstrap link page.
 */
export const AuthConfigSchema = Type.Object(
  {
    emailPassword: Type.Boolean(),
    passkeys: Type.Boolean(),
    registrationEnabled: Type.Boolean(),
    requireTwoFactorForAdmins: Type.Boolean(),
    bootstrapRequired: Type.Boolean(),
    providers: Type.Array(
      Type.Object(
        {
          /** Better Auth provider id: `github`, `google`, `microsoft`, or the generic OIDC provider id. */
          id: Type.String({ minLength: 1, maxLength: 64 }),
          kind: AuthProviderKindSchema,
          name: Name,
        },
        strict
      )
    ),
  },
  strict
);
export type AuthConfig = Static<typeof AuthConfigSchema>;

/**
 * POST /bootstrap, public: creates the first user as owner with the one-time bootstrap token that
 * install.sh prints (ACORN_BOOTSTRAP_TOKEN_FILE). Refused once an owner exists.
 */
export const BootstrapOwnerSchema = Type.Object(
  {
    token: Type.String({ minLength: 32, maxLength: 256 }),
    email: Type.String({ format: "email", maxLength: 254 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    password: Type.String({ minLength: 12, maxLength: 256 }),
  },
  strict
);
export type BootstrapOwner = Static<typeof BootstrapOwnerSchema>;

// Users API (/users).

export const UserListSchema = list(UserSchema);
export type UserList = StaticDecode<typeof UserListSchema>;
export const UserParamsSchema = Type.Object({ userId: IdSchema }, strict);

/** PATCH /users/:userId: the organization role. The last owner cannot be demoted. */
export const UpdateUserSchema = Type.Object({ role: OrganizationRoleSchema }, strict);
export type UpdateUser = Static<typeof UpdateUserSchema>;

/** PUT /users/:userId/project-roles: replaces every project role of the user. */
export const PutProjectRolesSchema = Type.Object(
  { items: Type.Array(PrincipalProjectRoleSchema, { maxItems: 1000 }) },
  strict
);
export type PutProjectRoles = Static<typeof PutProjectRolesSchema>;
export const ProjectRoleListSchema = list(ProjectRoleSchema);
export type ProjectRoleList = StaticDecode<typeof ProjectRoleListSchema>;

/** GET /users/me: who the caller is, for the UI (useCan). `user` is absent for a static or service token. */
export const CurrentPrincipalSchema = Type.Object(
  {
    principal: Type.Object(
      {
        subject: Type.String({ minLength: 1 }),
        kind: Type.Enum(["admin", "user", "service"]),
        orgId: Type.Optional(Type.String()),
        scopes: Type.Array(Type.String()),
        userId: Type.Optional(IdSchema),
        roles: Type.Optional(Type.Array(OrganizationRoleSchema)),
        projectRoles: Type.Optional(Type.Array(PrincipalProjectRoleSchema)),
        tokenId: Type.Optional(IdSchema),
      },
      strict
    ),
    user: Type.Optional(UserSchema),
    organization: OrganizationSchema,
  },
  strict
);
export type CurrentPrincipal = StaticDecode<typeof CurrentPrincipalSchema>;

// Invitations (/invitations). The link carries a one-time token; only its SHA-256 is stored.

/** Lifetime of an invitation: 7 days. */
export const INVITATION_TTL_MS = 604_800_000;
/** An invitation token in clear: 32 random bytes, base64url. Sent once, in the link. */
export const InvitationTokenSchema = Type.String({ minLength: 32, maxLength: 256 });

export const InvitationSchema = Type.Object(
  {
    id: IdSchema,
    email: Type.String({ format: "email", maxLength: 254 }),
    orgId: IdSchema,
    role: OrganizationRoleSchema,
    /** Project roles granted when the invitation is accepted. */
    projectRoles: Type.Array(PrincipalProjectRoleSchema),
    invitedBy: Type.Optional(IdSchema),
    expiresAt: DateTimeSchema,
    acceptedAt: Type.Optional(DateTimeSchema),
    createdAt: DateTimeSchema,
  },
  strict
);
export type Invitation = StaticDecode<typeof InvitationSchema>;
export const InvitationListSchema = list(InvitationSchema);
export type InvitationList = StaticDecode<typeof InvitationListSchema>;
export const InvitationParamsSchema = Type.Object({ invitationId: IdSchema }, strict);

/** A stored invitation (never sent over the API: only the token hash is kept). */
export type InvitationRecord = Invitation & {
  /** SHA-256 of the token, hex. */
  tokenHash: string;
};

export const CreateInvitationSchema = Type.Object(
  {
    email: Type.String({ format: "email", maxLength: 254 }),
    role: OrganizationRoleSchema,
    projectRoles: Type.Optional(Type.Array(PrincipalProjectRoleSchema, { maxItems: 1000 })),
  },
  strict
);
export type CreateInvitation = Static<typeof CreateInvitationSchema>;

/** The link is mailed, and returned once here so that an instance without SMTP can hand it over. */
export const CreateInvitationResultSchema = Type.Object(
  { invitation: InvitationSchema, acceptUrl: Type.String({ minLength: 1, maxLength: 4096 }) },
  strict
);
export type CreateInvitationResult = StaticDecode<typeof CreateInvitationResultSchema>;

/** POST /invitations/inspect (public) and /invitations/accept (signed in as the invited email). */
export const InvitationTokenBodySchema = Type.Object({ token: InvitationTokenSchema }, strict);
export type InvitationTokenBody = Static<typeof InvitationTokenBodySchema>;

/** What the sign-up page of an invitation shows. INVITATION_INVALID (410) once used or expired. */
export const InvitationPreviewSchema = Type.Object(
  {
    email: Type.String({ format: "email", maxLength: 254 }),
    organization: Type.Object({ slug: SlugSchema, name: Name }, strict),
    role: OrganizationRoleSchema,
    expiresAt: DateTimeSchema,
  },
  strict
);
export type InvitationPreview = StaticDecode<typeof InvitationPreviewSchema>;

// Personal API tokens (M4-C, /tokens). `acorn_pat_` then 32 random bytes in base64url.

export const API_TOKEN_PREFIX = "acorn_pat_";
/** Characters kept in clear after the prefix to recognise a token in lists: `acorn_pat_AbCd1234`. */
export const API_TOKEN_DISPLAY_LENGTH = 8;
export const ApiTokenSecretSchema = Type.String({ pattern: "^acorn_pat_[A-Za-z0-9_-]{43}$" });

/** Scopes of an API token: `*` (everything its user may do) or capabilities, which narrow it. */
export const API_TOKEN_SCOPES = ["*", ...CAPABILITIES] as const;
export const ApiTokenScopeSchema = Type.Enum(API_TOKEN_SCOPES);
export type ApiTokenScope = Static<typeof ApiTokenScopeSchema>;

export const ApiTokenSchema = Type.Object(
  {
    id: IdSchema,
    userId: IdSchema,
    name: Name,
    /** `acorn_pat_` and the first API_TOKEN_DISPLAY_LENGTH characters of the secret. */
    prefix: Type.String({ pattern: "^acorn_pat_[A-Za-z0-9_-]{1,16}$" }),
    scopes: Type.Array(ApiTokenScopeSchema, { minItems: 1, uniqueItems: true }),
    lastUsedAt: Type.Optional(DateTimeSchema),
    /** Absent: the token does not expire. */
    expiresAt: Type.Optional(DateTimeSchema),
    createdAt: DateTimeSchema,
  },
  strict
);
export type ApiToken = StaticDecode<typeof ApiTokenSchema>;
export const ApiTokenListSchema = list(ApiTokenSchema);
export type ApiTokenList = StaticDecode<typeof ApiTokenListSchema>;
export const ApiTokenParamsSchema = Type.Object({ tokenId: IdSchema }, strict);

/** A stored API token: only the hash of the secret is kept. */
export type ApiTokenRecord = ApiToken & {
  /** SHA-256 of the secret, hex. */
  tokenHash: string;
};

export const CreateApiTokenSchema = Type.Object(
  {
    name: Name,
    scopes: Type.Array(ApiTokenScopeSchema, { minItems: 1, uniqueItems: true }),
    expiresAt: Type.Optional(DateTimeSchema),
  },
  strict
);
export type CreateApiToken = StaticDecode<typeof CreateApiTokenSchema>;

/** The secret is returned once, here. */
export const CreateApiTokenResultSchema = Type.Object({ token: ApiTokenSchema, secret: ApiTokenSecretSchema }, strict);
export type CreateApiTokenResult = StaticDecode<typeof CreateApiTokenResultSchema>;

// Device flow of `acorn login` (M4-C): the CLI asks for a code, the UI approves the short user
// code, the CLI polls until it receives a personal API token.

/** Lifetime of a device code: 10 minutes. */
export const DEVICE_CODE_TTL_MS = 600_000;
/** Seconds the CLI waits between two polls. */
export const DEVICE_POLL_INTERVAL_S = 5;

export const StartDeviceLoginSchema = Type.Object(
  { clientName: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })) },
  strict
);
export type StartDeviceLogin = Static<typeof StartDeviceLoginSchema>;

export const DeviceLoginSchema = Type.Object(
  {
    /** Secret of the CLI, polled with; only its hash is stored. */
    deviceCode: Type.String({ minLength: 32, maxLength: 256 }),
    /** Short code the user types in the UI, `ABCD-EFGH`. */
    userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
    /**
     * UI page that approves the code. It never carries the code (security review L1): a link alone
     * cannot get an attacker's `acorn login` approved, the user types the code their terminal shows.
     */
    verificationUrl: Type.String({ minLength: 1, maxLength: 4096 }),
    expiresAt: DateTimeSchema,
    interval: Type.Integer({ minimum: 1 }),
  },
  strict
);
export type DeviceLogin = StaticDecode<typeof DeviceLoginSchema>;

export const PollDeviceLoginSchema = Type.Object(
  { deviceCode: Type.String({ minLength: 32, maxLength: 256 }) },
  strict
);
export type PollDeviceLogin = Static<typeof PollDeviceLoginSchema>;

/** `pending` until the UI approves; TOKEN_EXPIRED (401) once the code expired. */
export const DeviceLoginResultSchema = Type.Union([
  Type.Object({ status: Type.Literal("pending") }, strict),
  Type.Object({ status: Type.Literal("denied") }, strict),
  Type.Object({ status: Type.Literal("approved"), ...CreateApiTokenResultSchema.properties }, strict),
]);
export type DeviceLoginResult = StaticDecode<typeof DeviceLoginResultSchema>;

/** POST /tokens/device/inspect, signed in: the request behind the code the user typed. */
export const InspectDeviceLoginSchema = Type.Object(
  { userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }) },
  strict
);
export type InspectDeviceLogin = Static<typeof InspectDeviceLoginSchema>;

/**
 * A pending device code, shown before the user approves it (security review L1): the name the
 * client gave (`acorn login --name`, the host name by default) and when it asked.
 */
export const DeviceLoginRequestSchema = Type.Object(
  {
    /** Absent when the client gave none. */
    clientName: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    createdAt: DateTimeSchema,
    expiresAt: DateTimeSchema,
  },
  strict
);
export type DeviceLoginRequest = StaticDecode<typeof DeviceLoginRequestSchema>;

/** POST /tokens/device/approve, signed in: approves (or denies) the code for the caller. */
export const ApproveDeviceLoginSchema = Type.Object(
  {
    userCode: Type.String({ pattern: "^[A-Z0-9]{4}-[A-Z0-9]{4}$" }),
    approve: Type.Boolean(),
    name: Type.Optional(Name),
    scopes: Type.Optional(Type.Array(ApiTokenScopeSchema, { minItems: 1, uniqueItems: true })),
    expiresAt: Type.Optional(DateTimeSchema),
  },
  strict
);
export type ApproveDeviceLogin = StaticDecode<typeof ApproveDeviceLoginSchema>;

// Audit log (/audit). Never a secret in `data`: no token, password, variable value nor key.

export const AuditOutcomeSchema = Type.Enum(["success", "denied", "failure"]);
export type AuditOutcome = Static<typeof AuditOutcomeSchema>;

/** `<domain>.<verb>`, lowercase with underscores: `deployment.created`, `auth.login_failed`. */
export const AuditActionSchema = Type.String({ pattern: "^[a-z][a-z_]*(\\.[a-z][a-z_]*)+$", maxLength: 100 });
export type AuditAction = Static<typeof AuditActionSchema>;

/**
 * Actions the API records (spec M4 4.3, lot V): authentication and the sensitive actions. The list
 * documents the names; AuditActionSchema accepts others of the same shape.
 */
export const AUDIT_ACTIONS = [
  "auth.login",
  "auth.login_failed",
  "auth.logout",
  "auth.two_factor_enabled",
  "auth.two_factor_disabled",
  "auth.passkey_added",
  "auth.passkey_removed",
  "auth.bootstrap",
  "authz.denied",
  "user.updated",
  "user.removed",
  "user.project_roles_updated",
  "invitation.created",
  "invitation.accepted",
  "invitation.revoked",
  "token.created",
  "token.revoked",
  "instance.updated",
  "project.created",
  "project.updated",
  "project.deleted",
  "environment.created",
  "environment.updated",
  "environment.deleted",
  "resource.created",
  "resource.updated",
  "resource.deleted",
  "resource.restarted",
  "resource.stopped",
  "deployment.created",
  "deployment.cancelled",
  "deployment.rollback",
  "variables.updated",
  "domain.attached",
  "domain.updated",
  "domain.detached",
  "server.created",
  "server.updated",
  "server.removed",
  "server.join_token_rotated",
  "server.joined",
  "git.app_configured",
  "git.app_removed",
  "git.repository_linked",
  "git.repository_unlinked",
  "git.installation_allowed",
  "git.installation_denied",
  "git.trigger_created",
  "git.trigger_updated",
  "git.trigger_removed",
  "preview.policy_updated",
  "preview.approved",
  "preview.destroyed",
  "terminal.opened",
  "terminal.closed",
  // M5 (spec M5 2): providers, channels, backups and certificates. Never a secret in `data`.
  "secret_provider.created",
  "secret_provider.updated",
  "secret_provider.removed",
  "secret_provider.bound",
  "secret_provider.unbound",
  "notification_channel.created",
  "notification_channel.updated",
  "notification_channel.removed",
  "notification_rule.created",
  "notification_rule.updated",
  "notification_rule.removed",
  "backup_destination.created",
  "backup_destination.updated",
  "backup_destination.removed",
  "backup_policy.created",
  "backup_policy.updated",
  "backup_policy.removed",
  "backup.started",
  "backup.restored",
  "seed_policy.updated",
  "seed_policy.removed",
  "certificate.uploaded",
  "certificate.removed",
  "certificate.expiry_checked",
] as const;
export type KnownAuditAction = (typeof AUDIT_ACTIONS)[number];

/** Who acted: the parts of the Principal worth keeping, never its scopes or roles. */
export const AuditActorSchema = Type.Object(
  {
    subject: Type.String({ minLength: 1 }),
    kind: Type.Enum(["admin", "user", "service", "anonymous"]),
    userId: Type.Optional(IdSchema),
    orgId: Type.Optional(Type.String()),
    tokenId: Type.Optional(IdSchema),
  },
  strict
);
export type AuditActor = Static<typeof AuditActorSchema>;

/** The actor of an audit event for a principal, or `anonymous` before authentication. */
export function auditActor(principal: Principal | null | undefined): AuditActor {
  if (!principal) return { subject: "anonymous", kind: "anonymous" };
  return {
    subject: principal.subject,
    kind: principal.kind,
    ...(principal.userId ? { userId: principal.userId } : {}),
    ...(principal.orgId ? { orgId: principal.orgId } : {}),
    ...(principal.tokenId ? { tokenId: principal.tokenId } : {}),
  };
}

export const AuditTargetSchema = Type.Object(
  { type: Type.String({ minLength: 1, maxLength: 64 }), id: Type.Optional(Type.String({ maxLength: 256 })) },
  strict
);
export type AuditTarget = Static<typeof AuditTargetSchema>;

const AuditData = Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]));

/** What AuditLog.record receives; the store adds `id` and `at`. */
export const AuditEventInputSchema = Type.Object(
  {
    actor: AuditActorSchema,
    action: AuditActionSchema,
    target: Type.Optional(AuditTargetSchema),
    outcome: AuditOutcomeSchema,
    ip: Type.Optional(Type.String({ maxLength: 64 })),
    userAgent: Type.Optional(Type.String({ maxLength: 512 })),
    data: Type.Optional(AuditData),
  },
  strict
);
export type AuditEventInput = Static<typeof AuditEventInputSchema>;

export const AuditEventSchema = Type.Object(
  { id: IdSchema, at: DateTimeSchema, ...AuditEventInputSchema.properties },
  strict
);
export type AuditEvent = StaticDecode<typeof AuditEventSchema>;

/**
 * GET /audit: most recent first. `before` is the id of the last event of the previous page; `from`
 * (inclusive) and `to` (exclusive) bound the time of the events. The dates stay strings here: a
 * query string carries text, and the repository reads them.
 */
export const AuditQuerySchema = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })),
    before: Type.Optional(IdSchema),
    from: Type.Optional(TimestampStringSchema),
    to: Type.Optional(TimestampStringSchema),
    action: Type.Optional(AuditActionSchema),
    actor: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    targetType: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    targetId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    outcome: Type.Optional(AuditOutcomeSchema),
  },
  strict
);
export type AuditQuery = Static<typeof AuditQuerySchema>;

export const AuditEventListSchema = Type.Object(
  { items: Type.Array(AuditEventSchema), nextCursor: Type.Optional(IdSchema) },
  strict
);
export type AuditEventList = StaticDecode<typeof AuditEventListSchema>;
