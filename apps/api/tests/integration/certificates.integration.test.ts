import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manualCertificateRef, type AgentManualCertificateBody } from "@neotamia/ntacorn-contracts";
import { createFakeNotifier } from "@neotamia/ntacorn-test-utils";
import { createCsr, createOpensslCertificateAuthority } from "@neotamia/ntacorn-transport-mtls";
import { createCertificateExpiryJob } from "@/certificates/expiry";
import { WHOAMI, createHarness, seed, slug, type Harness } from "./harness";

// Manual certificates through API v1 (lot AE, M5-L) on PostgreSQL: upload with validation, delivery
// to the agent of the domain's server, replacement, removal, and the daily expiry alerts sent once
// per threshold through the notifier of lot AC (its fake until AC merges).

const DAY_MS = 86_400_000;
const quiet = () => undefined;
const opensslAvailable = Bun.spawnSync(["openssl", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

let h: Harness;
let dir: string;
let ca: ReturnType<typeof createOpensslCertificateAuthority>;
let caPem: string;
const installed: { certificateId: string; body: AgentManualCertificateBody }[] = [];
const removed: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  // The local server's agent: what the edge installer would do, recorded.
  h.agent.installManualCertificate = async (certificateId, body) => {
    installed.push({ certificateId, body });
  };
  h.agent.removeManualCertificate = async certificateId => {
    removed.push(certificateId);
  };
  dir = await mkdtemp(join(tmpdir(), "acorn-api-certificates-"));
  ca = createOpensslCertificateAuthority({ dir: join(dir, "ca"), commonName: "Lot AE API test CA" });
  caPem = (await ca.ensure()).caCertificatePem;
});
afterAll(async () => {
  await h.close();
  await rm(dir, { recursive: true, force: true });
});

/** A leaf of the test CA for `host`, valid `days` days. */
async function leaf(host: string, days: number) {
  const { csrPem, keyPem } = await createCsr({ subject: host, sans: [host] });
  return { certificatePem: await ca.signCsr(csrPem, { subject: host, sans: [host], days }), keyPem };
}

/** A resource with a custom domain on the given strategy. */
async function domainWith(tls: string) {
  const { resource } = await seed(h, WHOAMI);
  const host = `${slug("shop")}.example.com`;
  const created = await h.api("POST", `/resources/${resource.id}/domains`, { host, tls });
  expect(created.status).toBe(201);
  return { resource, domain: created.body as { id: string; host: string } };
}

describe.skipIf(!opensslAvailable)("manual certificates (M5-L)", () => {
  test("an upload is validated, delivered to the agent, stored, and its key never returned", async () => {
    const { resource, domain } = await domainWith("manual");
    const pair = await leaf(domain.host, 60);
    const before = installed.length;
    const uploaded = await h.api("PUT", `/domains/${domain.id}/certificate`, { ...pair, chainPem: caPem });
    expect(uploaded.status).toBe(200);
    expect(uploaded.body).toMatchObject({ domainId: domain.id, hosts: [domain.host], issuer: "CN=Lot AE API test CA" });
    expect(JSON.stringify(uploaded.body)).not.toContain("PRIVATE KEY");
    expect(installed.length).toBe(before + 1);
    expect(installed.at(-1)).toMatchObject({ certificateId: uploaded.body.id, body: { hosts: [domain.host] } });
    expect(installed.at(-1)?.body.keyPem).toStartWith("-----BEGIN PRIVATE KEY-----");
    expect(installed.at(-1)?.body.certificatePem.match(/BEGIN CERTIFICATE/g)?.length).toBe(2);

    expect((await h.api("GET", `/domains/${domain.id}/certificate`)).body).toEqual(uploaded.body);
    const domains = await h.api("GET", `/resources/${resource.id}/domains`);
    expect(domains.body.items.find((entry: { id: string }) => entry.id === domain.id).manualCertificateId).toBe(
      uploaded.body.id
    );
    // The next deployment routes the host with `tls <cert> <key>` (lot C labels).
    const context = await h.context.load(resource.id);
    expect(context.domains.find(entry => entry.host === domain.host)?.manualCertificateRef).toEqual(
      manualCertificateRef(uploaded.body.id)
    );

    // A replacement keeps the id, so the deployed labels keep serving it.
    const renewed = await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 90));
    expect(renewed.status).toBe(200);
    expect(renewed.body.id).toBe(uploaded.body.id);
    expect(renewed.body.fingerprint).not.toBe(uploaded.body.fingerprint);
    expect(installed.at(-1)?.certificateId).toBe(uploaded.body.id);
  });

  test("CERTIFICATE_INVALID names the reason, and nothing reaches the agent", async () => {
    const { domain } = await domainWith("manual");
    const other = await leaf("other.example.com", 30);
    const before = installed.length;
    const uncovered = await h.api("PUT", `/domains/${domain.id}/certificate`, other);
    expect(uncovered.status).toBe(422);
    expect(uncovered.body).toMatchObject({ code: "CERTIFICATE_INVALID" });
    expect(uncovered.body.detail).toContain(`does not cover ${domain.host}`);
    const own = await leaf(domain.host, 30);
    const mismatched = await h.api("PUT", `/domains/${domain.id}/certificate`, { ...own, keyPem: other.keyPem });
    expect(mismatched.body.detail).toBe("The private key does not match the certificate");
    expect(installed.length).toBe(before);
    expect((await h.api("GET", `/domains/${domain.id}/certificate`)).status).toBe(404);
  });

  test("removal waits until the domain leaves the manual strategy", async () => {
    const { domain } = await domainWith("manual");
    const uploaded = await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 30));
    const refused = await h.api("DELETE", `/domains/${domain.id}/certificate`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("CONFIG_CONFLICT");
    expect((await h.api("PATCH", `/domains/${domain.id}`, { tls: "auto_http01" })).status).toBe(200);
    expect((await h.api("DELETE", `/domains/${domain.id}/certificate`)).status).toBe(202);
    expect(removed.at(-1)).toBe(uploaded.body.id);
    expect((await h.api("GET", `/domains/${domain.id}/certificate`)).status).toBe(404);
  });
});

