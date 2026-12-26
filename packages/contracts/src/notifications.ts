import { Type, type Static, type StaticDecode } from "typebox";
import { DateTimeSchema, IdSchema, IssueSchema, TimestampStringSchema, issue, type Issue } from "./common";
import { DeploymentStatusSchema, EnvironmentKindSchema } from "./domain";

// Notifications of M5 (spec M5 2, M5-H, NTA-71, NTA-43): channels (Apprise through apprise-api,
// Pushover through its REST API) and rules per organization and per project. A rule matches an
// event, then a filter, then sends to its channel. Sending goes through a Redis queue with retries
// and a burst guard: the same notification at most once every 10 minutes per channel.

const strict = { additionalProperties: false } as const;
const Name = Type.String({ minLength: 1, maxLength: 100 });
const list = <T extends Parameters<typeof Type.Array>[0]>(item: T) => Type.Object({ items: Type.Array(item) }, strict);

/** The events of NTA-71 a rule can follow. */
export const NOTIFICATION_EVENTS = [
  "deployment.started",
  "deployment.succeeded",
  "deployment.failed",
  "preview.ready",
  "backup.failed",
  "agent.disconnected",
  "certificate.expiring",
] as const;
export const NotificationEventSchema = Type.Enum(NOTIFICATION_EVENTS);
export type NotificationEvent = Static<typeof NotificationEventSchema>;

/** Burst guard of M5-H: an identical notification (same `dedupKey`) at most once per channel in this window. */
export const NOTIFICATION_DEDUP_WINDOW_MS = 600_000;
/** Retries of a failed send before NOTIFICATION_FAILED is recorded. */
export const NOTIFICATION_MAX_ATTEMPTS = 5;

export const NotificationChannelKindSchema = Type.Enum(["apprise", "pushover"]);
export type NotificationChannelKind = Static<typeof NotificationChannelKindSchema>;

const Secret = Type.String({ minLength: 1, maxLength: 4096 });

/** Settings of a channel. They may hold credentials: stored encrypted, never returned. */
export const NotificationChannelSettingsSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("apprise"),
      /** apprise-api base URL (the optional service of compose.production.yaml, or an external one). */
      url: Type.String({ pattern: "^https?://", maxLength: 2048 }),
      /** Stateful configuration key of apprise-api (`POST /notify/<key>`), or ... */
      configKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" })),
      /** ... stateless Apprise URLs (`POST /notify`), which carry the targets' credentials. */
      urls: Type.Optional(Type.Array(Secret, { minItems: 1, maxItems: 20 })),
      tag: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    },
    strict
  ),
  Type.Object(
    {
      kind: Type.Literal("pushover"),
      /** Application token. */
      token: Secret,
      /** User or group key. */
      user: Secret,
      device: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      /** Default https://api.pushover.net (the fake in tests). */
      apiUrl: Type.Optional(Type.String({ pattern: "^https?://", maxLength: 2048 })),
    },
    strict
  ),
]);
export type NotificationChannelSettings = Static<typeof NotificationChannelSettingsSchema>;

