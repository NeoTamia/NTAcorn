import { timingSafeEqual } from "node:crypto";
import {
  AcornError,
  DEFAULT_INSTANCE_AUTH_SETTINGS,
  DEFAULT_ORGANIZATION_ID,
  DEVICE_CODE_TTL_MS,
  DEVICE_POLL_INTERVAL_S,
  INVITATION_TTL_MS,
  type ApiTokenList,
  type ApiTokenScope,
  type ApproveDeviceLogin,
  type AuthConfig,
  type BootstrapOwner,
  type CreateApiToken,
  type CreateApiTokenResult,
  type CreateInvitation,
  type CreateInvitationResult,
  type CurrentPrincipal,
  type DeviceLogin,
  type DeviceLoginRequest,
  type DeviceLoginResult,
  type InspectDeviceLogin,
  type Invitation,
  type InvitationList,
  type InvitationPreview,
  type OrganizationRole,
  type PollDeviceLogin,
  type Principal,
  type ProjectRoleList,
  type PutProjectRoles,
  type StartDeviceLogin,
  type UpdateUser,
  type User,
  type UserList,
} from "@neotamia/ntacorn-contracts";
import { generateSecret, hashToken, type Repositories } from "@neotamia/ntacorn-database";
import { isAPIError } from "better-auth/api";
import type { AuditService, ClientAddress } from "../audit/service";
import type { Logger } from "../logger";
import { AUTH_BASE_PATH, asBootstrap, type BetterAuth } from "./better-auth";
import type { AuthSettings } from "./config";
import { noMailer, type Mailer } from "./mailer";
import { clientAddress, createRateLimiter, proxyMatcher, type RateLimitRule, type RateLimiter } from "./rate-limit";

type Accepted = { status: "accepted" };
const ACCEPTED: Accepted = { status: "accepted" };

/** Lifetime of a token issued by `acorn login` when the UI does not choose one: 90 days. */
export const DEVICE_TOKEN_TTL_MS = 90 * 86_400_000;
/** User codes avoid vowels (no words) and the look-alikes 0, O, 1 and I. */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";

const BOOTSTRAP_LIMITS: RateLimitRule[] = [
  { window: 900, max: 10 },
  { window: 900, max: 30 },
];
const DEVICE_START_LIMIT: RateLimitRule = { window: 600, max: 20 };
const DEVICE_POLL_LIMIT: RateLimitRule = { window: 60, max: 60 };

/** What the authentication needs beyond the repositories; absent in unit tests of other services. */
export interface AuthServiceOptions {
  /** Absent without BETTER_AUTH_SECRET: sign-in is off, the administrator token still works. */
  betterAuth?: BetterAuth | undefined;
  settings: AuthSettings;
  mailer?: Mailer | undefined;
  rateLimiter?: RateLimiter | undefined;
}

export interface AuthServiceDependencies {
  repositories: Repositories;
  log?: Logger | undefined;
  auth?: AuthServiceOptions | undefined;
  /** Lot V's audit hook: sign-in, sign-out, second factors and passkeys are recorded through it. */
  audit?: Pick<AuditService, "auth"> | undefined;
}

/** How Better Auth's routes map to audit actions, by method and path below /api/v1/auth. */
type AuthAuditAction =
  | "auth.login"
  | "auth.login_failed"
  | "auth.logout"
  | "auth.two_factor_enabled"
  | "auth.two_factor_disabled"
  | "auth.passkey_added"
  | "auth.passkey_removed";

/** Paths whose event needs the caller's session before Better Auth handles the request. */
const SIGNED_IN_PATHS = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/two-factor/disable",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/sign-out",
]);

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map(cookie => cookie.split(";")[0] ?? "")
    .filter(pair => pair && !pair.endsWith("="))
    .join("; ");
}

