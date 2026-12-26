import { describe, expect, test } from "bun:test";
import { run } from "@/cli";
import { formatSize } from "@/commands/backups";
import { writeConfig } from "@/config";
import { TOKEN, makeIo, withHome } from "./support/fake-api";

// `acorn backup run|list|restore` (lot AD) against a small stand-in of the backup routes.

const URL = "http://acorn.test";
const RESOURCE = "0194f5a0-0000-7000-8000-00000000a001";
const POLICY = "0194f5a0-0000-7000-8000-00000000b001";
const RUN = "0194f5a0-0000-7000-8000-00000000c001";
const NOW = "2026-12-26T10:00:00.000Z";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function backupApi() {
  const requests: { method: string; path: string; body?: unknown }[] = [];
  let polls = 0;
  const policy = {
    id: POLICY,
    resourceId: RESOURCE,
    source: { kind: "postgres" },
    destinationId: "0194f5a0-0000-7000-8000-00000000d001",
    schedule: "0 3 * * *",
    retention: { count: 7, maxAge: "720h" },
    encrypt: true,
    preDeploy: false,
    enabled: true,
    nextRunAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const runOf = (status: string) => ({
    id: RUN,
    policyId: POLICY,
    resourceId: RESOURCE,
    status,
    trigger: "manual",
    encrypted: true,
    createdAt: NOW,
    ...(status === "succeeded"
      ? { key: `${RESOURCE}/${POLICY}/${RUN}.dump.enc`, sizeBytes: 12_345_678, durationMs: 4200 }
      : {}),
  });
  const fetcher = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new globalThis.URL(request.url).pathname;
    const body =
      request.method === "GET" ? undefined : await request.text().then(text => (text ? JSON.parse(text) : undefined));
    requests.push({ method: request.method, path, body });
    if (path === `/api/v1/resources/${RESOURCE}`)
      return json(200, {
        id: RESOURCE,
        slug: "db",
        environmentId: "e",
        name: "db",
        type: "database",
        status: "running",
      });
    if (path === `/api/v1/resources/${RESOURCE}/backup-policies`) return json(200, { items: [policy] });
    if (path === `/api/v1/backup-policies/${POLICY}/run`) return json(202, runOf("queued"));
    if (path === `/api/v1/backup-policies/${POLICY}/runs`) return json(200, { items: [runOf("succeeded")] });
    if (path === `/api/v1/backup-runs/${RUN}`) return json(200, runOf((polls += 1) < 2 ? "running" : "succeeded"));
    if (path === `/api/v1/backup-runs/${RUN}/restore`) return json(202, { status: "accepted" });
    return json(404, { code: "NOT_FOUND", title: "Not found", status: 404 });
  }) as typeof fetch;
  return { fetcher, requests };
}

async function acorn(api: ReturnType<typeof backupApi>, ...argv: string[]) {
  return withHome(async home => {
    await writeConfig(home, { url: URL, token: TOKEN });
    const io = makeIo({ home, fetcher: api.fetcher });
    const code = await run(argv, io);
    return { code, out: io.output(), err: io.errors() };
  });
}

describe("acorn backup", () => {
  test("run --wait starts the resource's only policy and follows the run to its end", async () => {
    const api = backupApi();
    const result = await acorn(api, "backup", "run", RESOURCE, "--wait");
    expect(result).toMatchObject({ code: 0 });
    expect(result.out).toBe(`Backed up db (postgres postgres): 12.3 MB in 4.2s, run ${RUN}.\n`);
    expect(api.requests.filter(entry => entry.method === "POST").map(entry => entry.path)).toEqual([
      `/api/v1/backup-policies/${POLICY}/run`,
    ]);
  });

  test("list shows the policy and its runs", async () => {
    const result = await acorn(backupApi(), "backup", "list", RESOURCE);
    expect(result.code).toBe(0);
    expect(result.out).toContain("7 runs, 720h");
    expect(result.out).toContain(`${RUN}  postgres postgres  succeeded  manual   12.3 MB`);
  });

  test("restore sends the target volume and never needs the backup key", async () => {
    const api = backupApi();
    const result = await acorn(api, "backup", "restore", RUN, "--volume", "restored", "--json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ runId: RUN, volume: "restored", accepted: { status: "accepted" } });
    expect(api.requests.at(-1)).toEqual({
      method: "POST",
      path: `/api/v1/backup-runs/${RUN}/restore`,
      body: { volume: "restored" },
    });
    expect((await acorn(api, "backup", "restore", "not-a-run")).code).toBe(2);
  });

  test("sizes read like Docker's", () => {
    expect([formatSize(undefined), formatSize(999), formatSize(1500), formatSize(2_000_000_000)]).toEqual([
      "-",
      "999 B",
      "1.5 kB",
      "2.0 GB",
    ]);
  });
});
