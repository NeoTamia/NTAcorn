import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { DEFAULT_ORGANIZATION_ID } from "@neotamia/ntacorn-contracts";
import { TOKEN } from "./harness";
import {
  AUTH_SECRET,
  BOOTSTRAP_TOKEN,
  WEB_ORIGIN,
  createAuthHarness,
  type AuthHarness,
  type Browser,
} from "./auth-support";
import { createSoftwareAuthenticator, totpCode } from "./webauthn";

// Lot U (spec M4 4.3): Better Auth on the auth_ tables behind /api/v1/auth, the bootstrap of the
// owner, the sign-up switch, the second factor and the composed authenticator, on PostgreSQL.

let h: AuthHarness;
let owner: Browser;
const OWNER_PASSWORD = "owner-password-123";

beforeAll(async () => {
  h = await createAuthHarness();
});
afterAll(async () => {
  await h.close();
});

describe("before the bootstrap", () => {
  test("auth-config says the bootstrap is pending and offers email and password", async () => {
    const config = await h.send("GET", "/api/v1/auth-config");
    expect(config.status).toBe(200);
    expect(config.body).toEqual({
      emailPassword: true,
      passkeys: true,
      registrationEnabled: false,
      requireTwoFactorForAdmins: false,
      bootstrapRequired: true,
      providers: [],
    });
  });

  test("nobody signs up before the owner exists", async () => {
    const visitor = h.browser();
    const signUp = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "early@example.com", password: "early-password-123", name: "Early" },
    });
    expect(signUp.status).toBe(403);
    expect(signUp.body.code).toBe("REGISTRATION_DISABLED");
  });

  test("a wrong bootstrap token is refused", async () => {
    const refused = await h.send("POST", "/api/v1/bootstrap", {
      body: { token: "x".repeat(48), email: "owner@example.com", name: "Owner", password: OWNER_PASSWORD },
    });
    expect(refused.status).toBe(401);
    expect(refused.body.code).toBe("UNAUTHENTICATED");
  });
});

describe("bootstrap", () => {
  test("the first user becomes the owner of the default organization, once", async () => {
    const created = await h.send("POST", "/api/v1/bootstrap", {
      body: { token: BOOTSTRAP_TOKEN, email: "Owner@Example.com", name: "Owner", password: OWNER_PASSWORD },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ email: "owner@example.com", role: "owner", emailVerified: true });
    expect(JSON.stringify(created.body)).not.toContain(OWNER_PASSWORD);

    const again = await h.send("POST", "/api/v1/bootstrap", {
      body: { token: BOOTSTRAP_TOKEN, email: "second@example.com", name: "Second", password: OWNER_PASSWORD },
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("CONFIG_CONFLICT");
    expect((await h.send("GET", "/api/v1/auth-config")).body.bootstrapRequired).toBe(false);
  });

  test("the owner signs in with email and password and is a user principal", async () => {
    owner = h.browser();
    const signIn = await owner.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: OWNER_PASSWORD },
    });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.getSetCookie().find(value => value.includes("session_token"));
    expect(cookie).toContain("__Secure-better-auth.session_token=");
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/i);

    const me = await owner.request("GET", "/api/v1/users/me");
    expect(me.status).toBe(200);
    expect(me.body.principal).toMatchObject({
      kind: "user",
      orgId: DEFAULT_ORGANIZATION_ID,
      roles: ["owner"],
      projectRoles: [],
      scopes: ["*"],
    });
    expect(me.body.user).toMatchObject({ email: "owner@example.com", role: "owner", twoFactorEnabled: false });
    expect(me.body.organization.slug).toBe("default");
  });

  test("a wrong password signs nobody in", async () => {
    const visitor = h.browser();
    const signIn = await visitor.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: "not-the-password" },
    });
    expect(signIn.status).toBe(401);
    expect((await visitor.request("GET", "/api/v1/users/me")).status).toBe(401);
  });

  test("the guard answers UNAUTHENTICATED without a session or token", async () => {
    const anonymous = await h.send("GET", "/api/v1/projects");
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe("UNAUTHENTICATED");
  });

  test("the administrator token still works next to sessions", async () => {
    const projects = await h.send("GET", "/api/v1/projects", { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(projects.status).toBe(200);
    const me = await h.send("GET", "/api/v1/users/me", { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(me.body.principal).toEqual({ subject: "admin", kind: "admin", scopes: ["*"] });
  });

  test("a session request that changes something must come from a trusted origin", async () => {
    const forged = await owner.request("POST", "/api/v1/projects", {
      body: { slug: "forged", name: "Forged" },
      headers: { origin: "https://shop-production-app.apps.example.com" },
    });
    expect(forged.status).toBe(403);
    expect(forged.body.code).toBe("FORBIDDEN");
    const fromUi = await owner.request("POST", "/api/v1/projects", { body: { slug: "from-ui", name: "From UI" } });
    expect(fromUi.status).toBe(201);
  });

  test("Better Auth refuses a sign-in from an untrusted origin (CSRF)", async () => {
    const visitor = h.browser();
    const signIn = await visitor.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: OWNER_PASSWORD },
      headers: { origin: "https://evil.example" },
    });
    expect(signIn.status).toBe(403);
  });
});