/** `ABCD-EFGH`, as typed in the UI: case and the dash are optional. */
export function normalizeUserCode(code: string): string {
  const compact = code.toUpperCase().replaceAll(/[^A-Z0-9]/g, "");
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function generateUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const characters = [...bytes].map(byte => USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length]).join("");
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

function sameSecret(presented: string, expected: string): boolean {
  // Hashes have the same length whatever the inputs: no early exit on the length.
  return timingSafeEqual(Buffer.from(hashToken(presented), "hex"), Buffer.from(hashToken(expected), "hex"));
}

/** The user behind a principal: the administrator and service tokens have none. */
function userOf(principal: Principal): string {
  if (!principal.userId)
    throw new AcornError("FORBIDDEN", "This action needs a user; the administrator token has none");
  return principal.userId;
}

const orgOf = (principal: Principal): string => principal.orgId ?? DEFAULT_ORGANIZATION_ID;

const managesOwners = (principal: Principal): boolean =>
  principal.kind === "admin" || (principal.roles?.includes("owner") ?? false);

/** Only an owner (or the administrator token) makes someone else owner. */
function ensureMayGrant(principal: Principal, role: OrganizationRole): void {
  if (role === "owner" && !managesOwners(principal))
    throw new AcornError("FORBIDDEN", "Only an owner can grant the owner role");
}

/** Only an owner (or the administrator token) demotes or removes an owner, or replaces its invitation. */
function ensureMayChange(principal: Principal, current: OrganizationRole): void {
  if (current === "owner" && !managesOwners(principal))
    throw new AcornError("FORBIDDEN", "Only an owner can change or remove an owner");
}

/** A token's scopes never exceed the caller's: a token with `read` cannot mint a `*` token. */
function ensureScopesWithin(principal: Principal, scopes: ApiTokenScope[]): void {
  if (principal.scopes.includes("*")) return;
  if (scopes.some(scope => !principal.scopes.includes(scope)))
    throw new AcornError("FORBIDDEN", "A token cannot have scopes beyond those of the caller");
}

function ensureFuture(expiresAt: Date | undefined): void {
  if (expiresAt && expiresAt.getTime() <= Date.now())
    throw new AcornError("VALIDATION_ERROR", "expiresAt must be in the future");
}

/** Messages that leave no doubt about the invitation, and say nothing about its token. */
function invitationMail(organization: string, link: string, expiresAt: Date) {
  return {
    subject: `You are invited to ${organization} on NTAcorn`,
    text: [
      `You are invited to join ${organization} on NTAcorn.`,
      "",
      "Open this link to create your account or sign in:",
      link,
      "",
      `The link works once and expires on ${expiresAt.toUTCString()}.`,
      "If you did not expect this invitation, ignore this message.",
    ].join("\n"),
  };
}

/**
 * Users, invitations, personal API tokens, the `acorn login` device flow and the first owner
 * (spec M4 4.3, lot U), on Better Auth and the auth repositories.
 */
