import { describe, expect, test } from "bun:test";
import {
  NOTIFICATION_DEDUP_WINDOW_MS,
  NOTIFICATION_MAX_ATTEMPTS,
  type Notification,
  type NotificationChannelSettings,
} from "@neotamia/ntacorn-contracts";
import { createFakeNotifier } from "@neotamia/ntacorn-test-utils";
import {
  createMemoryBurstGuard,
  createMemoryNotificationQueue,
  createNotificationDelivery,
  createNotificationDispatcher,
  decodeNotificationJob,
  notificationFailed,
  retryDelayMs,
  type DeliveryChannels,
} from "../../src";

const notification = (dedupKey = "deployment.failed:web:BUILD_FAILED"): Notification => ({
  event: "deployment.failed",
  title: "Deployment failed: shop/production/web",
  body: "Deployment revision 1 of shop/production/web failed (BUILD_FAILED).",
  severity: "failure",
  dedupKey,
  at: "2026-12-26T10:00:00.000Z",
});
const apprise = crypto.randomUUID();
const pushover = crypto.randomUUID();

describe("burst guard (M5-H)", () => {
  test("5 identical notifications give 1 job per channel within the window", async () => {
    let clock = 0;
    const queue = createMemoryNotificationQueue(() => clock);
    const dispatcher = createNotificationDispatcher({ queue, guard: createMemoryBurstGuard(() => clock) });
    const results = [];
    for (let index = 0; index < 5; index++)
      results.push(await dispatcher.dispatch([apprise, pushover], notification()));
    expect(queue.jobs.map(job => job.channelId)).toEqual([apprise, pushover]);
    expect(results[0]).toEqual({ queued: [apprise, pushover], suppressed: [] });
    expect(results.slice(1).every(result => result.suppressed.length === 2)).toBe(true);

    // Another notification is not identical; the same one passes again once the window is over.
    await dispatcher.dispatch([apprise], notification("deployment.failed:api:BUILD_FAILED"));
    expect(queue.jobs).toHaveLength(3);
    clock = NOTIFICATION_DEDUP_WINDOW_MS - 1;
    expect((await dispatcher.dispatch([apprise], notification())).suppressed).toEqual([apprise]);
    clock = NOTIFICATION_DEDUP_WINDOW_MS;
    expect((await dispatcher.dispatch([apprise], notification())).queued).toEqual([apprise]);
  });

  test("a window of 0 turns the guard off, and a channel listed twice gets one job", async () => {
    const queue = createMemoryNotificationQueue();
    const dispatcher = createNotificationDispatcher({ queue, guard: createMemoryBurstGuard(), windowMs: 0 });
    await dispatcher.dispatch([apprise, apprise], notification());
    await dispatcher.dispatch([apprise], notification());
    expect(queue.jobs).toHaveLength(2);
  });
});

function channels(enabled = true) {
  const records = { sent: [] as string[], failed: [] as { channelId: string; message: string }[] };
  const settings: NotificationChannelSettings = { kind: "apprise", url: "http://127.0.0.1:1", configKey: "acorn" };
  const port: DeliveryChannels = {
    findById: async () => ({ enabled }),
    settings: async () => settings,
    markSent: async channelId => {
      records.sent.push(channelId);
    },
    markFailed: async (channelId, _at, message) => {
      records.failed.push({ channelId, message });
    },
  };
  return { port, records };
}

