import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { LOCAL_SERVER_ID } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { constraintName } from "@/errors";
import { createRepositories, type Repositories } from "@/repositories";
import { hashJoinToken } from "@/repositories/servers";
import { environments, serverJoinTokens, servers } from "@/schema";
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
async function remoteServer() {
  counter += 1;
  const id = Bun.randomUUIDv7();
  await database.db.insert(servers).values({ id, slug: `node-${counter}`, name: `Node ${counter}`, kind: "remote" });
  return id;
}

describe("servers migration", () => {
  test("inserts the single local server with the fixed id", async () => {
    const rows = await database.db.select().from(servers);
    expect(rows.map(row => [row.id, row.slug, row.kind, row.status])).toEqual([
      [LOCAL_SERVER_ID, "local", "local", "online"],
    ]);
    expect(
      await violation(
        database.db.insert(servers).values({ id: Bun.randomUUIDv7(), slug: "other", name: "x", kind: "local" })
      )
    ).toBe("servers_one_local");
  });

  test("environments land on the local server by default and keep it from being deleted", async () => {
    const { environmentId } = await seedResource(database.db);
    const [row] = await database.db.select().from(environments).where(eq(environments.id, environmentId));
    expect(row?.serverId).toBe(LOCAL_SERVER_ID);
    expect(await violation(database.db.delete(servers).where(eq(servers.id, LOCAL_SERVER_ID)))).toBe(
      "environments_server_id_servers_id_fkey"
    );
    expect((await repositories.environments.findById(environmentId))?.serverId).toBe(LOCAL_SERVER_ID);
  });

  test.each([
    ["an unknown kind", { kind: "ssh" }, "servers_kind_valid"],
    ["an unknown status", { status: "joining" }, "servers_status_valid"],
    ["an invalid slug", { slug: "Node 2" }, "servers_slug_format"],
    ["an http endpoint", { endpoint: "http://10.0.0.2:7443" }, "servers_endpoint_valid"],
    ["an uppercase fingerprint", { certificateFingerprint: "AB".repeat(32) }, "servers_fingerprint_format"],
  ])("refuses %s", async (_, patch, constraint) => {
    const values = { id: Bun.randomUUIDv7(), slug: "node-x", name: "Node", kind: "remote", ...patch };
    expect(await violation(database.db.insert(servers).values(values))).toBe(constraint);
  });

  test("an environment created before the migration is attached to the local server", async () => {
    // Replays the migrations one by one in a scratch schema, with a row written between them.
    const folder = fileURLToPath(new URL("../../migrations", import.meta.url));
    const migrations = (await readdir(folder)).toSorted();
    const index = migrations.findIndex(name => name.endsWith("_servers"));
    expect(index).toBeGreaterThan(0);
    const schema = `s4_migration_${crypto.randomUUID().replaceAll("-", "")}`;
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
      const projectId = Bun.randomUUIDv7();
      const environmentId = Bun.randomUUIDv7();
      await client`insert into projects (id, slug, name) values (${projectId}, 'shop', 'Shop')`;
      await client`insert into environments (id, project_id, slug, name, kind)
        values (${environmentId}, ${projectId}, 'production', 'Production', 'permanent')`;
      for (const name of migrations.slice(index)) await apply(name);
      const [environment] = await client<{ server_id: string }[]>`select server_id from environments`;
      expect(environment?.server_id).toBe(LOCAL_SERVER_ID);
      const columns = await client<{ is_nullable: string }[]>`select is_nullable from information_schema.columns
        where table_schema = ${schema} and table_name = 'environments' and column_name = 'server_id'`;
      expect(columns.map(column => column.is_nullable)).toEqual(["NO"]);
    } finally {
      await client.unsafe(`drop schema if exists "${schema}" cascade`);
      await client.end({ timeout: 5 });
    }
  });
});

describe("join tokens (I22)", () => {
  test("a token is stored as its hash and joins once", async () => {
    const serverId = await remoteServer();
    const { token, record } = await repositories.joinTokens.issue(serverId, { ttlMs: 3_600_000 });
    expect(record.tokenHash).toBe(hashJoinToken(token));
    expect(token.length).toBeGreaterThanOrEqual(43);
    const stored = await database.db.select().from(serverJoinTokens);
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(record.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3_500_000);

    const used = await repositories.joinTokens.consume(token);
    expect(used).toMatchObject({ id: record.id, serverId });
    expect(used?.usedAt).toBeInstanceOf(Date);
    expect(await repositories.joinTokens.consume(token)).toBeNull();
  });

  test("an unknown or expired token is refused", async () => {
    const serverId = await remoteServer();
    expect(await repositories.joinTokens.consume("never-issued-".padEnd(43, "x"))).toBeNull();
    const token = "expired-token-".padEnd(43, "y");
    await database.db.insert(serverJoinTokens).values({
      id: Bun.randomUUIDv7(),
      serverId,
      tokenHash: hashJoinToken(token),
      expiresAt: sql`now() - interval '1 second'`,
    });
    expect(await repositories.joinTokens.consume(token)).toBeNull();
  });

  test("of concurrent joins with the same token, exactly one succeeds", async () => {
    const serverId = await remoteServer();
    const { token } = await repositories.joinTokens.issue(serverId, { ttlMs: 60_000 });
    const results = await Promise.all(Array.from({ length: 20 }, () => repositories.joinTokens.consume(token)));
    expect(results.filter(result => result !== null)).toHaveLength(1);
  });

  test("a rotation revokes the unused tokens of the server, not those of others", async () => {
    const serverId = await remoteServer();
    const otherId = await remoteServer();
    const first = await repositories.joinTokens.issue(serverId, { ttlMs: 60_000 });
    const other = await repositories.joinTokens.issue(otherId, { ttlMs: 60_000 });
    const second = await repositories.joinTokens.issue(serverId, { ttlMs: 60_000 });
    expect(await repositories.joinTokens.consume(first.token)).toBeNull();
    expect(await repositories.joinTokens.consume(second.token)).not.toBeNull();
    expect(await repositories.joinTokens.consume(other.token)).not.toBeNull();
  });

  test("tokens go with their server", async () => {
    const serverId = await remoteServer();
    await repositories.joinTokens.issue(serverId, { ttlMs: 60_000 });
    await database.db.delete(servers).where(eq(servers.id, serverId));
    expect(await database.db.select().from(serverJoinTokens)).toEqual([]);
  });
});
