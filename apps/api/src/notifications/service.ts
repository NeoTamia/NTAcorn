import {
  AcornError,
  type CreateNotificationChannel,
  type CreateNotificationRule,
  type NotificationChannel,
  type NotificationChannelList,
  type NotificationRule,
  type NotificationRuleList,
  type NotificationTestResult,
  type Principal,
  type UpdateNotificationChannel,
  type UpdateNotificationRule,
} from "@neotamia/ntacorn-contracts";
import type { ControlPlaneDependencies } from "../control-plane/types";

// Notification channels and rules (lot AC, spec M5 3.2, M5-H), on `repositories.notificationChannels`
// and `repositories.notificationRules`. The bus subscriber, the Redis queue, the retries and the
// burst guard belong here too. Answers 501 until AC.

const later = (what: string): never => {
  throw new AcornError("NOT_IMPLEMENTED", `${what} is not implemented yet (lot AC)`);
};

export interface NotificationService {
  channels(principal: Principal): Promise<NotificationChannelList>;
  channel(principal: Principal, channelId: string): Promise<NotificationChannel>;
  createChannel(principal: Principal, input: CreateNotificationChannel): Promise<NotificationChannel>;
  updateChannel(
    principal: Principal,
    channelId: string,
    input: UpdateNotificationChannel
  ): Promise<NotificationChannel>;
  removeChannel(principal: Principal, channelId: string): Promise<{ status: "accepted" }>;
  /** Sends a test message at once, past the queue and the burst guard. */
  testChannel(principal: Principal, channelId: string): Promise<NotificationTestResult>;
  /** The organization's rules, or one project's with `projectId`. */
  rules(principal: Principal, projectId?: string): Promise<NotificationRuleList>;
  createRule(
    principal: Principal,
    projectId: string | undefined,
    input: CreateNotificationRule
  ): Promise<NotificationRule>;
  updateRule(principal: Principal, ruleId: string, input: UpdateNotificationRule): Promise<NotificationRule>;
  removeRule(principal: Principal, ruleId: string): Promise<{ status: "accepted" }>;
}

export function createNotificationService(_dependencies: ControlPlaneDependencies): NotificationService {
  return {
    channels: async () => later("Listing notification channels"),
    channel: async () => later("Reading a notification channel"),
    createChannel: async () => later("Creating a notification channel"),
    updateChannel: async () => later("Updating a notification channel"),
    removeChannel: async () => later("Removing a notification channel"),
    testChannel: async () => later("Testing a notification channel"),
    rules: async () => later("Listing notification rules"),
    createRule: async () => later("Creating a notification rule"),
    updateRule: async () => later("Updating a notification rule"),
    removeRule: async () => later("Removing a notification rule"),
  };
}
