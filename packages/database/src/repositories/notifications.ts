import {
  AcornError,
  NotificationChannelSettingsSchema,
  type CreateNotificationChannel,
  type CreateNotificationRule,
  type NotificationChannel,
  type NotificationChannelKind,
  type NotificationChannelSettings,
  type NotificationEvent,
  type NotificationRule,
  type UpdateNotificationChannel,
  type UpdateNotificationRule,
} from "@neotamia/ntacorn-contracts";
import { and, arrayContains, asc, eq, isNull, or, sql } from "drizzle-orm";
import { Value } from "typebox/value";
import type { Database } from "../client";
import { notificationChannels, notificationRules } from "../schema";
import { productionSecretContext, type SecretCipher } from "./cipher";
import { compact, guarded, opt } from "./support";

// Repositories of lot AC (spec M5 3.2, M5-H): notification channels and rules. A channel's settings
// hold credentials (Pushover token and user key, Apprise URLs): they are encrypted with the instance
// cipher and `productionSecretContext` as associated data, and only `settings()` decrypts them, for
// the notifier. No other method returns them.

export interface NotificationChannelRepository {
  list(orgId: string): Promise<NotificationChannel[]>;
  findById(channelId: string): Promise<NotificationChannel | null>;
  /** SLUG_TAKEN when the organization already has a channel of that name. */
  create(orgId: string, input: CreateNotificationChannel): Promise<NotificationChannel>;
  /** Null when the channel does not exist; CONFIG_CONFLICT when new settings change its kind. */
  update(channelId: string, input: UpdateNotificationChannel): Promise<NotificationChannel | null>;
  /** False when the channel does not exist. Its rules go with it. */
  remove(channelId: string): Promise<boolean>;
  /** Decrypted settings, for the notifier only: never returned, never logged. */
  settings(channelId: string): Promise<NotificationChannelSettings | null>;
  markSent(channelId: string, at: Date): Promise<void>;
  /** Records a failure for good (its retries spent), with a message safe to show. */
  markFailed(channelId: string, at: Date, message: string): Promise<void>;
}

export interface NotificationRuleRepository {
  /** Every rule of the organization (its own and its projects'); with `projectId`, that project's only. */
  list(orgId: string, options?: { projectId?: string | undefined }): Promise<NotificationRule[]>;
  findById(ruleId: string): Promise<NotificationRule | null>;
  /** NOT_FOUND for an unknown channel, PROJECT_NOT_FOUND for an unknown project. */
  create(orgId: string, projectId: string | undefined, input: CreateNotificationRule): Promise<NotificationRule>;
  update(ruleId: string, input: UpdateNotificationRule): Promise<NotificationRule | null>;
  remove(ruleId: string): Promise<boolean>;
  /** Enabled rules of the organization and of the project that follow `event`; the filter is the caller's. */
  following(
    event: NotificationEvent,
    scope: { orgId: string; projectId?: string | undefined }
  ): Promise<NotificationRule[]>;
}

const NO_KEY = "Notification channels need an instance key (ACORN_SECRET_KEY_FILE)";
const MAX_ERROR_LENGTH = 500;

type ChannelRow = typeof notificationChannels.$inferSelect;
type RuleRow = typeof notificationRules.$inferSelect;

