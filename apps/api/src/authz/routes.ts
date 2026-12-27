import type {
  AuditAction,
  AuthzSubject,
  Capability,
  EnvironmentKind,
  KnownAuditAction,
  SubjectType,
} from "@neotamia/ntacorn-contracts";

// The authorization of every API v1 route (spec M4 4.3, lot V), keyed by `METHOD path` as Elysia
// lists them (`app.routes`). The guard of routes/v1.ts reads this table; a route missing from it is
// refused with 403, and tests/unit/authz-routes.test.ts fails until it has an entry.

interface RuleBase {
  /** Recorded once the route answers (success, or failure for an error status). */
  audit?: KnownAuditAction | AuditAction | undefined;
}

/** No principal: the request is authenticated by something else, or needs nothing. */
export interface PublicRule extends RuleBase {
  kind: "public";
  reason: string;
}

/**
 * Any principal: the handler acts on the caller's own identity or checks a token itself. A route
 * that changes something (any method but GET and HEAD) needs a session or a token of scope `*`
 * (security review L3): a narrowed API token, read-only for one, would otherwise act beyond its
 * scope. `readOnly` marks a POST that reads and changes nothing.
 */
export interface SignedInRule extends RuleBase {
  kind: "signed-in";
  reason: string;
  readOnly?: boolean | undefined;
}

/** A capability on a subject, loaded from the route parameters for the ABAC conditions. */
export interface CapabilityRule extends RuleBase {
  kind: "capability";
  action: Capability;
  subject: SubjectType;
  /**
   * A list of every subject of the type: the guard asks whether the principal may act on any of
   * them, and `visible` (when given) keeps the items it may act on.
   */
  list?: { visible?: (item: { id: string }) => AuthzSubject } | undefined;
  /** The caller's own subject (its API tokens): `ownerId` is the principal's user. */
  own?: boolean | undefined;
  /** The environment kind the route acts on when no environment id says it (previews). */
  environmentKind?: EnvironmentKind | undefined;
}

export type RouteRule = PublicRule | SignedInRule | CapabilityRule;

const open = (reason: string, audit?: RuleBase["audit"]): PublicRule => ({ kind: "public", reason, audit });
const signedIn = (reason: string, audit?: RuleBase["audit"]): SignedInRule => ({ kind: "signed-in", reason, audit });
const signedInReadOnly = (reason: string): SignedInRule => ({ kind: "signed-in", reason, readOnly: true });

/** Whether a signed-in route changes something, so that a narrowed API token may not call it (L3). */
export function signedInChanges(rule: SignedInRule, method: string): boolean {
  return !rule.readOnly && method !== "GET" && method !== "HEAD";
}
const can = (
  action: Capability,
  subject: SubjectType,
  options: Omit<CapabilityRule, "kind" | "action" | "subject"> = {}
): CapabilityRule => ({ kind: "capability", action, subject, ...options });
const audited = (action: Capability, subject: SubjectType, audit: KnownAuditAction | AuditAction) =>
  can(action, subject, { audit });

const V1 = "/api/v1";

