import {
  AcornError,
  DEFAULT_ORGANIZATION_ID,
  NOTIFICATION_DEDUP_WINDOW_MS,
  issue,
  validateNotificationChannelSettings,
  type CreateNotificationChannel,
  type CreateNotificationRule,
  type NotificationChannel,
  type NotificationChannelList,
  type NotificationChannelSettings,
  type NotificationRule,
  type NotificationRuleList,
  type NotificationTestResult,
  type Notifier,
  type Principal,
  type UpdateNotificationChannel,
  type UpdateNotificationRule,
} from "@neotamia/ntacorn-contracts";
import {
  createMemoryBurstGuard,
  createNotificationDispatcher,
  createNotifier,
  type BurstGuard,
  type NotificationQueue,
} from "@neotamia/ntacorn-notify";
import type { ControlPlaneDependencies } from "../control-plane/types";
import { errorFields } from "../logger";
import { createNotificationSubscriber, type NotificationSubscriber } from "./subscriber";

// Notification channels and rules (lot AC, spec M5 3.2, M5-H), on `repositories.notificationChannels`
// and `repositories.notificationRules`. A channel's settings go in encrypted and never come out: the
// API returns its kind, name, state and last success or failure only. With a queue, the service also
// follows the bus (subscriber.ts); the worker that sends is started by the API's entry point.

/** What the notifications need besides the control plane (index.ts gives Redis, tests memory). */
export interface NotificationDependencies {
  queue: NotificationQueue;
  /** Default: in memory, which suits a single API process only. */
  guard?: BurstGuard | undefined;
  /** NOTIFICATION_DEDUP_WINDOW_MS; 0 turns the burst guard off. */
  dedupWindowMs?: number | undefined;
  /** Tests: the notifiers of the "test the channel" button. Default `createNotifier`. */
  createNotifier?: ((settings: NotificationChannelSettings) => Notifier) | undefined;
}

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
  /** Every rule of the organization, or one project's with `projectId`. */
  rules(principal: Principal, projectId?: string): Promise<NotificationRuleList>;
  createRule(
    principal: Principal,
    projectId: string | undefined,
    input: CreateNotificationRule
  ): Promise<NotificationRule>;
  updateRule(principal: Principal, ruleId: string, input: UpdateNotificationRule): Promise<NotificationRule>;
  removeRule(principal: Principal, ruleId: string): Promise<{ status: "accepted" }>;
  /** Resolves once the events seen so far are dispatched (tests, shutdown). */
  idle(): Promise<void>;
  /** Stops following the bus. */
  stop(): void;
}

const orgOf = (principal: Principal): string => principal.orgId ?? DEFAULT_ORGANIZATION_ID;

function checkSettings(settings: NotificationChannelSettings | undefined): void {
  if (!settings) return;
  const [problem] = validateNotificationChannelSettings(settings);
  if (problem) throw new AcornError("VALIDATION_ERROR", problem.message, { path: problem.path });
}

