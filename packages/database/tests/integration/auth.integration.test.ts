import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_ORGANIZATION_ID } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { constraintName } from "@/errors";
import { createRepositories, type Repositories } from "@/repositories";
import { generateApiToken, hashToken, isApiTokenSecret } from "@/repositories/auth";
import { apiTokens, auditEvents, authUsers, memberships, organizations, projects } from "@/schema";
import { seedResource } from "./fixtures";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let repositories: Repositories;

beforeAll(async () => {
  database = await createTestDatabase();
  repositories = createRepositories(database.db);
});
beforeEach(async () => {
  await resetTestDatabase(database.db);
});
afterAll(async () => {
  await database.client.end();
});

async function violation(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return constraintName(error);
  }
  throw new Error("Expected a constraint violation");
}

let counter = 0;
/** A Better Auth user, as its adapter would insert it (the id comes from PostgreSQL). */
async function seedUser(): Promise<string> {
  counter += 1;
  const [row] = await database.db
    .insert(authUsers)
    .values({ name: `User ${counter}`, email: `user-${counter}@example.com` })
    .returning({ id: authUsers.id });
  if (!row) throw new Error("No user inserted");
  return row.id;
}

describe("organizations migration", () => {
  test("inserts the default organization with the fixed id", async () => {
    const rows = await database.db.select().from(organizations);
    expect(rows.map(row => [row.id, row.slug, row.name])).toEqual([[DEFAULT_ORGANIZATION_ID, "default", "Default"]]);
    expect((await repositories.organizations.getDefault()).id).toBe(DEFAULT_ORGANIZATION_ID);
  });

  test("projects land in the default organization and keep it from being deleted", async () => {
    const { projectId } = await seedResource(database.db);
    const [row] = await database.db.select().from(projects).where(eq(projects.id, projectId));
    expect(row?.orgId).toBe(DEFAULT_ORGANIZATION_ID);
    expect((await repositories.projects.findById(projectId))?.orgId).toBe(DEFAULT_ORGANIZATION_ID);
    expect(
      await violation(database.db.delete(organizations).where(eq(organizations.id, DEFAULT_ORGANIZATION_ID)))
    ).toBe("projects_org_id_organizations_id_fkey");
  });

  test("a project created before the migration is attached to the default organization", async () => {
    // Replays the migrations one by one in a scratch schema, with a project written before this one.
    const folder = fileURLToPath(new URL("../../migrations", import.meta.url));
    const migrations = (await readdir(folder)).toSorted();
    const index = migrations.findIndex(name => name.endsWith("_auth_and_organizations"));
    expect(index).toBeGreaterThan(0);
    const schema = `s6_migration_${crypto.randomUUID().replaceAll("-", "")}`;
    const client = postgres(process.env.TEST_DATABASE_URL ?? "", { max: 1, onnotice: () => undefined });
    const apply = async (name: string) => {
      const text = await Bun.file(`${folder}/${name}/migration.sql`).text();
      for (const statement of text.split("--> statement-breakpoint"))
        if (statement.trim()) await client.unsafe(statement);
    };
    try {
      await client.unsafe(`create schema "${schema}"`);
      await client.unsafe(`set search_path to "${schema}"`);
      for (const name of migrations.slice(0, index)) await apply(name);
      await client`insert into projects (id, slug, name) values (${Bun.randomUUIDv7()}, 'shop', 'Shop')`;
      await client`insert into projects (id, slug, name) values (${Bun.randomUUIDv7()}, 'blog', 'Blog')`;
      for (const name of migrations.slice(index)) await apply(name);
      const rows = await client<{ slug: string; org_id: string }[]>`select slug, org_id from projects order by slug`;
      expect(rows.map(row => [row.slug, row.org_id])).toEqual([
        ["blog", DEFAULT_ORGANIZATION_ID],
        ["shop", DEFAULT_ORGANIZATION_ID],
      ]);
      const columns = await client<{ is_nullable: string }[]>`select is_nullable from information_schema.columns
        where table_schema = ${schema} and table_name = 'projects' and column_name = 'org_id'`;
      expect(columns.map(column => column.is_nullable)).toEqual(["NO"]);
    } finally {
      await client.unsafe(`drop schema if exists "${schema}" cascade`);
      await client.end({ timeout: 5 });
    }
  });
});

