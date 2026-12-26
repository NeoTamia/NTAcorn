import type {
  CreateNotificationChannel,
  CreateNotificationRule,
  NotificationChannel,
  NotificationChannelSettings,
  NotificationEvent,
  NotificationRule,
  UpdateNotificationChannel,
  UpdateNotificationRule,
} from "@neotamia/ntacorn-contracts";
import { notImplemented } from "./support";

// Repositories of lot AC (spec M5 3.2, M5-H): notification channels and rules. Typed proxies that
// throw NOT_IMPLEMENTED until AC implements them; settings are encrypted (productionSecretContext).

export interface NotificationChannelRepository {
  list(orgId: string): Promise<NotificationChannel[]>;
  findById(channelId: string): Promise<NotificationChannel | null>;
  create(orgId: string, input: CreateNotificationChannel): Promise<NotificationChannel>;
  update(channelId: string, input: UpdateNotificationChannel): Promise<NotificationChannel>;
  remove(channelId: string): Promise<void>;
  /** Decrypted settings, for the notifier only. */
  settings(channelId: string): Promise<NotificationChannelSettings | null>;
  markSent(channelId: string, at: Date): Promise<void>;
}

export interface NotificationRuleRepository {
  /** The organization's rules; with `projectId`, that project's only. */
  list(orgId: string, options?: { projectId?: string | undefined }): Promise<NotificationRule[]>;
  findById(ruleId: string): Promise<NotificationRule | null>;
  create(orgId: string, projectId: string | undefined, input: CreateNotificationRule): Promise<NotificationRule>;
  update(ruleId: string, input: UpdateNotificationRule): Promise<NotificationRule>;
  remove(ruleId: string): Promise<void>;
  /** Enabled rules of the organization and of the project that follow `event`; the filter is the caller's. */
  following(
    event: NotificationEvent,
    scope: { orgId: string; projectId?: string | undefined }
  ): Promise<NotificationRule[]>;
}

export function createNotificationRepositories() {
  return {
    notificationChannels: notImplemented<NotificationChannelRepository>("notificationChannels"),
    notificationRules: notImplemented<NotificationRuleRepository>("notificationRules"),
  };
}