describe("delivery", () => {
  test("a retryable failure is retried with backoff, then sent", async () => {
    const queue = createMemoryNotificationQueue();
    const notifier = createFakeNotifier();
    const failures = [notificationFailed("Apprise refused the notification (HTTP 503)", true, 503)];
    notifier.send = async message => {
      const failure = failures.shift();
      if (failure) throw failure;
      notifier.sent.push(message);
    };
    const { port, records } = channels();
    const delivery = createNotificationDelivery({ queue, channels: port, createNotifier: () => notifier });
    const job = { channelId: apprise, notification: notification(), attempt: 1 };
    expect(await delivery.deliver(job)).toEqual({ outcome: "retrying", errorCode: "NOTIFICATION_FAILED", status: 503 });
    expect(queue.delayed).toEqual([{ job: { ...job, attempt: 2 }, dueAt: expect.any(Number) }]);
    expect(await delivery.deliver({ ...job, attempt: 2 })).toEqual({ outcome: "sent" });
    expect(notifier.sent).toHaveLength(1);
    expect(records).toEqual({ sent: [apprise], failed: [] });
  });

  test("the last attempt records the channel's failure, and a refusal is not retried", async () => {
    const queue = createMemoryNotificationQueue();
    const notifier = createFakeNotifier();
    const { port, records } = channels();
    const delivery = createNotificationDelivery({ queue, channels: port, createNotifier: () => notifier });
    notifier.send = async () => {
      throw notificationFailed("Apprise refused the notification (HTTP 503)", true, 503);
    };
    const job = { channelId: apprise, notification: notification(), attempt: NOTIFICATION_MAX_ATTEMPTS };
    expect((await delivery.deliver(job)).outcome).toBe("failed");
    notifier.send = async () => {
      throw notificationFailed("Pushover refused the notification (HTTP 400)", false, 400);
    };
    expect((await delivery.deliver({ ...job, attempt: 1 })).outcome).toBe("failed");
    expect(queue.delayed).toEqual([]);
    expect(records.failed.map(entry => entry.message)).toEqual([
      "Apprise refused the notification (HTTP 503)",
      "Pushover refused the notification (HTTP 400)",
    ]);
  });

  test("an error that is not ours is retried, and recorded with a generic message", async () => {
    const queue = createMemoryNotificationQueue();
    const { port, records } = channels();
    const delivery = createNotificationDelivery({
      queue,
      channels: port,
      maxAttempts: 1,
      createNotifier: () => ({
        kind: "apprise",
        send: async () => {
          throw new Error("connect ECONNREFUSED http://user:secret@apprise.internal");
        },
      }),
    });
    expect((await delivery.deliver({ channelId: apprise, notification: notification(), attempt: 1 })).outcome).toBe(
      "failed"
    );
    expect(records.failed).toEqual([{ channelId: apprise, message: "The notification could not be sent" }]);
  });

  test("a disabled or removed channel drops its jobs", async () => {
    const notifier = createFakeNotifier();
    const { port } = channels(false);
    const queue = createMemoryNotificationQueue();
    const delivery = createNotificationDelivery({ queue, channels: port, createNotifier: () => notifier });
    expect((await delivery.deliver({ channelId: apprise, notification: notification(), attempt: 1 })).outcome).toBe(
      "dropped"
    );
    port.findById = async () => null;
    expect((await delivery.deliver({ channelId: apprise, notification: notification(), attempt: 1 })).outcome).toBe(
      "dropped"
    );
    expect(notifier.sent).toEqual([]);
  });

  test("the backoff grows four times per attempt, up to its ceiling", () => {
    expect([1, 2, 3, 4].map(attempt => retryDelayMs(attempt, 100))).toEqual([100, 400, 1_600, 6_400]);
    expect(retryDelayMs(10)).toBe(300_000);
  });

  test("jobs read back from the queue are checked", () => {
    const job = { channelId: apprise, notification: notification(), attempt: 2 };
    expect(decodeNotificationJob(JSON.stringify(job))).toEqual(job);
    expect(decodeNotificationJob("not json")).toBeNull();
    expect(decodeNotificationJob(JSON.stringify({ ...job, attempt: 0 }))).toBeNull();
    expect(decodeNotificationJob(JSON.stringify({ ...job, extra: true }))).toBeNull();
    expect(decodeNotificationJob(JSON.stringify({ ...job, notification: { title: "x" } }))).toBeNull();
  });
});
