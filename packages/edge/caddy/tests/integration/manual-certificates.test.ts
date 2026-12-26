import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AcornError,
  MANUAL_CERTIFICATE_DIR,
  acornLabels,
  environmentNetworkName,
  hex,
  manualCertificateRef,
} from "@neotamia/ntacorn-contracts";
import { testIds } from "@neotamia/ntacorn-test-utils";
import { createCertificateProber, createCaddyEdge } from "@/index";
import { createManualCertificateInstaller, validateManualCertificate } from "@/certificates";
import { labelInput } from "../fixtures";
import { createTestPki, opensslAvailable, type TestPki } from "../pki";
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

// Manual certificates on a real acorn-caddy (M5-L): a certificate of a test CA made with openssl is
// served, replaced without restarting Caddy, a pair Caddy refuses leaves the previous one served,
// and removal waits until no label serves it. TEST_EDGE_CONTAINER, TEST_EDGE_HTTP_PORT and
// TEST_EDGE_HTTPS_PORT fix the edge's name and ports (lot AE: acorn-caddy-lotae, 18750, 18751);
// ACORN_CADDY_TEST_IMAGE skips the image build.

const WHOAMI = "traefik/whoami:v1.11.0@sha256:200689790a0a0ea48ca45992e0450bc26ccab5307375b41c84dfc4f2475937ab";
const CADDY_IMAGE = process.env["ACORN_CADDY_TEST_IMAGE"] ?? "acorn-caddy:integration";
const CADDY_CONTEXT = join(import.meta.dir, "../../../../../deploy/caddy");

const ids = testIds();
const run = hex(ids.instanceId).slice(0, 8);
const caddyName = process.env["TEST_EDGE_CONTAINER"] ?? `acorn-it-${run}-manual-caddy`;
const volume = `acorn-it-${run}-certificates`;
const network = environmentNetworkName(ids.environmentId);
const host = `manual-${run}.localhost`;
const certificateId = Bun.randomUUIDv7();
const scratch = scratchDirectory();
const instanceLabels = acornLabels({ instanceId: ids.instanceId, kind: "network", projectId: ids.projectId });
const published = (variable: string, inner: number) => `127.0.0.1:${process.env[variable] ?? ""}:${inner}`;
let ports = { http: "", https: "" };
let caFile = "";
let pki: TestPki;

const installer = createManualCertificateInstaller({ edgeContainer: caddyName });
const prober = () => createCertificateProber({ host: "127.0.0.1", port: Number(ports.https), timeoutMs: 3_000 });

async function issue(days: number) {
  const pair = await pki.leaf(host, [host], { days });
  const validated = validateManualCertificate(pair, { host });
  if (!validated.ok) throw new Error(validated.error);
  return validated.value;
}

async function servedNotAfter(): Promise<string | undefined> {
  const [result] = await prober().probe([host]);
  return result?.state === "active" ? result.notAfter : undefined;
}

const caddyState = () => docker("inspect", "--format", "{{.Id}} {{.State.StartedAt}} {{.RestartCount}}", caddyName);
const whoami = `acorn-it-${run}-manual-whoami`;

