import type { Notification, NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { notificationFailed, post, trimSlash, type NotifierOptions } from "../support";

// Apprise through apprise-api (M5-H): `POST <url>/notify/<configKey>` for a stored configuration, or
// `POST <url>/notify` with the stateless `urls`; JSON `{ title, body, type, tag }`, the severity
// mapped to Apprise's info, success, warning and failure types. A refusal is NOTIFICATION_FAILED.
// apprise-api answers 204 when a stored configuration has no target for the tag: nothing was sent,
// which is a failure for the channel too.

export type AppriseSettings = Extract<NotificationChannelSettings, { kind: "apprise" }>;

/** Apprise's notification types match the severities one for one. */
const APPRISE_TYPES: Record<Notification["severity"], string> = {
  info: "info",
  success: "success",
  warning: "warning",
  failure: "failure",
};

/** The message body, with the link on its own line: Apprise has no URL field of its own. */
const bodyOf = (message: Notification) => (message.url ? `${message.body}\n\n${message.url}` : message.body);

export function createAppriseNotifier(settings: AppriseSettings, options: NotifierOptions = {}): Notifier {
  const base = trimSlash(settings.url);
  const endpoint = settings.configKey === undefined ? `${base}/notify` : `${base}/notify/${settings.configKey}`;
  return {
    kind: "apprise",
    async send(message) {
      const response = await post(
        "Apprise",
        endpoint,
        {
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            title: message.title,
            body: bodyOf(message),
            type: APPRISE_TYPES[message.severity],
            format: "text",
            ...(settings.tag === undefined ? {} : { tag: settings.tag }),
            // apprise-api takes the stateless targets as one string, comma separated.
            ...(settings.urls === undefined ? {} : { urls: settings.urls.join(", ") }),
          }),
        },
        options
      );
      await response.body?.cancel();
      if (response.status === 204)
        throw notificationFailed("Apprise has no target for this channel (HTTP 204)", false, 204);
    },
  };
}
