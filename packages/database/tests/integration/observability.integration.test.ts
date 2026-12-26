import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { LOCAL_SERVER_ID, type EdgeStatsHourly } from "@neotamia/ntacorn-contracts";
import { createTestDatabase, resetTestDatabase } from "@neotamia/ntacorn-database/test-support";
import { createRepositories, type Repositories } from "@/repositories";

// Hourly edge statistics (lot AB, M5-G) on PostgreSQL.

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

const hour = (at: string, host: string, requests: number, p95Ms?: number): EdgeStatsHourly => ({
  serverId: LOCAL_SERVER_ID,
  host,
  hour: new Date(at),
  requests,
  status2xx: requests - 1,
  status3xx: 0,
  status4xx: 1,
  status5xx: 0,
  bytesOut: requests * 100,
  ...(p95Ms === undefined ? {} : { p95Ms }),
});

describe("edge statistics repository", () => {
  test("record replaces an hour already stored, so a poll that runs twice counts once", async () => {
    await repositories.edgeStats.record([hour("2026-12-26T10:00:00Z", "shop.example.com", 10, 12.5)]);
    await repositories.edgeStats.record([
      hour("2026-12-26T10:00:00Z", "shop.example.com", 25, 30),
      hour("2026-12-26T11:00:00Z", "shop.example.com", 4),
      hour("2026-12-26T10:00:00Z", "api.example.com", 7),
    ]);
    const items = await repositories.edgeStats.list({
      since: new Date("2026-12-26T00:00:00Z"),
      until: new Date("2026-12-27T00:00:00Z"),
    });
    expect(items.map(item => [item.host, item.hour.toISOString(), item.requests])).toEqual([
      ["api.example.com", "2026-12-26T10:00:00.000Z", 7],
      ["shop.example.com", "2026-12-26T10:00:00.000Z", 25],
      ["shop.example.com", "2026-12-26T11:00:00.000Z", 4],
    ]);
    expect(items[1]).toEqual(hour("2026-12-26T10:00:00Z", "shop.example.com", 25, 30));
    expect(items[2]?.p95Ms).toBeUndefined();
  });

  test("list filters by host and window, purge drops the old hours", async () => {
    await repositories.edgeStats.record([
      hour("2026-12-20T10:00:00Z", "shop.example.com", 1),
      hour("2026-12-26T10:00:00Z", "shop.example.com", 2),
      hour("2026-12-26T10:00:00Z", "api.example.com", 3),
    ]);
    const window = { since: new Date("2026-12-26T10:00:00Z"), until: new Date("2026-12-26T11:00:00Z") };
    expect(
      (await repositories.edgeStats.list({ ...window, host: "shop.example.com" })).map(item => item.requests)
    ).toEqual([2]);
    expect(await repositories.edgeStats.purge(new Date("2026-12-25T00:00:00Z"))).toBe(1);
    expect(
      await repositories.edgeStats.list({
        since: new Date("2026-12-01T00:00:00Z"),
        until: new Date("2027-01-01T00:00:00Z"),
      })
    ).toHaveLength(2);
  });
});
