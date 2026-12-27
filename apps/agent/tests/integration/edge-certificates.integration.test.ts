import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AcornError,
  LABELS,
  MANUAL_CERTIFICATE_DIR,
  agentSubject,
  hex,
  manualCertificatePaths,
  type AgentClient,
} from "@neotamia/ntacorn-contracts";
import { mtlsFetch } from "@neotamia/ntacorn-transport-mtls";
import { startAgent, type RunningAgent } from "@/bootstrap";
import { loadAgentEnv } from "@/env";
import { silentLog } from "@/logger";
import { startFakeControlPlane, type FakeControlPlane } from "../support/control-plane";
import { createTestCa, opensslAvailable, type TestCa } from "../support/pki";
// The edge as deploy/edge/compose.yaml ships it, shared with the edge's own integration tests.
import { startProxiedEdge } from "../../../../packages/edge/caddy/tests/integration/docker";

// Manual certificates delivered over mTLS (lot AE, M5-L): lot L's RemoteAgent calls
// `PUT /v1/edge/certificates/:id` on a real agent, which checks the pair and writes it into a test
// acorn-caddy; a whoami labelled `tls <cert> <key>` is then served with that certificate. Docker is
// shared: every container carries the run's instance label and is removed in afterAll. Set
// ACORN_CADDY_TEST_IMAGE to reuse an acorn-caddy image.

const available = (command: string[]) => {
  try {
    return Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
};
const ready = opensslAvailable && available(["docker", "info"]) && available(["curl", "--version"]);
const TIMEOUT = 300_000;
const CADDY_IMAGE = process.env.ACORN_CADDY_TEST_IMAGE ?? "acorn-caddy:integration";
const CADDY_CONTEXT = join(import.meta.dir, "../../../../deploy/caddy");
const WHOAMI = "traefik/whoami:v1.11.0@sha256:200689790a0a0ea48ca45992e0450bc26ccab5307375b41c84dfc4f2475937ab";
const AGENT_CLIENT_ENTRY = join(import.meta.dir, "../../../../packages/agent-client/src/index.ts");

type RemoteAgentFactory = (options: { endpoint: string; fetch: typeof fetch; serverId?: string }) => AgentClient;

let ca: TestCa;
let plane: FakeControlPlane;
let stateDir: string;
let agent: RunningAgent | undefined;
let edge = "";
let network = "";
let httpsPort = "";
let caFile = "";

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.slice(0, 3).join(" ")} exited with ${code}: ${stderr.trim()}`);
  return stdout.trim();
}
const docker = (...args: string[]) => run(["docker", ...args]);
const instanceLabel = () => `${LABELS.instance}=${plane.instanceId}`;

async function waitFor<T>(probe: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polls until the condition holds
    const value = await probe().catch(() => undefined);
    if (value !== undefined && accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met in ${timeoutMs} ms: ${JSON.stringify(value)}`);
    // oxlint-disable-next-line no-await-in-loop -- polls until the condition holds
    await Bun.sleep(500);
  }
}

beforeAll(async () => {
  if (!ready) return;
  ca = await createTestCa("Lot AE agent test CA");
  plane = await startFakeControlPlane(ca, { slug: "node-lotae" });
  stateDir = await mkdtemp(join(tmpdir(), "acorn-agent-certs-"));
  caFile = join(stateDir, "test-ca.crt");
  await Bun.write(caFile, ca.caPem);
  const run8 = hex(plane.instanceId).slice(-8);
  edge = `acorn-it-${run8}-agent-caddy`;
  network = `acorn-it-${run8}-agent-net`;
  if (!process.env.ACORN_CADDY_TEST_IMAGE) await docker("build", "--quiet", "--tag", CADDY_IMAGE, CADDY_CONTEXT);
  await docker("network", "create", "--label", instanceLabel(), network);
  // As shipped: acorn-caddy behind its read-only Docker API proxy. The agent keeps the real socket
  // and writes the certificate files into the edge through it.
  await startProxiedEdge({
    name: edge,
    cleanupLabels: { [LABELS.instance]: plane.instanceId },
    image: CADDY_IMAGE,
    createArgs: ["--label", instanceLabel(), "--network", network, "--publish", "127.0.0.1::443"],
  });
  httpsPort = (await docker("port", edge, "443/tcp")).split("\n")[0]?.split(":").at(-1) ?? "";
  await waitFor(
    () => docker("exec", edge, "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2019/config/").then(() => true),
    done => done
  );
  agent = await startAgent(
    await loadAgentEnv({
      ACORN_AGENT_ENDPOINT: "https://127.0.0.1:7443",
      ACORN_AGENT_LISTEN: "127.0.0.1:0",
      ACORN_AGENT_STATE_DIR: stateDir,
      ACORN_CONTROL_PLANE_URL: plane.url,
      ACORN_JOIN_TOKEN: plane.token,
      ACORN_EDGE_CONTAINER: edge,
      ACORN_EDGE_PROBE_ADDRESS: `127.0.0.1:${httpsPort}`,
      ACORN_DOCKER_SOCKET: process.env.ACORN_DOCKER_SOCKET,
    }),
    { log: silentLog }
  );
}, TIMEOUT);