describe("Better Auth tables", () => {
  test("a user gets a UUID from PostgreSQL and a unique email", async () => {
    const userId = await seedUser();
    expect(userId).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      await violation(database.db.insert(authUsers).values({ name: "Twin", email: `user-${counter}@example.com` }))
    ).toBe("auth_user_email_key");
  });

  test("deleting a user removes its memberships and tokens", async () => {
    const userId = await seedUser();
    await database.db.insert(memberships).values({ orgId: DEFAULT_ORGANIZATION_ID, userId, role: "owner" });
    await repositories.apiTokens.create({ userId, name: "laptop", scopes: ["*"] });
    await database.db.delete(authUsers).where(eq(authUsers.id, userId));
    expect(await database.db.select().from(memberships)).toEqual([]);
    expect(await database.db.select().from(apiTokens)).toEqual([]);
  });

  test("roles are checked", async () => {
    const userId = await seedUser();
    expect(
      await violation(database.db.insert(memberships).values({ orgId: DEFAULT_ORGANIZATION_ID, userId, role: "root" }))
    ).toBe("memberships_role_valid");
  });
});

describe("API tokens (M4-C)", () => {
  test("a generated secret is acorn_pat_ and 43 base64url characters, stored as its SHA-256", () => {
    const { secret, prefix, tokenHash } = generateApiToken();
    expect(isApiTokenSecret(secret)).toBe(true);
    expect(prefix).toBe(secret.slice(0, 18));
    expect(tokenHash).toBe(new Bun.CryptoHasher("sha256").update(secret).digest("hex"));
    expect(generateApiToken().secret).not.toBe(secret);
  });

  test("create returns the secret once and stores only its hash", async () => {
    const userId = await seedUser();
    const { secret, token } = await repositories.apiTokens.create({
      userId,
      name: "laptop",
      scopes: ["read", "deploy"],
    });
    expect(token).toMatchObject({ userId, name: "laptop", prefix: secret.slice(0, 18), scopes: ["read", "deploy"] });
    expect(token).not.toHaveProperty("tokenHash");
    const [row] = await database.db.select().from(apiTokens).where(eq(apiTokens.id, token.id));
    expect(row?.tokenHash).toBe(hashToken(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(await repositories.apiTokens.listByUser(userId)).toEqual([token]);
  });

  test("verify finds the token by its secret only", async () => {
    const userId = await seedUser();
    const { secret, token } = await repositories.apiTokens.create({ userId, name: "ci", scopes: ["deploy"] });
    const check = await repositories.apiTokens.verify(secret);
    expect(check?.status).toBe("valid");
    expect(check?.token).toMatchObject({ id: token.id, userId, scopes: ["deploy"], tokenHash: hashToken(secret) });
    // Same prefix, another secret.
    expect(await repositories.apiTokens.verify(`${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`)).toBeNull();
    expect(await repositories.apiTokens.verify("acorn_pat_short")).toBeNull();
    expect(await repositories.apiTokens.verify("t".repeat(64))).toBeNull();
  });

  test("an expired token is reported expired, on the database clock", async () => {
    const userId = await seedUser();
    const { secret } = await repositories.apiTokens.create({
      userId,
      name: "old",
      scopes: ["*"],
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect((await repositories.apiTokens.verify(secret))?.status).toBe("expired");
    const { secret: fresh } = await repositories.apiTokens.create({
      userId,
      name: "fresh",
      scopes: ["*"],
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    expect((await repositories.apiTokens.verify(fresh))?.status).toBe("valid");
  });

  test("a revoked token no longer verifies, and only its owner revokes it", async () => {
    const owner = await seedUser();
    const other = await seedUser();
    const { secret, token } = await repositories.apiTokens.create({ userId: owner, name: "laptop", scopes: ["*"] });
    expect(await repositories.apiTokens.revoke(other, token.id)).toBe(false);
    expect(await repositories.apiTokens.revoke(owner, token.id)).toBe(true);
    expect(await repositories.apiTokens.verify(secret)).toBeNull();
  });

  test("touch records the last use at most once a minute", async () => {
    const userId = await seedUser();
    const { token } = await repositories.apiTokens.create({ userId, name: "laptop", scopes: ["*"] });
    await repositories.apiTokens.touch(token.id);
    const [first] = await repositories.apiTokens.listByUser(userId);
    expect(first?.lastUsedAt).toBeInstanceOf(Date);
    await repositories.apiTokens.touch(token.id);
    const [second] = await repositories.apiTokens.listByUser(userId);
    expect(second?.lastUsedAt).toEqual(first?.lastUsedAt);
  });

  test("the hash, prefix and scopes are checked", async () => {
    const userId = await seedUser();
    const row = {
      id: Bun.randomUUIDv7(),
      userId,
      name: "x",
      prefix: "acorn_pat_abcd1234",
      tokenHash: "ab".repeat(32),
      scopes: ["*"],
    };
    expect(await violation(database.db.insert(apiTokens).values({ ...row, scopes: ["sudo"] }))).toBe(
      "api_tokens_scopes_valid"
    );
    expect(await violation(database.db.insert(apiTokens).values({ ...row, scopes: [] }))).toBe(
      "api_tokens_scopes_valid"
    );
    expect(await violation(database.db.insert(apiTokens).values({ ...row, prefix: "ghp_abcd" }))).toBe(
      "api_tokens_prefix_format"
    );
    expect(await violation(database.db.insert(apiTokens).values({ ...row, tokenHash: "secret" }))).toBe(
      "api_tokens_token_hash_format"
    );
  });
});

describe("audit events", () => {
  const event = () => ({
    id: Bun.randomUUIDv7(),
    actorSubject: "admin",
    actorKind: "admin",
    action: "deployment.created",
    targetType: "Resource",
    targetId: Bun.randomUUIDv7(),
    outcome: "success",
  });

  test("are append-only: an update is refused, a retention delete is not", async () => {
    const row = event();
    await database.db.insert(auditEvents).values(row);
    expect(
      await violation(database.db.update(auditEvents).set({ outcome: "denied" }).where(eq(auditEvents.id, row.id)))
    ).toBe("audit_events_immutable");
    await database.db.delete(auditEvents).where(eq(auditEvents.id, row.id));
    expect(await database.db.select().from(auditEvents)).toEqual([]);
  });

  test("actions, outcomes and actors are checked", async () => {
    expect(await violation(database.db.insert(auditEvents).values({ ...event(), action: "deployment" }))).toBe(
      "audit_events_action_format"
    );
    expect(await violation(database.db.insert(auditEvents).values({ ...event(), action: "deployment-created" }))).toBe(
      "audit_events_action_format"
    );
    expect(await violation(database.db.insert(auditEvents).values({ ...event(), outcome: "ok" }))).toBe(
      "audit_events_outcome_valid"
    );
    expect(await violation(database.db.insert(auditEvents).values({ ...event(), actorKind: "robot" }))).toBe(
      "audit_events_actor_kind_valid"
    );
  });
});

describe("instance auth settings (M4-B)", () => {
  test("sign-up is closed by default and the rules are patched field by field", async () => {
    const created = await repositories.instance.ensure({ baseDomain: "ntacorn.localhost" });
    expect(created.auth).toEqual({ registrationEnabled: false, requireTwoFactorForAdmins: false });
    await repositories.instance.update({ auth: { requireTwoFactorForAdmins: true } });
    const updated = await repositories.instance.update({ auth: { registrationEnabled: true } });
    expect(updated.auth).toEqual({ registrationEnabled: true, requireTwoFactorForAdmins: true });
    const [row] = await database.db.execute<{ auth: unknown }>(sql`select auth from instance_settings`);
    expect(row?.auth).toEqual({ registrationEnabled: true, requireTwoFactorForAdmins: true });
  });
});

describe("memberships (lot U)", () => {
  test("upsert creates or changes the role; the last owner can be neither demoted nor removed", async () => {
    const owner = await seedUser();
    const other = await seedUser();
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: owner, role: "owner" });
    await expect(
      repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: owner, role: "admin" })
    ).rejects.toMatchObject({ code: "CONFIG_CONFLICT" });
    await expect(repositories.memberships.remove(DEFAULT_ORGANIZATION_ID, owner)).rejects.toMatchObject({
      code: "CONFIG_CONFLICT",
    });
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: other, role: "owner" });
    expect(
      (await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: owner, role: "admin" })).role
    ).toBe("admin");
    expect(
      (await repositories.memberships.listByOrg(DEFAULT_ORGANIZATION_ID)).map(member => member.role).toSorted()
    ).toEqual(["admin", "owner"]);
    expect(await repositories.users.hasOwner()).toBe(true);
  });

  test("removing a member drops its project roles in the organization", async () => {
    const owner = await seedUser();
    const member = await seedUser();
    const { projectId } = await seedResource(database.db);
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: owner, role: "owner" });
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId: member, role: "member" });
    await repositories.projectRoles.replaceForUser(member, [{ projectId, role: "deployer" }]);
    expect(await repositories.memberships.remove(DEFAULT_ORGANIZATION_ID, member)).toBe(true);
    expect(await repositories.projectRoles.listByUser(member)).toEqual([]);
    expect(await repositories.memberships.remove(DEFAULT_ORGANIZATION_ID, member)).toBe(false);
  });
});

