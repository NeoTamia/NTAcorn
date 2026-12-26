import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { AuditEventInput } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { sql } from "drizzle-orm";
import { createRepositories, type Repositories } from "@/repositories";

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

const USER_ID = "01a2b215-0000-7000-8000-00000000b001";
const TOKEN_ID = "01a2b215-0000-7000-8000-00000000d001";

const event = (overrides: Partial<AuditEventInput> = {}): AuditEventInput => ({
  actor: { subject: USER_ID, kind: "user", userId: USER_ID, orgId: "default-org", tokenId: TOKEN_ID },
  action: "deployment.created",
  target: { type: "Resource", id: "01a2b215-0000-7000-8000-00000000e001" },
  outcome: "success",
  ip: "127.0.0.1",
  userAgent: "acorn-cli/0.1",
  data: { status: 202, route: "POST /api/v1/resources/:resourceId/deployments" },
  ...overrides,
});

describe("audit event repository", () => {
  test("records an event and reads it back, most recent first", async () => {
    await repositories.auditEvents.record(event());
    await repositories.auditEvents.record(event({ action: "authz.denied", outcome: "denied", data: {} }));
    const { items, nextCursor } = await repositories.auditEvents.list({});
    expect(nextCursor).toBeUndefined();
    expect(items.map(item => item.action)).toEqual(["authz.denied", "deployment.created"]);
    const [denied, created] = items;
    expect(created).toMatchObject({ ...event(), id: expect.any(String) });
    expect(created?.at).toBeInstanceOf(Date);
    // Empty data is not stored.
    expect(denied?.data).toBeUndefined();
  });

  test("an anonymous actor without a target keeps only what it has", async () => {
    await repositories.auditEvents.record({
      actor: { subject: "anonymous", kind: "anonymous" },
      action: "auth.login_failed",
      outcome: "failure",
    });
    const [item] = (await repositories.auditEvents.list({})).items;
    expect(item).toEqual({
      id: expect.any(String),
      at: expect.any(Date),
      actor: { subject: "anonymous", kind: "anonymous" },
      action: "auth.login_failed",
      outcome: "failure",
    });
  });

  test("pages by id with before and nextCursor", async () => {
    for (let index = 0; index < 5; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- in order: ids follow the insertion time
      await repositories.auditEvents.record(event({ data: { index } }));
    const first = await repositories.auditEvents.list({ limit: 2 });
    expect(first.items.map(item => item.data?.index)).toEqual([4, 3]);
    expect(first.nextCursor).toBe(first.items[1]?.id);
    const second = await repositories.auditEvents.list({ limit: 2, before: first.nextCursor });
    expect(second.items.map(item => item.data?.index)).toEqual([2, 1]);
    const third = await repositories.auditEvents.list({ limit: 2, before: second.nextCursor });
    expect(third.items.map(item => item.data?.index)).toEqual([0]);
    expect(third.nextCursor).toBeUndefined();
  });

  test("filters by actor, action, target, outcome and time", async () => {
    await repositories.auditEvents.record(event());
    await repositories.auditEvents.record(
      event({ actor: { subject: "admin", kind: "admin" }, action: "server.created", target: { type: "Server" } })
    );
    await repositories.auditEvents.record(event({ action: "authz.denied", outcome: "denied" }));
    const actions = async (query: Parameters<Repositories["auditEvents"]["list"]>[0]) =>
      (await repositories.auditEvents.list(query)).items.map(item => item.action);

    expect(await actions({ actor: "admin" })).toEqual(["server.created"]);
    expect(await actions({ action: "deployment.created" })).toEqual(["deployment.created"]);
    expect(await actions({ targetType: "Resource" })).toEqual(["authz.denied", "deployment.created"]);
    expect(await actions({ targetType: "Resource", targetId: "nope" })).toEqual([]);
    expect(await actions({ outcome: "denied" })).toEqual(["authz.denied"]);

    // Back-date one event: `from` is inclusive, `to` exclusive.
    await database.db.execute(sql`alter table audit_events disable trigger audit_events_append_only`);
    await database.db.execute(sql`update audit_events set at = '2026-01-01T00:00:00Z' where action = 'server.created'`);
    await database.db.execute(sql`alter table audit_events enable trigger audit_events_append_only`);
    expect(await actions({ to: "2026-01-01T00:00:00.001Z" })).toEqual(["server.created"]);
    expect(await actions({ from: "2026-01-01T00:00:00.001Z", action: "server.created" })).toEqual([]);
    expect(await actions({ from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" })).toEqual(["server.created"]);
  });

  test("purges the events older than the retention only", async () => {
    await repositories.auditEvents.record(event({ action: "project.created" }));
    await repositories.auditEvents.record(event({ action: "project.deleted" }));
    await database.db.execute(sql`alter table audit_events disable trigger audit_events_append_only`);
    await database.db.execute(
      sql`update audit_events set at = now() - interval '40 days' where action = 'project.created'`
    );
    await database.db.execute(sql`alter table audit_events enable trigger audit_events_append_only`);
    expect(await repositories.auditEvents.purge({ olderThanMs: 30 * 86_400_000 })).toBe(1);
    expect((await repositories.auditEvents.list({})).items.map(item => item.action)).toEqual(["project.deleted"]);
  });

  test("cuts a client header longer than the schema allows", async () => {
    await repositories.auditEvents.record(event({ userAgent: "x".repeat(2000) }));
    const [item] = (await repositories.auditEvents.list({})).items;
    expect(item?.userAgent).toHaveLength(512);
  });
});
