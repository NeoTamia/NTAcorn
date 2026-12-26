import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { AcornError, LOCAL_SERVER_ID, type Artifact, type DeploymentStatus } from "@neotamia/ntacorn-contracts";
import { notificationChannels } from "@neotamia/ntacorn-database";
import { createFakeBuilder, type FakeBuilder } from "@neotamia/ntacorn-test-utils";
import {
  createFakeApprise,
  createFakePushover,
  type FakeApprise,
  type FakePushover,
} from "@neotamia/ntacorn-test-utils/services";
import { eq } from "drizzle-orm";
import type { Logger } from "@/logger";
import { createRedisNotificationTransport, type RedisNotificationTransport } from "@/notifications/queue";
import { createNotificationWorker, type NotificationWorker } from "@/notifications/worker";
import { GIT_APP, WHOAMI, createHarness, redisUrl, seed, until, type Harness } from "./harness";

// Notifications end to end (lot AC, NTA-71, spec M5 3.5 criterion 4): the real repositories, bus
// subscriber, Redis queue, burst guard and worker, against the fake Apprise and Pushover of
// test-utils on the ports of lot AC (TEST_APPRISE_PORT 18730, TEST_PUSHOVER_PORT 18731).

const BUILT: Artifact = { imageRef: "registry.invalid/shop:built", imageDigest: `sha256:${"b".repeat(64)}` };
/** Test-only credentials of the fake Pushover: what must never come back from the API or the logs. */
const PUSHOVER_TOKEN = "fake-app-token-lot-ac-0123456789";
const PUSHOVER_USER = "fake-user-key-lot-ac-9876543210";
const APPRISE_URL_SECRET = "json://alerts:apprise-url-password@hooks.example.test/acorn";

const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

let h: Harness;
let builder: FakeBuilder;
let apprise: FakeApprise;
let pushover: FakePushover;
let transport: RedisNotificationTransport;
let worker: NotificationWorker;
const prefix = `acorn-test-${crypto.randomUUID()}`;
const lines: string[] = [];
const log: Logger = (level, event, fields = {}) => {
  lines.push(JSON.stringify({ level, event, ...fields }));
};
// The request log of the app writes to the console: it is kept too, for the "no secret" check.
const consoleInfo = console.info;
const consoleError = console.error;

beforeAll(async () => {
  console.info = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  apprise = createFakeApprise({ port: port("TEST_APPRISE_PORT", 18730), keys: ["acorn"] });
  pushover = createFakePushover({
    port: port("TEST_PUSHOVER_PORT", 18731),
    token: PUSHOVER_TOKEN,
    user: PUSHOVER_USER,
  });
  transport = createRedisNotificationTransport(redisUrl(), { prefix, pollMs: 50 });
  builder = createFakeBuilder("dockerfile", BUILT);
  h = await createHarness({
    builder,
    log,
    notifications: { queue: transport.queue, guard: transport.guard },
  });
  await h.worker.start();
  worker = createNotificationWorker({
    repositories: h.repositories,
    queue: transport.queue,
    retryBaseMs: 10,
    log,
    pollMs: 50,
  });
  worker.start();
});
beforeEach(() => {
  builder.behaviour = BUILT;
});
afterAll(async () => {
  console.info = consoleInfo;
  console.error = consoleError;
  await worker.stop();
  await h.close();
  const redis = new RedisClient(redisUrl());
  const keys = (await redis.send("KEYS", [`${prefix}:notifications:*`])) as string[];
  if (keys.length > 0) await redis.del(...keys);
  redis.close();
  transport.close();
  await apprise.stop();
  await pushover.stop();
});

const deploy = (resourceId: string) => h.api("POST", `/resources/${resourceId}/deployments`, { trigger: "cli" });
const statusOf = async (deploymentId: string) =>
  (await h.api("GET", `/deployments/${deploymentId}`)).body.status as DeploymentStatus;

/** A deployment that fails at its build, awaited until it is failed and its events dispatched. */
async function failedDeployment(resourceId: string): Promise<string> {
  builder.behaviour = new AcornError("BUILD_FAILED", "Build failed");
  const queued = await deploy(resourceId);
  expect(queued.status).toBe(202);
  await until(async () => (await statusOf(queued.body.id)) === "failed");
  await h.controlPlane.idle();
  return queued.body.id;
}