describe.skipIf(!dockerAvailable || !opensslAvailable)("manual certificates on acorn-caddy", () => {
  beforeAll(async () => {
    pki = await createTestPki("Lot AE Test CA");
    caFile = scratch.write("ca.crt", pki.caPem);
    if (!process.env["ACORN_CADDY_TEST_IMAGE"]) await docker("build", "--quiet", "--tag", CADDY_IMAGE, CADDY_CONTEXT);
    await docker("network", "create", ...labelArgs(instanceLabels), network);
    await docker("volume", "create", ...labelArgs(instanceLabels), volume);
    // Behind the read-only Docker API proxy, as shipped: the installer still writes through the
    // Docker socket of its own process (the agent's or the API's), never through the edge.
    await startProxiedEdge({
      name: caddyName,
      cleanupLabels: instanceLabels,
      image: CADDY_IMAGE,
      createArgs: [
        "--network",
        network,
        "--publish",
        published("TEST_EDGE_HTTP_PORT", 80),
        "--publish",
        published("TEST_EDGE_HTTPS_PORT", 443),
        // The certificate volume of deploy/edge/compose.yaml.
        "--volume",
        `${volume}:${MANUAL_CERTIFICATE_DIR}`,
        ...labelArgs(acornLabels({ instanceId: ids.instanceId, kind: "edge" })),
      ],
    });
    const port = async (inner: string) =>
      (await docker("port", caddyName, inner)).split("\n")[0]?.split(":").at(-1) ?? "";
    ports = { http: await port("80/tcp"), https: await port("443/tcp") };
    await waitFor(
      () =>
        docker("exec", caddyName, "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2019/config/").then(
          () => true,
          () => false
        ),
      ready => ready
    );
  }, 600_000);

  afterAll(async () => {
    await removeInstance(ids.instanceId);
    await docker("volume", "rm", "--force", volume).catch(() => undefined);
    await pki?.dispose();
    scratch.remove();
  }, 150_000);

  test("serves an uploaded certificate of a test CA through tls <cert> <key>", async () => {
    const first = await issue(30);
    await installer.install(certificateId, first);
    const paths = [`${certificateId}.crt`, `${certificateId}.key`].map(name => `${MANUAL_CERTIFICATE_DIR}/${name}`);
    expect(await docker("exec", caddyName, "stat", "-c", "%a %U", ...paths)).toBe("600 root\n600 root");

    const edge = createCaddyEdge({ containerName: caddyName });
    const input = labelInput(
      {
        domains: [{ host, origin: "custom", tls: "manual", manualCertificateRef: manualCertificateRef(certificateId) }],
      },
      {},
      ids
    );
    const labels = edge.labelsFor(input);
    if (!labels.ok) throw new Error(JSON.stringify(labels.error));
    await docker(
      "create",
      "--name",
      whoami,
      "--network",
      network,
      ...labelArgs({ ...input.service.labels, ...labels.value }),
      WHOAMI
    );
    await docker("start", whoami);

    // curl --resolve with the test CA only: the manual certificate is what Caddy serves.
    const answer = await waitFor(
      () => curl(`https://${host}/`, ports.https, caFile),
      response => response.status === 200
    );
    expect(answer.body).toContain("Hostname:");
    expect(await servedNotAfter()).toBe(first.notAfter.toISOString());
  }, 150_000);

  test("replaces the served certificate without restarting Caddy", async () => {
    const before = await caddyState();
    const second = await issue(20);
    expect(await installer.servedBy(certificateId)).toEqual([whoami]);
    await installer.install(certificateId, second);
    expect(await waitFor(servedNotAfter, notAfter => notAfter === second.notAfter.toISOString())).toBe(
      second.notAfter.toISOString()
    );
    expect((await curl(`https://${host}/`, ports.https, caFile)).status).toBe(200);
    expect(await caddyState()).toBe(before);
  }, 150_000);

  test("a pair Caddy refuses leaves the previous certificate served", async () => {
    const served = await servedNotAfter();
    const other = await issue(10);
    const mismatched = { certificatePem: other.certificatePem, keyPem: (await issue(10)).keyPem };
    const failure = await installer.install(certificateId, mismatched).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AcornError);
    expect((failure as AcornError).code).toBe("CERTIFICATE_INVALID");
    expect(await servedNotAfter()).toBe(served);
    expect((await curl(`https://${host}/`, ports.https, caFile)).status).toBe(200);
  }, 150_000);

  test("removal waits until no label serves the certificate", async () => {
    const refused = await installer.remove(certificateId).catch((error: unknown) => error);
    expect((refused as AcornError).code).toBe("CONFIG_CONFLICT");
    await docker("rm", "--force", whoami);
    await installer.remove(certificateId);
    expect(await docker("exec", caddyName, "ls", MANUAL_CERTIFICATE_DIR)).toBe("");
  }, 150_000);
});