afterAll(async () => {
  if (!ready) return;
  await agent?.stop();
  const containers = (await docker("ps", "-aq", "--filter", `label=${instanceLabel()}`)).split("\n").filter(Boolean);
  if (containers.length > 0) await docker("rm", "-f", "-v", ...containers);
  await Promise.all([network, `${edge}-docker`].map(name => docker("network", "rm", name).catch(() => undefined)));
  await plane.stop();
  await ca.dispose();
  await rm(stateDir, { recursive: true, force: true });
}, TIMEOUT);

describe.skipIf(!ready)("manual certificates through the agent (M5-L)", () => {
  test(
    "lot L's RemoteAgent installs a certificate that the node's edge then serves",
    async () => {
      const { createRemoteAgent } = (await import(AGENT_CLIENT_ENTRY)) as { createRemoteAgent: RemoteAgentFactory };
      const identity = await Bun.file(join(stateDir, "identity", "agent-cert.pem")).text();
      const remote = createRemoteAgent({
        endpoint: `https://127.0.0.1:${agent?.port}`,
        serverId: plane.serverId,
        fetch: mtlsFetch({
          ...plane.client,
          caPem: ca.caPem,
          pinnedFingerprint: ca.fingerprint(identity),
          expectedSubject: agentSubject("node-lotae"),
        }),
      });
      if (!remote.installManualCertificate || !remote.removeManualCertificate)
        throw new Error("The RemoteAgent has no manual certificates");

      const host = `agent-${hex(plane.instanceId).slice(-8)}.lotae.localhost`;
      const pair = await ca.issue(host, "server", [host]);
      const certificateId = Bun.randomUUIDv7();
      await remote.installManualCertificate(certificateId, { ...pair, hosts: [host] });
      const paths = manualCertificatePaths(certificateId);
      expect(await docker("exec", edge, "stat", "-c", "%a", paths.certificate, paths.key)).toBe("600\n600");

      // A pair whose key belongs to another certificate never reaches the edge.
      const other = await ca.issue(host, "server", [host]);
      const refused = await remote
        .installManualCertificate(Bun.randomUUIDv7(), {
          certificatePem: pair.certificatePem,
          keyPem: other.keyPem,
          hosts: [host],
        })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(AcornError);
      expect((refused as AcornError).details?.["agentCode"]).toBe("CERTIFICATE_INVALID");

      await docker(
        "run",
        "--detach",
        "--name",
        `${edge}-whoami`,
        "--label",
        instanceLabel(),
        // A managed container, as the runtime writes it: servedBy reads only those (L13).
        "--label",
        `${LABELS.managed}=true`,
        "--network",
        network,
        "--label",
        `caddy=${host}`,
        "--label",
        "caddy.reverse_proxy={{upstreams 80}}",
        "--label",
        `caddy.tls=${paths.certificate} ${paths.key}`,
        WHOAMI
      );
      const body = await waitFor(
        () =>
          run([
            "curl",
            "--silent",
            "--fail",
            "--max-time",
            "5",
            "--cacert",
            caFile,
            "--resolve",
            `${host}:${httpsPort}:127.0.0.1`,
            `https://${host}:${httpsPort}/`,
          ]),
        text => text.includes("Hostname:")
      );
      expect(body).toContain("Hostname:");

      // Removal waits until no label serves it.
      const conflict = await remote.removeManualCertificate(certificateId).catch((error: unknown) => error);
      expect((conflict as AcornError).details?.["agentCode"]).toBe("CONFIG_CONFLICT");
      await docker("rm", "-f", `${edge}-whoami`);
      await remote.removeManualCertificate(certificateId);
      expect(await docker("exec", edge, "ls", MANUAL_CERTIFICATE_DIR)).toBe("");
    },
    TIMEOUT
  );
});
