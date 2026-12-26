import type { NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { notImplemented, type NotifierOptions } from "../support";

// Pushover's REST API (M5-H): `POST <apiUrl>/1/messages.json` with the application token, the user
// key, `title`, `message`, `url` and a priority from the severity (failure is 1). A refusal
// (`status: 0`) is NOTIFICATION_FAILED, without the token in its message.

export type PushoverSettings = Extract<NotificationChannelSettings, { kind: "pushover" }>;

/** Stub until lot AC. */
export function createPushoverNotifier(_settings: PushoverSettings, _options: NotifierOptions = {}): Notifier {
  return { kind: "pushover", send: async () => notImplemented("The Pushover notifier") };
}
