import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedisClient } from "bun";
import { manualCertificateRef, type AgentManualCertificateBody } from "@neotamia/ntacorn-contracts";
import { createFakeApprise, type FakeApprise } from "@neotamia/ntacorn-test-utils/services";
import { createCsr, createOpensslCertificateAuthority } from "@neotamia/ntacorn-transport-mtls";
import { createCertificateExpiryJob } from "@/certificates/expiry";
import { createRedisNotificationTransport, type RedisNotificationTransport } from "@/notifications/queue";
import { createNotificationWorker, type NotificationWorker } from "@/notifications/worker";
import { WHOAMI, createHarness, redisUrl, seed, slug, until, type Harness } from "./harness";

// Manual certificates through API v1 (lot AE, M5-L) on PostgreSQL: upload with validation, delivery
// to the agent of the domain's server, replacement, removal, and the daily expiry alerts: one bus
// event per threshold, which the notifications of lot AC (subscriber, Redis queue, worker) send to a
// fake Apprise on a free port.

const DAY_MS = 86_400_000;
const quiet = () => undefined;
const opensslAvailable = Bun.spawnSync(["openssl", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

let h: Harness;
let apprise: FakeApprise;
let transport: RedisNotificationTransport;
let worker: NotificationWorker;
let dir: string;
const prefix = `acorn-test-${crypto.randomUUID()}`;
let ca: ReturnType<typeof createOpensslCertificateAuthority>;
let caPem: string;
const installed: { certificateId: string; body: AgentManualCertificateBody }[] = [];
const removed: string[] = [];

beforeAll(async () => {
  apprise = createFakeApprise({ keys: ["acorn"] });
  transport = createRedisNotificationTransport(redisUrl(), { prefix, pollMs: 50 });
  h = await createHarness({ notifications: { queue: transport.queue, guard: transport.guard } });
  worker = createNotificationWorker({ repositories: h.repositories, queue: transport.queue, log: quiet, pollMs: 50 });
  worker.start();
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
  await worker.stop();
  await h.close();
  const redis = new RedisClient(redisUrl());
  const keys = (await redis.send("KEYS", [`${prefix}:notifications:*`])) as string[];
  if (keys.length > 0) await redis.del(...keys);
  redis.close();
  transport.close();
  await apprise.stop();
  await rm(dir, { recursive: true, force: true });
});

/** A leaf of the test CA for `host`, valid `days` days. */
async function leaf(host: string, days: number) {
  const { csrPem, keyPem } = await createCsr({ subject: host, sans: [host] });
  return { certificatePem: await ca.signCsr(csrPem, { subject: host, sans: [host], days }), keyPem };
}

/** A resource with a custom domain on the given strategy. */
async function domainWith(tls: string) {
  const { project, resource } = await seed(h, WHOAMI);
  const host = `${slug("shop")}.example.com`;
  const created = await h.api("POST", `/resources/${resource.id}/domains`, { host, tls });
  expect(created.status).toBe(201);
  return { project, resource, domain: created.body as { id: string; host: string } };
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
  const expiring = (host: string) =>
    h.events.filter(event => event.name === "certificate.expiring" && event.payload.host === host);

  test("a certificate expiring in 20 days sends the J-30 alert once through the notifications, then J-14", async () => {
    const { project, resource, domain } = await domainWith("manual");
    // Lot AC: a project rule following certificate.expiring, to the fake Apprise.
    const channel = await h.api("POST", "/notification-channels", {
      name: `Certificates ${domain.host}`,
      settings: { kind: "apprise", url: apprise.url, configKey: "acorn" },
    });
    expect(channel.status).toBe(201);
    const rule = await h.api("POST", `/projects/${project.id}/notification-rules`, {
      channelId: channel.body.id,
      events: ["certificate.expiring"],
    });
    expect(rule.status).toBe(201);
    const uploaded = await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 20));
    expect(uploaded.status).toBe(200);
    let now = new Date();
    const job = createCertificateExpiryJob({ repositories: h.repositories, bus: h.bus, now: () => now, log: quiet });
    const mine = (alerts: Awaited<ReturnType<typeof job.run>>) => alerts.filter(alert => alert.domainId === domain.id);
    const received = () => apprise.notifications.filter(message => message.body.includes(domain.host));

    expect(mine(await job.run())).toMatchObject([
      { thresholdDays: 30, payload: { host: domain.host, strategy: "manual", daysLeft: 20, resourceId: resource.id } },
    ]);
    await until(() => received().length >= 1);
    expect(received()[0]).toMatchObject({ type: "warning" });
    expect(expiring(domain.host)).toHaveLength(1);

    // The next daily runs: nothing new until the next threshold.
    expect(mine(await job.run())).toEqual([]);
    now = new Date(now.getTime() + DAY_MS);
    expect(mine(await job.run())).toEqual([]);
    await Bun.sleep(300);
    expect(received()).toHaveLength(1);
    expect(expiring(domain.host)).toHaveLength(1);

    now = new Date(now.getTime() + 6 * DAY_MS);
    expect(mine(await job.run())).toMatchObject([{ thresholdDays: 14, payload: { daysLeft: 13 } }]);
    await until(() => received().length >= 2);
    expect(expiring(domain.host)).toHaveLength(2);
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
    await createCertificateExpiryJob({ repositories: h.repositories, bus: h.bus, log: quiet }).run();
    expect(expiring(acme.domain.host)).toMatchObject([{ payload: { strategy: "auto_http01", daysLeft: 5 } }]);
    expect(expiring(internal.domain.host)).toEqual([]);
  });

  test("two passes at once, as two API replicas would run, alert once", async () => {
    const { domain } = await domainWith("manual");
    await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 3));
    const job = () => createCertificateExpiryJob({ repositories: h.repositories, bus: h.bus, log: quiet }).run();
    await Promise.all([job(), job()]);
    expect(expiring(domain.host)).toMatchObject([{ payload: { daysLeft: 3 } }]);
  });

  test("POST /certificates/expiry-check runs a pass now and answers the alerts it sent (NTA-105)", async () => {
    const { domain } = await domainWith("manual");
    await h.api("PUT", `/domains/${domain.id}/certificate`, await leaf(domain.host, 10));
    const check = async () => {
      const answer = await h.api("POST", "/certificates/expiry-check");
      expect(answer.status).toBe(200);
      return (answer.body.items as { domainId: string }[]).filter(item => item.domainId === domain.id);
    };
    const [alert] = await check();
    expect(alert).toMatchObject({ host: domain.host, strategy: "manual", thresholdDays: 14, daysLeft: 10 });
    expect(Number.isNaN(Date.parse(String((alert as { notAfter?: unknown }).notAfter)))).toBe(false);
    expect(expiring(domain.host)).toHaveLength(1);
    // The threshold is claimed: a second run sends nothing.
    expect(await check()).toEqual([]);
    expect(expiring(domain.host)).toHaveLength(1);
  });
});