describe("registration switch", () => {
  test("public sign-up is refused by default", async () => {
    const visitor = h.browser();
    const signUp = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "visitor@example.com", password: "visitor-password-123", name: "Visitor" },
    });
    expect(signUp.status).toBe(403);
    expect(signUp.body.code).toBe("REGISTRATION_DISABLED");
  });

  test("once enabled, a visitor signs up as a member that grants nothing", async () => {
    const patched = await owner.request("PATCH", "/api/v1/instance/settings", {
      body: { auth: { registrationEnabled: true } },
    });
    expect(patched.status).toBe(200);
    expect((await h.send("GET", "/api/v1/auth-config")).body.registrationEnabled).toBe(true);
    const visitor = h.browser();
    const signUp = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "visitor@example.com", password: "visitor-password-123", name: "Visitor" },
    });
    expect(signUp.status).toBe(200);
    const me = await visitor.request("GET", "/api/v1/users/me");
    expect(me.body.principal.roles).toEqual(["member"]);
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: false } } });
  });
});

describe("TOTP (M4-B)", () => {
  let uri: string;
  let backupCodes: string[];

  test("the owner enables TOTP with its password and verifies a code", async () => {
    const enabled = await owner.request("POST", "/api/v1/auth/two-factor/enable", {
      body: { password: OWNER_PASSWORD },
    });
    expect(enabled.status).toBe(200);
    uri = enabled.body.totpURI;
    backupCodes = enabled.body.backupCodes;
    expect(uri).toStartWith("otpauth://totp/NTAcorn:");
    expect(backupCodes.length).toBeGreaterThan(0);
    const verified = await owner.request("POST", "/api/v1/auth/two-factor/verify-totp", {
      body: { code: await totpCode(uri) },
    });
    expect(verified.status).toBe(200);
    expect((await owner.request("GET", "/api/v1/users/me")).body.user.twoFactorEnabled).toBe(true);
  });

  test("a password sign-in then waits for the second factor", async () => {
    const laptop = h.browser();
    const signIn = await laptop.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: OWNER_PASSWORD },
    });
    expect(signIn.status).toBe(200);
    expect(signIn.body.twoFactorRedirect).toBe(true);
    // No session yet: only the two-factor cookie.
    expect((await laptop.request("GET", "/api/v1/users/me")).status).toBe(401);
    const wrong = await laptop.request("POST", "/api/v1/auth/two-factor/verify-totp", { body: { code: "000000" } });
    expect(wrong.status).toBe(401);
    const verified = await laptop.request("POST", "/api/v1/auth/two-factor/verify-totp", {
      body: { code: await totpCode(uri) },
    });
    expect(verified.status).toBe(200);
    expect((await laptop.request("GET", "/api/v1/users/me")).body.principal.roles).toEqual(["owner"]);
  });

  test("a backup code replaces the TOTP code once", async () => {
    const phone = h.browser();
    await phone.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: OWNER_PASSWORD },
    });
    const code = backupCodes[0] ?? "";
    const verified = await phone.request("POST", "/api/v1/auth/two-factor/verify-backup-code", { body: { code } });
    expect(verified.status).toBe(200);
    const reuse = h.browser();
    await reuse.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "owner@example.com", password: OWNER_PASSWORD },
    });
    expect((await reuse.request("POST", "/api/v1/auth/two-factor/verify-backup-code", { body: { code } })).status).toBe(
      401
    );
  });
});

