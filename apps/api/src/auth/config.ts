import { proxyMatcher } from "./rate-limit";

// Configuration of the authentication (spec M4 4.3, lot U), read from the environment at startup
// only. Every secret comes from a file (`<NAME>_FILE`, like the other secrets of the API) or, for
// tests and development, from the variable itself. Nothing here is ever logged.

/** An OAuth provider with built-in endpoints (Better Auth's social providers). */
export interface OAuthClientSettings {
  clientId: string;
  clientSecret: string;
}

/** GitHub sign-in, on github.com or on a GitHub Enterprise Server (or the fake provider of the tests). */
export interface GitHubSignInSettings extends OAuthClientSettings {
  /** Set for GitHub Enterprise or a fake: `<web>/login/oauth/authorize` and `/access_token`. */
  webUrl?: string | undefined;
  /** Set with `webUrl`: `<api>/user` and `<api>/user/emails`. */
  apiUrl?: string | undefined;
}

export interface MicrosoftSignInSettings extends OAuthClientSettings {
  /** Entra ID tenant: `common`, `organizations`, `consumers` or a tenant id. */
  tenantId: string;
}

/**
 * The generic OIDC provider (NTAuth, Q1). The issuer is configured explicitly and compared to the
 * discovery document and to every ID token; it is never derived from the request (spec 1.4).
 */
export interface OidcSignInSettings extends OAuthClientSettings {
  /** Better Auth provider id, in the callback URL: `/api/v1/auth/oauth2/callback/<id>`. */
  id: string;
  name: string;
  issuer: string;
  /** Default `<issuer>/.well-known/openid-configuration`. */
  discoveryUrl: string;
  scopes: string[];
}

/** Outgoing mail: SMTP, with the shared Mailpit in development (127.0.0.1:1025, security `none`). */
export interface SmtpSettings {
  host: string;
  port: number;
  /** `tls`: implicit TLS (smtps, 465); `starttls`: upgrade a plain connection; `none`: plain (Mailpit). */
  security: "tls" | "starttls" | "none";
  username?: string | undefined;
  password?: string | undefined;
  /** Envelope and header sender, `NTAcorn <acorn@example.com>`. */
  from: string;
  /** EHLO name. Default `localhost`. */
  heloName?: string | undefined;
}

export interface AuthSettings {
  /** Absent: Better Auth is off (no session, no sign-in); the administrator token still works. */
  secret: string | undefined;
  /** Public URL of the API, scheme and host only: the OAuth callbacks are `<baseUrl>/api/v1/auth/...`. */
  baseUrl: string;
  /** Public URL of the web UI: invitation links, the device verification page, passkey origin. */
  webUrl: string;
  /** Origins allowed to call the auth routes with cookies (CSRF, Better Auth's trusted origins). */
  trustedOrigins: string[];
  /** WebAuthn relying party: the web UI's registrable domain. */
  passkeys: { rpId: string; rpName: string; origins: string[] };
  github?: GitHubSignInSettings | undefined;
  google?: OAuthClientSettings | undefined;
  microsoft?: MicrosoftSignInSettings | undefined;
  oidc?: OidcSignInSettings | undefined;
  smtp?: SmtpSettings | undefined;
  /** ACORN_BOOTSTRAP_TOKEN_FILE (lot Y): the one-time token of the first owner, read on each attempt. */
  bootstrapTokenFile?: string | undefined;
  /** ACORN_ADMIN_TOKEN_DISABLED=true: the static administrator token is no longer accepted (M4-C). */
  adminTokenDisabled: boolean;
  /**
   * ACORN_TRUSTED_PROXIES: addresses or CIDR ranges of the proxies (acorn-caddy) whose
   * X-Forwarded-For gives the client address of the rate limits and the audit. Empty: none.
   */
  trustedProxies: string[];
}

type Env = Record<string, string | undefined>;