/** Waits until `count` holds, then a little longer, to see that nothing else arrives. */
async function settles(count: () => number, expected: number) {
  await until(() => count() >= expected);
  await Bun.sleep(300);
  expect(count()).toBe(expected);
}

const sentTo = () => ({ apprise: apprise.notifications.length, pushover: pushover.messages.length });

let appriseChannel: { id: string };
let pushoverChannel: { id: string };

describe("channels", () => {
  test("credentials go in encrypted and never come back", async () => {
    const created = await h.api("POST", "/notification-channels", {
      name: "Ops Apprise",
      settings: { kind: "apprise", url: apprise.url, configKey: "acorn" },
    });
    expect(created).toMatchObject({ status: 201, body: { kind: "apprise", name: "Ops Apprise", enabled: true } });
    appriseChannel = created.body;
    const second = await h.api("POST", "/notification-channels", {
      name: "On-call Pushover",
      settings: { kind: "pushover", token: PUSHOVER_TOKEN, user: PUSHOVER_USER, apiUrl: pushover.url },
    });
    expect(second.status).toBe(201);
    pushoverChannel = second.body;
    const stateless = await h.api("POST", "/notification-channels", {
      name: "Stateless",
      enabled: false,
      settings: { kind: "apprise", url: apprise.url, urls: [APPRISE_URL_SECRET] },
    });
    expect(stateless.status).toBe(201);

    const listed = await h.api("GET", "/notification-channels");
    expect(listed.body.items.map((channel: { name: string }) => channel.name)).toEqual([
      "On-call Pushover",
      "Ops Apprise",
      "Stateless",
    ]);
    const updated = await h.api("PATCH", `/notification-channels/${pushoverChannel.id}`, {
      settings: { kind: "pushover", token: PUSHOVER_TOKEN, user: PUSHOVER_USER, apiUrl: pushover.url },
    });
    expect(updated.status).toBe(200);
    for (const body of [created.body, second.body, stateless.body, listed.body, updated.body]) {
      const text = JSON.stringify(body);
      for (const secret of [PUSHOVER_TOKEN, PUSHOVER_USER, APPRISE_URL_SECRET, "settings"])
        expect(text).not.toContain(secret);
    }
    const [row] = await h.database.db
      .select({ settings: notificationChannels.settings })
      .from(notificationChannels)
      .where(eq(notificationChannels.id, pushoverChannel.id));
    expect(row?.settings.startsWith("enc:v1:")).toBe(true);
    expect(row?.settings).not.toContain(PUSHOVER_TOKEN);
  });

  test("settings are checked: one Apprise target form, no change of kind, unique names", async () => {
    const both = await h.api("POST", "/notification-channels", {
      name: "Both",
      settings: { kind: "apprise", url: apprise.url, configKey: "acorn", urls: ["json://a.test"] },
    });
    expect(both).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR" } });
    const kind = await h.api("PATCH", `/notification-channels/${appriseChannel.id}`, {
      settings: { kind: "pushover", token: PUSHOVER_TOKEN, user: PUSHOVER_USER },
    });
    expect(kind).toMatchObject({ status: 409, body: { code: "CONFIG_CONFLICT" } });
    const taken = await h.api("POST", "/notification-channels", {
      name: "Ops Apprise",
      settings: { kind: "apprise", url: apprise.url, configKey: "acorn" },
    });
    expect(taken).toMatchObject({ status: 409, body: { code: "SLUG_TAKEN" } });
    const missing = await h.api("GET", `/notification-channels/${crypto.randomUUID()}`);
    expect(missing).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
  });

  test("the test button sends at once and shows a refusal", async () => {
    const ok = await h.api("POST", `/notification-channels/${appriseChannel.id}/test`);
    expect(ok).toMatchObject({ status: 200, body: { ok: true, issues: [] } });
    expect(apprise.notifications.at(-1)).toMatchObject({ key: "acorn", title: "NTAcorn test notification" });

    const wrong = await h.api("POST", "/notification-channels", {
      name: "Wrong token",
      settings: { kind: "pushover", token: "not-the-token", user: PUSHOVER_USER, apiUrl: pushover.url },
    });
    const refused = await h.api("POST", `/notification-channels/${wrong.body.id}/test`);
    expect(refused).toMatchObject({
      status: 200,
      body: {
        ok: false,
        issues: [{ code: "NOTIFICATION_FAILED", message: "Pushover refused the notification (HTTP 400)" }],
      },
    });
    const shown = await h.api("GET", `/notification-channels/${wrong.body.id}`);
    expect(shown.body).toMatchObject({ lastError: "Pushover refused the notification (HTTP 400)" });
    expect(Date.parse(shown.body.lastFailedAt)).toBeGreaterThan(0);
    expect((await h.api("DELETE", `/notification-channels/${wrong.body.id}`)).status).toBe(202);
  });
});

