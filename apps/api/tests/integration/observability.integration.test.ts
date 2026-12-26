import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AcornError,
  LOCAL_SERVER_ID,
  type DeploymentLogPage,
  type EdgeStatsMinute,
  type LogLine,
  type LogStream,
} from "@neotamia/ntacorn-contracts";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { buildLogPath } from "@/control-plane/logs";
import { createEdgeStatsCollector } from "@/observability/collector";
import { createBuildLogRetention } from "@/worker/build-logs";
import { TOKEN, createHarness, seed, until, type Harness } from "./harness";

// Lot AB through the API on PostgreSQL and Redis: the file logs of a past revision read from the
// agent of its server (M5-E), and the hourly statistics of a domain collected from the agent's
// minutes (M5-G). The agent is the harness's fake; the real node logs are tested in apps/agent.

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await h.worker.start();
});
afterAll(async () => {
  await h.close();
});

const quiet = () => undefined;

async function deployed(resourceId: string): Promise<string> {
  const queued = await h.api("POST", `/resources/${resourceId}/deployments`, { trigger: "cli" });
  await until(async () => (await h.api("GET", `/deployments/${queued.body.id}`)).body.status === "active");
  return queued.body.id;
}

/** The LogLines of an SSE answer. */
async function events(path: string): Promise<{ status: number; lines: string[]; body: string }> {
  const response = await h.app.handle(
    new Request(`http://localhost/api/v1${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })
  );
  const body = await response.text();
  const lines = body
    .split("\n\n")
    .filter(chunk => chunk.startsWith("data: "))
    .map(chunk => (JSON.parse(chunk.slice(6)) as LogLine).line);
  return { status: response.status, lines, body };
}

describe("file logs of a past revision", () => {
  test("GET /deployments/:id/logs reads the revision's file logs from its agent", async () => {
    const { resource } = await seed(h);
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1)
      // oxlint-disable-next-line no-await-in-loop -- revisions one after the other
      ids.push(await deployed(resource.id));
    const files = new Map<string, Partial<Record<LogStream, LogLine[]>>>();
    const third = ids[1] as string;
    files.set(third, {
      stdout: [
        { at: "2026-12-26T10:00:00.000Z", stream: "stdout", line: "rev-2 started" },
        { at: "2026-12-26T10:00:02.000Z", stream: "stdout", line: "rev-2 ready" },
      ],
      stderr: [{ at: "2026-12-26T10:00:01.000Z", stream: "stderr", line: "rev-2 warning" }],
    });
    const asked: string[] = [];
    h.agent.readDeploymentLogs = async (ref, stream, range): Promise<DeploymentLogPage> => {
      asked.push(`${ref.deploymentId}:${stream}:${JSON.stringify(range)}`);
      const file = files.get(ref.deploymentId);
      if (!file) throw new AcornError("NOT_FOUND", "No logs are kept for this deployment");
      const lines = file[stream] ?? [];
      return { items: range.tail === undefined ? lines : lines.slice(-range.tail) };
    };
    try {
      // N-3: stdout and stderr together, by time.
      const runtime = await events(`/deployments/${third}/logs?stream=runtime`);
      expect(runtime.status).toBe(200);
      expect(runtime.lines).toEqual(["rev-2 started", "rev-2 warning", "rev-2 ready"]);
      expect(asked).toContain(`${third}:stdout:{"tail":1000}`);
      expect((await events(`/deployments/${third}/logs?stream=runtime&tail=1`)).lines).toEqual(["rev-2 ready"]);
      // A purged revision answers a problem, not an empty stream.
      const purged = await events(`/deployments/${ids[0]}/logs?stream=runtime`);
      expect(purged.status).toBe(404);
      expect(JSON.parse(purged.body)).toMatchObject({ code: "NOT_FOUND" });
    } finally {
      delete h.agent.readDeploymentLogs;
    }
  });
});

describe("build logs and frozen secrets", () => {
  test("a build log is served with the deployment's frozen secrets masked", async () => {
    const { resource } = await seed(h);
    const deploymentId = await deployed(resource.id);
    const value = "frozen-build-secret-42";
    await h.repositories.deploymentSecrets.write(deploymentId, [
      { key: "TOKEN", ref: { provider: "acorn", key: "TOKEN" }, value },
    ]);
    const path = buildLogPath(h.stateDir, deploymentId);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `token=${value}\nencoded=${encodeURIComponent(value)}\n`);
    const build = await events(`/deployments/${deploymentId}/logs?stream=build`);
    expect(build.lines).toEqual(["token=[redacted]", "encoded=[redacted]"]);
    expect(build.body).not.toContain(value);
  });
});

describe("build log retention (NTA-103)", () => {
  test("the control plane keeps the build logs of the last revisions only", async () => {
    const retention = createBuildLogRetention({
      bus: h.bus,
      repositories: h.repositories,
      stateDir: h.stateDir,
      keep: 3,
      log: quiet,
    });
    try {
      const { resource } = await seed(h);
      const ids: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- revisions one after the other
        const deploymentId = await deployed(resource.id);
        ids.push(deploymentId);
        const path = buildLogPath(h.stateDir, deploymentId);
        // oxlint-disable-next-line no-await-in-loop -- see above
        await mkdir(dirname(path), { recursive: true });
        // oxlint-disable-next-line no-await-in-loop -- see above
        await writeFile(path, `build of revision ${index + 1}\n`);
      }
      await retention.idle();
      const kept = await Promise.all(ids.map(id => Bun.file(buildLogPath(h.stateDir, id)).exists()));
      // The fifth deployment pruned the first two when it started preparing.
      expect(kept).toEqual([false, false, true, true, true]);
      expect(await retention.prune(resource.id)).toEqual(ids.slice(0, 2).toReversed());
    } finally {
      retention.stop();
    }
  });
});

describe("statistics of a domain", () => {
  test("the collector folds the agent's minutes into hours, the same once however often it polls", async () => {
    const { resource } = await seed(h);
    await deployed(resource.id);
    const attached = await h.api("POST", `/resources/${resource.id}/domains`, { host: "shop.lotab.example.com" });
    expect(attached.status).toBe(201);
    const now = Date.UTC(2026, 11, 26, 11, 30);
    const minute = (at: number, requests: number, p95Ms: number): EdgeStatsMinute => ({
      host: "shop.lotab.example.com",
      minute: new Date(at).toISOString(),
      requests,
      status2xx: requests - 1,
      status3xx: 0,
      status4xx: 0,
      status5xx: 1,
      bytesOut: requests * 1000,
      p95Ms,
    });
    const minutes = [
      minute(Date.UTC(2026, 11, 26, 10, 5), 10, 20),
      minute(Date.UTC(2026, 11, 26, 10, 59), 5, 80),
      minute(Date.UTC(2026, 11, 26, 11, 0), 7, 15),
      { ...minute(Date.UTC(2026, 11, 26, 11, 1), 3, 5), host: "other.lotab.example.com" },
    ];
    const since: (string | undefined)[] = [];
    h.agent.edgeStats = async from => {
      since.push(from);
      return minutes.filter(entry => from === undefined || entry.minute >= from);
    };
    try {
      const collector = createEdgeStatsCollector({
        servers: h.repositories.servers,
        edgeStats: h.repositories.edgeStats,
        agents: h.agents,
        log: quiet,
        now: () => now,
      });
      await collector.collect();
      await collector.collect();
      // The first poll goes back three hours, the next ones two.
      expect(since).toEqual(["2026-12-26T09:00:00.000Z", "2026-12-26T10:00:00.000Z"]);

      const stats = await h.api(
        "GET",
        `/domains/${attached.body.id}/stats?since=2026-12-26T00:00:00.000Z&until=2026-12-27T00:00:00.000Z`
      );
      expect(stats.status).toBe(200);
      expect(stats.body.items).toEqual([
        {
          serverId: LOCAL_SERVER_ID,
          host: "shop.lotab.example.com",
          hour: "2026-12-26T10:00:00.000Z",
          requests: 15,
          status2xx: 13,
          status3xx: 0,
          status4xx: 0,
          status5xx: 2,
          bytesOut: 15_000,
          p95Ms: 80,
        },
        {
          serverId: LOCAL_SERVER_ID,
          host: "shop.lotab.example.com",
          hour: "2026-12-26T11:00:00.000Z",
          requests: 7,
          status2xx: 6,
          status3xx: 0,
          status4xx: 0,
          status5xx: 1,
          bytesOut: 7_000,
          p95Ms: 15,
        },
      ]);
      const all = await h.api(
        "GET",
        "/edge/stats?since=2026-12-26T00:00:00.000Z&until=2026-12-27T00:00:00.000Z&host=other.lotab.example.com"
      );
      expect(all.body.items.map((item: { requests: number }) => item.requests)).toEqual([3]);
      expect(
        (await h.api("GET", "/edge/stats?since=2026-12-27T00:00:00.000Z&until=2026-12-26T00:00:00.000Z")).status
      ).toBe(422);
    } finally {
      delete h.agent.edgeStats;
    }
  });
});
