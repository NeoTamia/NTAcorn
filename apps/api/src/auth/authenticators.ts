import {
  AcornError,
  DEFAULT_INSTANCE_AUTH_SETTINGS,
  DEFAULT_ORGANIZATION_ID,
  type Authenticator,
  type Principal,
} from "@neotamia/ntacorn-contracts";
import { isApiTokenSecret, type Repositories } from "@neotamia/ntacorn-database";
import type { Logger } from "../logger";
import type { BetterAuth } from "./better-auth";

// The authenticators of M4 (spec M4 3), composed as firstOf(sessionAuth, apiTokenAuth,
// staticTokenAuth): a Better Auth session cookie (the UI), a personal API token (the CLI), then the
// static administrator token (bootstrap). Each returns null for a request it does not recognise.

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** `https://*.example.com` covers any subdomain depth, like CORS_ORIGINS. */
export function originMatcher(entries: string[]): (origin: string) => boolean {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const entry of entries) {
    const wildcard = /^(https?:\/\/)\*\.(.+)$/.exec(entry);
    if (!wildcard) {
      exact.add(entry);
      continue;
    }
    const host = (wildcard[2] ?? "").replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    patterns.push(new RegExp(`^${wildcard[1]}(?:[a-z0-9-]+\\.)+${host}$`));
  }
  return origin => exact.has(origin) || patterns.some(pattern => pattern.test(origin));
}

/**
 * A cookie-authenticated request that changes something must come from a trusted origin. SameSite
 * cookies do not stop a sibling subdomain (a deployed application on the platform domain is
 * same-site with the API), so the Origin header is checked like Better Auth does on its own routes.
 */
function fromTrustedOrigin(request: Request, trusted: (origin: string) => boolean): boolean {
  const origin = request.headers.get("origin");
  if (origin) return trusted(origin);
  // No Origin: not a browser fetch (curl with a cookie) unless the fetch metadata says otherwise.
  const site = request.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

/** The grants of a user in the default organization (one organization in M4, M4-A). */
async function userPrincipal(
  repositories: Repositories,
  userId: string,
  extra: Partial<Principal> = {}
): Promise<Principal> {
  const orgId = DEFAULT_ORGANIZATION_ID;
  const grants = await repositories.users.grantsOf(userId, orgId);
  return {
    subject: `user:${userId}`,
    kind: "user",
    orgId,
    userId,
    roles: grants?.roles ?? [],
    projectRoles: grants?.projectRoles ?? [],
    scopes: ["*"],
    ...extra,
  };
}

/**
 * With `requireTwoFactorForAdmins`, an owner or admin without TOTP or passkey gets
 * TWO_FACTOR_REQUIRED. Roles are the current ones, so a token minted before a promotion, or before
 * the owner turned the setting on, is held to it as well.
 */
async function ensureSecondFactor(repositories: Repositories, principal: Principal): Promise<void> {
  const elevated = principal.roles?.some(role => role === "owner" || role === "admin") ?? false;
  if (!elevated || !principal.userId) return;
  const settings = (await repositories.instance.get())?.auth ?? DEFAULT_INSTANCE_AUTH_SETTINGS;
  if (!settings.requireTwoFactorForAdmins) return;
  const identity = await repositories.users.identity(principal.userId);
  if (!identity?.twoFactorEnabled && !identity?.hasPasskey)
    throw new AcornError(
      "TWO_FACTOR_REQUIRED",
      "Owners and admins must enable a second factor (TOTP or passkey) on this instance"
    );
}

/**
 * The Better Auth session of the cookie. With `requireTwoFactorForAdmins`, an owner or admin
 * without TOTP or passkey gets TWO_FACTOR_REQUIRED until it enables one (Better Auth's own routes
 * stay reachable for that).
 */
export function createSessionAuthenticator(dependencies: {
  auth: BetterAuth;
  repositories: Repositories;
  trustedOrigins: string[];
}): Authenticator {
  const { auth, repositories } = dependencies;
  const trusted = originMatcher(dependencies.trustedOrigins);
  return {
    async authenticate(request) {
      const cookie = request.headers.get("cookie");
      // Better Auth's session cookie, with or without the __Secure- prefix.
      if (!cookie?.includes("better-auth.session_token")) return null;
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return null;
      if (!SAFE_METHODS.has(request.method) && !fromTrustedOrigin(request, trusted))
        throw new AcornError("FORBIDDEN", "Requests signed in with a session must come from the NTAcorn UI");
      const principal = await userPrincipal(repositories, session.user.id);
      await ensureSecondFactor(repositories, principal);
      return principal;
    },
  };
}

/**
 * A personal API token (`Authorization: Bearer acorn_pat_...`, M4-C). An expired token stops the
 * request with TOKEN_EXPIRED; an unknown or revoked one is not recognised (401). The second factor
 * requirement of admins applies as for a session.
 */
export function createApiTokenAuthenticator(dependencies: { repositories: Repositories; log: Logger }): Authenticator {
  const { repositories, log } = dependencies;
  return {
    async authenticate(request) {
      const match = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "");
      const secret = match?.[1];
      if (!secret || !isApiTokenSecret(secret)) return null;
      const check = await repositories.apiTokens.verify(secret);
      if (!check) return null;
      if (check.status === "expired") throw new AcornError("TOKEN_EXPIRED", "The API token expired");
      const { token } = check;
      repositories.apiTokens.touch(token.id).catch(() => log("warn", "auth.token_touch_failed", { tokenId: token.id }));
      const principal = await userPrincipal(repositories, token.userId, { scopes: token.scopes, tokenId: token.id });
      await ensureSecondFactor(repositories, principal);
      return principal;
    },
  };
}