async function secretOf(env: Env, name: string): Promise<string | undefined> {
  const direct = env[name];
  if (direct) return direct;
  const file = env[`${name}_FILE`];
  if (!file) return undefined;
  const text = (await Bun.file(file).text()).trim();
  return text || undefined;
}

/** `scheme://host[:port]`, without path, query or credentials. */
function origin(name: string, raw: string): string {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(`${name} must be an HTTP(S) URL without credentials nor query`);
  return url.origin;
}

/** An absolute URL without trailing slash, query or credentials. */
function absoluteUrl(name: string, raw: string): string {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(`${name} must be an HTTP(S) URL without credentials nor query`);
  return raw.replace(/\/+$/, "");
}

/** Both halves of a client, or neither: half a configuration is an error, not a disabled provider. */
async function client(env: Env, prefix: string): Promise<OAuthClientSettings | undefined> {
  const clientId = env[`${prefix}_CLIENT_ID`] || undefined;
  const clientSecret = await secretOf(env, `${prefix}_CLIENT_SECRET`);
  if (!clientId && !clientSecret) return undefined;
  if (!clientId || !clientSecret)
    throw new Error(`${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET_FILE must be set together`);
  return { clientId, clientSecret };
}

function smtpFrom(env: Env): SmtpSettings | undefined {
  const host = env.ACORN_SMTP_HOST;
  if (!host) return undefined;
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host)) throw new Error("ACORN_SMTP_HOST must be a host name or address");
  const security = env.ACORN_SMTP_SECURITY || "starttls";
  if (security !== "tls" && security !== "starttls" && security !== "none")
    throw new Error("ACORN_SMTP_SECURITY must be tls, starttls or none");
  const port = Number(env.ACORN_SMTP_PORT || (security === "tls" ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("ACORN_SMTP_PORT is invalid");
  const from = env.ACORN_SMTP_FROM;
  if (!from) throw new Error("ACORN_SMTP_FROM is required with ACORN_SMTP_HOST");
  if (/[\r\n]/.test(from)) throw new Error("ACORN_SMTP_FROM must hold one line");
  return {
    host: host.replace(/^\[(.*)\]$/, "$1"),
    port,
    security,
    from,
    username: env.ACORN_SMTP_USER || undefined,
    heloName: env.ACORN_SMTP_HELO || undefined,
  };
}

/**
 * Reads the authentication settings. Without BETTER_AUTH_URL (install.sh sets it) or
 * ACORN_PUBLIC_URL the API is its own origin on localhost; the web origins allowed by CORS are
 * trusted origins too, next to ACORN_WEB_URL.
 */
export async function loadAuthSettings(env: Env, defaults: { apiPort: number }): Promise<AuthSettings> {
  const secret = await secretOf(env, "BETTER_AUTH_SECRET");
  if (secret !== undefined && secret.length < 32)
    throw new Error("BETTER_AUTH_SECRET must hold at least 32 characters");
  const baseRaw = env.BETTER_AUTH_URL || env.ACORN_PUBLIC_URL || `http://localhost:${defaults.apiPort}`;
  const baseUrl = origin(env.BETTER_AUTH_URL ? "BETTER_AUTH_URL" : "ACORN_PUBLIC_URL", baseRaw);
  const corsEntries = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(Boolean);
  const webRaw = env.ACORN_WEB_URL || corsEntries.find(entry => !entry.includes("*")) || baseUrl;
  const webUrl = absoluteUrl("ACORN_WEB_URL", webRaw);
  const webOrigin = origin("ACORN_WEB_URL", webUrl);
  const trustedOrigins = [...new Set([baseUrl, webOrigin, ...corsEntries])];
  const rpId = env.ACORN_PASSKEY_RP_ID || new URL(webUrl).hostname;
  const rpName = env.ACORN_PASSKEY_RP_NAME || "NTAcorn";

  const github = await client(env, "ACORN_AUTH_GITHUB");
  const githubWeb = env.ACORN_AUTH_GITHUB_WEB_URL || env.ACORN_GITHUB_WEB_URL || undefined;
  const githubApi = env.ACORN_AUTH_GITHUB_API_URL || env.ACORN_GITHUB_API_URL || undefined;
  if (github && Boolean(githubWeb) !== Boolean(githubApi))
    throw new Error("ACORN_AUTH_GITHUB_WEB_URL and ACORN_AUTH_GITHUB_API_URL must be set together");
  const google = await client(env, "ACORN_AUTH_GOOGLE");
  const microsoft = await client(env, "ACORN_AUTH_MICROSOFT");
  const oidcClient = await client(env, "ACORN_AUTH_OIDC");
  const issuerRaw = env.ACORN_AUTH_OIDC_ISSUER;
  if (oidcClient && !issuerRaw) throw new Error("ACORN_AUTH_OIDC_ISSUER is required with ACORN_AUTH_OIDC_CLIENT_ID");
  if (!oidcClient && issuerRaw) throw new Error("ACORN_AUTH_OIDC_CLIENT_ID is required with ACORN_AUTH_OIDC_ISSUER");
  let oidc: OidcSignInSettings | undefined;
  if (oidcClient && issuerRaw) {
    // The issuer is an exact string (OIDC Discovery 4.3): kept as configured, not normalised.
    const issuerUrl = URL.parse(issuerRaw);
    if (!issuerUrl || !["https:", "http:"].includes(issuerUrl.protocol) || issuerUrl.search || issuerUrl.hash)
      throw new Error("ACORN_AUTH_OIDC_ISSUER must be an HTTP(S) URL without query");
    const id = env.ACORN_AUTH_OIDC_ID || "ntauth";
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id) || ["github", "google", "microsoft"].includes(id))
      throw new Error("ACORN_AUTH_OIDC_ID must be a lowercase id other than github, google and microsoft");
    oidc = {
      ...oidcClient,
      id,
      name: env.ACORN_AUTH_OIDC_NAME || "NTAuth",
      issuer: issuerRaw,
      discoveryUrl: absoluteUrl(
        "ACORN_AUTH_OIDC_DISCOVERY_URL",
        env.ACORN_AUTH_OIDC_DISCOVERY_URL || `${issuerRaw.replace(/\/+$/, "")}/.well-known/openid-configuration`
      ),
      scopes: (env.ACORN_AUTH_OIDC_SCOPES || "openid profile email").split(/[\s,]+/).filter(Boolean),
    };
  }
  const smtp = smtpFrom(env);
  if (smtp) smtp.password = await secretOf(env, "ACORN_SMTP_PASSWORD");
  const adminTokenDisabledText = env.ACORN_ADMIN_TOKEN_DISABLED || "false";
  if (!["true", "false"].includes(adminTokenDisabledText))
    throw new Error("ACORN_ADMIN_TOKEN_DISABLED must be true or false");

  const trustedProxies = (env.ACORN_TRUSTED_PROXIES ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(Boolean);
  proxyMatcher(trustedProxies);

  return {
    secret,
    baseUrl,
    webUrl,
    trustedOrigins,
    passkeys: { rpId, rpName, origins: [webOrigin] },
    github: github
      ? {
          ...github,
          webUrl: githubWeb ? absoluteUrl("ACORN_AUTH_GITHUB_WEB_URL", githubWeb) : undefined,
          apiUrl: githubApi ? absoluteUrl("ACORN_AUTH_GITHUB_API_URL", githubApi) : undefined,
        }
      : undefined,
    google,
    microsoft: microsoft ? { ...microsoft, tenantId: env.ACORN_AUTH_MICROSOFT_TENANT_ID || "common" } : undefined,
    oidc,
    smtp,
    bootstrapTokenFile: env.ACORN_BOOTSTRAP_TOKEN_FILE || undefined,
    adminTokenDisabled: adminTokenDisabledText === "true",
    trustedProxies,
  };
}
