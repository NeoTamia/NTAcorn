import type { NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { createAppriseNotifier } from "./apprise";
import { createPushoverNotifier } from "./pushover";
import type { NotifierOptions } from "./support";

// Public API of @neotamia/ntacorn-notify (lot AC, spec M5 3.2): one notifier per channel kind, one
// subfolder each. Typed stubs until lot AC.
export { createAppriseNotifier, type AppriseSettings } from "./apprise";
export { createPushoverNotifier, type PushoverSettings } from "./pushover";
export type { NotifierOptions } from "./support";

/** The notifier of a channel's settings. */
export function createNotifier(settings: NotificationChannelSettings, options: NotifierOptions = {}): Notifier {
  return settings.kind === "apprise"
    ? createAppriseNotifier(settings, options)
    : createPushoverNotifier(settings, options);
}
