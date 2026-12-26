import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AcornError, type Notification } from "@neotamia/ntacorn-contracts";
import {
  createFakeApprise,
  createFakePushover,
  type FakeApprise,
  type FakePushover,
} from "@neotamia/ntacorn-test-utils/services";
import { createAppriseNotifier, createNotifier, createPushoverNotifier, isRetryableNotificationError } from "../../src";

// The notifiers against the HTTP fakes of test-utils, on the ports of lot AC (spec M5 3.4):
// TEST_APPRISE_PORT and TEST_PUSHOVER_PORT, default 18730 and 18731.

const port = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
let apprise: FakeApprise;
let pushover: FakePushover;

beforeAll(() => {
  apprise = createFakeApprise({ port: port("TEST_APPRISE_PORT", 18730), keys: ["acorn"] });
  pushover = createFakePushover({ port: port("TEST_PUSHOVER_PORT", 18731) });
});
afterAll(async () => {
  await apprise.stop();
  await pushover.stop();
});

const message: Notification = {
  event: "deployment.failed",
  title: "Deployment failed: shop/production/web",
  body: "Deployment revision 3 of shop/production/web failed (BUILD_FAILED).",
  severity: "failure",
  url: "https://web-production-shop.example.test",
  dedupKey: "deployment.failed:web:BUILD_FAILED",
  at: "2026-12-26T10:00:00.000Z",
};

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a failure");
};

describe("Apprise notifier", () => {
  test("posts to a stored configuration with the type of the severity", async () => {
    await createAppriseNotifier({ kind: "apprise", url: `${apprise.url}/`, configKey: "acorn", tag: "ops" }).send(
      message
    );
    expect(apprise.notifications.at(-1)).toEqual({
      key: "acorn",
      title: message.title,
      body: `${message.body}\n\n${message.url}`,
      type: "failure",
      tag: "ops",
      urls: undefined,
    });
  });

  test("posts stateless URLs as one string", async () => {
    await createNotifier({ kind: "apprise", url: apprise.url, urls: ["json://a.test", "json://b.test"] }).send(message);
    expect(apprise.notifications.at(-1)).toMatchObject({ key: undefined, urls: "json://a.test, json://b.test" });
  });

  test("a 5xx is retryable, a configuration without targets is not", async () => {
    apprise.failNext(1, 503);
    const outage = await failure(
      createAppriseNotifier({ kind: "apprise", url: apprise.url, configKey: "acorn" }).send(message)
    );
    expect(outage).toBeInstanceOf(AcornError);
    expect(outage).toMatchObject({
      code: "NOTIFICATION_FAILED",
      message: "Apprise refused the notification (HTTP 503)",
    });
    expect(isRetryableNotificationError(outage)).toBe(true);
    // apprise-api's answer when a target failed.
    apprise.failNext(1, 424);
    const target = await failure(
      createAppriseNotifier({ kind: "apprise", url: apprise.url, configKey: "acorn" }).send(message)
    );
    expect(isRetryableNotificationError(target)).toBe(true);
    const empty = await failure(
      createAppriseNotifier({ kind: "apprise", url: apprise.url, configKey: "nobody" }).send(message)
    );
    expect(isRetryableNotificationError(empty)).toBe(false);
  });

  test("an unreachable apprise-api is a retryable failure that names no URL", async () => {
    const error = await failure(
      createAppriseNotifier({ kind: "apprise", url: "http://user:secret@127.0.0.1:1", configKey: "acorn" }).send(
        message
      )
    );
    expect(error).toMatchObject({ code: "NOTIFICATION_FAILED", message: "Apprise did not answer" });
    expect(isRetryableNotificationError(error)).toBe(true);
  });
});

describe("Pushover notifier", () => {
  const settings = { kind: "pushover" as const, token: "fake-app-token", user: "fake-user-key" };

  test("sends the message with a high priority for a failure", async () => {
    await createPushoverNotifier({ ...settings, apiUrl: pushover.url, device: "phone" }).send(message);
    expect(pushover.messages.at(-1)).toEqual({
      user: "fake-user-key",
      title: message.title,
      message: message.body,
      priority: "1",
      url: message.url,
      device: "phone",
    });
  });

  test("a refused token fails for good, without the token in the message", async () => {
    const error = await failure(
      createPushoverNotifier({ ...settings, apiUrl: pushover.url, token: "wrong-token-value" }).send(message)
    );
    expect(error).toMatchObject({
      code: "NOTIFICATION_FAILED",
      message: "Pushover refused the notification (HTTP 400)",
    });
    expect(String((error as Error).message)).not.toContain("wrong-token-value");
    expect(isRetryableNotificationError(error)).toBe(false);
  });

  test("a 5xx is retryable", async () => {
    pushover.failNext(1, 502);
    const error = await failure(createPushoverNotifier({ ...settings, apiUrl: pushover.url }).send(message));
    expect(isRetryableNotificationError(error)).toBe(true);
  });
});
