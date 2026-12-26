import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFakeOidcProvider, type FakeOidcProvider } from "@neotamia/ntacorn-test-utils/oidc";
import { WEB_ORIGIN, bootstrapOwner, createAuthHarness, type AuthHarness, type Browser } from "./auth-support";
import { createSoftwareAuthenticator, totpCode } from "./webauthn";

// OAuth and OIDC sign-in (spec M4 4.3, lot U) against the fake provider of test-utils: the generic
// OIDC provider (NTAuth) with its explicit issuer, PKCE and nonce, and GitHub sign-in on the
// GitHub Enterprise endpoints of the same fake. Registration stays off: a new address needs an
// invitation.

let h: AuthHarness;
let fake: FakeOidcProvider;
let owner: Browser;

beforeAll(async () => {
  fake = await createFakeOidcProvider();
  h = await createAuthHarness({
    settings: {
      oidc: {
        id: "ntauth",
        name: "NTAuth",
        issuer: fake.issuer,
        discoveryUrl: fake.discoveryUrl,
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
        scopes: ["openid", "profile", "email"],
      },
      github: {
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
        webUrl: fake.origin,
        apiUrl: fake.githubApiUrl,
      },
    },
  });
  ({ owner } = await bootstrapOwner(h));
});
afterAll(async () => {
  await h.close();
  await fake.close();
});

/** Starts a social sign-in, lets the fake provider sign the user in, and follows the callback. */
async function signInWith(browser: Browser, provider: string) {
  const start = await browser.request("POST", "/api/v1/auth/sign-in/social", {
    body: { provider, callbackURL: `${WEB_ORIGIN}/`, errorCallbackURL: `${WEB_ORIGIN}/auth/error` },
  });
  if (start.status !== 200) throw new Error(`Sign-in did not start: ${start.text}`);
  const authorize = await fetch(start.body.url, { redirect: "manual" });
  const callbackUrl = authorize.headers.get("location") ?? "";
  const callback = await browser.request("GET", callbackUrl, { headers: { origin: "" } });
  return { start, authorizeUrl: new URL(start.body.url), callbackUrl, callback };
}

async function invite(email: string) {
  const invited = await owner.request("POST", "/api/v1/invitations", { body: { email, role: "member" } });
  expect(invited.status).toBe(201);
  return new URL(invited.body.acceptUrl).hash.replace("#token=", "");
}

describe("auth-config", () => {
  test("lists the configured providers", async () => {
    const config = await h.send("GET", "/api/v1/auth-config");
    expect(config.body.providers).toEqual([
      { id: "github", kind: "github", name: "GitHub" },
      { id: "ntauth", kind: "oidc", name: "NTAuth" },
    ]);
  });
});