/** Every v1 route. Paths are relative to /api/v1; `*` is Elysia's method of `.all(...)`. */
const RULES: Record<string, RouteRule> = {
  // Public: registered before the 401 guard, each authenticated by its own token or harmless.
  "POST /agents/join": open("The one-time join token in the body authenticates the agent (I22)", "server.joined"),
  "GET /agents/ca": open("The instance CA certificate is public; agents check its fingerprint before joining"),
  "POST /webhooks/github": open("The HMAC of the raw body authenticates GitHub (I31)"),
  "GET /git/github/app/callback": open(
    "GitHub redirects the administrator's browser; the single-use manifest state authenticates it",
    "git.app_configured"
  ),
  "* /auth/*": open("Better Auth's own routes (sign-in, OAuth callbacks); lot U audits them through audit.auth"),
  "GET /auth-config": open("What the login page offers, before anyone signs in"),
  "POST /bootstrap": open("The one-time bootstrap token creates the first owner", "auth.bootstrap"),
  "POST /invitations/inspect": open("The invitation token in the body authenticates the preview"),
  "POST /tokens/device": open("The CLI asks for a device code before it has any credential"),
  "POST /tokens/device/token": open("The device code in the body authenticates the poll"),
  // M4-E (lot X): the session token of the first frame authenticates the terminal's WebSocket; the
  // session itself was checked by POST /resources/:resourceId/terminal.
  "WS /terminal": open("The single-use session token of its first frame authenticates the terminal"),

  // Signed in, whatever the rights.
  "GET /users/me": signedIn("The caller's own identity and roles, which the UI needs to know its rights"),
  "POST /invitations/accept": signedIn(
    "The invited user holds no role before accepting; the handler checks the invited address",
    "invitation.accepted"
  ),
  "POST /config/validate": signedInReadOnly(
    "Validates a paas.yaml document given in the body; reads and changes nothing"
  ),

  // Users, invitations, personal API tokens and the audit log (M4).
  "GET /users": can("read", "Membership"),
  "GET /users/:userId": can("read", "Membership"),
  "PATCH /users/:userId": audited("manageUsers", "Membership", "user.updated"),
  "DELETE /users/:userId": audited("manageUsers", "Membership", "user.removed"),
  "GET /users/:userId/project-roles": can("read", "Membership"),
  "PUT /users/:userId/project-roles": audited("manageUsers", "Membership", "user.project_roles_updated"),
  "GET /invitations": can("read", "Invitation"),
  "POST /invitations": audited("manageUsers", "Invitation", "invitation.created"),
  "DELETE /invitations/:invitationId": audited("manageUsers", "Invitation", "invitation.revoked"),
  "GET /tokens": can("read", "ApiToken", { own: true }),
  "POST /tokens": can("manage", "ApiToken", { own: true, audit: "token.created" }),
  "DELETE /tokens/:tokenId": can("manage", "ApiToken", { own: true, audit: "token.revoked" }),
  // Lot J8 (security review L1): the approval page shows what asked for the code before approving.
  "POST /tokens/device/inspect": can("manage", "ApiToken", { own: true }),
  "POST /tokens/device/approve": can("manage", "ApiToken", { own: true, audit: "token.device_approved" }),
  "GET /audit": can("read", "AuditEvent"),

  // Instance.
  "GET /instance/settings": can("read", "InstanceSettings"),
  "PATCH /instance/settings": audited("manageInstance", "InstanceSettings", "instance.updated"),

  // Servers (M2).
  "GET /servers": can("read", "Server"),
  "POST /servers": audited("manageServers", "Server", "server.created"),
  "GET /servers/:serverId": can("read", "Server"),
  "GET /servers/:serverId/environments": can("read", "Server"),
  "PATCH /servers/:serverId": audited("manageServers", "Server", "server.updated"),
  "DELETE /servers/:serverId": audited("manageServers", "Server", "server.removed"),
  "POST /servers/:serverId/join-token": audited("manageServers", "Server", "server.join_token_rotated"),

  // Git integration (M3).
  "POST /git/github/app/manifest": audited("manageGit", "GitApp", "git.app_manifest_created"),
  "GET /git/github/app": can("read", "GitApp"),
  "DELETE /git/github/app": audited("manageGit", "GitApp", "git.app_removed"),
  "GET /git/installations": can("read", "GitApp"),
  "GET /git/installations/:installationId/repositories": can("read", "GitApp"),
  // Lot J7 (M13, NTA-120): the project's members see which installations it may link repositories
  // from; owners and admins (manageGit on the App) keep that list.
  "GET /projects/:projectId/git/installations": can("read", "RepositoryLink"),
  "PUT /projects/:projectId/git/installations/:installationId": audited(
    "manageGit",
    "GitApp",
    "git.installation_allowed"
  ),
  "DELETE /projects/:projectId/git/installations/:installationId": audited(
    "manageGit",
    "GitApp",
    "git.installation_denied"
  ),
  "GET /resources/:resourceId/repository": can("read", "RepositoryLink"),
  "PUT /resources/:resourceId/repository": audited("manageGit", "RepositoryLink", "git.repository_linked"),
  "DELETE /resources/:resourceId/repository": audited("manageGit", "RepositoryLink", "git.repository_unlinked"),
  "GET /resources/:resourceId/triggers": can("read", "Trigger"),
  "POST /resources/:resourceId/triggers": audited("manage", "Trigger", "git.trigger_created"),
  "PATCH /triggers/:triggerId": audited("manage", "Trigger", "git.trigger_updated"),
  "DELETE /triggers/:triggerId": audited("manage", "Trigger", "git.trigger_removed"),
  "GET /projects/:projectId/preview-policy": can("read", "Project"),
  "PUT /projects/:projectId/preview-policy": audited("manage", "Project", "preview.policy_updated"),
  "GET /projects/:projectId/previews": can("read", "Environment", { environmentKind: "preview" }),
  "POST /projects/:projectId/previews/:pr/approve": can("deploy", "Environment", {
    environmentKind: "preview",
    audit: "preview.approved",
  }),
  "DELETE /projects/:projectId/previews/:pr": can("manage", "Environment", {
    environmentKind: "preview",
    audit: "preview.destroyed",
  }),

  // Projects. The list keeps the projects the caller may read.
  "GET /projects": can("read", "Project", {
    list: { visible: project => ({ type: "Project", id: project.id, project: { id: project.id } }) },
  }),
  "POST /projects": audited("manage", "Project", "project.created"),
  "GET /projects/:projectId": can("read", "Project"),
  "PATCH /projects/:projectId": audited("manage", "Project", "project.updated"),
  "DELETE /projects/:projectId": audited("manage", "Project", "project.deleted"),

  // Environments.
  "GET /projects/:projectId/environments": can("read", "Environment"),
  "POST /projects/:projectId/environments": audited("manage", "Environment", "environment.created"),
  "GET /environments/:environmentId": can("read", "Environment"),
  "PATCH /environments/:environmentId": audited("manage", "Environment", "environment.updated"),
  "DELETE /environments/:environmentId": audited("manage", "Environment", "environment.deleted"),

  // Resources.
  "GET /environments/:environmentId/resources": can("read", "Resource"),
  "POST /environments/:environmentId/resources": audited("manage", "Resource", "resource.created"),
  "GET /resources/:resourceId": can("read", "Resource"),
  "PATCH /resources/:resourceId": audited("manage", "Resource", "resource.updated"),
  "DELETE /resources/:resourceId": audited("manage", "Resource", "resource.deleted"),
  "POST /resources/:resourceId/restart": audited("deploy", "Resource", "resource.restarted"),
  "POST /resources/:resourceId/stop": audited("deploy", "Resource", "resource.stopped"),
  // M4-E (lot X): the session of a browser terminal; `terminal.closed` is recorded by the terminal.
  "POST /resources/:resourceId/terminal": can("terminal", "Resource", { audit: "terminal.opened" }),
  "GET /resources/:resourceId/effective-config": can("read", "Resource"),

  // Variables: values never reach the audit log, only the scope that changed.
  "GET /environments/:environmentId/variables": can("read", "Variable"),
  "PUT /environments/:environmentId/variables": audited("manage", "Variable", "variables.updated"),
  "GET /resources/:resourceId/variables": can("read", "Variable"),
  "PUT /resources/:resourceId/variables": audited("manage", "Variable", "variables.updated"),

  // Domains.
  "GET /resources/:resourceId/domains": can("read", "Domain"),
  "POST /resources/:resourceId/domains": audited("manage", "Domain", "domain.attached"),
  "PATCH /domains/:domainId": audited("manage", "Domain", "domain.updated"),
  "DELETE /domains/:domainId": audited("manage", "Domain", "domain.detached"),

  // Deployments: cancelling and rolling back are deploying the resource.
  "POST /resources/:resourceId/deployments": audited("deploy", "Resource", "deployment.created"),
  "GET /resources/:resourceId/deployments": can("read", "Deployment"),
  "GET /deployments/:deploymentId": can("read", "Deployment"),
  "POST /deployments/:deploymentId/cancel": audited("deploy", "Resource", "deployment.cancelled"),
  "POST /deployments/:deploymentId/rollback": audited("deploy", "Resource", "deployment.rollback"),
  "GET /deployments/:deploymentId/events": can("read", "Deployment"),
  "GET /deployments/:deploymentId/logs": can("read", "Deployment"),

  // M5 (spec M5 3.2). Organization-wide settings that hold credentials (secret providers, channels,
  // backup destinations) are read by every signed-in user, without their settings, and changed by
  // owners (`manageInstance`), until a lot adds subjects of their own (deviation 147).
  // Secret providers (lot AA): bindings pick which project reads which path, an owner's decision.
  // Lot J8 (L9): the bindings (projects, Vault paths) are read by owners only, and so is the
  // endpoint of a provider, which the list and the read leave out below `manageInstance`.
  "GET /secret-providers": can("read", "InstanceSettings"),
  "POST /secret-providers": audited("manageInstance", "InstanceSettings", "secret_provider.created"),
  "GET /secret-providers/:providerId": can("read", "InstanceSettings"),
  "PATCH /secret-providers/:providerId": audited("manageInstance", "InstanceSettings", "secret_provider.updated"),
  "DELETE /secret-providers/:providerId": audited("manageInstance", "InstanceSettings", "secret_provider.removed"),
  "POST /secret-providers/:providerId/test": can("manageInstance", "InstanceSettings"),
  "GET /secret-providers/:providerId/bindings": can("manageInstance", "InstanceSettings"),
  "POST /secret-providers/:providerId/bindings": audited("manageInstance", "InstanceSettings", "secret_provider.bound"),
  "DELETE /secret-providers/:providerId/bindings/:bindingId": audited(
    "manageInstance",
    "InstanceSettings",
    "secret_provider.unbound"
  ),
  "GET /deployments/:deploymentId/secrets": can("read", "Deployment"),
  // Edge statistics (lot AB): every host is the instance's view, a domain's host its project's.
  "GET /edge/stats": can("read", "Server"),
  "GET /domains/:domainId/stats": can("read", "Domain"),
  // Notifications (lot AC): channels hold credentials; a project's rules are its admins'.
  "GET /notification-channels": can("read", "InstanceSettings"),
  "POST /notification-channels": audited("manageInstance", "InstanceSettings", "notification_channel.created"),
  "GET /notification-channels/:channelId": can("read", "InstanceSettings"),
  "PATCH /notification-channels/:channelId": audited(
    "manageInstance",
    "InstanceSettings",
    "notification_channel.updated"
  ),
  "DELETE /notification-channels/:channelId": audited(
    "manageInstance",
    "InstanceSettings",
    "notification_channel.removed"
  ),
  "POST /notification-channels/:channelId/test": can("manageInstance", "InstanceSettings"),
  "GET /notification-rules": can("read", "InstanceSettings"),
  "POST /notification-rules": audited("manageInstance", "InstanceSettings", "notification_rule.created"),
  "GET /projects/:projectId/notification-rules": can("read", "Project"),
  "POST /projects/:projectId/notification-rules": audited("manage", "Project", "notification_rule.created"),
  // `:ruleId` names no project for the subject loader: organization roles decide until AC adds it.
  "PATCH /notification-rules/:ruleId": audited("manage", "Project", "notification_rule.updated"),
  "DELETE /notification-rules/:ruleId": audited("manage", "Project", "notification_rule.removed"),
  // Backups (lot AD): a policy is part of its resource; restoring overwrites data, so it is `manage`.
  "GET /backup-destinations": can("read", "InstanceSettings"),
  "POST /backup-destinations": audited("manageInstance", "InstanceSettings", "backup_destination.created"),
  "GET /backup-destinations/:destinationId": can("read", "InstanceSettings"),
  "PATCH /backup-destinations/:destinationId": audited(
    "manageInstance",
    "InstanceSettings",
    "backup_destination.updated"
  ),
  "DELETE /backup-destinations/:destinationId": audited(
    "manageInstance",
    "InstanceSettings",
    "backup_destination.removed"
  ),
  "GET /resources/:resourceId/backup-policies": can("read", "Resource"),
  "POST /resources/:resourceId/backup-policies": audited("manage", "Resource", "backup_policy.created"),
  // `:policyId` and `:runId` act on the policy's resource (subject loader); a restore also needs
  // `manage` on its target resource, checked by the backup service.
  "GET /backup-policies/:policyId": can("read", "Resource"),
  "PATCH /backup-policies/:policyId": audited("manage", "Resource", "backup_policy.updated"),
  "DELETE /backup-policies/:policyId": audited("manage", "Resource", "backup_policy.removed"),
  "POST /backup-policies/:policyId/run": audited("deploy", "Resource", "backup.started"),
  "GET /backup-policies/:policyId/runs": can("read", "Resource"),
  "GET /backup-runs/:runId": can("read", "Resource"),
  "POST /backup-runs/:runId/restore": audited("manage", "Resource", "backup.restored"),
  "GET /projects/:projectId/preview-policy/seed": can("read", "Project"),
  "PUT /projects/:projectId/preview-policy/seed": audited("manage", "Project", "seed_policy.updated"),
  "DELETE /projects/:projectId/preview-policy/seed": audited("manage", "Project", "seed_policy.removed"),
  // Manual certificates (lot AE): part of the domain; the key is never returned.
  "GET /domains/:domainId/certificate": can("read", "Domain"),
  "PUT /domains/:domainId/certificate": audited("manage", "Domain", "certificate.uploaded"),
  "DELETE /domains/:domainId/certificate": audited("manage", "Domain", "certificate.removed"),
  // NTA-105: the daily expiry job of every domain, run now; it may notify, like the daily pass.
  "POST /certificates/expiry-check": audited("manageInstance", "InstanceSettings", "certificate.expiry_checked"),
};

/** The rules keyed by the full path, as `app.routes` lists them. */
export const ROUTE_RULES: Readonly<Record<string, RouteRule>> = Object.fromEntries(
  Object.entries(RULES).map(([key, rule]) => {
    const [method, path] = key.split(" ");
    return [`${method} ${V1}${path}`, rule];
  })
);

/** The rule of a matched route: `route` is Elysia's pattern (`/api/v1/projects/:projectId`). */
export function ruleFor(method: string, route: string | undefined): RouteRule | undefined {
  if (!route) return undefined;
  // HEAD is answered by the GET route.
  const verb = method === "HEAD" ? "GET" : method;
  return ROUTE_RULES[`${verb} ${route}`] ?? ROUTE_RULES[`* ${route}`];
}

/** A route as `app.routes` lists it. */
export interface ListedRoute {
  method: string;
  path: string;
}

/** The v1 routes of an app that have no rule: each one is refused (403) until it gets one. */
export function unguardedRoutes(routes: readonly ListedRoute[]): string[] {
  return routes
    .filter(route => route.path === V1 || route.path.startsWith(`${V1}/`))
    .filter(route => !ruleFor(route.method, route.path))
    .map(route => `${route.method} ${route.path}`);
}