export function createNotificationService(dependencies: ControlPlaneDependencies): NotificationService {
  const { repositories, log } = dependencies;
  const options = dependencies.notifications;
  const notifierOf = options?.createNotifier ?? ((settings: NotificationChannelSettings) => createNotifier(settings));

  let subscriber: NotificationSubscriber | undefined;
  if (options && dependencies.bus)
    subscriber = createNotificationSubscriber({
      bus: dependencies.bus,
      repositories,
      log,
      edgeHttpsPort: dependencies.edgeHttpsPort,
      dispatcher: createNotificationDispatcher({
        queue: options.queue,
        guard: options.guard ?? createMemoryBurstGuard(),
        windowMs: options.dedupWindowMs ?? NOTIFICATION_DEDUP_WINDOW_MS,
      }),
    });

  /** A channel of the principal's organization; another organization's is as unknown as a missing one. */
  async function ownChannel(principal: Principal, channelId: string): Promise<NotificationChannel> {
    const found = await repositories.notificationChannels.findById(channelId);
    if (!found || found.orgId !== orgOf(principal))
      throw new AcornError("NOT_FOUND", `Notification channel ${channelId} not found`);
    return found;
  }

  async function ownRule(principal: Principal, ruleId: string): Promise<NotificationRule> {
    const found = await repositories.notificationRules.findById(ruleId);
    if (!found || found.orgId !== orgOf(principal))
      throw new AcornError("NOT_FOUND", `Notification rule ${ruleId} not found`);
    return found;
  }

  async function ownProject(principal: Principal, projectId: string): Promise<void> {
    const project = await repositories.projects.findById(projectId);
    if (!project || (project.orgId ?? DEFAULT_ORGANIZATION_ID) !== orgOf(principal))
      throw new AcornError("PROJECT_NOT_FOUND", `Project ${projectId} not found`);
  }

  return {
    async channels(principal) {
      return { items: await repositories.notificationChannels.list(orgOf(principal)) };
    },
    channel: ownChannel,
    async createChannel(principal, input) {
      checkSettings(input.settings);
      return repositories.notificationChannels.create(orgOf(principal), input);
    },
    async updateChannel(principal, channelId, input) {
      await ownChannel(principal, channelId);
      checkSettings(input.settings);
      const updated = await repositories.notificationChannels.update(channelId, input);
      if (!updated) throw new AcornError("NOT_FOUND", `Notification channel ${channelId} not found`);
      return updated;
    },
    async removeChannel(principal, channelId) {
      await ownChannel(principal, channelId);
      await repositories.notificationChannels.remove(channelId);
      return { status: "accepted" };
    },
    async testChannel(principal, channelId) {
      const channel = await ownChannel(principal, channelId);
      const settings = await repositories.notificationChannels.settings(channelId);
      if (!settings) throw new AcornError("NOT_FOUND", `Notification channel ${channelId} not found`);
      const at = new Date();
      try {
        await notifierOf(settings).send({
          event: "deployment.succeeded",
          title: "NTAcorn test notification",
          body: `This is a test of the notification channel "${channel.name}".`,
          severity: "info",
          dedupKey: `test:${channelId}:${at.getTime()}`,
          at: at.toISOString(),
        });
      } catch (error) {
        const message =
          error instanceof AcornError && error.code === "NOTIFICATION_FAILED"
            ? error.message
            : "The notification could not be sent";
        await repositories.notificationChannels.markFailed(channelId, at, message);
        log("warn", "notification.test_failed", { channelId, ...errorFields(error) });
        return { ok: false, issues: [issue("/settings", "NOTIFICATION_FAILED", message)] };
      }
      await repositories.notificationChannels.markSent(channelId, at);
      log("info", "notification.test_sent", { channelId });
      return { ok: true, issues: [] };
    },
    async rules(principal, projectId) {
      if (projectId !== undefined) await ownProject(principal, projectId);
      return { items: await repositories.notificationRules.list(orgOf(principal), { projectId }) };
    },
    async createRule(principal, projectId, input) {
      if (projectId !== undefined) await ownProject(principal, projectId);
      await ownChannel(principal, input.channelId);
      return repositories.notificationRules.create(orgOf(principal), projectId, input);
    },
    async updateRule(principal, ruleId, input) {
      await ownRule(principal, ruleId);
      if (input.channelId !== undefined) await ownChannel(principal, input.channelId);
      const updated = await repositories.notificationRules.update(ruleId, input);
      if (!updated) throw new AcornError("NOT_FOUND", `Notification rule ${ruleId} not found`);
      return updated;
    },
    async removeRule(principal, ruleId) {
      await ownRule(principal, ruleId);
      await repositories.notificationRules.remove(ruleId);
      return { status: "accepted" };
    },
    async idle() {
      await subscriber?.idle();
    },
    stop() {
      subscriber?.stop();
    },
  };
}