describe("second factor required for admins", () => {
  test("an admin without TOTP nor passkey gets TWO_FACTOR_REQUIRED, a member does not", async () => {
    const visitorPassword = "admin-password-123";
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: true } } });
    const admin = h.browser();
    const signUp = await admin.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "admin@example.com", password: visitorPassword, name: "Admin" },
    });
    expect(signUp.status).toBe(200);
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: false } } });
    const promoted = await owner.request("PATCH", `/api/v1/users/${signUp.body.user.id}`, { body: { role: "admin" } });
    expect(promoted.status).toBe(200);
    expect((await admin.request("GET", "/api/v1/users/me")).status).toBe(200);

    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { requireTwoFactorForAdmins: true } } });
    expect((await h.send("GET", "/api/v1/auth-config")).body.requireTwoFactorForAdmins).toBe(true);
    const blocked = await admin.request("GET", "/api/v1/projects");
    expect(blocked.status).toBe(401);
    expect(blocked.body.code).toBe("TWO_FACTOR_REQUIRED");
    // The owner has TOTP; the member is not concerned.
    expect((await owner.request("GET", "/api/v1/projects")).status).toBe(200);
    // Better Auth's own routes stay reachable to enable the second factor.
    const enabled = await admin.request("POST", "/api/v1/auth/two-factor/enable", {
      body: { password: visitorPassword },
    });
    expect(enabled.status).toBe(200);
    await admin.request("POST", "/api/v1/auth/two-factor/verify-totp", {
      body: { code: await totpCode(enabled.body.totpURI) },
    });
    expect((await admin.request("GET", "/api/v1/projects")).status).toBe(200);
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { requireTwoFactorForAdmins: false } } });
  });

  test("the API token of an admin without a second factor gets TWO_FACTOR_REQUIRED too", async () => {
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: true } } });
    const holder = h.browser();
    const signUp = await holder.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "token-holder@example.com", password: "holder-password-123", name: "Holder" },
    });
    expect(signUp.status).toBe(200);
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: false } } });
    // A member creates a token, is promoted, then the owner turns the requirement on.
    const created = await holder.request("POST", "/api/v1/tokens", { body: { name: "cli", scopes: ["*"] } });
    expect(created.status).toBe(201);
    const headers = { authorization: `Bearer ${created.body.secret}` };
    expect((await h.send("GET", "/api/v1/users/me", { headers })).status).toBe(200);
    await owner.request("PATCH", `/api/v1/users/${signUp.body.user.id}`, { body: { role: "admin" } });
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { requireTwoFactorForAdmins: true } } });
    try {
      const blocked = await h.send("GET", "/api/v1/users/me", { headers });
      expect(blocked.status).toBe(401);
      expect(blocked.body.code).toBe("TWO_FACTOR_REQUIRED");
    } finally {
      await owner.request("PATCH", "/api/v1/instance/settings", {
        body: { auth: { requireTwoFactorForAdmins: false } },
      });
    }
    expect((await h.send("GET", "/api/v1/users/me", { headers })).status).toBe(200);
  });
});

