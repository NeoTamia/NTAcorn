// Fake OpenID Connect provider (spec M4 4.3, lot U): enough of OIDC Core and Discovery for a
// relying party (authorization code with PKCE S256, nonce, RS256 ID tokens, JWKS, userinfo), plus
// the GitHub OAuth endpoints NTAcorn's GitHub sign-in calls on a GitHub Enterprise Server. The
// authorization endpoint signs in the user chosen by the test at once (no consent page) and
// redirects back. Tests read what it received and can make it misbehave (another issuer, a wrong
// nonce) to prove the relying party refuses it.

export interface FakeOidcUser {
  sub: string;
  email: string;
  name: string;
  emailVerified?: boolean | undefined;
  /** GitHub numeric id, for the GitHub endpoints. Default: a number derived from `sub`. */
  githubId?: number | undefined;
  login?: string | undefined;
}

export interface FakeOidcOptions {
  /** Default 0: a free port on 127.0.0.1. */
  port?: number | undefined;
  clientId?: string | undefined;
  clientSecret?: string | undefined;
  /** `issuer` of the discovery document and the ID tokens. Default: the server's origin. */
  issuer?: string | undefined;
}

/** An authorization request as the provider received it. */
export interface FakeAuthorization {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string | undefined;
  nonce: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  /** `/authorize` (OIDC) or `/login/oauth/authorize` (GitHub). */
  endpoint: "oidc" | "github";
}

export interface FakeTokenRequest {
  grantType: string | undefined;
  redirectUri: string | undefined;
  codeVerifier: string | undefined;
  clientAuthentication: "basic" | "post" | "none";
  outcome: "issued" | "refused";
  reason?: string | undefined;
}

/** Changes to the next ID tokens, to test what the relying party refuses. */
export interface IdTokenTampering {
  issuer?: string | undefined;
  audience?: string | undefined;
  nonce?: string | undefined;
  /** Signs with another key than the published one. */
  foreignKey?: boolean | undefined;
}

export interface FakeOidcProvider {
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  /** The issuer it announces (the origin unless `issuer` was given). */
  issuer: string;
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  /** Base URL of the GitHub REST API subset (`<origin>/github-api`), for ACORN_AUTH_GITHUB_API_URL. */
  githubApiUrl: string;
  /** The user the next authorization signs in. */
  signInAs(user: FakeOidcUser): void;
  /** The discovery document names this issuer from now on (another provider's, for instance). */
  announceIssuer(issuer: string): void;
  tamperIdTokens(tampering: IdTokenTampering | undefined): void;
  authorizations: FakeAuthorization[];
  tokenRequests: FakeTokenRequest[];
  /** Discovery documents served. */
  discoveries: number;
  close(): Promise<void>;
}

const base64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes).toString("base64url");

async function rsaKey() {
  return crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
}

