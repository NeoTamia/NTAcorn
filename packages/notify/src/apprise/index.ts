import type { NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { notImplemented, type NotifierOptions } from "../support";

// Apprise through apprise-api (M5-H): `POST <url>/notify/<configKey>` for a stored configuration, or
// `POST <url>/notify` with the stateless `urls`; JSON `{ title, body, type, tag }`, the severity
// mapped to Apprise's info, success, warning and failure types. A refusal is NOTIFICATION_FAILED.

export type AppriseSettings = Extract<NotificationChannelSettings, { kind: "apprise" }>;

/** Stub until lot AC. */
export function createAppriseNotifier(_settings: AppriseSettings, _options: NotifierOptions = {}): Notifier {
  return { kind: "apprise", send: async () => notImplemented("The Apprise notifier") };
}