describe("passkeys (M4-B)", () => {
  test("a signed-in user registers a passkey, then signs in with it alone", async () => {
    const authenticator = createSoftwareAuthenticator(WEB_ORIGIN, "localhost");
    const options = await owner.request("GET", "/api/v1/auth/passkey/generate-register-options");
    expect(options.status).toBe(200);
    expect(options.body.rp).toEqual({ name: "NTAcorn", id: "localhost" });
    const registered = await owner.request("POST", "/api/v1/auth/passkey/verify-registration", {
      body: { response: await authenticator.register(options.body), name: "Laptop" },
    });
    expect(registered.status).toBe(200);
    const listed = await owner.request("GET", "/api/v1/auth/passkey/list-user-passkeys");
    expect(listed.body.map((entry: { name: string }) => entry.name)).toEqual(["Laptop"]);

    const fresh = h.browser();
    const challenge = await fresh.request("GET", "/api/v1/auth/passkey/generate-authenticate-options");
    expect(challenge.status).toBe(200);
    const signedIn = await fresh.request("POST", "/api/v1/auth/passkey/verify-authentication", {
      body: { response: await authenticator.authenticate(challenge.body) },
    });
    expect(signedIn.status).toBe(200);
    expect((await fresh.request("GET", "/api/v1/users/me")).body.user.email).toBe("owner@example.com");
  });

  test("an assertion from another origin is refused", async () => {
    const elsewhere = createSoftwareAuthenticator("https://evil.example", "localhost");
    const options = await owner.request("GET", "/api/v1/auth/passkey/generate-register-options");
    const refused = await owner.request("POST", "/api/v1/auth/passkey/verify-registration", {
      body: { response: await elsewhere.register(options.body) },
    });
    expect(refused.status).toBe(400);
  });

  test("an admin whose second factor is a passkey cannot sign in with the password alone", async () => {
    const password = "passkey-admin-password-123";
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: true } } });
    const admin = h.browser();
    const signUp = await admin.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: "passkey-admin@example.com", password, name: "Passkey admin" },
    });
    expect(signUp.status).toBe(200);
    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { registrationEnabled: false } } });
    expect(
      (await owner.request("PATCH", `/api/v1/users/${signUp.body.user.id}`, { body: { role: "admin" } })).status
    ).toBe(200);
    const authenticator = createSoftwareAuthenticator(WEB_ORIGIN, "localhost");
    const options = await admin.request("GET", "/api/v1/auth/passkey/generate-register-options");
    const registered = await admin.request("POST", "/api/v1/auth/passkey/verify-registration", {
      body: { response: await authenticator.register(options.body), name: "Key" },
    });
    expect(registered.status).toBe(200);

    await owner.request("PATCH", "/api/v1/instance/settings", { body: { auth: { requireTwoFactorForAdmins: true } } });
    try {
      const attacker = h.browser();
      const refused = await attacker.request("POST", "/api/v1/auth/sign-in/email", {
        body: { email: "passkey-admin@example.com", password },
      });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe("PASSKEY_REQUIRED");
      expect((await attacker.request("GET", "/api/v1/projects")).status).toBe(401);
      // A wrong password learns nothing more than before.
      const wrong = await h.browser().request("POST", "/api/v1/auth/sign-in/email", {
        body: { email: "passkey-admin@example.com", password: "x".repeat(16) },
      });
      expect(wrong.status).toBe(401);

      // The passkey itself still signs the admin in.
      const fresh = h.browser();
      const challenge = await fresh.request("GET", "/api/v1/auth/passkey/generate-authenticate-options");
      const signedIn = await fresh.request("POST", "/api/v1/auth/passkey/verify-authentication", {
        body: { response: await authenticator.authenticate(challenge.body) },
      });
      expect(signedIn.status).toBe(200);
      expect((await fresh.request("GET", "/api/v1/projects")).status).toBe(200);
    } finally {
      await owner.request("PATCH", "/api/v1/instance/settings", {
        body: { auth: { requireTwoFactorForAdmins: false } },
      });
    }
    // Without the requirement, the password signs the admin in as before.
    const later = await h.browser().request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "passkey-admin@example.com", password },
    });
    expect(later.status).toBe(200);
  });
});