describe("project roles and users (lot U)", () => {
  test("replaceForUser keeps ABAC conditions and refuses unknown projects or duplicates", async () => {
    const userId = await seedUser();
    const { projectId } = await seedResource(database.db);
    const roles = await repositories.projectRoles.replaceForUser(userId, [
      { projectId, role: "deployer", conditions: { environmentKinds: ["preview"] } },
    ]);
    expect(roles).toMatchObject([
      { userId, projectId, role: "deployer", conditions: { environmentKinds: ["preview"] } },
    ]);
    await expect(
      repositories.projectRoles.replaceForUser(userId, [{ projectId: Bun.randomUUIDv7(), role: "viewer" }])
    ).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
    await expect(
      repositories.projectRoles.replaceForUser(userId, [
        { projectId, role: "viewer" },
        { projectId, role: "deployer" },
      ])
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await repositories.projectRoles.replaceForUser(userId, [])).toEqual([]);
  });

  test("users list members with their roles; grants and identity follow the auth tables", async () => {
    const userId = await seedUser();
    const outsider = await seedUser();
    const { projectId } = await seedResource(database.db);
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId, role: "member" });
    await repositories.projectRoles.replaceForUser(userId, [{ projectId, role: "viewer" }]);
    const [user] = await repositories.users.list(DEFAULT_ORGANIZATION_ID);
    expect(user).toMatchObject({
      id: userId,
      role: "member",
      twoFactorEnabled: false,
      projectRoles: [{ projectId, role: "viewer" }],
    });
    expect(await repositories.users.get(DEFAULT_ORGANIZATION_ID, outsider)).toBeNull();
    expect(await repositories.users.grantsOf(userId, DEFAULT_ORGANIZATION_ID)).toEqual({
      roles: ["member"],
      projectRoles: [{ projectId, role: "viewer" }],
    });
    expect(await repositories.users.grantsOf(outsider, DEFAULT_ORGANIZATION_ID)).toBeNull();
    expect(await repositories.users.identity(outsider)).toMatchObject({
      id: outsider,
      hasPasskey: false,
      twoFactorEnabled: false,
    });
    expect(await repositories.users.hasOwner()).toBe(false);
  });
});

