import type { Notification, NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { notificationFailed, post, trimSlash, type NotifierOptions } from "../support";

// Pushover's REST API (M5-H): `POST <apiUrl>/1/messages.json` with the application token, the user
// key, `title`, `message`, `url` and a priority from the severity (failure is 1). A refusal
// (`status: 0`) is NOTIFICATION_FAILED, without the token in its message: Pushover's errors may quote
// the token or the user key, so they are never read into it.

export type PushoverSettings = Extract<NotificationChannelSettings, { kind: "pushover" }>;

export const PUSHOVER_API_URL = "https://api.pushover.net";

/** Pushover's own limits, in characters. */
const LIMITS = { title: 250, message: 1024, url: 512 } as const;

const PRIORITIES: Record<Notification["severity"], string> = {
  info: "0",
  success: "0",
  warning: "0",
  // High priority: bypasses the user's quiet hours, without the acknowledgement of priority 2.
  failure: "1",
};

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

export function createPushoverNotifier(settings: PushoverSettings, options: NotifierOptions = {}): Notifier {
  const endpoint = `${trimSlash(settings.apiUrl ?? PUSHOVER_API_URL)}/1/messages.json`;
  return {
    kind: "pushover",
    async send(message) {
      const form = new URLSearchParams({
        token: settings.token,
        user: settings.user,
        title: clip(message.title, LIMITS.title),
        // An empty body is refused by Pushover: the title stands in for it.
        message: clip(message.body || message.title, LIMITS.message),
        priority: PRIORITIES[message.severity],
        timestamp: String(Math.floor(Date.parse(message.at) / 1000)),
      });
      if (settings.device !== undefined) form.set("device", settings.device);
      if (message.url !== undefined && message.url.length <= LIMITS.url) form.set("url", message.url);
      const response = await post(
        "Pushover",
        endpoint,
        {
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: form.toString(),
        },
        options
      );
      const answer = (await response.json().catch(() => undefined)) as { status?: unknown } | undefined;
      if (answer?.status !== 1) throw notificationFailed("Pushover refused the notification", false, response.status);
    },
  };
}
