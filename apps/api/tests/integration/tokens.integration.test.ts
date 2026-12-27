import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiTokens, hashToken, invitations as invitationsTable } from "@neotamia/ntacorn-database";
import { eq, sql } from "drizzle-orm";
import { createSmtpMailer } from "@/auth/mailer";
import { until } from "./harness";
import { WEB_ORIGIN, bootstrapOwner, createAuthHarness, type AuthHarness, type Browser } from "./auth-support";

// Invitations mailed through the shared Mailpit, personal API tokens (scopes, expiry, revocation)
// and the `acorn login` device flow driven by the real CLI (spec M4 4.3, lot U).

const MAILPIT_API = process.env.TEST_MAILPIT_API_URL ?? "http://127.0.0.1:8025";
const MAILPIT_SMTP_PORT = Number(process.env.TEST_MAILPIT_SMTP_PORT ?? "1025");
const API_PORT = Number(process.env.TEST_AUTH_API_PORT ?? "18630");
const ROOT = join(import.meta.dir, "../../../..");

const mailpitUp = await fetch(`${MAILPIT_API}/api/v1/info`)
  .then(response => response.ok)
  .catch(() => false);
if (!mailpitUp) console.warn(`Mailpit is not reachable at ${MAILPIT_API}: the mail test is skipped`);

let h: AuthHarness;
let owner: Browser;
const run = `lotu-${crypto.randomUUID().slice(0, 8)}`;
const address = (name: string) => `${name}+${run}@example.com`;
const mailIds: string[] = [];

beforeAll(async () => {
  h = await createAuthHarness({
    settings: {
      smtp: {
        host: "127.0.0.1",
        port: MAILPIT_SMTP_PORT,
        security: "none",
        from: "NTAcorn <acorn@ntacorn.localhost>",
      },
    },
    mailer: createSmtpMailer({
      host: "127.0.0.1",
      port: MAILPIT_SMTP_PORT,
      security: "none",
      from: "NTAcorn <acorn@ntacorn.localhost>",
    }),
  });
  ({ owner } = await bootstrapOwner(h));
});
afterAll(async () => {
  // Only the messages of this run leave the shared Mailpit.
  if (mailIds.length)
    await fetch(`${MAILPIT_API}/api/v1/messages`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ IDs: mailIds }),
    }).catch(() => undefined);
  await h.close();
});

const tokenOf = (acceptUrl: string) => new URL(acceptUrl).hash.replace("#token=", "");

async function invite(email: string, role = "member", projectRoles: unknown[] = []) {
  const invited = await owner.request("POST", "/api/v1/invitations", { body: { email, role, projectRoles } });
  expect(invited.status).toBe(201);
  return {
    invitation: invited.body.invitation,
    token: tokenOf(invited.body.acceptUrl),
    acceptUrl: invited.body.acceptUrl,
  };
}