export function createAuthService(dependencies: AuthServiceDependencies) {
  const { repositories } = dependencies;
  const log: Logger = dependencies.log ?? (() => undefined);
  const options = dependencies.auth;
  const betterAuth = options?.betterAuth;
  const settings = options?.settings;
  const mailer = options?.mailer ?? noMailer;
  const limiter = options?.rateLimiter ?? createRateLimiter();
  /** The bootstrap runs one at a time, so two first owners cannot be created concurrently. */
  let bootstrapping: Promise<unknown> = Promise.resolve();

  const signIn = (): BetterAuth => {
    if (!betterAuth)
      throw new AcornError("UNSUPPORTED", "Sign-in is not configured on this instance (BETTER_AUTH_SECRET)");
    return betterAuth;
  };
  const webUrl = () => settings?.webUrl ?? "http://localhost:3000";

  const organizationOf = async (principal: Principal) => {
    const organization = principal.orgId
      ? await repositories.organizations.get(principal.orgId)
      : await repositories.organizations.getDefault();
    if (!organization) throw new AcornError("NOT_FOUND", "The organization of the caller is unknown");
    return organization;
  };

  const member = async (principal: Principal, userId: string): Promise<User> => {
    const user = await repositories.users.get(orgOf(principal), userId);
    if (!user) throw new AcornError("NOT_FOUND", `User ${userId} is not a member of the organization`);
    return user;
  };

  async function createOwner(input: BootstrapOwner): Promise<User> {
    const auth = signIn();
    if (await repositories.users.hasOwner())
      throw new AcornError("CONFIG_CONFLICT", "The instance already has an owner");
    let userId: string;
    try {
      const result = await asBootstrap(() =>
        auth.api.signUpEmail({ body: { email: input.email, password: input.password, name: input.name } })
      );
      userId = result.user.id;
    } catch (error) {
      if (isAPIError(error)) throw new AcornError("CONFIG_CONFLICT", "A user with this email already exists");
      throw error;
    }
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId, role: "owner" });
    log("info", "auth.bootstrap", { userId });
    const user = await repositories.users.get(DEFAULT_ORGANIZATION_ID, userId);
    if (!user) throw new AcornError("INTERNAL_ERROR", "The owner was not created");
    return user;
  }

  const trusted = proxyMatcher(settings?.trustedProxies ?? []);

  /** Records the sign-in events of a Better Auth response. Never throws, never blocks on errors. */
  async function auditResponse(input: {
    request: Request;
    address: string;
    path: string;
    before: { user: { id: string; twoFactorEnabled?: boolean | null } } | null;
    response: Response;
  }): Promise<void> {
    const { request, path, before, response } = input;
    const ok = response.status >= 200 && response.status < 300;
    const record = (
      action: AuthAuditAction,
      outcome: "success" | "failure",
      userId?: string,
      data?: Record<string, string>
    ) =>
      void dependencies.audit?.auth({
        action,
        outcome,
        request,
        // The resolved client address, not the proxy's.
        server: input.address === "unknown" ? null : { requestIP: () => ({ address: input.address }) },
        principal: userId
          ? { subject: `user:${userId}`, kind: "user", userId, orgId: DEFAULT_ORGANIZATION_ID, scopes: [] }
          : null,
        ...(userId ? { target: { type: "User", id: userId } } : {}),
        ...(data ? { data } : {}),
      });
    /** The user of the session the response opens, when it opens one. */
    const opened = async () => {
      const cookie = cookiesOf(response);
      if (!cookie || !betterAuth) return undefined;
      const session = await betterAuth.api.getSession({ headers: new Headers({ cookie }) }).catch(() => null);
      return session?.user.id;
    };
    try {
      if (request.method === "POST" && path === "/sign-in/email") {
        if (!ok) return record("auth.login_failed", "failure", undefined, { method: "password" });
        const body = (await response
          .clone()
          .json()
          .catch(() => ({}))) as { twoFactorRedirect?: boolean; user?: { id?: string } };
        // The second factor is still due: the sign-in ends at its verification.
        if (!body.twoFactorRedirect) record("auth.login", "success", body.user?.id, { method: "password" });
        return;
      }
      const callback = /^\/(?:oauth2\/)?callback\/([a-z0-9-]+)$/.exec(path);
      if (callback) {
        const location = response.headers.get("location") ?? "";
        const target = URL.parse(location, "http://localhost");
        const error = target?.searchParams.get("error");
        const provider = callback[1] ?? "unknown";
        // The second factor is still due (NTA-110): the sign-in ends at its verification.
        if (target?.pathname === "/auth/two-factor") return;
        if (error || response.status >= 400)
          return record("auth.login_failed", "failure", undefined, {
            method: "oauth",
            provider,
            reason: error ?? "error",
          });
        return record("auth.login", "success", await opened(), { method: "oauth", provider });
      }
      if (path === "/two-factor/verify-totp" || path === "/two-factor/verify-backup-code") {
        const method = path.endsWith("totp") ? "totp" : "backup_code";
        // Signed in: the user confirms TOTP to turn it on. Otherwise this ends a sign-in.
        if (before) {
          if (ok && !before.user.twoFactorEnabled)
            record("auth.two_factor_enabled", "success", before.user.id, { method });
          return;
        }
        if (!ok) return record("auth.login_failed", "failure", undefined, { method });
        return record("auth.login", "success", await opened(), { method });
      }
      if (path === "/passkey/verify-authentication") {
        if (!ok) return record("auth.login_failed", "failure", undefined, { method: "passkey" });
        return record("auth.login", "success", await opened(), { method: "passkey" });
      }
      if (!ok || !before) return;
      if (path === "/two-factor/disable") return record("auth.two_factor_disabled", "success", before.user.id);
      if (path === "/passkey/verify-registration") return record("auth.passkey_added", "success", before.user.id);
      if (path === "/passkey/delete-passkey") return record("auth.passkey_removed", "success", before.user.id);
      if (path === "/sign-out") return record("auth.logout", "success", before.user.id);
    } catch {
      log("warn", "auth.audit_failed");
    }
  }

  async function issueToken(
    userId: string,
    input: { name: string; scopes: ApiTokenScope[]; expiresAt?: Date | undefined }
  ): Promise<CreateApiTokenResult> {
    const { secret, token } = await repositories.apiTokens.create({ userId, ...input });
    log("info", "auth.token_created", { userId, tokenId: token.id });
    return { token, secret };
  }

  return {
    /**
     * The client address of a request: X-Forwarded-For only from a trusted proxy
     * (ACORN_TRUSTED_PROXIES). For the rate limits and the audit.
     */
    clientOf(request: Request, server?: ClientAddress | null): string {
      return clientAddress(request, server?.requestIP(request)?.address, trusted);
    },

    /** Better Auth's own routes under /api/v1/auth (sessions, sign-in, OAuth and OIDC, TOTP, passkeys). */
    async handle(request: Request, server?: ClientAddress | null): Promise<Response> {
      const auth = signIn();
      // Better Auth keys its rate limit on X-Forwarded-For: it gets the address resolved here, so a
      // client that is not behind a trusted proxy cannot pick its own bucket.
      const address = clientAddress(request, server?.requestIP(request)?.address, trusted);
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-for", address);
      const forwarded = new Request(request, { headers });
      const path = new URL(request.url).pathname.slice(AUTH_BASE_PATH.length);
      const before = SIGNED_IN_PATHS.has(path)
        ? await auth.api.getSession({ headers: request.headers }).catch(() => null)
        : null;
      const response = await auth.handler(forwarded);
      if (dependencies.audit) await auditResponse({ request, address, path, before, response });
      return response;
    },

    /** Public: what the login page offers (providers, sign-up, bootstrap pending). */
    async config(): Promise<AuthConfig> {
      const instance = (await repositories.instance.get())?.auth ?? DEFAULT_INSTANCE_AUTH_SETTINGS;
      const enabled = betterAuth !== undefined;
      const providers: AuthConfig["providers"] = [];
      if (enabled && settings?.github) providers.push({ id: "github", kind: "github", name: "GitHub" });
      if (enabled && settings?.google) providers.push({ id: "google", kind: "google", name: "Google" });
      if (enabled && settings?.microsoft) providers.push({ id: "microsoft", kind: "microsoft", name: "Microsoft" });
      if (enabled && settings?.oidc) providers.push({ id: settings.oidc.id, kind: "oidc", name: settings.oidc.name });
      return {
        emailPassword: enabled,
        passkeys: enabled,
        registrationEnabled: enabled && instance.registrationEnabled,
        requireTwoFactorForAdmins: instance.requireTwoFactorForAdmins,
        bootstrapRequired: !(await repositories.users.hasOwner()),
        providers,
      };
    },

    /** Public: the first user becomes owner with the one-time bootstrap token (ACORN_BOOTSTRAP_TOKEN_FILE). */
    async bootstrap(input: BootstrapOwner, clientAddress = "unknown"): Promise<User> {
      limiter.consume(`bootstrap:${clientAddress}`, BOOTSTRAP_LIMITS[0] as RateLimitRule);
      limiter.consume("bootstrap", BOOTSTRAP_LIMITS[1] as RateLimitRule);
      signIn();
      const file = settings?.bootstrapTokenFile;
      if (!file) throw new AcornError("FORBIDDEN", "No bootstrap token is configured (ACORN_BOOTSTRAP_TOKEN_FILE)");
      let expected: string;
      try {
        expected = (await Bun.file(file).text()).trim();
      } catch {
        throw new AcornError("FORBIDDEN", "The bootstrap token cannot be read");
      }
      if (expected.length < 32 || !sameSecret(input.token, expected))
        throw new AcornError("UNAUTHENTICATED", "The bootstrap token is invalid");
      const run = bootstrapping.then(() => createOwner(input));
      bootstrapping = run.catch(() => undefined);
      return run;
    },

    /** The caller, its organization and, for a user, its account and roles. */
    async me(principal: Principal): Promise<CurrentPrincipal> {
      const organization = await organizationOf(principal);
      if (!principal.userId) return { principal, organization };
      const user = await repositories.users.get(organization.id, principal.userId);
      return user ? { principal, user, organization } : { principal, organization };
    },
    async users(principal: Principal): Promise<UserList> {
      return { items: await repositories.users.list(orgOf(principal)) };
    },
    user: (principal: Principal, userId: string): Promise<User> => member(principal, userId),
    /** The last owner cannot be demoted. */
    async updateUser(principal: Principal, userId: string, input: UpdateUser): Promise<User> {
      ensureMayGrant(principal, input.role);
      ensureMayChange(principal, (await member(principal, userId)).role);
      await repositories.memberships.upsert({ orgId: orgOf(principal), userId, role: input.role });
      log("info", "auth.user_updated", { userId });
      return member(principal, userId);
    },
    /** Removes the membership (and the project roles); the last owner cannot go. */
    async removeUser(principal: Principal, userId: string): Promise<Accepted> {
      ensureMayChange(principal, (await member(principal, userId)).role);
      if (!(await repositories.memberships.remove(orgOf(principal), userId)))
        throw new AcornError("NOT_FOUND", `User ${userId} is not a member of the organization`);
      log("info", "auth.user_removed", { userId });
      return ACCEPTED;
    },
    async projectRoles(principal: Principal, userId: string): Promise<ProjectRoleList> {
      await member(principal, userId);
      return { items: await repositories.projectRoles.listByUser(userId) };
    },
    async putProjectRoles(principal: Principal, userId: string, input: PutProjectRoles): Promise<ProjectRoleList> {
      await member(principal, userId);
      const items = await repositories.projectRoles.replaceForUser(userId, input.items);
      log("info", "auth.project_roles_updated", { userId, count: items.length });
      return { items };
    },

    async invitations(principal: Principal): Promise<InvitationList> {
      return { items: await repositories.invitations.listPending(orgOf(principal)) };
    },
    /** Mails the link (SMTP, Mailpit in development) and returns it once. */
    async invite(principal: Principal, input: CreateInvitation): Promise<CreateInvitationResult> {
      ensureMayGrant(principal, input.role);
      const organization = await organizationOf(principal);
      // Inviting the same address again replaces its pending invitation (one per address).
      const email = input.email.toLowerCase();
      for (const pending of await repositories.invitations.listPending(organization.id))
        if (pending.email.toLowerCase() === email) ensureMayChange(principal, pending.role);
      const { token, invitation } = await repositories.invitations.create({
        orgId: organization.id,
        email: input.email,
        role: input.role,
        projectRoles: input.projectRoles ?? [],
        invitedBy: principal.userId,
        ttlMs: INVITATION_TTL_MS,
      });
      // A fragment: the token never reaches a server log (the web page reads it).
      const acceptUrl = `${webUrl()}/auth/invitation#token=${token}`;
      log("info", "auth.invitation_created", { invitationId: invitation.id });
      if (settings?.smtp) {
        try {
          await mailer.send({
            to: invitation.email,
            ...invitationMail(organization.name, acceptUrl, invitation.expiresAt),
          });
          log("info", "auth.invitation_mailed", { invitationId: invitation.id });
        } catch (error) {
          // The link is still returned to the inviter, who can hand it over.
          log("warn", "auth.invitation_mail_failed", {
            invitationId: invitation.id,
            errorCode: error instanceof AcornError ? error.code : undefined,
          });
        }
      }
      return { invitation, acceptUrl };
    },
    async revokeInvitation(principal: Principal, invitationId: string): Promise<Accepted> {
      const pending = (await repositories.invitations.listPending(orgOf(principal))).find(
        invitation => invitation.id === invitationId
      );
      if (pending) ensureMayChange(principal, pending.role);
      if (!(await repositories.invitations.revoke(orgOf(principal), invitationId)))
        throw new AcornError("NOT_FOUND", `Invitation ${invitationId} is not pending`);
      log("info", "auth.invitation_revoked", { invitationId });
      return ACCEPTED;
    },
    /** Public: INVITATION_INVALID (410) for an unknown, expired or used token. */
    async inspectInvitation(token: string): Promise<InvitationPreview> {
      const invitation = await repositories.invitations.findByToken(token);
      const organization = invitation ? await repositories.organizations.get(invitation.orgId) : null;
      if (!invitation || !organization) throw new AcornError("INVITATION_INVALID", "The invitation is invalid");
      return {
        email: invitation.email,
        organization: { slug: organization.slug, name: organization.name },
        role: invitation.role,
        expiresAt: invitation.expiresAt,
      };
    },
    /** Signed in with the invited address: the membership and project roles are created. */
    async acceptInvitation(principal: Principal, token: string): Promise<Invitation> {
      const userId = userOf(principal);
      const invitation = await repositories.invitations.findByToken(token);
      if (!invitation) throw new AcornError("INVITATION_INVALID", "The invitation is invalid");
      const identity = await repositories.users.identity(userId);
      if (identity?.email.toLowerCase() !== invitation.email)
        throw new AcornError("FORBIDDEN", "The invitation was sent to another address");
      const accepted = await repositories.invitations.accept(token, userId);
      if (!accepted) throw new AcornError("INVITATION_INVALID", "The invitation is invalid");
      log("info", "auth.invitation_accepted", { invitationId: accepted.id, userId });
      return accepted;
    },

    /** The caller's own tokens. */
    async tokens(principal: Principal): Promise<ApiTokenList> {
      const userId = userOf(principal);
      return { items: await repositories.apiTokens.listByUser(userId) };
    },
    /** Scopes cannot exceed the caller's; the secret is returned once. */
    async createToken(principal: Principal, input: CreateApiToken): Promise<CreateApiTokenResult> {
      const userId = userOf(principal);
      ensureScopesWithin(principal, input.scopes);
      ensureFuture(input.expiresAt);
      return issueToken(userId, input);
    },
    /**
     * The caller's own token, or, for an owner, an admin or the administrator token, anyone's (the
     * guard decides on `manage ApiToken` with the token's owner).
     */
    async revokeToken(principal: Principal, tokenId: string): Promise<Accepted> {
      const token = await repositories.apiTokens.get(tokenId);
      const mayRevokeOthers =
        principal.kind === "admin" || (principal.roles ?? []).some(role => role === "owner" || role === "admin");
      if (!token || (token.userId !== principal.userId && !mayRevokeOthers))
        throw new AcornError("NOT_FOUND", `API token ${tokenId} not found`);
      if (!(await repositories.apiTokens.revokeById(tokenId)))
        throw new AcornError("NOT_FOUND", `API token ${tokenId} not found`);
      log("info", "auth.token_revoked", { userId: token.userId, tokenId });
      return ACCEPTED;
    },

    /** Public: `acorn login` asks for a device code. */
    async startDeviceLogin(input: StartDeviceLogin, clientAddress = "unknown"): Promise<DeviceLogin> {
      limiter.consume(`device:${clientAddress}`, DEVICE_START_LIMIT);
      const deviceCode = generateSecret();
      const userCode = generateUserCode();
      const { expiresAt } = await repositories.deviceLogins.start({
        deviceCodeHash: hashToken(deviceCode),
        userCodeHash: hashToken(userCode),
        clientName: input.clientName,
        ttlMs: DEVICE_CODE_TTL_MS,
      });
      return {
        deviceCode,
        userCode,
        // No code in the link (security review L1): the user types the one their terminal shows.
        verificationUrl: `${webUrl()}/auth/device`,
        expiresAt,
        interval: DEVICE_POLL_INTERVAL_S,
      };
    },
    /** Public: the CLI polls with its device code. TOKEN_EXPIRED once the code expired or was used. */
    async pollDeviceLogin(input: PollDeviceLogin, clientAddress = "unknown"): Promise<DeviceLoginResult> {
      limiter.consume(`device-poll:${clientAddress}`, DEVICE_POLL_LIMIT);
      const poll = await repositories.deviceLogins.poll(hashToken(input.deviceCode));
      if (poll.status === "unknown" || poll.status === "expired")
        throw new AcornError("TOKEN_EXPIRED", "The device code expired or was already used");
      if (poll.status === "pending" || poll.status === "denied") return { status: poll.status };
      try {
        const result = await issueToken(poll.userId, {
          name: poll.name,
          scopes: poll.scopes,
          expiresAt: poll.expiresAt ? new Date(poll.expiresAt) : undefined,
        });
        return { status: "approved", ...result };
      } catch {
        // The user went away between the approval and the poll.
        throw new AcornError("TOKEN_EXPIRED", "The device code can no longer be used");
      }
    },
    /**
     * Signed in: the request behind the code the user typed (security review L1), so that the
     * approval page names the client and says when it asked. TOKEN_EXPIRED as for the approval.
     */
    async inspectDeviceLogin(principal: Principal, input: InspectDeviceLogin): Promise<DeviceLoginRequest> {
      userOf(principal);
      const request = await repositories.deviceLogins.inspect(hashToken(normalizeUserCode(input.userCode)));
      if (!request) throw new AcornError("TOKEN_EXPIRED", "The code is unknown or expired");
      return request;
    },
    /** Signed in: the UI approves or denies the user code for the caller. */
    async approveDeviceLogin(principal: Principal, input: ApproveDeviceLogin): Promise<Accepted> {
      const userId = userOf(principal);
      const userCodeHash = hashToken(normalizeUserCode(input.userCode));
      if (!input.approve) {
        if (!(await repositories.deviceLogins.decide(userCodeHash, { status: "denied" })))
          throw new AcornError("TOKEN_EXPIRED", "The code is unknown or expired");
        return ACCEPTED;
      }
      const scopes = input.scopes ?? ["*"];
      ensureScopesWithin(principal, scopes);
      ensureFuture(input.expiresAt);
      const expiresAt = input.expiresAt ?? new Date(Date.now() + DEVICE_TOKEN_TTL_MS);
      const decided = await repositories.deviceLogins.decide(userCodeHash, {
        status: "approved",
        userId,
        name: input.name,
        scopes,
        expiresAt: expiresAt.toISOString(),
      });
      if (!decided) throw new AcornError("TOKEN_EXPIRED", "The code is unknown or expired");
      log("info", "auth.device_approved", { userId });
      return ACCEPTED;
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
