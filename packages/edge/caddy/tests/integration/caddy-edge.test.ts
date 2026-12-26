import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  LABELS,
  acornLabels,
  environmentNetworkName,
  hex,
  shortHash,
  type DomainAttachment,
  type EdgeLabelInput,
  type EdgeRouteSpec,
  type ResolvedTlsContext,
} from "@neotamia/ntacorn-contracts";
import { testIds, type TestIds } from "@neotamia/ntacorn-test-utils";
import { createCaddyEdge, type CaddyEdge } from "@/index";
import { createCaddyLabelCheck } from "@/labels-check";
import { ALLOWED_CUSTOM_LABELS, labelInput } from "../fixtures";
import {
  curl,
  docker,
  dockerAvailable,
  labelArgs,
  removeInstance,
  scratchDirectory,
  startProxiedEdge,
  waitFor,
} from "./docker";

// acorn-caddy in front of whoami containers, in `tls internal` on *.localhost (owner decision Q5).
// Covers NTA-17 and NTA-63: routes change without restarting Caddy. Set ACORN_CADDY_TEST_IMAGE to
// skip the image build.

const WHOAMI = "traefik/whoami:v1.11.0@sha256:200689790a0a0ea48ca45992e0450bc26ccab5307375b41c84dfc4f2475937ab";
const CADDY_IMAGE = process.env["ACORN_CADDY_TEST_IMAGE"] ?? "acorn-caddy:integration";
const CADDY_CONTEXT = join(import.meta.dir, "../../../../../deploy/caddy");

const ids: TestIds = testIds();
const run = hex(ids.instanceId).slice(0, 8);
const host = (name: string): string => `${name}-${run}.localhost`;
const wildcardZone = `wild-${run}.localhost`;
const caddyName = `acorn-it-${run}-caddy`;
const network = environmentNetworkName(ids.environmentId);
const scratch = scratchDirectory();
let ports = { http: "", https: "" };
let caFile = "";

const networkLabels = acornLabels({ instanceId: ids.instanceId, kind: "network", projectId: ids.projectId });
const instanceLabels = { [LABELS.instance]: ids.instanceId };

async function createNetwork(name: string): Promise<void> {
  await docker("network", "create", ...labelArgs(networkLabels), name);
}

function routeLabels(
  edge: CaddyEdge,
  route: Partial<EdgeRouteSpec> & { domains: DomainAttachment[] },
  tls: Partial<ResolvedTlsContext> = {},
  multiNetwork = false
): EdgeLabelInput & { labels: Record<string, string> } {
  const input = { ...labelInput(route, tls, ids), multiNetwork };
  const result = edge.labelsFor(input);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return { ...input, labels: result.value };
}

/** Starts whoami with the service labels (acorn labels included) and the generated edge labels. */
async function startWhoami(name: string, networks: string[], input: ReturnType<typeof routeLabels>): Promise<void> {
  const [first, ...others] = networks;
  if (!first) throw new Error("whoami needs a network");
  await docker(
    "create",
    "--name",
    `acorn-it-${run}-${name}`,
    "--network",
    first,
    ...labelArgs({ ...input.service.labels, ...input.labels }),
    WHOAMI,
    "--name",
    name
  );
  await Promise.all(others.map(other => docker("network", "connect", other, `acorn-it-${run}-${name}`)));
  await docker("start", `acorn-it-${run}-${name}`);
}

const https = (name: string, path = "/") => curl(`https://${name}${path}`, ports.https, caFile);
const http = (name: string, path = "/") => curl(`http://${name}${path}`, ports.http, caFile);
const answersAs = (name: string) => (answer: { status: number; body: string }) =>
  answer.status === 200 && answer.body.includes(`Name: ${name}`);

/** First status line of a request to the Docker API proxy, made with busybox wget in `container`. */
async function proxyAnswer(prefix: string[], method: "GET" | "POST", path: string): Promise<string> {
  const post = method === "POST" ? "--post-data={}" : "";
  const answer = await docker(
    ...prefix,
    "sh",
    "-c",
    `wget -S -q -O /dev/null ${post} "http://acorn-docker-proxy:2375${path}" 2>&1 | head -n 1`
  );
  return answer.trim();
}

async function caddyState(): Promise<string> {
  return docker("inspect", "--format", "{{.Id}} {{.State.StartedAt}} {{.RestartCount}}", caddyName);
}

