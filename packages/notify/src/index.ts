import type { NotificationChannelSettings, Notifier } from "@neotamia/ntacorn-contracts";
import { createAppriseNotifier } from "./apprise";
import { createPushoverNotifier } from "./pushover";
import type { NotifierOptions } from "./support";

// Public API of @neotamia/ntacorn-notify (lot AC, spec M5 3.2, M5-H): one notifier per channel kind,
// one subfolder each; the message of each event and the rules' filter (render.ts); the dispatch
// behind the burst guard and the delivery with its retries (delivery.ts). Redis, the database and
// the bus stay in the API, behind the ports of delivery.ts.
export { createAppriseNotifier, type AppriseSettings } from "./apprise";
export { createPushoverNotifier, PUSHOVER_API_URL, type PushoverSettings } from "./pushover";
export { isRetryableNotificationError, notificationFailed, type NotifierOptions } from "./support";
export { dedupKeyOf, matchesFilter, renderNotification, type NotificationSubject } from "./render";
export {
  burstKey,
  createMemoryBurstGuard,
  createMemoryNotificationQueue,
  createNotificationDelivery,
  createNotificationDispatcher,
  decodeNotificationJob,
  retryDelayMs,
  type BurstGuard,
  type DeliveryChannels,
  type DeliveryOutcome,
  type DeliveryReport,
  type DispatchResult,
  type NotificationDelivery,
  type NotificationDeliveryOptions,
  type NotificationDispatcher,
  type NotificationJob,
  type NotificationQueue,
} from "./delivery";

/** The notifier of a channel's settings. */
export function createNotifier(settings: NotificationChannelSettings, options: NotifierOptions = {}): Notifier {
  return settings.kind === "apprise"
    ? createAppriseNotifier(settings, options)
    : createPushoverNotifier(settings, options);
}
