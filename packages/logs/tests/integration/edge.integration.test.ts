import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAccessLogAggregator, followEdgeAccessLog } from "@/access";

// Statistics of the edge's access log against a real acorn-caddy (lot AB, M5-G): the image of
// deploy/caddy as `acorn-caddy-lotab` on 18722 and 18723 (loopback), a whoami behind it, traffic,
// then the per-minute aggregates read from its stdout through the Docker API. The edge reads its
// own label prefix, so neither it nor the other lots' edges on the shared daemon see the other's
// routes. Set ACORN_CADDY_TEST_IMAGE to reuse an image; otherwise it is built once.

const available = (command: string[]) => {
  try {
    return Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};
const ready = available(["docker", "info"]);
const TIMEOUT = 900_000;
const IMAGE = process.env.ACORN_CADDY_TEST_IMAGE ?? "ntacorn-lotab/acorn-caddy:local";
const EDGE = "acorn-caddy-lotab";
const WHOAMI = "ntacorn-lotab-edge-whoami";
const NETWORK = "ntacorn-lotab-edge";
const HTTP_PORT = 18722;
const HTTPS_PORT = 18723;
const HOST = "stats.lotab.localhost";
const PREFIX = "lotab_caddy";

function docker(...args: string[]): { ok: boolean; out: string } {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
}

function cleanup(): void {
  docker("rm", "-f", EDGE, WHOAMI);
  docker("network", "rm", NETWORK);
}

const request = (path: string) =>
  fetch(`http://127.0.0.1:${HTTP_PORT}${path}`, { headers: { host: HOST } }).then(async response => {
    await response.arrayBuffer();
    return response.status;
  });

const stop = new AbortController();

beforeAll(async () => {
  if (!ready) return;
  cleanup();
  if (!docker("image", "inspect", IMAGE).ok) {
    const built = Bun.spawnSync(
      ["docker", "build", "-q", "-t", IMAGE, join(import.meta.dir, "../../../../deploy/caddy")],
      {
        stdout: "ignore",
        stderr: "pipe",
      }
    );
    if (built.exitCode !== 0) throw new Error("Could not build the acorn-caddy image");
  }
  if (!docker("image", "inspect", "traefik/whoami:v1.11").ok) docker("pull", "traefik/whoami:v1.11");
  docker("network", "create", "--label", "ntacorn.lot=ab", NETWORK);
  const whoami = docker(
    "run",
    "-d",
    "--name",
    WHOAMI,
    "--network",
    NETWORK,
    "--label",
    `${PREFIX}=http://${HOST}`,
    "--label",
    `${PREFIX}.respond=/missing 404`,
    "--label",
    `${PREFIX}.reverse_proxy={{upstreams 80}}`,
    "traefik/whoami:v1.11"
  );
  if (!whoami.ok) throw new Error("Could not start whoami");
  const edge = docker(
    "run",
    "-d",
    "--name",
    EDGE,
    "--network",
    NETWORK,
    "-e",
    `CADDY_DOCKER_LABEL_PREFIX=${PREFIX}`,
    "-e",
    "CADDY_DOCKER_POLLING_INTERVAL=1s",
    "-p",
    `127.0.0.1:${HTTP_PORT}:80`,
    "-p",
    `127.0.0.1:${HTTPS_PORT}:443`,
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock:ro",
    IMAGE
  );
  if (!edge.ok) throw new Error("Could not start acorn-caddy-lotab");
  const deadline = Date.now() + 60_000;
  // oxlint-disable-next-line no-await-in-loop -- waits for the route, one attempt after the other
  while ((await request("/").catch(() => 0)) !== 200) {
    if (Date.now() > deadline) throw new Error("acorn-caddy-lotab never routed the test host");
    // oxlint-disable-next-line no-await-in-loop -- see above
    await Bun.sleep(500);
  }
}, TIMEOUT);

afterAll(() => {
  stop.abort();
  if (ready) cleanup();
});

describe.skipIf(!ready)("edge statistics from acorn-caddy", () => {
  test(
    "requests, statuses, bytes and p95 per host and minute",
    async () => {
      const started = Date.now();
      const statuses = await Promise.all([
        ...Array.from({ length: 20 }, () => request("/hello")),
        ...Array.from({ length: 5 }, () => request("/missing")),
      ]);
      expect(statuses.filter(status => status === 404)).toHaveLength(5);
      // Every minute counts as complete: the test does not wait for the next one.
      const aggregator = createAccessLogAggregator({ now: () => Date.now() + 120_000 });
      const following = followEdgeAccessLog({
        aggregator,
        container: EDGE,
        backfillMs: Date.now() - started + 120_000,
        signal: stop.signal,
      });
      const ours = () => aggregator.minutes().filter(minute => minute.host === HOST);
      const deadline = Date.now() + 30_000;
      // The probe requests of beforeAll count too: at least the 25 of this test.
      // oxlint-disable-next-line no-await-in-loop -- polls the aggregator
      while (ours().reduce((sum, minute) => sum + minute.status4xx, 0) < 5) {
        if (Date.now() > deadline) throw new Error("The access log never reached the aggregator");
        // oxlint-disable-next-line no-await-in-loop -- see above
        await Bun.sleep(200);
      }
      const minutes = ours();
      const total = (key: "requests" | "status2xx" | "status4xx" | "status5xx" | "bytesOut") =>
        minutes.reduce((sum, minute) => sum + minute[key], 0);
      expect(total("status4xx")).toBe(5);
      expect(total("status2xx")).toBeGreaterThanOrEqual(20);
      expect(total("requests")).toBe(total("status2xx") + total("status4xx") + total("status5xx"));
      expect(total("bytesOut")).toBeGreaterThan(0);
      for (const minute of minutes) {
        expect(minute.p95Ms).toBeGreaterThanOrEqual(0);
        expect(Date.parse(minute.minute) % 60_000).toBe(0);
      }
      // The edge's own log (stderr) and other hosts never mix in.
      expect(aggregator.minutes().every(minute => minute.host === HOST)).toBe(true);
      stop.abort();
      await following;
    },
    TIMEOUT
  );
});