describe.skipIf(!opensslAvailable)("daily expiry alerts (M5-L)", () => {
  test("a certificate expiring in 20 days sends the J-30 alert once, then J-14 later", async () => {
    const { resource, domain } = await domainWith("manual");
    const uploaded = await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 20));
    expect(uploaded.status).toBe(200);
    const notifier = createFakeNotifier("apprise");
    let now = new Date();
    const job = createCertificateExpiryJob({
      repositories: h.repositories,
      bus: h.bus,
      notifier,
      now: () => now,
      log: quiet,
    });

    const first = await job.run();
    const mine = (alerts: typeof first) => alerts.filter(alert => alert.domainId === domain.id);
    expect(mine(first)).toMatchObject([
      { thresholdDays: 30, payload: { host: domain.host, strategy: "manual", daysLeft: 20, resourceId: resource.id } },
    ]);
    const sent = () => notifier.sent.filter(message => message.data?.["host"] === domain.host);
    expect(sent()).toMatchObject([{ event: "certificate.expiring", severity: "warning", data: { thresholdDays: 30 } }]);
    expect(
      h.events.filter(event => event.name === "certificate.expiring" && event.payload.host === domain.host)
    ).toHaveLength(1);

    // The next daily runs: nothing new until the next threshold.
    expect(mine(await job.run())).toEqual([]);
    now = new Date(now.getTime() + DAY_MS);
    expect(mine(await job.run())).toEqual([]);
    expect(sent()).toHaveLength(1);
    now = new Date(now.getTime() + 6 * DAY_MS);
    expect(mine(await job.run())).toMatchObject([{ thresholdDays: 14, payload: { daysLeft: 13 } }]);
    expect(sent()).toHaveLength(2);
  });

  test("auto certificates alert from what the probes saw; Caddy's internal CA does not", async () => {
    const acme = await domainWith("auto_http01");
    const internal = await domainWith("auto_http01");
    const notAfter = new Date(Date.now() + 5 * DAY_MS);
    await h.repositories.domains.updateCertificate(acme.domain.host, {
      status: "valid",
      issuer: "CN=R11, O=Let's Encrypt",
      notAfter,
    });
    await h.repositories.domains.updateCertificate(internal.domain.host, {
      status: "valid",
      issuer: "CN=Caddy Local Authority - ECC Intermediate",
      notAfter,
    });
    const notifier = createFakeNotifier("pushover");
    const job = createCertificateExpiryJob({ repositories: h.repositories, notifier, log: quiet });
    const hosts = (await job.run()).map(alert => alert.payload.host);
    expect(hosts).toContain(acme.domain.host);
    expect(hosts).not.toContain(internal.domain.host);
    expect(notifier.sent.find(message => message.data?.["host"] === acme.domain.host)).toMatchObject({
      severity: "failure",
      data: { thresholdDays: 7, strategy: "auto_http01" },
    });
  });

  test("an alert the notifier refuses is sent again by the next run", async () => {
    const { domain } = await domainWith("manual");
    await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 3));
    const notifier = createFakeNotifier("apprise");
    const job = createCertificateExpiryJob({ repositories: h.repositories, notifier, log: quiet });
    // Every other candidate of the shared database already alerted: only this one is new.
    await job.run();
    notifier.sent.length = 0;
    const { domain: next } = await domainWith("manual");
    await h.api("PUT", `/domains/${next.id}/certificate`, await leaf(next.host, 3));
    notifier.failNext(1);
    expect((await job.run()).map(alert => alert.domainId)).not.toContain(next.id);
    expect((await job.run()).map(alert => alert.domainId)).toContain(next.id);
    expect(notifier.sent.filter(message => message.data?.["host"] === next.host)).toHaveLength(1);
  });
});