describe("invitations (lot U)", () => {
  const invite = (email: string, ttlMs = 60_000) =>
    repositories.invitations.create({
      orgId: DEFAULT_ORGANIZATION_ID,
      email,
      role: "admin",
      projectRoles: [],
      ttlMs,
    });

  test("the token is returned once, stored as its hash, and lowercased addresses are one invitation", async () => {
    const { token, invitation } = await invite("Ada@Example.com");
    expect(invitation.email).toBe("ada@example.com");
    const [row] = await database.db.execute<{ token_hash: string }>(sql`select token_hash from invitations`);
    expect(row?.token_hash).toBe(hashToken(token));
    const again = await invite("ada@example.com");
    expect(await repositories.invitations.findByToken(token)).toBeNull();
    expect((await repositories.invitations.listPending(DEFAULT_ORGANIZATION_ID)).map(item => item.id)).toEqual([
      again.invitation.id,
    ]);
    expect(await repositories.invitations.pendingFor("ADA@example.com")).toBe(true);
  });

  test("accept is single-use, creates the membership and the project roles", async () => {
    const { projectId } = await seedResource(database.db);
    const userId = await seedUser();
    const { token } = await repositories.invitations.create({
      orgId: DEFAULT_ORGANIZATION_ID,
      email: "grace@example.com",
      role: "member",
      projectRoles: [{ projectId, role: "deployer" }],
      ttlMs: 60_000,
    });
    const accepted = await repositories.invitations.accept(token, userId);
    expect(accepted?.acceptedAt).toBeInstanceOf(Date);
    expect(await repositories.users.grantsOf(userId, DEFAULT_ORGANIZATION_ID)).toEqual({
      roles: ["member"],
      projectRoles: [{ projectId, role: "deployer" }],
    });
    expect(await repositories.invitations.accept(token, userId)).toBeNull();
    expect(await repositories.invitations.pendingFor("grace@example.com")).toBe(false);
  });

  test("an expired invitation can be neither found nor accepted", async () => {
    const userId = await seedUser();
    const { token } = await invite("late@example.com", 1);
    await Bun.sleep(20);
    expect(await repositories.invitations.findByToken(token)).toBeNull();
    expect(await repositories.invitations.accept(token, userId)).toBeNull();
    expect(await repositories.invitations.pendingFor("late@example.com")).toBe(false);
    // Listed until replaced or revoked, so that the UI can show it as expired.
    expect(await repositories.invitations.listPending(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
  });

  test("an accepted invitation upgrades a self-registered member", async () => {
    const userId = await seedUser();
    await repositories.memberships.upsert({ orgId: DEFAULT_ORGANIZATION_ID, userId, role: "member" });
    const { token } = await invite("member@example.com");
    await repositories.invitations.accept(token, userId);
    expect((await repositories.memberships.get(DEFAULT_ORGANIZATION_ID, userId))?.role).toBe("admin");
  });

  test("revoke removes a pending invitation of the organization only", async () => {
    const { invitation, token } = await invite("gone@example.com");
    expect(await repositories.invitations.revoke(Bun.randomUUIDv7(), invitation.id)).toBe(false);
    expect(await repositories.invitations.revoke(DEFAULT_ORGANIZATION_ID, invitation.id)).toBe(true);
    expect(await repositories.invitations.findByToken(token)).toBeNull();
  });
});

describe("device logins (lot U)", () => {
  const hashes = () => ({
    deviceCodeHash: hashToken(crypto.randomUUID()),
    userCodeHash: hashToken(crypto.randomUUID()),
  });

  test("pending, then the decision once, then unknown", async () => {
    const userId = await seedUser();
    const codes = hashes();
    await repositories.deviceLogins.start({ ...codes, clientName: "laptop", ttlMs: 60_000 });
    expect(await repositories.deviceLogins.poll(codes.deviceCodeHash)).toEqual({ status: "pending" });
    expect(
      await repositories.deviceLogins.decide(codes.userCodeHash, { status: "approved", userId, scopes: ["read"] })
    ).toBe(true);
    // Decided once.
    expect(await repositories.deviceLogins.decide(codes.userCodeHash, { status: "denied" })).toBe(false);
    expect(await repositories.deviceLogins.poll(codes.deviceCodeHash)).toEqual({
      status: "approved",
      userId,
      name: "laptop",
      scopes: ["read"],
    });
    expect(await repositories.deviceLogins.poll(codes.deviceCodeHash)).toEqual({ status: "unknown" });
  });

  test("an expired code cannot be decided and polls as expired", async () => {
    const codes = hashes();
    await repositories.deviceLogins.start({ ...codes, ttlMs: 1 });
    await Bun.sleep(20);
    expect(await repositories.deviceLogins.decide(codes.userCodeHash, { status: "denied" })).toBe(false);
    expect(await repositories.deviceLogins.poll(codes.deviceCodeHash)).toEqual({ status: "expired" });
    expect(await repositories.deviceLogins.poll(codes.deviceCodeHash)).toEqual({ status: "unknown" });
  });
});

describe("project tags (lot V's ABAC condition)", () => {
  test("projects have no tags by default and keep the ones given", async () => {
    const { projectId } = await seedResource(database.db);
    expect((await repositories.projects.findById(projectId))?.tags).toBeUndefined();
    const updated = await repositories.projects.update(projectId, { tags: ["pci", "team-a"] });
    expect(updated?.tags).toEqual(["pci", "team-a"]);
    expect((await repositories.projects.update(projectId, { tags: [] }))?.tags).toBeUndefined();
    await expect(repositories.projects.update(projectId, { tags: ["has space"] })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});

describe("API tokens by id (lot V)", () => {
  test("get and revokeById work whoever owns the token", async () => {
    const userId = await seedUser();
    const { token, secret } = await repositories.apiTokens.create({ userId, name: "laptop", scopes: ["*"] });
    expect(await repositories.apiTokens.get(token.id)).toEqual(token);
    expect(await repositories.apiTokens.revokeById(token.id)).toBe(true);
    expect(await repositories.apiTokens.verify(secret)).toBeNull();
    expect(await repositories.apiTokens.get(token.id)).toBeNull();
    expect(await repositories.apiTokens.revokeById(token.id)).toBe(false);
  });
});
