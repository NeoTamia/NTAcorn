import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFakeOidcProvider, type FakeOidcProvider } from "@neotamia/ntacorn-test-utils/oidc";
import { WEB_ORIGIN, bootstrapOwner, createAuthHarness, type AuthHarness } from "./auth-support";

// The NTAuth issuer is configured explicitly and never derived (spec 1.4): a discovery document
// that names another issuer, as a provider behind a misconfigured proxy would, disables the
// provider instead of trusting its ID tokens.

let h: AuthHarness;
let fake: FakeOidcProvider;
const CONFIGURED_ISSUER = "https://ntauth.example";

beforeAll(async () => {
  fake = await createFakeOidcProvider();
  h = await createAuthHarness({
    settings: {
      oidc: {
        id: "ntauth",
        name: "NTAuth",
        issuer: CONFIGURED_ISSUER,
        discoveryUrl: fake.discoveryUrl,
        clientId: fake.clientId,
        clientSecret: fake.clientSecret,
        scopes: ["openid", "email"],
      },
    },
  });
  await bootstrapOwner(h);
});
afterAll(async () => {
  await h.close();
  await fake.close();
});

describe("explicit OIDC issuer", () => {
  test("a discovery document naming another issuer disables the provider", async () => {
    fake.signInAs({ sub: "ntauth-ada", email: "ada@example.com", name: "Ada" });
    const browser = h.browser();
    const start = await browser.request("POST", "/api/v1/auth/sign-in/social", {
      body: { provider: "ntauth", callbackURL: `${WEB_ORIGIN}/` },
    });
    expect(start.status).toBe(404);
    expect(start.body.code).toBe("PROVIDER_NOT_FOUND");
    expect(start.body?.url).toBeUndefined();
    expect(fake.discoveries).toBeGreaterThan(0);
    expect(fake.authorizations).toEqual([]);
    expect(h.lines.some(line => line.event === "auth.oidc_issuer_mismatch")).toBe(true);
  });
});