describe("invitations", () => {
  test.skipIf(!mailpitUp)("the link is mailed through SMTP (Mailpit) and returned once", async () => {
    const email = address("mailed");
    const { acceptUrl, invitation } = await invite(email);
    expect(acceptUrl).toStartWith(`${WEB_ORIGIN}/auth/invitation#token=`);
    let message: { ID: string } | undefined;
    for (let attempt = 0; attempt < 50 && !message; attempt += 1) {
      const search = await fetch(`${MAILPIT_API}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      message = ((await search.json()) as { messages: { ID: string }[] }).messages[0];
      if (!message) await Bun.sleep(100);
    }
    expect(message).toBeDefined();
    mailIds.push(message?.ID ?? "");
    const detail = (await (await fetch(`${MAILPIT_API}/api/v1/message/${message?.ID}`)).json()) as {
      Subject: string;
      Text: string;
      From: { Address: string };
    };
    expect(detail.Subject).toBe("You are invited to Default on NTAcorn");
    expect(detail.From.Address).toBe("acorn@ntacorn.localhost");
    expect(detail.Text).toContain(acceptUrl);
    // The token never reaches a log; the invitation id does.
    expect(h.logText()).not.toContain(tokenOf(acceptUrl));
    expect(
      h.lines.some(line => line.event === "auth.invitation_mailed" && line.fields.invitationId === invitation.id)
    ).toBe(true);
  });

  test("inspect shows the invitation, and the invited address signs up with its token", async () => {
    const project = await owner.request("POST", "/api/v1/projects", { body: { slug: `inv-${run}`, name: "Invited" } });
    const email = address("Invitee");
    const { token } = await invite(email, "member", [{ projectId: project.body.id, role: "deployer" }]);
    const preview = await h.send("POST", "/api/v1/invitations/inspect", { body: { token } });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      email: email.toLowerCase(),
      role: "member",
      organization: { slug: "default" },
    });
    // Without the token the address may not sign up (registration is off).
    const visitor = h.browser();
    const refused = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email, password: "invitee-password-123", name: "Invitee" },
    });
    expect(refused.body.code).toBe("REGISTRATION_DISABLED");
    const signUp = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email, password: "invitee-password-123", name: "Invitee" },
      headers: { "x-acorn-invitation": token },
    });
    expect(signUp.status).toBe(200);
    const me = await visitor.request("GET", "/api/v1/users/me");
    expect(me.body.principal).toMatchObject({
      roles: ["member"],
      projectRoles: [{ projectId: project.body.id, role: "deployer" }],
    });
    expect(me.body.user.emailVerified).toBe(true);
    // Used: the link is dead.
    const again = await h.send("POST", "/api/v1/invitations/inspect", { body: { token } });
    expect(again.status).toBe(410);
    expect(again.body.code).toBe("INVITATION_INVALID");
  });

  test("an expired invitation answers INVITATION_INVALID everywhere", async () => {
    const email = address("late");
    const { token, invitation } = await invite(email);
    await h.database.db
      .update(invitationsTable)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(invitationsTable.id, invitation.id));
    const inspected = await h.send("POST", "/api/v1/invitations/inspect", { body: { token } });
    expect(inspected.status).toBe(410);
    expect(inspected.body.code).toBe("INVITATION_INVALID");
    const visitor = h.browser();
    const signUp = await visitor.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email, password: "late-password-1234", name: "Late" },
      headers: { "x-acorn-invitation": token },
    });
    expect(signUp.status).toBe(410);
    expect(signUp.body.code).toBe("INVITATION_INVALID");
    const accept = await owner.request("POST", "/api/v1/invitations/accept", { body: { token } });
    expect(accept.status).toBe(410);
  });

  test("an invitation for another address cannot be accepted", async () => {
    const { token } = await invite(address("someone"));
    const accept = await owner.request("POST", "/api/v1/invitations/accept", { body: { token } });
    expect(accept.status).toBe(403);
  });

  test("a read-only API token cannot accept an invitation; the session can (L3)", async () => {
    const email = address("narrowed");
    const browser = h.browser();
    const first = await invite(email);
    const signUp = await browser.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email, password: "narrowed-password-123", name: "Narrowed" },
      headers: { "x-acorn-invitation": first.token },
    });
    expect(signUp.status).toBe(200);
    const created = await browser.request("POST", "/api/v1/tokens", { body: { name: "ro", scopes: ["read"] } });
    expect(created.status).toBe(201);
    const bearer = { authorization: `Bearer ${created.body.secret}` };

    // A promotion to admin, accepted with the read-only token: refused before the handler runs.
    const promotion = await invite(email, "admin");
    const refused = await h.send("POST", "/api/v1/invitations/accept", {
      body: { token: promotion.token },
      headers: bearer,
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("FORBIDDEN");
    expect((await h.send("POST", "/api/v1/invitations/inspect", { body: { token: promotion.token } })).status).toBe(
      200
    );
    // Reading and the read-only POST stay open to the token.
    expect((await h.send("GET", "/api/v1/users/me", { headers: bearer })).body.principal.roles).toEqual(["member"]);
    const validated = await h.send("POST", "/api/v1/config/validate", {
      body: { content: "version: 1\n" },
      headers: bearer,
    });
    expect(validated.status).not.toBe(403);

    const accepted = await browser.request("POST", "/api/v1/invitations/accept", { body: { token: promotion.token } });
    expect(accepted.status).toBe(200);
    expect((await browser.request("GET", "/api/v1/users/me")).body.principal.roles).toEqual(["admin"]);
  });

  test("inviting again replaces the pending invitation; revoking kills the link", async () => {
    const email = address("twice");
    const first = await invite(email);
    const second = await invite(email);
    expect((await h.send("POST", "/api/v1/invitations/inspect", { body: { token: first.token } })).status).toBe(410);
    const pending = await owner.request("GET", "/api/v1/invitations");
    expect(pending.body.items.filter((item: { email: string }) => item.email === email)).toHaveLength(1);
    expect((await owner.request("DELETE", `/api/v1/invitations/${second.invitation.id}`)).status).toBe(202);
    expect((await h.send("POST", "/api/v1/invitations/inspect", { body: { token: second.token } })).status).toBe(410);
  });

  test("only an owner invites an owner", async () => {
    const admin = h.browser();
    const { token } = await invite(address("admin"), "admin");
    const signUp = await admin.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: address("admin"), password: "admin-password-123", name: "Admin" },
      headers: { "x-acorn-invitation": token },
    });
    expect(signUp.status).toBe(200);
    const refused = await admin.request("POST", "/api/v1/invitations", {
      body: { email: address("x"), role: "owner" },
    });
    expect(refused.status).toBe(403);
    expect(
      (await admin.request("POST", "/api/v1/invitations", { body: { email: address("y"), role: "member" } })).status
    ).toBe(201);
  });

  test("only an owner demotes or removes an owner, and the last owner stays", async () => {
    const join = async (name: string, role: string) => {
      const browser = h.browser();
      const { token } = await invite(address(name), role);
      const signUp = await browser.request("POST", "/api/v1/auth/sign-up/email", {
        body: { email: address(name), password: `${name}-password-123`, name },
        headers: { "x-acorn-invitation": token },
      });
      expect(signUp.status).toBe(200);
      return { browser, id: signUp.body.user.id as string };
    };
    const admin = await join("demoter", "admin");
    const second = await join("second-owner", "owner");

    const demoted = await admin.browser.request("PATCH", `/api/v1/users/${second.id}`, { body: { role: "member" } });
    expect(demoted.status).toBe(403);
    expect((await admin.browser.request("DELETE", `/api/v1/users/${second.id}`)).status).toBe(403);
    // Nor through its pending owner invitation, replaced by a member one or revoked.
    const pending = await invite(address("future-owner"), "owner");
    const replaced = await admin.browser.request("POST", "/api/v1/invitations", {
      body: { email: address("future-owner"), role: "member" },
    });
    expect(replaced.status).toBe(403);
    expect((await admin.browser.request("DELETE", `/api/v1/invitations/${pending.invitation.id}`)).status).toBe(403);
    expect((await h.send("POST", "/api/v1/invitations/inspect", { body: { token: pending.token } })).body.role).toBe(
      "owner"
    );
    expect((await owner.request("GET", `/api/v1/users/${second.id}`)).body.role).toBe("owner");

    // An owner manages owners; the last owner cannot go.
    expect((await owner.request("DELETE", `/api/v1/invitations/${pending.invitation.id}`)).status).toBe(202);
    expect((await owner.request("PATCH", `/api/v1/users/${second.id}`, { body: { role: "admin" } })).body.role).toBe(
      "admin"
    );
    const self = (await owner.request("GET", "/api/v1/users/me")).body.user.id;
    expect((await owner.request("DELETE", `/api/v1/users/${self}`)).status).toBe(409);
    expect((await owner.request("DELETE", `/api/v1/users/${second.id}`)).status).toBe(202);
  });
});

describe("personal API tokens (M4-C)", () => {
  test("the secret is returned once, acorn_pat_ then 43 characters, and only its hash is stored", async () => {
    const created = await owner.request("POST", "/api/v1/tokens", { body: { name: "laptop", scopes: ["*"] } });
    expect(created.status).toBe(201);
    const { secret, token } = created.body;
    expect(secret).toMatch(/^acorn_pat_[A-Za-z0-9_-]{43}$/);
    expect(token.prefix).toBe(secret.slice(0, 18));
    const listed = await owner.request("GET", "/api/v1/tokens");
    expect(listed.text).not.toContain(secret);
    expect(listed.body.items.map((item: { id: string }) => item.id)).toContain(token.id);
    const [row] = await h.database.db.select().from(apiTokens).where(eq(apiTokens.id, token.id));
    expect(row?.tokenHash).toBe(hashToken(secret));
    expect(h.logText()).not.toContain(secret);

    const me = await h.send("GET", "/api/v1/users/me", { headers: { authorization: `Bearer ${secret}` } });
    expect(me.status).toBe(200);
    expect(me.body.principal).toMatchObject({ kind: "user", roles: ["owner"], scopes: ["*"], tokenId: token.id });
    // lastUsedAt is written after the request, without delaying it.
    await until(async () => {
      const [used] = await h.database.db.select().from(apiTokens).where(eq(apiTokens.id, token.id));
      return used?.lastUsedAt instanceof Date;
    });
  });

  test("an expired token answers TOKEN_EXPIRED", async () => {
    const created = await owner.request("POST", "/api/v1/tokens", {
      body: { name: "short", scopes: ["read"], expiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    await h.database.db
      .update(apiTokens)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(apiTokens.id, created.body.token.id));
    const expired = await h.send("GET", "/api/v1/projects", {
      headers: { authorization: `Bearer ${created.body.secret}` },
    });
    expect(expired.status).toBe(401);
    expect(expired.body.code).toBe("TOKEN_EXPIRED");
    const past = await owner.request("POST", "/api/v1/tokens", {
      body: { name: "past", scopes: ["read"], expiresAt: new Date(Date.now() - 1_000).toISOString() },
    });
    expect(past.status).toBe(422);
  });

  test("a revoked token is no longer recognised", async () => {
    const created = await owner.request("POST", "/api/v1/tokens", { body: { name: "gone", scopes: ["*"] } });
    expect((await owner.request("DELETE", `/api/v1/tokens/${created.body.token.id}`)).status).toBe(202);
    const revoked = await h.send("GET", "/api/v1/projects", {
      headers: { authorization: `Bearer ${created.body.secret}` },
    });
    expect(revoked.status).toBe(401);
    expect(revoked.body.code).toBe("UNAUTHENTICATED");
    expect((await owner.request("DELETE", `/api/v1/tokens/${created.body.token.id}`)).status).toBe(404);
  });

  test("a token carries its scopes and cannot mint a token beyond them", async () => {
    const reader = await owner.request("POST", "/api/v1/tokens", { body: { name: "reader", scopes: ["read"] } });
    const readHeaders = { authorization: `Bearer ${reader.body.secret}` };
    expect((await h.send("GET", "/api/v1/users/me", { headers: readHeaders })).body.principal.scopes).toEqual(["read"]);
    // Out of scope for the guard (lot V): `read` does not manage tokens.
    const minted = await h.send("POST", "/api/v1/tokens", {
      body: { name: "same", scopes: ["read"] },
      headers: readHeaders,
    });
    expect(minted.status).toBe(403);
    expect(
      (await h.send("POST", "/api/v1/projects", { body: { slug: `ro-${run}`, name: "RO" }, headers: readHeaders }))
        .status
    ).toBe(403);

    // A token that may manage tokens still cannot give more than it has.
    const manager = await owner.request("POST", "/api/v1/tokens", {
      body: { name: "manager", scopes: ["read", "manage"] },
    });
    const headers = { authorization: `Bearer ${manager.body.secret}` };
    const wider = await h.send("POST", "/api/v1/tokens", { body: { name: "wider", scopes: ["*"] }, headers });
    expect(wider.status).toBe(403);
    expect(wider.body.code).toBe("FORBIDDEN");
    const deploy = await h.send("POST", "/api/v1/tokens", { body: { name: "deploy", scopes: ["deploy"] }, headers });
    expect(deploy.status).toBe(403);
    expect((await h.send("POST", "/api/v1/tokens", { body: { name: "same", scopes: ["read"] }, headers })).status).toBe(
      201
    );
  });

  test("an owner revokes another user's token; a member cannot", async () => {
    const member = h.browser();
    const { token: invitation } = await invite(address("holder"));
    await member.request("POST", "/api/v1/auth/sign-up/email", {
      body: { email: address("holder"), password: "holder-password-123", name: "Holder" },
      headers: { "x-acorn-invitation": invitation },
    });
    const own = await member.request("POST", "/api/v1/tokens", { body: { name: "member", scopes: ["read"] } });
    expect(own.status).toBe(201);
    const ownerToken = await owner.request("POST", "/api/v1/tokens", { body: { name: "owner", scopes: ["*"] } });
    const refused = await member.request("DELETE", `/api/v1/tokens/${ownerToken.body.token.id}`);
    expect([403, 404]).toContain(refused.status);
    expect((await owner.request("DELETE", `/api/v1/tokens/${own.body.token.id}`)).status).toBe(202);
    const gone = await h.send("GET", "/api/v1/users/me", { headers: { authorization: `Bearer ${own.body.secret}` } });
    expect(gone.status).toBe(401);
    expect(await h.repositories.apiTokens.get(ownerToken.body.token.id)).toMatchObject({ name: "owner" });
  });

  test("the administrator token has no personal tokens", async () => {
    const { TOKEN } = await import("./harness");
    const refused = await h.send("POST", "/api/v1/tokens", {
      body: { name: "admin", scopes: ["*"] },
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(refused.status).toBe(403);
  });
});

describe("device flow of acorn login", () => {
  test("the CLI receives a token once the UI approves its code, and saves it with mode 0600", async () => {
    const listener = h.app.listen({ hostname: "127.0.0.1", port: API_PORT });
    const home = mkdtempSync(join(tmpdir(), "acorn-login-"));
    try {
      await Bun.sleep(50);
      const cli = Bun.spawn(
        [
          "bun",
          "apps/cli/src/index.ts",
          "login",
          "--url",
          `http://127.0.0.1:${API_PORT}`,
          "--device",
          "--name",
          "e2e laptop",
        ],
        {
          cwd: ROOT,
          env: { ...process.env, HOME: home, ACORN_URL: "", ACORN_TOKEN: "" },
          stdout: "pipe",
          stderr: "pipe",
        }
      );
      // The CLI prints the code to approve on stderr; both streams are drained as it runs.
      let printed = "";
      const decoder = new TextDecoder();
      const stderr = (async () => {
        for await (const chunk of cli.stderr) printed += decoder.decode(chunk);
      })();
      const stdout = new Response(cli.stdout).text();
      await until(() => /code [A-Z0-9]{4}-[A-Z0-9]{4}/.test(printed), 10_000);
      const userCode = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(printed)?.[1];
      // The link carries no code (L1): the user types the one printed here.
      expect(printed).toContain(`open ${WEB_ORIGIN}/auth/device\n`);
      expect(printed).not.toContain(`code=${userCode}`);

      // A wrong code is refused; the UI approves the right one, typed in lowercase.
      expect(
        (
          await owner.request("POST", "/api/v1/tokens/device/approve", {
            body: { userCode: "ZZZZ-ZZZZ", approve: true },
          })
        ).status
      ).toBe(401);
      const approved = await owner.request("POST", "/api/v1/tokens/device/approve", {
        body: { userCode: userCode ?? "", approve: true, scopes: ["read", "deploy"] },
      });
      expect(approved.status).toBe(202);

      expect(await cli.exited).toBe(0);
      await stderr;
      const output = await stdout;
      expect(output).toContain("Logged in to");
      const path = join(home, ".acorn/config");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      const config = JSON.parse(await readFile(path, "utf8")) as { url: string; token: string };
      expect(config.token).toMatch(/^acorn_pat_/);
      expect(output).not.toContain(config.token);

      // The saved token works, with the approved scopes and the client's name.
      const me = await h.send("GET", "/api/v1/users/me", { headers: { authorization: `Bearer ${config.token}` } });
      expect(me.body.principal.scopes).toEqual(["read", "deploy"]);
      const tokens = await owner.request("GET", "/api/v1/tokens");
      const issued = tokens.body.items.find((item: { id: string }) => item.id === me.body.principal.tokenId);
      expect(issued).toMatchObject({ name: "e2e laptop", scopes: ["read", "deploy"] });
      expect(issued.expiresAt).toBeDefined();
      // Asynchronous: this process serves the API the CLI calls.
      const projects = Bun.spawn(["bun", "apps/cli/src/index.ts", "project", "list", "--json"], {
        cwd: ROOT,
        env: { ...process.env, HOME: home, ACORN_URL: "", ACORN_TOKEN: "" },
        stdout: "pipe",
      });
      expect(await projects.exited).toBe(0);
      expect(Array.isArray(JSON.parse(await new Response(projects.stdout).text()))).toBe(true);
    } finally {
      await listener.stop();
    }
  }, 30_000);

  test("a code works once: a poll after the approval answers TOKEN_EXPIRED", async () => {
    const started = await h.send("POST", "/api/v1/tokens/device", { body: {} });
    expect(started.status).toBe(201);
    const { deviceCode, userCode } = started.body;
    expect((await h.send("POST", "/api/v1/tokens/device/token", { body: { deviceCode } })).body).toEqual({
      status: "pending",
    });
    await owner.request("POST", "/api/v1/tokens/device/approve", { body: { userCode, approve: true } });
    const first = await h.send("POST", "/api/v1/tokens/device/token", { body: { deviceCode } });
    expect(first.body.status).toBe("approved");
    expect(first.body.token.name).toBe("acorn login");
    const second = await h.send("POST", "/api/v1/tokens/device/token", { body: { deviceCode } });
    expect(second.status).toBe(401);
    expect(second.body.code).toBe("TOKEN_EXPIRED");
  });

  test("a denied code answers denied, an expired one TOKEN_EXPIRED", async () => {
    const denied = await h.send("POST", "/api/v1/tokens/device", { body: { clientName: "x" } });
    await owner.request("POST", "/api/v1/tokens/device/approve", {
      body: { userCode: denied.body.userCode, approve: false },
    });
    expect(
      (await h.send("POST", "/api/v1/tokens/device/token", { body: { deviceCode: denied.body.deviceCode } })).body
    ).toEqual({ status: "denied" });
    const late = await h.send("POST", "/api/v1/tokens/device", { body: {} });
    await h.database.db.execute(
      sql`update auth_verification set expires_at = now() - interval '1 second' where identifier = ${`acorn-device:${hashToken(late.body.deviceCode)}`}`
    );
    const approve = await owner.request("POST", "/api/v1/tokens/device/approve", {
      body: { userCode: late.body.userCode, approve: true },
    });
    expect(approve.status).toBe(401);
    const poll = await h.send("POST", "/api/v1/tokens/device/token", { body: { deviceCode: late.body.deviceCode } });
    expect(poll.body.code).toBe("TOKEN_EXPIRED");
  });

  test("the approval page sees the client's name and age, never in the link (L1)", async () => {
    const started = await h.send("POST", "/api/v1/tokens/device", { body: { clientName: "acorn on laptop" } });
    expect(started.status).toBe(201);
    expect(started.body.verificationUrl).toBe(`${WEB_ORIGIN}/auth/device`);
    const { userCode } = started.body;
    const inspected = await owner.request("POST", "/api/v1/tokens/device/inspect", { body: { userCode } });
    expect(inspected.status).toBe(200);
    expect(inspected.body.clientName).toBe("acorn on laptop");
    const age = Date.now() - new Date(inspected.body.createdAt).getTime();
    expect(age).toBeGreaterThanOrEqual(-5_000);
    expect(age).toBeLessThan(60_000);
    expect(new Date(inspected.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(Object.keys(inspected.body).toSorted()).toEqual(["clientName", "createdAt", "expiresAt"]);

    // An unknown code, or one already decided, shows nothing.
    const unknown = await owner.request("POST", "/api/v1/tokens/device/inspect", { body: { userCode: "ZZZZ-ZZZZ" } });
    expect(unknown.status).toBe(401);
    expect(unknown.body.code).toBe("TOKEN_EXPIRED");
    await owner.request("POST", "/api/v1/tokens/device/approve", { body: { userCode, approve: false } });
    const decided = await owner.request("POST", "/api/v1/tokens/device/inspect", { body: { userCode } });
    expect(decided.status).toBe(401);

    // Anonymous callers learn nothing.
    const anonymous = await h.send("POST", "/api/v1/tokens/device/inspect", { body: { userCode } });
    expect(anonymous.status).toBe(401);
  });

  test("only hashes of the codes are stored", async () => {
    const started = await h.send("POST", "/api/v1/tokens/device", { body: {} });
    const rows = await h.database.db.execute(sql`select identifier, value from auth_verification`);
    const text = JSON.stringify(rows);
    expect(text).not.toContain(started.body.deviceCode);
    expect(text).not.toContain(started.body.userCode);
  });
});