describe.skipIf(!dockerAvailable)("acorn-caddy with whoami (tls internal)", () => {
  const edge = createCaddyEdge();

  let proxyNetwork = "";

  beforeAll(async () => {
    if (!process.env["ACORN_CADDY_TEST_IMAGE"]) await docker("build", "--quiet", "--tag", CADDY_IMAGE, CADDY_CONTEXT);
    await createNetwork(network);
    // As deploy/edge/compose.yaml runs it: behind the read-only Docker API proxy, no socket mounted.
    ({ network: proxyNetwork } = await startProxiedEdge({
      name: caddyName,
      cleanupLabels: instanceLabels,
      image: CADDY_IMAGE,
      createArgs: [
        "--network",
        network,
        "--publish",
        "127.0.0.1::80",
        "--publish",
        "127.0.0.1::443",
        ...labelArgs({
          ...acornLabels({ instanceId: ids.instanceId, kind: "edge" }),
          // Stand-in for the DNS-01 wildcard site of compose.cloudflare.yaml: same merge, internal CA.
          caddy_0: `*.${wildcardZone}`,
          "caddy_0.tls": "internal",
        }),
      ],
    }));
    const port = async (inner: string) =>
      (await docker("port", caddyName, inner)).split("\n")[0]?.split(":").at(-1) ?? "";
    ports = { http: await port("80/tcp"), https: await port("443/tcp") };
    // Caddy creates its internal root once a site uses `tls internal`: the wildcard site does.
    const root = await waitFor(
      () => docker("exec", caddyName, "cat", "/data/caddy/pki/authorities/local/root.crt").catch(() => ""),
      value => value.includes("BEGIN CERTIFICATE")
    );
    caFile = scratch.write("root.crt", root);
  }, 600_000);

  afterAll(async () => {
    await removeInstance(ids.instanceId);
    scratch.remove();
  }, 150_000);

  test("routes two whoami over HTTPS with Caddy's internal CA", async () => {
    await startWhoami("one", [network], routeLabels(edge, { domains: [{ host: host("one"), origin: "platform" }] }));
    await startWhoami("two", [network], routeLabels(edge, { domains: [{ host: host("two"), origin: "platform" }] }));
    expect((await waitFor(() => https(host("one")), answersAs("one"))).status).toBe(200);
    expect((await waitFor(() => https(host("two")), answersAs("two"))).status).toBe(200);
  }, 150_000);

  test("adds and removes a container on a new network without restarting Caddy", async () => {
    const before = await caddyState();
    const other = environmentNetworkName(Bun.randomUUIDv7());
    await createNetwork(other);
    // What the runtime does for a new exposed environment: attach the edge, then start the service.
    await docker("network", "connect", other, caddyName);
    await startWhoami("three", [other], routeLabels(edge, { domains: [{ host: host("three"), origin: "platform" }] }));
    await waitFor(() => https(host("three")), answersAs("three"));
    await docker("rm", "--force", `acorn-it-${run}-three`);
    await waitFor(
      () => https(host("three")),
      answer => answer.status !== 200
    );
    await docker("network", "disconnect", other, caddyName);
    expect(await caddyState()).toBe(before);
    expect((await https(host("one"))).status).toBe(200);
  }, 150_000);

  test("routes several hosts, a plain HTTP host and a redirect to the same container", async () => {
    const isolated = environmentNetworkName(Bun.randomUUIDv7());
    await createNetwork(isolated);
    const input = routeLabels(
      edge,
      {
        domains: [
          { host: host("multi"), origin: "platform", primary: true },
          { host: host("alias"), origin: "custom" },
          { host: host("plain"), origin: "custom", tls: "off" },
          { host: host("old"), origin: "custom", redirectTo: host("multi"), redirectPermanent: false },
        ],
      },
      {},
      true
    );
    expect(input.labels["caddy_0"]).toBe(`${host("multi")}, ${host("alias")}`);
    expect(input.labels["caddy_ingress_network"]).toBe(network);
    // Two networks, only one of them shared with Caddy: caddy_ingress_network picks it.
    await startWhoami("multi", [network, isolated], input);
    await waitFor(() => https(host("multi")), answersAs("multi"));
    await waitFor(() => https(host("alias")), answersAs("multi"));
    await waitFor(() => http(host("plain")), answersAs("multi"));
    const redirect = await waitFor(
      () => https(host("old"), "/path?q=1"),
      answer => answer.status === 302
    );
    expect(redirect.location).toBe(`https://${host("multi")}/path?q=1`);
  }, 150_000);

  test("wildcard_dns01 resources join the wildcard site declared on acorn-caddy (spike)", async () => {
    const wildcard = createCaddyEdge({ dnsProvider: "cloudflare", wildcardZones: [wildcardZone] });
    const tls = { dnsProvider: "cloudflare" as const, wildcardZone };
    const app = `app.${wildcardZone}`;
    await startWhoami(
      "app",
      [network],
      routeLabels(
        wildcard,
        {
          tlsDefault: "wildcard_dns01",
          domains: [
            { host: app, origin: "platform" },
            { host: `old.${wildcardZone}`, origin: "platform", redirectTo: app },
          ],
        },
        tls
      )
    );
    await startWhoami(
      "api",
      [network],
      routeLabels(
        wildcard,
        { tlsDefault: "wildcard_dns01", domains: [{ host: `api.${wildcardZone}`, origin: "platform" }] },
        tls
      )
    );
    // The wildcard site merges labels of several containers: give a slow CI runner more time, and
    // print Caddy's logs when it still does not answer.
    const slow = 75_000;
    try {
      await waitFor(() => https(app), answersAs("app"), slow);
      await waitFor(() => https(`api.${wildcardZone}`), answersAs("api"), slow);
    } catch (error) {
      // Caddy logs to stderr: merge both streams of `docker logs`.
      const logs = Bun.spawn(["docker", "logs", "--tail", "80", caddyName], { stdout: "pipe", stderr: "pipe" });
      console.error(await new Response(logs.stdout).text(), await new Response(logs.stderr).text());
      throw error;
    }
    const redirect = await waitFor(
      () => https(`old.${wildcardZone}`),
      answer => answer.status === 301
    );
    expect(redirect.location).toBe(`https://${app}/`);
  }, 180_000);
  test("acorn-caddy reads Docker through the proxy, which refuses writes, files and other clients", async () => {
    const mounts = await docker("inspect", "--format", "{{range .Mounts}}{{.Source}} {{end}}", caddyName);
    expect(mounts).not.toContain("docker.sock");
    const caddyId = await docker("inspect", "--format", "{{.Id}}", caddyName);
    const edgeExec = ["exec", caddyName];
    expect(await proxyAnswer(edgeExec, "GET", "/_ping")).toContain("200");
    expect(await proxyAnswer(edgeExec, "GET", "/v1.47/containers/json")).toContain("200");
    expect(await proxyAnswer(edgeExec, "GET", `/v1.47/containers/${caddyId}/json`)).toContain("200");
    // Writes: creating a container with a host bind is what turned an edge label into host root (H5).
    expect(await proxyAnswer(edgeExec, "POST", "/v1.47/containers/create")).toContain("405");
    expect(await proxyAnswer(edgeExec, "POST", `/v1.47/containers/${caddyId}/exec`)).toContain("405");
    // Reads beyond the routes: files, logs and the attach stream of any container, secrets.
    const refused = [
      `/v1.47/containers/${caddyId}/archive?path=/data`,
      `/v1.47/containers/${caddyId}/export`,
      `/v1.47/containers/${caddyId}/logs?stdout=1`,
      `/v1.47/containers/${caddyId}/attach/ws`,
      `/v1.47/containers/${caddyName}/json`,
      "/v1.47/images/json",
      "/v1.47/secrets",
      "/v1.47/volumes",
    ];
    const answers = await Promise.all(refused.map(path => proxyAnswer(edgeExec, "GET", path)));
    for (const answer of answers) expect(answer).toContain("403");
    // Another container of the proxy's network is not acorn-caddy: refused whatever it asks.
    const stranger = ["run", "--rm", "--network", proxyNetwork, ...labelArgs(instanceLabels), CADDY_IMAGE];
    expect(await proxyAnswer(stranger, "GET", "/_ping")).toContain("403");
  }, 120_000);

  test("every allowlisted custom label set loads: later routes still apply (M12)", async () => {
    const sets = Object.entries(ALLOWED_CUSTOM_LABELS);
    await Promise.all(
      sets.map(([name, customLabels]) =>
        startWhoami(
          `labels-${name}`,
          [network],
          routeLabels(edge, { domains: [{ host: host(`labels-${name}`), origin: "platform" }], customLabels })
        )
      )
    );
    await Promise.all(sets.map(([name]) => waitFor(() => https(host(`labels-${name}`)), answersAs(`labels-${name}`))));
    // Their effects, as Caddy loaded them.
    const denied = await waitFor(
      () => https(host("labels-matchers"), "/admin/panel"),
      answer => answer.status === 403
    );
    expect(denied.status).toBe(403);
    const moved = await waitFor(
      () => https(host("labels-rewrites"), "/old"),
      answer => answer.status === 301
    );
    expect(moved.location).toEndWith("/new");
    // A Caddyfile Caddy refused would leave the edge on its previous configuration: a route added
    // after all the sets is served only if every one of them loaded.
    await startWhoami(
      "sentinel",
      [network],
      routeLabels(edge, { domains: [{ host: host("sentinel"), origin: "platform" }] })
    );
    expect((await waitFor(() => https(host("sentinel")), answersAs("sentinel"))).status).toBe(200);
  }, 180_000);

  test("the edge's caddy validate refuses custom labels Caddy cannot load (NTA-119)", async () => {
    // A regexp that adapts but fails when Caddy provisions it: caddy-docker-proxy would send it and
    // Caddy would refuse the whole merged configuration, every tenant's routes included.
    const check = createCaddyLabelCheck({ edgeContainer: caddyName });
    const route = (customLabels: Record<string, string>) =>
      routeLabels(edge, { domains: [{ host: host("checked"), origin: "custom" }], customLabels }).labels;
    expect(await check(route({ "caddy.header.X-Frame-Options": "DENY" }))).toEqual([]);
    // The allowlist refuses path_regexp before this check (lot J7): it is added past the generator,
    // as a spec stored before the allowlist or a gap in it would be. The check stays a second barrier.
    const refused = await check({ ...route({}), "caddy.@bad.path_regexp": "(", "caddy.respond": "@bad 403" });
    expect(refused.map(entry => entry.code)).toEqual(["EDGE_LABEL_CONFLICT"]);
    expect(refused[0]?.message).toContain("path_regexp");
    expect(refused[0]?.message).not.toContain("/tmp/");
  }, 60_000);

  test("every allowlisted custom label set passes the edge's caddy validate (lot J7)", async () => {
    const check = createCaddyLabelCheck({ edgeContainer: caddyName });
    const results = await Promise.all(
      Object.values(ALLOWED_CUSTOM_LABELS).map(customLabels =>
        check(routeLabels(edge, { domains: [{ host: host("validated"), origin: "custom" }], customLabels }).labels)
      )
    );
    expect(results).toEqual(Object.values(ALLOWED_CUSTOM_LABELS).map(() => []));
  }, 60_000);

  test("wildcard_dns01 tenants whose hosts share a short hash keep their own handle (NTA-117)", async () => {
    // Two hosts of the zone with the same 32-bit FNV-1a hash, the matcher names before NTA-117:
    // caddy-docker-proxy merged both matchers and both upstreams, load balanced between tenants.
    const seen = new Map<string, string>();
    let pair: [string, string] | undefined;
    for (let index = 0; !pair; index += 1) {
      const candidate = `t${index}.${wildcardZone}`;
      const hash = shortHash(candidate, 8);
      const previous = seen.get(hash);
      if (previous) pair = [previous, candidate];
      else seen.set(hash, candidate);
    }
    const wildcard = createCaddyEdge({ dnsProvider: "cloudflare", wildcardZones: [wildcardZone] });
    const tls = { dnsProvider: "cloudflare" as const, wildcardZone };
    const [first, second] = pair;
    for (const [name, host] of [
      ["tenant-a", first],
      ["tenant-b", second],
    ] as const)
      // oxlint-disable-next-line no-await-in-loop -- one container at a time, like two deployments
      await startWhoami(
        name,
        [network],
        routeLabels(wildcard, { tlsDefault: "wildcard_dns01", domains: [{ host, origin: "platform" }] }, tls)
      );
    await waitFor(() => https(first), answersAs("tenant-a"), 75_000);
    await waitFor(() => https(second), answersAs("tenant-b"), 75_000);
    // Each host reaches its own tenant only, on every request.
    const answers = await Promise.all(
      [first, second].flatMap(host =>
        Array.from({ length: 6 }, () => https(host).then(answer => [host, answer] as const))
      )
    );
    for (const [host, answer] of answers)
      expect(answersAs(host === first ? "tenant-a" : "tenant-b")(answer)).toBe(true);
  }, 180_000);
});
