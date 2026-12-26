# @neotamia/ntacorn-notify

Notifications of NTAcorn (NTA-71, NTA-43, spec M5-H): the Apprise and Pushover notifiers, the message
of each event, the rules' filters, the burst guard and the delivery with its retries. Redis, the
database and the bus stay in the API (`apps/api/src/notifications`), behind the ports of
`src/delivery.ts`.

| Export                                                    | What it does                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `createAppriseNotifier(settings)`                         | `POST <url>/notify/<configKey>` (stored configuration) or `POST <url>/notify` with the stateless `urls`, on apprise-api     |
| `createPushoverNotifier(settings)`                        | `POST <apiUrl>/1/messages.json`, form encoded, priority 1 for a failure                                                     |
| `createNotifier(settings)`                                | The notifier of a channel's kind                                                                                            |
| `renderNotification(subject)`, `dedupKeyOf(subject)`      | Title, body, severity, link and burst key of an event, from its `NotificationSubject`                                       |
| `matchesFilter(filter, subject)`                          | Whether a rule's filter takes the event                                                                                     |
| `createNotificationDispatcher({ queue, guard })`          | One job per channel, unless the burst guard saw the same notification on that channel within `NOTIFICATION_DEDUP_WINDOW_MS` |
| `createNotificationDelivery({ queue, channels, ... })`    | Sends a job; retries a retryable failure with `retryDelayMs`, then records the channel's last failure                       |
| `createMemoryNotificationQueue`, `createMemoryBurstGuard` | In-process ports, for tests and an API without Redis                                                                        |

## Failures

Every refusal is `NOTIFICATION_FAILED` with a message safe to show and log: the channel kind and the
HTTP status at most, never a URL (Apprise URLs carry credentials), a token or the target's answer.
`details.retryable` tells the delivery whether to try again: timeouts, network errors, 408, 424
(apprise-api's "a target failed"), 429 and 5xx are retried; any other refusal fails at once. After
`NOTIFICATION_MAX_ATTEMPTS` attempts the channel records `lastFailedAt` and `lastError`, which the API
and the UI show.

## Events and their burst key

Two notifications are identical, for the burst guard, when they share their `dedupKey`:

| Event                  | Comes from                                | `dedupKey`                                   |
| ---------------------- | ----------------------------------------- | -------------------------------------------- |
| `deployment.started`   | `deployment.status_changed` to `starting` | `deployment.started:<deploymentId>`          |
| `deployment.succeeded` | `deployment.succeeded`                    | `deployment.succeeded:<deploymentId>`        |
| `deployment.failed`    | `deployment.failed`                       | `deployment.failed:<resourceId>:<errorCode>` |
| `preview.ready`        | `preview.ready`                           | `preview.ready:<environmentId>`              |
| `backup.failed`        | `backup.failed` (lot AD)                  | `backup.failed:<policyId>:<errorCode>`       |
| `agent.disconnected`   | `server.status_changed` to `offline`      | `agent.disconnected:<serverId>`              |
| `certificate.expiring` | `certificate.expiring` (lot AE)           | `certificate.expiring:<host>:<daysLeft>`     |

A deployment that keeps failing with the same code notifies once per window, whatever its revision.

## Sending a notification from another lot

Emit the bus event of the table; nothing else is needed. The API's subscriber
(`apps/api/src/notifications/subscriber.ts`) loads the names of the project, environment and
resource, applies the enabled rules of the organization and the project that follow the event, and
queues one job per channel. A missing or failing channel never reaches the emitter.

- **Lot AD**: `bus.emit("backup.failed", { projectId, environmentId, resourceId, policyId, runId, errorCode })`.
- **Lot AE**: the daily job emits, once per threshold of `CERTIFICATE_EXPIRY_ALERT_DAYS`,
  `bus.emit("certificate.expiring", { projectId, environmentId, resourceId, host, origin, strategy, notAfter, daysLeft })`.
  The message is a warning, a failure from 7 days on; the burst key includes `daysLeft`, so each
  threshold is sent once. Until AE runs the job against a real API, `createFakeNotifier` stays its
  test double.