const toChannel = (row: ChannelRow): NotificationChannel =>
  compact({
    id: row.id,
    orgId: row.orgId,
    kind: row.kind as NotificationChannelKind,
    name: row.name,
    enabled: row.enabled,
    lastSentAt: opt(row.lastSentAt),
    lastFailedAt: opt(row.lastFailedAt),
    lastError: opt(row.lastError),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const toRule = (row: RuleRow): NotificationRule =>
  compact({
    id: row.id,
    orgId: row.orgId,
    projectId: opt(row.projectId),
    channelId: row.channelId,
    events: row.events as NotificationEvent[],
    filter: row.filter,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

const channelNameTaken = (name: string): ["SLUG_TAKEN", string] => [
  "SLUG_TAKEN",
  `A notification channel named "${name}" already exists`,
];

export function createNotificationChannelRepository(
  db: Database,
  cipher: SecretCipher | undefined
): NotificationChannelRepository {
  const context = (channelId: string) => productionSecretContext("notification_channels", channelId, "settings");
  const encrypt = (channelId: string, settings: NotificationChannelSettings) => {
    if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
    return cipher.encrypt(JSON.stringify(settings), context(channelId));
  };
  return {
    async list(orgId) {
      const rows = await db
        .select()
        .from(notificationChannels)
        .where(eq(notificationChannels.orgId, orgId))
        .orderBy(asc(notificationChannels.name));
      return rows.map(toChannel);
    },
    async findById(channelId) {
      const [row] = await db.select().from(notificationChannels).where(eq(notificationChannels.id, channelId)).limit(1);
      return row ? toChannel(row) : null;
    },
    async create(orgId, input) {
      const id = Bun.randomUUIDv7();
      const [row] = await guarded(
        {
          notification_channels_org_name_key: channelNameTaken(input.name),
          notification_channels_org_id_organizations_id_fkey: ["NOT_FOUND", `Organization ${orgId} not found`],
        },
        () =>
          db
            .insert(notificationChannels)
            .values({
              id,
              orgId,
              kind: input.settings.kind,
              name: input.name,
              settings: encrypt(id, input.settings),
              enabled: input.enabled ?? true,
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Notification channel insert returned no row");
      return toChannel(row);
    },
    async update(channelId, input) {
      const [current] = await db
        .select({ kind: notificationChannels.kind })
        .from(notificationChannels)
        .where(eq(notificationChannels.id, channelId))
        .limit(1);
      if (!current) return null;
      if (input.settings && input.settings.kind !== current.kind)
        throw new AcornError("CONFIG_CONFLICT", `A ${current.kind} channel cannot become a ${input.settings.kind} one`);
      const [row] = await guarded({ notification_channels_org_name_key: channelNameTaken(input.name ?? "") }, () =>
        db
          .update(notificationChannels)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.settings !== undefined ? { settings: encrypt(channelId, input.settings) } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            updatedAt: sql`now()`,
          })
          .where(eq(notificationChannels.id, channelId))
          .returning()
      );
      return row ? toChannel(row) : null;
    },
    async remove(channelId) {
      const rows = await db
        .delete(notificationChannels)
        .where(eq(notificationChannels.id, channelId))
        .returning({ id: notificationChannels.id });
      return rows.length > 0;
    },
    async settings(channelId) {
      const [row] = await db
        .select({ settings: notificationChannels.settings })
        .from(notificationChannels)
        .where(eq(notificationChannels.id, channelId))
        .limit(1);
      if (!row) return null;
      if (!cipher) throw new AcornError("UNSUPPORTED", NO_KEY);
      let value: unknown;
      try {
        value = JSON.parse(cipher.decrypt(row.settings, context(channelId)));
      } catch (error) {
        if (error instanceof AcornError) throw error;
        value = undefined;
      }
      if (!Value.Check(NotificationChannelSettingsSchema, value))
        throw new AcornError("INTERNAL_ERROR", `The settings of notification channel ${channelId} are invalid`);
      return value;
    },
    async markSent(channelId, at) {
      await db.update(notificationChannels).set({ lastSentAt: at }).where(eq(notificationChannels.id, channelId));
    },
    async markFailed(channelId, at, message) {
      await db
        .update(notificationChannels)
        .set({ lastFailedAt: at, lastError: message.slice(0, MAX_ERROR_LENGTH) })
        .where(eq(notificationChannels.id, channelId));
    },
  };
}

export function createNotificationRuleRepository(db: Database): NotificationRuleRepository {
  const order = [asc(notificationRules.createdAt), asc(notificationRules.id)] as const;
  return {
    async list(orgId, options = {}) {
      const rows = await db
        .select()
        .from(notificationRules)
        .where(
          and(
            eq(notificationRules.orgId, orgId),
            options.projectId === undefined ? undefined : eq(notificationRules.projectId, options.projectId)
          )
        )
        .orderBy(...order);
      return rows.map(toRule);
    },
    async findById(ruleId) {
      const [row] = await db.select().from(notificationRules).where(eq(notificationRules.id, ruleId)).limit(1);
      return row ? toRule(row) : null;
    },
    async create(orgId, projectId, input) {
      const [row] = await guarded(
        {
          notification_rules_channel_id_notification_channels_id_fkey: [
            "NOT_FOUND",
            `Notification channel ${input.channelId} not found`,
          ],
          notification_rules_project_id_projects_id_fkey: ["PROJECT_NOT_FOUND", `Project ${projectId} not found`],
          notification_rules_org_id_organizations_id_fkey: ["NOT_FOUND", `Organization ${orgId} not found`],
        },
        () =>
          db
            .insert(notificationRules)
            .values({
              id: Bun.randomUUIDv7(),
              orgId,
              projectId: projectId ?? null,
              channelId: input.channelId,
              events: input.events,
              filter: input.filter ?? {},
              enabled: input.enabled ?? true,
            })
            .returning()
      );
      if (!row) throw new AcornError("INTERNAL_ERROR", "Notification rule insert returned no row");
      return toRule(row);
    },
    async update(ruleId, input) {
      const [row] = await guarded(
        {
          notification_rules_channel_id_notification_channels_id_fkey: [
            "NOT_FOUND",
            `Notification channel ${input.channelId} not found`,
          ],
        },
        () =>
          db
            .update(notificationRules)
            .set({
              ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
              ...(input.events !== undefined ? { events: input.events } : {}),
              ...(input.filter !== undefined ? { filter: input.filter } : {}),
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
              updatedAt: sql`now()`,
            })
            .where(eq(notificationRules.id, ruleId))
            .returning()
      );
      return row ? toRule(row) : null;
    },
    async remove(ruleId) {
      const rows = await db
        .delete(notificationRules)
        .where(eq(notificationRules.id, ruleId))
        .returning({ id: notificationRules.id });
      return rows.length > 0;
    },
    async following(event, scope) {
      const rows = await db
        .select()
        .from(notificationRules)
        .where(
          and(
            eq(notificationRules.orgId, scope.orgId),
            eq(notificationRules.enabled, true),
            arrayContains(notificationRules.events, [event]),
            scope.projectId === undefined
              ? isNull(notificationRules.projectId)
              : or(isNull(notificationRules.projectId), eq(notificationRules.projectId, scope.projectId))
          )
        )
        .orderBy(...order);
      return rows.map(toRule);
    },
  };
}

export function createNotificationRepositories(db: Database, cipher: SecretCipher | undefined) {
  return {
    notificationChannels: createNotificationChannelRepository(db, cipher),
    notificationRules: createNotificationRuleRepository(db),
  };
}
