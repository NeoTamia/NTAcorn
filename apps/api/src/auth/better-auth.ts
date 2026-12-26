import { AsyncLocalStorage } from "node:async_hooks";
import { passkey } from "@better-auth/passkey";
import { DEFAULT_INSTANCE_AUTH_SETTINGS, DEFAULT_ORGANIZATION_ID } from "@neotamia/ntacorn-contracts";
import { authSchema, type Database, type Repositories } from "@neotamia/ntacorn-database";
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { genericOAuth, type GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { twoFactor } from "better-auth/plugins/two-factor";
import type { Logger } from "../logger";
import type { AuthSettings, GitHubSignInSettings, OidcSignInSettings } from "./config";

// Better Auth on the Drizzle tables of the database package (spec M4 2, `auth_` prefix), mounted
// under /api/v1/auth. Sign-up is NTAcorn's decision, not Better Auth's: the first owner comes from
// the bootstrap link, then a user is created only with a valid invitation or while the instance
// allows registration (InstanceAuthSettings.registrationEnabled, off by default).

export const AUTH_BASE_PATH = "/api/v1/auth";
/** Header of an email and password sign-up from an invitation link: the invitation token. */
export const INVITATION_HEADER = "x-acorn-invitation";

/** Sign-ups the API starts itself; Better Auth's hooks run in the same async context. */
const signUpGrants = new AsyncLocalStorage<{ kind: "bootstrap" }>();
/** Runs `operation` with the right to create the first owner, whatever the registration rules. */
export const asBootstrap = <T>(operation: () => Promise<T>): Promise<T> =>
  signUpGrants.run({ kind: "bootstrap" }, operation);

export interface BetterAuthDependencies {
  db: Database;
  repositories: Repositories;
  settings: AuthSettings & { secret: string };
  log: Logger;
  /** Better Auth's rate limit of sign-in, sign-up and second factor. Default on. */
  rateLimit?: boolean | undefined;
}

/** The invitation token of a sign-up, from the request (HTTP) or the headers (server API calls). */
const invitationToken = (context: { request?: Request | undefined; headers?: Headers | undefined } | null) =>
  context?.request?.headers.get(INVITATION_HEADER) ?? context?.headers?.get(INVITATION_HEADER) ?? undefined;

const registrationDisabled = () =>
  new APIError("FORBIDDEN", { code: "REGISTRATION_DISABLED", message: "Registration is disabled on this instance" });

/** Better Auth's log lines without what follows a colon (URLs, values) and without arguments. */
function libraryLogger(log: Logger): BetterAuthOptions["logger"] {
  return {
    level: "warn",
    log(level, message) {
      const reason = message
        .split(":")[0]
        ?.replaceAll(/[^\w ."-]/g, "")
        .slice(0, 120);
      log(level === "error" ? "error" : "warn", "auth.library", { reason });
    },
  };
}

/**
 * GitHub sign-in on a GitHub Enterprise Server or a fake, through the generic OAuth plugin: Better
 * Auth's GitHub provider only knows github.com. The profile and the primary verified email come
 * from the REST API, like the built-in provider does.
 */
function githubOAuthConfig(github: GitHubSignInSettings & { webUrl: string; apiUrl: string }): GenericOAuthConfig {
  const api = github.apiUrl;
  return {
    providerId: "github",
    name: "GitHub",
    clientId: github.clientId,
    clientSecret: github.clientSecret,
    authorizationUrl: `${github.webUrl}/login/oauth/authorize`,
    tokenUrl: `${github.webUrl}/login/oauth/access_token`,
    scopes: ["read:user", "user:email"],
    pkce: true,
    async getUserInfo(tokens) {
      if (!tokens.accessToken) return null;
      const headers = { authorization: `Bearer ${tokens.accessToken}`, accept: "application/vnd.github+json" };
      const profile = await fetch(`${api}/user`, { headers });
      if (!profile.ok) return null;
      const user = (await profile.json()) as { id?: number; login?: string; name?: string | null; avatar_url?: string };
      const emails = await fetch(`${api}/user/emails`, { headers });
      const list = emails.ok ? ((await emails.json()) as { email: string; primary: boolean; verified: boolean }[]) : [];
      const primary = list.find(entry => entry.primary) ?? list[0];
      if (user.id === undefined || !primary) return null;
      return {
        id: String(user.id),
        email: primary.email,
        emailVerified: primary.verified,
        name: user.name || user.login || primary.email,
        image: user.avatar_url,
      };
    },
  };
}

function oidcConfig(oidc: OidcSignInSettings): GenericOAuthConfig {
  return {
    providerId: oidc.id,
    name: oidc.name,
    clientId: oidc.clientId,
    clientSecret: oidc.clientSecret,
    discoveryUrl: oidc.discoveryUrl,
    // Without the issuer and JWKS of the discovery, the provider is skipped rather than trusting
    // ID tokens it cannot verify. PKCE and the nonce are Better Auth's defaults, kept explicit.
    requireIdTokenVerification: true,
    pkce: true,
    disableIdTokenNonceBinding: false,
    scopes: oidc.scopes,
  };
}

/**
 * Pins the OIDC issuer to the configured one (spec 1.4): Better Auth takes the issuer of the
 * discovery document, so a provider whose discovery names another issuer is removed before any
 * sign-in, and the ID token check uses the configured value. Runs after generic OAuth's own hook,
 * which may build a provider whose discovery failed at startup.
 */
function pinOidcIssuer(oidc: OidcSignInSettings, log: Logger): BetterAuthPlugin {
  return {
    id: "acorn-oidc-issuer",
    hooks: {
      before: [
        {
          matcher: () => true,
          handler: createAuthMiddleware(async ctx => {
            const providers = ctx.context.socialProviders;
            const index = providers.findIndex(provider => provider.id === oidc.id);
            const provider = providers[index];
            if (!provider) return;
            const idToken = provider.idToken;
            const issuer = idToken && "issuer" in idToken ? idToken.issuer : undefined;
            if (provider.issuer === oidc.issuer && issuer === oidc.issuer) return;
            providers.splice(index, 1);
            log("error", "auth.oidc_issuer_mismatch", { reason: "the discovery document names another issuer" });
          }),
        },
      ],
    },
  };
}

/**
 * With `requireTwoFactorForAdmins`, an owner or admin whose second factor is a passkey and not TOTP
 * signs in with the passkey: Better Auth's two-factor step only runs for TOTP users, so a password
 * sign-in would open a session on the password alone. Checked after the password, so that the
 * answer tells nothing to someone who does not know it; the session just created is removed.
 */
function passkeyFactorOnPasswordSignIn(
  repositories: Repositories,
  instanceAuth: () => Promise<{ requireTwoFactorForAdmins: boolean }>
): BetterAuthPlugin {
  return {
    id: "acorn-passkey-factor",
    hooks: {
      after: [
        {
          matcher: context => context.path === "/sign-in/email",
          handler: createAuthMiddleware(async ctx => {
            const created = ctx.context.newSession;
            // TOTP users are held by the two-factor plugin, which already removed the session.
            if (!created || created.user.twoFactorEnabled) return;
            if (!(await instanceAuth()).requireTwoFactorForAdmins) return;
            const grants = await repositories.users.grantsOf(created.user.id, DEFAULT_ORGANIZATION_ID);
            if (!grants?.roles.some(role => role === "owner" || role === "admin")) return;
            if (!(await repositories.users.identity(created.user.id))?.hasPasskey) return;
            deleteSessionCookie(ctx, true);
            await ctx.context.internalAdapter.deleteSession(created.session.token);
            ctx.context.setNewSession(null);
            throw new APIError("FORBIDDEN", {
              code: "PASSKEY_REQUIRED",
              message: "Owners and admins whose second factor is a passkey sign in with it",
            });
          }),
        },
      ],
    },
  };
}

/** Better Auth's two-factor plugin: the cookie of a pending sign-in and how long it lasts. */
const TWO_FACTOR_COOKIE = "two_factor";
const TWO_FACTOR_COOKIE_MAX_AGE_S = 600;

/**
 * NTA-110 (security review M3): a provider sign-in (GitHub, Google, Microsoft, OIDC) of a user who
 * has a second factor does not open a session on the provider alone, since implicit linking by a
 * verified email would let whoever controls the mailbox in. A TOTP user gets the same pending step
 * as a password sign-in (the two-factor plugin's signed cookie and verification rows), and the
 * browser goes to the UI's two-factor page; a passkey user is sent back to sign in with the
 * passkey. The session the callback just created is removed in both cases.
 */
function secondFactorOnProviderSignIn(repositories: Repositories): BetterAuthPlugin {
  return {
    id: "acorn-provider-second-factor",
    hooks: {
      after: [
        {
          matcher: context => context.path === "/callback/:id" || context.path === "/oauth2/callback/:providerId",
          handler: createAuthMiddleware(async ctx => {
            const created = ctx.context.newSession;
            if (!created) return;
            const totp = created.user.twoFactorEnabled === true;
            if (!totp && !(await repositories.users.identity(created.user.id))?.hasPasskey) return;
            deleteSessionCookie(ctx, true);
            await ctx.context.internalAdapter.deleteSession(created.session.token);
            ctx.context.setNewSession(null);
            // The callback URL of the UI, validated by Better Auth against the trusted origins.
            const callback = URL.parse(ctx.context.responseHeaders?.get("location") ?? "");
            const origin = callback?.origin ?? "";
            const next = callback?.searchParams.get("next");
            const target = new URL(totp ? "/auth/two-factor" : "/auth/login", origin || "http://invalid");
            if (next) target.searchParams.set("next", next);
            if (totp) {
              const identifier = `2fa-${generateRandomString(20)}`;
              const expiresAt = new Date(Date.now() + TWO_FACTOR_COOKIE_MAX_AGE_S * 1000);
              await ctx.context.internalAdapter.createVerificationValue({
                value: created.user.id,
                identifier,
                expiresAt,
              });
              await ctx.context.internalAdapter.createVerificationValue({
                value: "0",
                identifier: `2fa-attempts-${identifier}`,
                expiresAt,
              });
              const cookie = ctx.context.createAuthCookie(TWO_FACTOR_COOKIE, { maxAge: TWO_FACTOR_COOKIE_MAX_AGE_S });
              await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
            } else target.searchParams.set("error", "PASSKEY_REQUIRED");
            ctx.setHeader("location", origin ? target.href : `${target.pathname}${target.search}`);
          }),
        },
      ],
    },
  };
}

/** The Better Auth instance of the API. */
export function createBetterAuth(dependencies: BetterAuthDependencies) {
  const { db, repositories, settings, log } = dependencies;

  const instanceAuth = async () => (await repositories.instance.get())?.auth ?? DEFAULT_INSTANCE_AUTH_SETTINGS;

  const oauthConfigs: GenericOAuthConfig[] = [];
  const github = settings.github;
  if (github?.webUrl && github.apiUrl)
    oauthConfigs.push(githubOAuthConfig({ ...github, webUrl: github.webUrl, apiUrl: github.apiUrl }));
  if (settings.oidc) oauthConfigs.push(oidcConfig(settings.oidc));

  const plugins: BetterAuthPlugin[] = [
    twoFactor({
      issuer: "NTAcorn",
      schema: { twoFactor: { modelName: "auth_two_factor" } },
      // A wrong code locks the second factor for a while after a few attempts.
      accountLockout: { enabled: true, maxFailedAttempts: 5, durationSeconds: 900 },
    }),
    passkey({
      rpID: settings.passkeys.rpId,
      rpName: settings.passkeys.rpName,
      origin: settings.passkeys.origins,
      schema: { passkey: { modelName: "auth_passkey" } },
    }),
    passkeyFactorOnPasswordSignIn(repositories, instanceAuth),
    secondFactorOnProviderSignIn(repositories),
  ];
  if (oauthConfigs.length > 0) plugins.push(genericOAuth({ config: oauthConfigs }));
  if (settings.oidc) plugins.push(pinOidcIssuer(settings.oidc, log));

  const options = {
    appName: "NTAcorn",
    baseURL: settings.baseUrl,
    basePath: AUTH_BASE_PATH,
    secret: settings.secret,
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema }),
    user: { modelName: "auth_user" },
    session: { modelName: "auth_session" },
    account: {
      modelName: "auth_account",
      // OAuth tokens are only used to sign in; encrypted at rest with the secret.
      encryptOAuthTokens: true,
      // Implicit linking by email only when the provider verified it, as was the local address
      // (NTA-110): no provider is trusted to skip that check.
      accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: true },
    },
    verification: { modelName: "auth_verification" },
    trustedOrigins: settings.trustedOrigins,
    emailAndPassword: { enabled: true, minPasswordLength: 12, maxPasswordLength: 256, autoSignIn: true },
    socialProviders: {
      ...(github && !github.webUrl ? { github: { clientId: github.clientId, clientSecret: github.clientSecret } } : {}),
      ...(settings.google ? { google: { ...settings.google } } : {}),
      ...(settings.microsoft
        ? {
            microsoft: {
              clientId: settings.microsoft.clientId,
              clientSecret: settings.microsoft.clientSecret,
              tenantId: settings.microsoft.tenantId,
            },
          }
        : {}),
    },
    plugins,
    rateLimit: {
      enabled: dependencies.rateLimit ?? true,
      storage: "memory",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/*": { window: 60, max: 10 },
        "/sign-up/*": { window: 60, max: 5 },
        "/two-factor/*": { window: 60, max: 10 },
        "/passkey/verify-authentication": { window: 60, max: 10 },
      },
    },
    advanced: {
      database: { generateId: "uuid" },
      // Better Auth skips its origin and CSRF checks when NODE_ENV is "test" or TEST is set: keep them
      // on everywhere, so security never depends on the environment and tests see the real behaviour.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // Secure, HttpOnly and SameSite=Lax whatever the scheme of baseURL (the UI runs on HTTPS
      // behind acorn-caddy, and browsers accept Secure cookies on http://localhost).
      useSecureCookies: true,
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: "lax" },
      // acorn-caddy replaces X-Forwarded-For with the client address; the API sets it without a proxy.
      ipAddress: { ipAddressHeaders: ["x-forwarded-for"] },
    },
    logger: libraryLogger(log),
    telemetry: { enabled: false },
    databaseHooks: {
      user: {
        create: {
          async before(user, context) {
            if (signUpGrants.getStore()?.kind === "bootstrap") return { data: { ...user, emailVerified: true } };
            // No owner yet: only the bootstrap link creates a user.
            if (!(await repositories.users.hasOwner())) throw registrationDisabled();
            const email = user.email.toLowerCase();
            const token = invitationToken(context);
            if (token) {
              const invitation = await repositories.invitations.findByToken(token);
              if (!invitation || invitation.email !== email)
                throw new APIError("GONE", { code: "INVITATION_INVALID", message: "The invitation is invalid" });
              // The invitation was mailed to this address: it is verified.
              return { data: { ...user, emailVerified: true } };
            }
            if ((await instanceAuth()).registrationEnabled) return;
            // An OAuth or OIDC sign-in of an invited address the provider verified; the UI accepts
            // the invitation once signed in.
            if (user.emailVerified && (await repositories.invitations.pendingFor(email))) return;
            throw registrationDisabled();
          },
          async after(user, context) {
            if (signUpGrants.getStore()) return;
            const token = invitationToken(context);
            if (token) {
              const accepted = await repositories.invitations.accept(token, user.id);
              if (accepted) log("info", "auth.invitation_accepted", { userId: user.id });
              return;
            }
            // Self-registration: a member of the default organization, which grants nothing alone.
            if ((await instanceAuth()).registrationEnabled)
              await repositories.memberships.upsert({
                orgId: DEFAULT_ORGANIZATION_ID,
                userId: user.id,
                role: "member",
              });
          },
        },
      },
    },
  } satisfies BetterAuthOptions;

  return betterAuth(options);
}

export type BetterAuth = ReturnType<typeof createBetterAuth>;