describe("audit (lot V's hook)", () => {
  test("sign-ins, failed sign-ins, second factors and passkeys are recorded, with no secret", async () => {
    await h.controlPlane.audit.idle();
    const { items } = await h.repositories.auditEvents.list({ limit: 500 });
    const actions = items.map(item => `${item.action}:${item.outcome}`);
    for (const expected of [
      "auth.login:success",
      "auth.login_failed:failure",
      "auth.two_factor_enabled:success",
      "auth.passkey_added:success",
    ])
      expect(actions).toContain(expected);
    const login = items.find(item => item.action === "auth.login" && item.data?.method === "password");
    expect(login?.actor).toMatchObject({ kind: "user" });
    expect(login?.target?.type).toBe("User");
    expect(items.find(item => item.action === "auth.login" && item.data?.method === "passkey")).toBeDefined();
    expect(items.find(item => item.action === "auth.login" && item.data?.method === "totp")).toBeDefined();
    // The client address the test browsers sent (no socket: built in the process).
    expect(login?.ip).toMatch(/^198\.51\.100\.\d+$/);
    const text = JSON.stringify(items);
    for (const secret of [OWNER_PASSWORD, BOOTSTRAP_TOKEN, AUTH_SECRET]) expect(text).not.toContain(secret);
  });

  test("signing out is recorded", async () => {
    const laptop = h.browser();
    await laptop.request("POST", "/api/v1/auth/sign-in/email", {
      body: { email: "visitor@example.com", password: "visitor-password-123" },
    });
    expect((await laptop.request("POST", "/api/v1/auth/sign-out", { body: {} })).status).toBe(200);
    await h.controlPlane.audit.idle();
    const { items } = await h.repositories.auditEvents.list({ action: "auth.logout" });
    expect(items).toHaveLength(1);
    expect((await laptop.request("GET", "/api/v1/users/me")).status).toBe(401);
  });
});

describe("secrets", () => {
  test("no password, session token, bootstrap token or auth secret in the logs", async () => {
    const text = h.logText();
    for (const secret of [
      OWNER_PASSWORD,
      BOOTSTRAP_TOKEN,
      AUTH_SECRET,
      "visitor-password-123",
      "admin-password-123",
      "passkey-admin-password-123",
    ])
      expect(text).not.toContain(secret);
    for (const value of owner.cookies.values())
      expect(text).not.toContain(decodeURIComponent(value).split(".")[0] ?? "");
  });

  test("users never carry a password or second factor secret", async () => {
    const users = await owner.request("GET", "/api/v1/users");
    expect(users.status).toBe(200);
    const text = JSON.stringify(users.body);
    expect(text).not.toContain("password");
    expect(text).not.toContain("secret");
    expect(users.body.items.map((user: { email: string }) => user.email)).toEqual([
      "admin@example.com",
      "owner@example.com",
      "passkey-admin@example.com",
      "token-holder@example.com",
      "visitor@example.com",
    ]);
  });
});

describe("bootstrap token file", () => {
  test("is read on each attempt, so install.sh may rotate or remove it", async () => {
    writeFileSync(h.settings.bootstrapTokenFile ?? "", "short");
    const refused = await h.send("POST", "/api/v1/bootstrap", {
      body: { token: "short".padEnd(40, "x"), email: "x@example.com", name: "X", password: OWNER_PASSWORD },
    });
    expect(refused.status).toBe(401);
  });
});

describe("bootstrap rate limit", () => {
  test("too many attempts from one client answer RATE_LIMITED", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await h.send("POST", "/api/v1/bootstrap", {
        body: { token: "y".repeat(40), email: "x@example.com", name: "X", password: OWNER_PASSWORD },
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 10).every(status => status === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});