describe("generic OIDC (NTAuth)", () => {
  test("an invited user signs in with PKCE S256, a nonce and the configured issuer", async () => {
    const token = await invite("ada@example.com");
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    const browser = h.browser();
    const { authorizeUrl, callbackUrl, callback } = await signInWith(browser, "ntauth");

    // The authorization request went to the endpoint of the discovery, with PKCE and a nonce.
    expect(authorizeUrl.origin).toBe(fake.origin);
    const authorization = fake.authorizations.at(-1);
    expect(authorization?.codeChallengeMethod).toBe("S256");
    expect(authorization?.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorization?.nonce).toBeTruthy();
    expect(authorization?.state).toBeTruthy();
    expect(authorization?.scope.split(" ")).toContain("openid");
    expect(new URL(callbackUrl).pathname).toBe("/api/v1/auth/callback/ntauth");
    const exchange = fake.tokenRequests.at(-1);
    expect(exchange?.outcome).toBe("issued");
    expect(exchange?.codeVerifier).toBeTruthy();

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${WEB_ORIGIN}/`);
    const me = await browser.request("GET", "/api/v1/users/me");
    expect(me.status).toBe(200);
    expect(me.body.principal).toMatchObject({ kind: "user", roles: [] });

    // The invitation page accepts once signed in: the membership follows.
    const accepted = await browser.request("POST", "/api/v1/invitations/accept", { body: { token } });
    expect(accepted.status).toBe(200);
    expect((await browser.request("GET", "/api/v1/users/me")).body.principal.roles).toEqual(["member"]);
  });

  test("the same subject signs in again to the same user", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    const browser = h.browser();
    await signInWith(browser, "ntauth");
    expect((await browser.request("GET", "/api/v1/users/me")).body.user.email).toBe("ada@example.com");
  });

  test("a new address without invitation is refused while registration is off", async () => {
    fake.signInAs({ sub: "ntauth-eve", email: "eve@example.com", name: "Eve" });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("location") ?? "");
    expect(location.pathname).toBe("/auth/error");
    // The error page of the UI reads the code from the query.
    expect(location.searchParams.get("error")).toBe("REGISTRATION_DISABLED");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
    const users = await owner.request("GET", "/api/v1/users");
    expect(users.body.items.map((user: { email: string }) => user.email)).not.toContain("eve@example.com");
  });

  test("an ID token without the nonce of the request is refused", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    fake.tamperIdTokens({ nonce: "another-nonce" });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    fake.tamperIdTokens(undefined);
    // Better Auth's verification of the ID token (JWKS, issuer, audience, nonce) failed.
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBe("unable_to_get_user_info");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("an ID token of another issuer is refused", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    fake.tamperIdTokens({ issuer: "https://issuer.example" });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    fake.tamperIdTokens(undefined);
    // Better Auth's verification of the ID token (JWKS, issuer, audience, nonce) failed.
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBe("unable_to_get_user_info");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("an ID token signed with an unpublished key is refused", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    fake.tamperIdTokens({ foreignKey: true });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    fake.tamperIdTokens(undefined);
    // Better Auth's verification of the ID token (JWKS, issuer, audience, nonce) failed.
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBe("unable_to_get_user_info");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("a callback with a forged state is refused", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    const browser = h.browser();
    const start = await browser.request("POST", "/api/v1/auth/sign-in/social", {
      body: { provider: "ntauth", callbackURL: `${WEB_ORIGIN}/`, errorCallbackURL: `${WEB_ORIGIN}/auth/error` },
    });
    const authorize = await fetch(start.body.url, { redirect: "manual" });
    const callbackUrl = new URL(authorize.headers.get("location") ?? "");
    callbackUrl.searchParams.set("state", "forged-state");
    const callback = await browser.request("GET", callbackUrl.href, { headers: { origin: "" } });
    expect(callback.status).toBe(302);
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBe("state_mismatch");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("a callback replayed in another browser (no state cookie) is refused", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    const victim = h.browser();
    const start = await victim.request("POST", "/api/v1/auth/sign-in/social", {
      body: { provider: "ntauth", callbackURL: `${WEB_ORIGIN}/`, errorCallbackURL: `${WEB_ORIGIN}/auth/error` },
    });
    const authorize = await fetch(start.body.url, { redirect: "manual" });
    const attacker = h.browser();
    await attacker.request("GET", authorize.headers.get("location") ?? "", { headers: { origin: "" } });
    expect((await attacker.request("GET", "/api/v1/users/me")).status).toBe(401);
  });
});

describe("second factor after a provider sign-in (NTA-110)", () => {
  /** An invited user with a password, signed in by email. */
  async function passwordUser(email: string) {
    const token = await invite(email);
    const browser = h.browser();
    const password = `${email.split("@")[0]}-password-123`;
    const signUp = await browser.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email, password, name: email },
      headers: { "x-acorn-invitation": token },
    });
    expect(signUp.status).toBe(200);
    return { browser, password };
  }

  test("a user with TOTP passes it after an OIDC sign-in linked by verified email", async () => {
    const { browser: own, password } = await passwordUser("totp-linked@example.com");
    const enabled = await own.request("POST", "/api/v1/auth/two-factor/enable", { body: { password } });
    expect(enabled.status).toBe(200);
    const totpURI = enabled.body.totpURI as string;
    await own.request("POST", "/api/v1/auth/two-factor/verify-totp", { body: { code: await totpCode(totpURI) } });

    fake.signInAs({ sub: "ntauth-totp", email: "totp-linked@example.com", name: "Totp" });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    // No session yet: the UI asks for the code, Better Auth keeps the first step in its cookie.
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${WEB_ORIGIN}/auth/two-factor`);
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
    const verified = await browser.request("POST", "/api/v1/auth/two-factor/verify-totp", {
      body: { code: await totpCode(totpURI) },
    });
    expect(verified.status).toBe(200);
    expect((await browser.request("GET", "/api/v1/users/me")).body.user.email).toBe("totp-linked@example.com");
  });

  test("a user whose second factor is a passkey signs in with it, not with the provider alone", async () => {
    const { browser: own } = await passwordUser("passkey-linked@example.com");
    const authenticator = createSoftwareAuthenticator(WEB_ORIGIN, "localhost");
    const options = await own.request("GET", "/api/v1/auth/passkey/generate-register-options");
    const registered = await own.request("POST", "/api/v1/auth/passkey/verify-registration", {
      body: { response: await authenticator.register(options.body), name: "Key" },
    });
    expect(registered.status).toBe(200);

    fake.signInAs({ sub: "github-passkey", email: "passkey-linked@example.com", name: "Passkey" });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "github");
    const location = new URL(callback.headers.get("location") ?? "");
    expect(location.pathname).toBe("/auth/login");
    expect(location.searchParams.get("error")).toBe("PASSKEY_REQUIRED");
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("an address the provider did not verify is not linked to the existing user", async () => {
    await passwordUser("unverified-linked@example.com");
    fake.signInAs({
      sub: "ntauth-unverified",
      email: "unverified-linked@example.com",
      name: "X",
      emailVerified: false,
    });
    const browser = h.browser();
    const { callback } = await signInWith(browser, "ntauth");
    expect(new URL(callback.headers.get("location") ?? "").searchParams.get("error")).toBeTruthy();
    expect((await browser.request("GET", "/api/v1/users/me")).status).toBe(401);
  });
});

describe("GitHub (GitHub Enterprise endpoints)", () => {
  test("an invited user signs in with GitHub, with PKCE", async () => {
    const token = await invite("grace@example.com");
    fake.signInAs({ sub: "grace", login: "grace", githubId: 4242, email: "grace@example.com", name: "Grace" });
    const browser = h.browser();
    const { authorizeUrl, callback } = await signInWith(browser, "github");
    expect(authorizeUrl.pathname).toBe("/login/oauth/authorize");
    expect(fake.authorizations.at(-1)?.codeChallengeMethod).toBe("S256");
    expect(fake.tokenRequests.at(-1)?.outcome).toBe("issued");
    expect(callback.headers.get("location")).toBe(`${WEB_ORIGIN}/`);
    expect((await browser.request("POST", "/api/v1/invitations/accept", { body: { token } })).status).toBe(200);
    const me = await browser.request("GET", "/api/v1/users/me");
    expect(me.body.user).toMatchObject({ email: "grace@example.com", name: "Grace", emailVerified: true });
  });
});

describe("secrets", () => {
  test("no client secret in the logs or in auth-config", async () => {
    expect(h.logText()).not.toContain(fake.clientSecret);
    expect((await h.send("GET", "/api/v1/auth-config")).text).not.toContain(fake.clientSecret);
  });
});