describe("rules and sending", () => {
  let resourceId: string;
  let projectId: string;

  test("a failed deployment notifies Apprise and Pushover", async () => {
    const seeded = await seed(h, GIT_APP);
    resourceId = seeded.resource.id;
    projectId = seeded.project.id;
    for (const channel of [appriseChannel, pushoverChannel]) {
      const rule = await h.api("POST", "/notification-rules", {
        channelId: channel.id,
        events: ["deployment.failed", "agent.disconnected", "backup.failed", "certificate.expiring"],
        filter: { environmentKinds: ["permanent"] },
      });
      expect(rule).toMatchObject({ status: 201, body: { channelId: channel.id, enabled: true } });
      expect(rule.body.projectId).toBeUndefined();
    }
    const before = sentTo();
    await failedDeployment(resourceId);
    await settles(() => sentTo().apprise, before.apprise + 1);
    await settles(() => sentTo().pushover, before.pushover + 1);
    const title = `Deployment failed: ${seeded.project.slug}/production/web`;
    expect(apprise.notifications.at(-1)).toMatchObject({ key: "acorn", title, type: "failure" });
    expect(apprise.notifications.at(-1)?.body).toContain("failed (BUILD_FAILED)");
    expect(pushover.messages.at(-1)).toMatchObject({ user: PUSHOVER_USER, title, priority: "1" });
    expect((await h.api("GET", `/notification-channels/${pushoverChannel.id}`)).body.lastSentAt).toBeDefined();
  });

  test("5 identical failures give 1 send per channel", async () => {
    const other = await seed(h, GIT_APP);
    const before = sentTo();
    for (let index = 0; index < 5; index++) await failedDeployment(other.resource.id);
    await settles(() => sentTo().apprise, before.apprise + 1);
    await settles(() => sentTo().pushover, before.pushover + 1);
    expect(
      lines.filter(line => line.includes('"event":"notification.dispatched"') && line.includes('"suppressed":2'))
    ).toHaveLength(4);
  });

  test("a 5xx is retried with backoff until the message goes through", async () => {
    const other = await seed(h, GIT_APP);
    const before = sentTo();
    const requests = apprise.requests.length;
    apprise.failNext(2, 503);
    await failedDeployment(other.resource.id);
    await settles(() => sentTo().apprise, before.apprise + 1);
    expect(apprise.requests.length - requests).toBe(3);
    const attempts = lines.filter(line => line.includes(appriseChannel.id) && line.includes("notification.retrying"));
    expect(attempts.length).toBeGreaterThanOrEqual(2);
    expect(attempts.at(-1)).toContain('"status":503');
  });

  test("a channel failing every attempt shows its last failure, and the deployment is not affected", async () => {
    const other = await seed(h, GIT_APP);
    const requests = pushover.requests.length;
    pushover.failNext(5, 502);
    await failedDeployment(other.resource.id);
    await until(
      async () => (await h.api("GET", `/notification-channels/${pushoverChannel.id}`)).body.lastError !== undefined
    );
    const channel = (await h.api("GET", `/notification-channels/${pushoverChannel.id}`)).body;
    expect(channel.lastError).toBe("Pushover refused the notification (HTTP 502)");
    expect(pushover.requests.length - requests).toBe(5);
    // A successful deployment of the same resource still runs while the channel is down.
    builder.behaviour = BUILT;
    pushover.failNext(5, 502);
    const queued = await deploy(other.resource.id);
    await until(async () => (await statusOf(queued.body.id)) === "active");
  });

  test("project rules and filters: preview-only rules ignore production, project rules see their project", async () => {
    const before = sentTo();
    const previewOnly = await h.api("POST", `/projects/${projectId}/notification-rules`, {
      channelId: appriseChannel.id,
      events: ["deployment.succeeded"],
      filter: { environmentKinds: ["preview"] },
    });
    expect(previewOnly).toMatchObject({ status: 201, body: { projectId } });
    builder.behaviour = BUILT;
    const first = await deploy(resourceId);
    await until(async () => (await statusOf(first.body.id)) === "active");
    await h.controlPlane.idle();
    await Bun.sleep(300);
    expect(sentTo().apprise).toBe(before.apprise);

    const all = await h.api("PATCH", `/notification-rules/${previewOnly.body.id}`, { filter: {} });
    expect(all).toMatchObject({ status: 200, body: { filter: {} } });
    const second = await deploy(resourceId);
    await until(async () => (await statusOf(second.body.id)) === "active");
    await h.controlPlane.idle();
    await settles(() => sentTo().apprise, before.apprise + 1);
    expect(apprise.notifications.at(-1)).toMatchObject({ type: "success" });
    expect(apprise.notifications.at(-1)?.title).toStartWith("Deployed ");

    const listed = await h.api("GET", `/projects/${projectId}/notification-rules`);
    expect(listed.body.items.map((rule: { id: string }) => rule.id)).toEqual([previewOnly.body.id]);
    expect((await h.api("GET", "/notification-rules")).body.items).toHaveLength(3);
    expect((await h.api("DELETE", `/notification-rules/${previewOnly.body.id}`)).status).toBe(202);
    const unknown = await h.api("POST", "/notification-rules", {
      channelId: crypto.randomUUID(),
      events: ["deployment.failed"],
    });
    expect(unknown).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
  });

  test("bus events of the other lots: server offline (M2), backup failed (AD), certificate expiring (AE)", async () => {
    const before = sentTo();
    await h.bus.emit("server.status_changed", {
      serverId: crypto.randomUUID(),
      slug: "node-2",
      from: "online",
      to: "offline",
    });
    const { environment, project } = await seed(h);
    const resource = (await h.api("GET", `/environments/${environment.id}/resources`)).body.items[0];
    await h.bus.emit("backup.failed", {
      projectId: project.id,
      environmentId: environment.id,
      resourceId: resource.id,
      policyId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      errorCode: "BACKUP_FAILED",
    });
    await h.bus.emit("certificate.expiring", {
      projectId: project.id,
      environmentId: environment.id,
      resourceId: resource.id,
      host: "shop.example.com",
      origin: "custom",
      strategy: "manual",
      notAfter: "2027-01-15T00:00:00.000Z",
      daysLeft: 20,
    });
    await h.controlPlane.idle();
    await settles(() => sentTo().apprise, before.apprise + 3);
    await settles(() => sentTo().pushover, before.pushover + 3);
    expect(
      apprise.notifications
        .slice(-3)
        .map(entry => entry.title)
        .toSorted()
    ).toEqual([
      `Backup failed: ${project.slug}/production/web`,
      "Certificate expiring: shop.example.com",
      "Server offline: node-2",
    ]);
  });

  test("the first activation of a preview makes it ready, once", async () => {
    const { project } = await seed(h);
    const rule = await h.api("POST", `/projects/${project.id}/notification-rules`, {
      channelId: appriseChannel.id,
      events: ["preview.ready"],
    });
    expect(rule.status).toBe(201);
    const preview = await h.repositories.environments.createPreview(project.id, {
      slug: "pr-7",
      name: "PR #7",
      serverId: LOCAL_SERVER_ID,
      preview: { pullRequest: 7, ref: "refs/pull/7/head", sha: "abcdef1234567" },
      expiresAt: new Date(Date.now() + 86_400_000),
      maxConcurrent: 5,
    });
    const resource = await h.api("POST", `/environments/${preview.id}/resources`, {
      slug: "web",
      name: "Web",
      spec: WHOAMI,
    });
    expect(resource.status).toBe(201);
    const before = sentTo().apprise;
    for (let index = 0; index < 2; index++) {
      const queued = await deploy(resource.body.id);
      await until(async () => (await statusOf(queued.body.id)) === "active");
      await h.controlPlane.idle();
    }
    await settles(() => sentTo().apprise, before + 1);
    expect(apprise.notifications.at(-1)).toMatchObject({ title: `Preview ready: ${project.slug} #7`, type: "success" });
    expect(h.events.filter(event => event.name === "preview.ready")).toHaveLength(1);
  });

  test("no secret reaches the logs", () => {
    expect(lines.some(line => line.includes("request.completed"))).toBe(true);
    expect(lines.some(line => line.includes("notification.sent"))).toBe(true);
    const text = lines.join("\n");
    for (const secret of [PUSHOVER_TOKEN, PUSHOVER_USER, APPRISE_URL_SECRET, "apprise-url-password"])
      expect(text).not.toContain(secret);
  });
});