export const NotificationChannelSchema = Type.Object(
  {
    id: IdSchema,
    orgId: IdSchema,
    kind: NotificationChannelKindSchema,
    name: Name,
    enabled: Type.Boolean(),
    lastSentAt: Type.Optional(DateTimeSchema),
    /** When a notification last failed for good, its retries spent (the UI shows the channel's last failure). */
    lastFailedAt: Type.Optional(DateTimeSchema),
    /** Safe message of that failure: never a credential nor the target's raw answer. */
    lastError: Type.Optional(Type.String({ maxLength: 500 })),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type NotificationChannel = StaticDecode<typeof NotificationChannelSchema>;

/** Narrows a rule: every given field must match, absent fields match everything. */
export const NotificationFilterSchema = Type.Object(
  {
    environmentKinds: Type.Optional(Type.Array(EnvironmentKindSchema, { minItems: 1, uniqueItems: true })),
    environmentIds: Type.Optional(Type.Array(IdSchema, { minItems: 1, maxItems: 100, uniqueItems: true })),
    resourceIds: Type.Optional(Type.Array(IdSchema, { minItems: 1, maxItems: 100, uniqueItems: true })),
    /** Deployment statuses, for the deployment events. */
    statuses: Type.Optional(Type.Array(DeploymentStatusSchema, { minItems: 1, uniqueItems: true })),
  },
  strict
);
export type NotificationFilter = Static<typeof NotificationFilterSchema>;

/** Event, then filter, then channel (M5-H). Without `projectId` the rule covers the organization. */
export const NotificationRuleSchema = Type.Object(
  {
    id: IdSchema,
    orgId: IdSchema,
    projectId: Type.Optional(IdSchema),
    channelId: IdSchema,
    events: Type.Array(NotificationEventSchema, { minItems: 1, uniqueItems: true }),
    filter: NotificationFilterSchema,
    enabled: Type.Boolean(),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
  },
  strict
);
export type NotificationRule = StaticDecode<typeof NotificationRuleSchema>;

/** What a notifier sends (spec M5 2). A JSON document, so the Redis queue carries it as is. */
export const NotificationSchema = Type.Object(
  {
    event: NotificationEventSchema,
    title: Type.String({ minLength: 1, maxLength: 250 }),
    body: Type.String({ maxLength: 4000 }),
    severity: Type.Enum(["info", "success", "warning", "failure"]),
    /** Link to the deployment, preview or certificate in the UI. */
    url: Type.Optional(Type.String({ pattern: "^https?://", maxLength: 2048 })),
    /** Identical notifications share it: the burst guard keys on `<channel>:<dedupKey>`. */
    dedupKey: Type.String({ minLength: 1, maxLength: 512 }),
    at: TimestampStringSchema,
    /** Ids and scalars only, never a secret. */
    data: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
  },
  strict
);
export type Notification = Static<typeof NotificationSchema>;

/** Sends to one channel (spec M5 2). Throws NOTIFICATION_FAILED, with a safe message, when refused. */
export interface Notifier {
  readonly kind: NotificationChannelKind;
  send(message: Notification): Promise<void>;
}

// API v1 bodies (lot AC).

export const NotificationChannelListSchema = list(NotificationChannelSchema);
export type NotificationChannelList = StaticDecode<typeof NotificationChannelListSchema>;
export const NotificationChannelParamsSchema = Type.Object({ channelId: IdSchema }, strict);
export const NotificationRuleListSchema = list(NotificationRuleSchema);
export type NotificationRuleList = StaticDecode<typeof NotificationRuleListSchema>;
export const NotificationRuleParamsSchema = Type.Object({ ruleId: IdSchema }, strict);

/** POST /notification-channels. */
export const CreateNotificationChannelSchema = Type.Object(
  { name: Name, settings: NotificationChannelSettingsSchema, enabled: Type.Optional(Type.Boolean({ default: true })) },
  strict
);
export type CreateNotificationChannel = Static<typeof CreateNotificationChannelSchema>;

/** PATCH /notification-channels/:channelId: new settings replace the stored ones (same kind). */
export const UpdateNotificationChannelSchema = Type.Object(
  {
    name: Type.Optional(Name),
    settings: Type.Optional(NotificationChannelSettingsSchema),
    enabled: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateNotificationChannel = Static<typeof UpdateNotificationChannelSchema>;

/** An Apprise channel names its targets: a configuration key or stateless URLs, not both. */
export function validateNotificationChannelSettings(settings: NotificationChannelSettings): Issue[] {
  if (settings.kind !== "apprise") return [];
  if ((settings.configKey === undefined) === (settings.urls === undefined))
    return [issue("/settings", "VALIDATION_ERROR", "An Apprise channel takes configKey or urls, not both")];
  return [];
}

/** POST /notification-rules (organization) and POST /projects/:projectId/notification-rules. */
export const CreateNotificationRuleSchema = Type.Object(
  {
    channelId: IdSchema,
    events: Type.Array(NotificationEventSchema, { minItems: 1, uniqueItems: true }),
    filter: Type.Optional(NotificationFilterSchema),
    enabled: Type.Optional(Type.Boolean({ default: true })),
  },
  strict
);
export type CreateNotificationRule = Static<typeof CreateNotificationRuleSchema>;

export const UpdateNotificationRuleSchema = Type.Object(
  {
    channelId: Type.Optional(IdSchema),
    events: Type.Optional(Type.Array(NotificationEventSchema, { minItems: 1, uniqueItems: true })),
    filter: Type.Optional(NotificationFilterSchema),
    enabled: Type.Optional(Type.Boolean()),
  },
  { ...strict, minProperties: 1 }
);
export type UpdateNotificationRule = Static<typeof UpdateNotificationRuleSchema>;

/** POST /notification-channels/:channelId/test: sends a test message at once, past the queue. */
export const NotificationTestResultSchema = Type.Object(
  { ok: Type.Boolean(), issues: Type.Array(IssueSchema) },
  strict
);
export type NotificationTestResult = Static<typeof NotificationTestResultSchema>;