async function signJwt(key: CryptoKey, kid: string, claims: Record<string, unknown>): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const payload = base64url(JSON.stringify(claims));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${payload}`)
  );
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
}

async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(24)));

const githubIdOf = (user: FakeOidcUser) =>
  user.githubId ?? [...user.sub].reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) % 1_000_000_007, 7);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const oauthError = (error: string, status = 400) => json({ error }, status);

interface IssuedCode {
  authorization: FakeAuthorization;
  user: FakeOidcUser;
  expiresAt: number;
}

export async function createFakeOidcProvider(options: FakeOidcOptions = {}): Promise<FakeOidcProvider> {
  const clientId = options.clientId ?? "acorn-test-client";
  const clientSecret = options.clientSecret ?? "acorn-test-client-secret";
  const keys = await rsaKey();
  const foreign = await rsaKey();
  const kid = randomToken();
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid, use: "sig", alg: "RS256" };
  const codes = new Map<string, IssuedCode>();
  const accessTokens = new Map<string, FakeOidcUser>();
  let current: FakeOidcUser | undefined;
  let tampering: IdTokenTampering | undefined;
  let announced: string | undefined;
  let origin = "";
  let issuer = "";

  function authorize(url: URL, endpoint: FakeAuthorization["endpoint"]): Response {
    const params = url.searchParams;
    const authorization: FakeAuthorization = {
      clientId: params.get("client_id") ?? "",
      redirectUri: params.get("redirect_uri") ?? "",
      scope: params.get("scope") ?? "",
      state: params.get("state") ?? undefined,
      nonce: params.get("nonce") ?? undefined,
      codeChallenge: params.get("code_challenge") ?? undefined,
      codeChallengeMethod: params.get("code_challenge_method") ?? undefined,
      endpoint,
    };
    provider.authorizations.push(authorization);
    if (authorization.clientId !== clientId) return oauthError("unauthorized_client");
    if (!URL.parse(authorization.redirectUri)) return oauthError("invalid_request");
    if (endpoint === "oidc" && params.get("response_type") !== "code") return oauthError("unsupported_response_type");
    if (authorization.codeChallenge && authorization.codeChallengeMethod !== "S256")
      return oauthError("invalid_request");
    if (!current) return oauthError("login_required");
    const code = randomToken();
    codes.set(code, { authorization, user: current, expiresAt: Date.now() + 60_000 });
    const target = new URL(authorization.redirectUri);
    target.searchParams.set("code", code);
    if (authorization.state !== undefined) target.searchParams.set("state", authorization.state);
    return new Response(null, { status: 302, headers: { location: target.href } });
  }

  async function token(request: Request, endpoint: FakeAuthorization["endpoint"]): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const basic = /^Basic (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    let presentedId = form.get("client_id") ?? undefined;
    let presentedSecret = form.get("client_secret") ?? undefined;
    let clientAuthentication: FakeTokenRequest["clientAuthentication"] = presentedSecret ? "post" : "none";
    if (basic) {
      const [id, secret] = Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent);
      presentedId = id;
      presentedSecret = secret;
      clientAuthentication = "basic";
    }
    const record: FakeTokenRequest = {
      grantType: form.get("grant_type") ?? undefined,
      redirectUri: form.get("redirect_uri") ?? undefined,
      codeVerifier: form.get("code_verifier") ?? undefined,
      clientAuthentication,
      outcome: "refused",
    };
    provider.tokenRequests.push(record);
    const refuse = (error: string, reason: string) => {
      record.reason = reason;
      return oauthError(error);
    };
    if (presentedId !== clientId || presentedSecret !== clientSecret)
      return refuse("invalid_client", "client authentication");
    if (endpoint === "oidc" && record.grantType !== "authorization_code")
      return refuse("unsupported_grant_type", "grant");
    const code = form.get("code") ?? "";
    const issued = codes.get(code);
    // A code works once.
    codes.delete(code);
    if (!issued || issued.expiresAt < Date.now()) return refuse("invalid_grant", "unknown or expired code");
    if (issued.authorization.redirectUri !== record.redirectUri) return refuse("invalid_grant", "redirect_uri");
    if (issued.authorization.codeChallenge) {
      if (!record.codeVerifier || (await s256(record.codeVerifier)) !== issued.authorization.codeChallenge)
        return refuse("invalid_grant", "PKCE");
    }
    const accessToken = randomToken();
    accessTokens.set(accessToken, issued.user);
    record.outcome = "issued";
    if (endpoint === "github")
      return json({ access_token: accessToken, token_type: "bearer", scope: issued.authorization.scope });
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: tampering?.issuer ?? issuer,
      sub: issued.user.sub,
      aud: tampering?.audience ?? clientId,
      exp: now + 300,
      iat: now,
      auth_time: now,
      ...(tampering?.nonce !== undefined
        ? { nonce: tampering.nonce }
        : issued.authorization.nonce
          ? { nonce: issued.authorization.nonce }
          : {}),
      email: issued.user.email,
      email_verified: issued.user.emailVerified ?? true,
      name: issued.user.name,
    };
    const idToken = await signJwt(tampering?.foreignKey ? foreign.privateKey : keys.privateKey, kid, claims);
    return json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idToken,
      scope: issued.authorization.scope,
    });
  }

  const bearer = (request: Request) =>
    accessTokens.get(/^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "");

  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    async fetch(request) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      switch (route) {
        case "GET /.well-known/openid-configuration":
          provider.discoveries += 1;
          return json({
            issuer: announced ?? issuer,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            userinfo_endpoint: `${origin}/userinfo`,
            jwks_uri: `${origin}/jwks`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
            scopes_supported: ["openid", "profile", "email"],
          });
        case "GET /jwks":
          return json({ keys: [publicJwk] });
        case "GET /authorize":
          return authorize(url, "oidc");
        case "POST /token":
          return token(request, "oidc");
        case "GET /userinfo": {
          const user = bearer(request);
          if (!user) return oauthError("invalid_token", 401);
          return json({
            sub: user.sub,
            email: user.email,
            email_verified: user.emailVerified ?? true,
            name: user.name,
          });
        }
        case "GET /login/oauth/authorize":
          return authorize(url, "github");
        case "POST /login/oauth/access_token":
          return token(request, "github");
        case "GET /github-api/user": {
          const user = bearer(request);
          if (!user) return json({ message: "Bad credentials" }, 401);
          return json({ id: githubIdOf(user), login: user.login ?? user.sub, name: user.name, avatar_url: null });
        }
        case "GET /github-api/user/emails": {
          const user = bearer(request);
          if (!user) return json({ message: "Bad credentials" }, 401);
          return json([{ email: user.email, primary: true, verified: user.emailVerified ?? true }]);
        }
        default:
          return json({ error: "not_found" }, 404);
      }
    },
  });
  origin = `http://${listener.hostname}:${listener.port}`;
  issuer = options.issuer ?? origin;

  const provider: FakeOidcProvider = {
    origin,
    issuer,
    discoveryUrl: `${origin}/.well-known/openid-configuration`,
    clientId,
    clientSecret,
    githubApiUrl: `${origin}/github-api`,
    signInAs(user) {
      current = user;
    },
    announceIssuer(value) {
      announced = value;
    },
    tamperIdTokens(value) {
      tampering = value;
    },
    authorizations: [],
    tokenRequests: [],
    discoveries: 0,
    async close() {
      await listener.stop(true);
    },
  };
  return provider;
}
